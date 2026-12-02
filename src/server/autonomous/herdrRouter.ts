import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type {
  Agent,
  HerdrSession,
  Permission,
  Project,
} from '../../shared/commandCenter';
import { createTelemetrySpan, evaluateGovernanceProposal } from '../governor/policyEngine';
import {
  buildHerdrPlanRouting,
  captureHerdrPaneOutput,
  extractStructuredEvidenceFromTerminal,
  getHerdrCliCatalog,
  getHerdrCliCatalogAsync,
  probeHerdrRuntime,
  sendPromptToHerdrPane,
  respondToMissionMcpPrompt,
  spawnHerdrPane,
  stopHerdrPane,
  type MissionMcp,
} from '../integrations/herdr';
import { createMissionWorktree, inspectMissionDiff, removeCleanMissionWorktree } from '../integrations/missionWorktree';
import { redactSecrets, validateAndResolveExternalUrl } from '../security';
import type { CommandCenterStore, StoredUser } from '../store';

interface AuthedHerdrRequest extends Request {
  autcirUser?: StoredUser;
}

export interface HerdrRouterHelpers {
  requirePerm: (perm: Permission, resourceType: string) => (req: AuthedHerdrRequest, res: Response, next: NextFunction) => void;
  canAccessProject: (user: StoredUser, project: Project) => boolean;
  canAccessProjectId: (user: StoredUser, projectId?: string) => boolean;
  denyProjectAccess: (user: StoredUser, res: Response, resourceType: string, resourceId: string, projectId?: string) => void;
}

function str(value: unknown, maxLen = 2000): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function paramStr(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function launchMission(input: {
  paneId: string;
  cliBinary: string;
  cwd: string;
  prompt?: string;
  mcp?: MissionMcp;
  repositoryName?: string;
  vertical?: { name: string; operatingInstructions: string; completionCriteria: string[] };
}) {
  let worktree: ReturnType<typeof createMissionWorktree>;
  try {
    worktree = createMissionWorktree(input.cwd);
  } catch {
    return {
      ok: false, state: 'failed' as const, executionMode: 'live_herdr_cli' as const,
      output: 'A mission requires a readable Git checkout with a committed HEAD.',
      workingDirectory: input.cwd,
      nativePaneId: undefined, baseCommitSha: undefined, baseBranch: undefined,
    };
  }
  const context = [
    `Repository ${input.repositoryName ?? 'local checkout'} at commit ${worktree.baseCommitSha} (source branch ${worktree.branch}).`,
    'Work in this mission checkout. Read AGENTS.md where present, then the README, lockfile, CI and relevant tests. Check version-matched official docs where needed.',
    input.vertical ? `Role: ${input.vertical.name}. ${input.vertical.operatingInstructions} Acceptance: ${input.vertical.completionCriteria.join('; ')}.` : '',
    'Report files changed, commands with exit codes, and observed results. Leave publishing, merging and deployment to the reviewer.',
  ].filter(Boolean).join(' ');
  const result = spawnHerdrPane({
    paneId: input.paneId,
    cliBinary: input.cliBinary,
    workingDirectory: worktree.workingDirectory,
    mcp: input.mcp,
    initialPrompt: input.prompt ? `${context}\n\nTask: ${input.prompt.slice(0, Math.max(0, 3990 - context.length))}` : undefined,
  });
  if (!result.nativePaneId) worktree.removeIfClean();
  return {
    ...result,
    workingDirectory: result.nativePaneId ? worktree.workingDirectory : input.cwd,
    baseCommitSha: result.nativePaneId ? worktree.baseCommitSha : undefined,
    baseBranch: result.nativePaneId ? worktree.branch : undefined,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

export function createHerdrFabricRouter(store: CommandCenterStore, helpers: HerdrRouterHelpers): Router {
  const router = express.Router();
  const { requirePerm, canAccessProjectId, denyProjectAccess } = helpers;

  function recordSpan(
    name: string,
    status: 'ok' | 'error' | 'blocked',
    startedAtMs: number,
    attributes: Record<string, string | number | boolean>,
  ): void {
    const span = createTelemetrySpan({
      name,
      component: 'herdr_fabric',
      status,
      startedAtMs,
      attributes,
    });
    const state = store.getState();
    state.telemetrySpans.unshift(span);
    if (state.telemetrySpans.length > 400) state.telemetrySpans.length = 400;
    store.save();
  }

  // 1. Live Herdr runtime status, 13-CLI capability matrix, sessions & registered Herdr agents
  router.get('/autonomous/herdr/status', requirePerm('read', 'herdr_fabric'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const catalog = await getHerdrCliCatalogAsync();
    const runtime = await probeHerdrRuntime(catalog);
    const sessions = state.herdrSessions.filter((s) => canAccessProjectId(user, s.projectId));
    const registeredAgents = state.agents.filter((a) => a.provider === 'herdr');

    res.json({
      runtime,
      catalog,
      sessions,
      registeredAgents,
      verticalCliBindings: state.verticalCliBindings,
      architecture: {
        brain: 'Central Brain + Engineering Governor (decides, plans, assigns, verifies)',
        controlPlane: 'EROS Control Plane + Policy Engine (policy, approvals, budgets, tasks, evidence)',
        executionFabric: [
          { id: 'herdr', name: 'Herdr Multi-CLI Runtime', role: 'Persistent CLI panes & terminal sessions', replaceable: true },
          { id: 'openhands', name: 'OpenHands Agent Server', role: 'Sandboxed remote coding agent SDK', replaceable: true },
          { id: 'mcp', name: 'MCP Streamable HTTP', role: 'Governed external tool protocol', replaceable: true },
          { id: 'github', name: 'GitHub REST & Actions', role: 'Repositories, PRs & CI/CD pipelines', replaceable: true },
        ],
      },
    });
  });

  // 1b. Bind any Vertical Agent (V01..V12) to a Herdr CLI Engine
  router.patch('/autonomous/herdr/vertical-binding', requirePerm('governance:write', 'herdr_fabric'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const verticalId = str(req.body?.verticalId, 60);
    const cliId = str(req.body?.cliId, 60);
    const state = store.getState();

    const vertical = state.verticals.find((v) => v.id === verticalId);
    if (!vertical) {
      res.status(404).json({ error: `Vertical agent "${verticalId}" not found` });
      return;
    }
    const profile = getHerdrCliCatalog().find((c) => c.id === cliId);
    if (!profile) {
      res.status(400).json({ error: `Unknown Herdr CLI "${cliId}"` });
      return;
    }

    state.verticalCliBindings[verticalId] = cliId;
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:bind_vertical_cli',
      resourceType: 'vertical',
      resourceId: verticalId,
      outcome: 'success',
      details: `Bound vertical agent ${vertical.code} (${vertical.name}) -> Herdr CLI ${profile.name} (${profile.supportTier})`,
    });
    store.save();

    res.json({ verticalId, cliId, verticalCliBindings: state.verticalCliBindings });
  });

  // 2. Register a Herdr CLI into the Unified Agent Registry (so Brain & Governor can assign work to it)
  router.post('/autonomous/herdr/register-cli', requirePerm('runs:manage', 'agent'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const cliId = str(req.body?.cliId, 60);
    const catalog = getHerdrCliCatalog();
    const profile = catalog.find((c) => c.id === cliId);
    if (!profile) {
      res.status(404).json({ error: `Unknown Herdr CLI profile "${cliId}"` });
      return;
    }

    const state = store.getState();
    const existing = state.agents.find((a) => a.provider === 'herdr' && a.model === profile.id);
    if (existing) {
      res.json({ agent: existing, alreadyRegistered: true });
      return;
    }

    const runtime = await probeHerdrRuntime();
    const isOperational = runtime.installed && profile.binaryInstalledLocally;
    const ts = nowIso();
    const agent: Agent = {
      id: `agt-herdr-${profile.id}`,
      name: `${profile.name} (Herdr)`,
      type: profile.recommendedVerticalIds.includes('v04-security') || profile.recommendedVerticalIds.includes('v09-code-review')
        ? 'review'
        : profile.recommendedVerticalIds.includes('v05-devops')
          ? 'devops'
          : 'coding',
      provider: 'herdr',
      status: isOperational ? 'idle' : 'offline',
      adapterStatus: isOperational ? 'connected' : 'unconfigured',
      availability: isOperational ? 'available' : 'offline',
      model: profile.id,
      capabilities: [...profile.defaultCapabilities, `herdr:${profile.supportTier}`],
      supportedTools: ['herdr.spawn_pane', 'herdr.send_prompt', 'herdr.capture_output', 'git.diff'],
      assignedVerticalIds: [...profile.recommendedVerticalIds],
      projectPermissions: [],
      repositoryPermissions: [],
      usage: { totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 },
      totalCostUsd: 0,
      totalRuns: 0,
      createdAt: ts,
      updatedAt: ts,
    };

    state.agents.unshift(agent);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:register_cli_agent',
      resourceType: 'agent',
      resourceId: agent.id,
      outcome: 'success',
      details: `Registered ${profile.name} in Unified Agent Registry via Herdr Execution Fabric (tier=${profile.supportTier}, operational=${isOperational})`,
    });
    store.save();

    res.status(201).json({ agent, alreadyRegistered: false });
  });

  // 3. Route a Central Brain OrchestrationPlan to parallel Herdr CLIs (e.g., Backend->Claude Code, Frontend->Codex, Security->OpenCode)
  router.post('/autonomous/herdr/route-plan', requirePerm('runs:manage', 'herdr_fabric'), async (req: AuthedHerdrRequest, res) => {
    const started = Date.now();
    const user = req.autcirUser!;
    const state = store.getState();
    const planId = str(req.body?.planId, 80);
    const spawnSessions = Boolean(req.body?.spawnSessions);

    const plan = state.orchestrationPlans.find((p) => p.id === planId);
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (plan.projectId && !canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'herdr_fabric', plan.id, plan.projectId);
      return;
    }

    const recommendations = buildHerdrPlanRouting(plan);
    const createdSessions: HerdrSession[] = [];

    if (spawnSessions) {
      const catalog = getHerdrCliCatalog();
      const repositoryId = str(req.body?.repositoryId, 80);
      const projectRepositories = plan.projectId
        ? state.repositories.filter((r) => r.projectId === plan.projectId && r.localPath)
        : [];
      const repo = repositoryId
        ? state.repositories.find((r) => r.id === repositoryId)
        : projectRepositories.length === 1 ? projectRepositories[0] : undefined;
      if (repo && !canAccessProjectId(user, repo.projectId)) {
        denyProjectAccess(user, res, 'herdr_fabric', plan.id, repo.projectId);
        return;
      }
      if ((plan.projectId || repositoryId) && (!repo?.localPath || (plan.projectId && repo.projectId !== plan.projectId))) {
        res.status(409).json({ error: 'Select a local clone belonging to this plan before dispatching agents.' });
        return;
      }
      if (repo?.localPath && !existsSync(resolve(repo.localPath))) {
        res.status(409).json({ error: 'The attached local clone is unavailable.' });
        return;
      }
      const cwd = repo?.localPath ? resolve(repo.localPath) : process.cwd();

      for (const rec of recommendations.slice(0, 6)) {
        const profile = catalog.find((c) => c.id === rec.recommendedCliId) ?? catalog[0];
        const paneId = `autcir-${plan.id.slice(-4)}-${rec.stepId.slice(-4)}-${profile.id.slice(0, 8)}`.replace(/[^a-zA-Z0-9._-]/g, '-');
        const prompt = `[AutCir Plan ${plan.id} / ${rec.verticalId}] ${rec.stepTitle}\nObjective: ${plan.objective}`;

        const spawnRes = launchMission({
          paneId, cliBinary: profile.binary, cwd, prompt,
          repositoryName: repo?.fullName,
          vertical: state.verticals.find((vertical) => vertical.id === rec.verticalId),
        });

        const ts = nowIso();
        const session: HerdrSession = {
          id: `hs-${randomUUID().slice(0, 8)}`,
          paneId: spawnRes.nativePaneId ?? paneId,
          cliId: profile.id,
          cliName: profile.name,
          supportTier: profile.supportTier,
          executionMode: spawnRes.executionMode,
          projectId: plan.projectId ?? repo?.projectId,
          repositoryId: repo?.id,
          repositoryFullName: repo?.fullName,
          workingDirectory: spawnRes.workingDirectory,
          baseCommitSha: spawnRes.baseCommitSha,
          baseBranch: spawnRes.baseBranch,
          verticalId: rec.verticalId,
          planId: plan.id,
          stepId: rec.stepId,
          title: `${rec.stepTitle} (${profile.name})`,
          state: spawnRes.state,
          lastPrompt: redactSecrets(prompt),
          terminalBuffer: [
            { timestamp: ts, stream: 'system', text: `[Herdr Fabric] Routed ${rec.verticalId} -> ${profile.name} (${profile.supportTier})` },
            { timestamp: ts, stream: 'prompt', text: `$ ${profile.binary} :: ${rec.stepTitle}` },
            { timestamp: ts, stream: spawnRes.ok ? 'stdout' : 'system', text: redactSecrets(spawnRes.output) },
          ],
          createdBy: user.email,
          createdAt: ts,
          updatedAt: ts,
        };
        state.herdrSessions.unshift(session);
        createdSessions.push(session);
      }

      if (state.herdrSessions.length > 120) state.herdrSessions.length = 120;
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'herdr:route_plan',
        resourceType: 'orchestration_plan',
        resourceId: plan.id,
        outcome: 'success',
        details: `Routed plan ${plan.id} to ${createdSessions.length} Herdr CLI session(s)`,
      });
      recordSpan('herdr.route_plan', 'ok', started, { planId: plan.id, sessions: createdSessions.length });
    }

    res.json({ planId: plan.id, recommendations, createdSessions });
  });

  // 4. Spawn a single Herdr CLI session (policy-governed)
  router.post('/autonomous/herdr/sessions', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const started = Date.now();
    const user = req.autcirUser!;
    const state = store.getState();

    const cliId = str(req.body?.cliId, 60);
    const catalog = getHerdrCliCatalog();
    const profile = catalog.find((c) => c.id === cliId);
    if (!profile) {
      res.status(400).json({ error: `Unsupported Herdr CLI "${cliId}"` });
      return;
    }

    const requestedProjectId = str(req.body?.projectId, 80) || undefined;
    const repositoryId = str(req.body?.repositoryId, 80) || undefined;
    const repo = repositoryId ? state.repositories.find((r) => r.id === repositoryId) : undefined;
    if (repositoryId && !repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    const projectId = repo?.projectId ?? requestedProjectId;
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'herdr_session', projectId, projectId);
      return;
    }
    if (repo && requestedProjectId && requestedProjectId !== repo.projectId) {
      res.status(400).json({ error: 'Repository belongs to a different project' });
      return;
    }
    if (repo && (!repo.localPath || !existsSync(resolve(repo.localPath)))) {
      res.status(409).json({ error: 'Attach a local clone of the selected repository before starting the mission' });
      return;
    }
    const verticalId = str(req.body?.verticalId, 60) || profile.recommendedVerticalIds[0];
    const planId = str(req.body?.planId, 80) || undefined;
    const title = str(req.body?.title, 160) || `${profile.name} Session (${verticalId || 'engineering'})`;
    const initialPrompt = str(req.body?.initialPrompt, 3000) || undefined;

    // Non-bypassable Phase 10 Policy Engine check before spawning a CLI execution pane
    const policyEval = evaluateGovernanceProposal(
      {
        actorType: 'brain',
        responsibility: 'DELEGATE',
        riskLevel: 'medium',
        actionType: `herdr_spawn:${profile.id}`,
        destructive: false,
        budgetLimitUsd: 10,
        requestedTools: [],
        projectId,
      },
      {
        policies: state.policies,
        budgets: state.budgets,
        capabilities: state.capabilities,
        skills: state.agentSkills,
      },
    );
    if (policyEval.verdict === 'deny') {
      res.status(403).json({ error: `Blocked by Policy Engine: ${policyEval.reasons.join(' ')}`, policyEval });
      return;
    }

    let mcp: MissionMcp | undefined;
    if (req.body?.mcp !== undefined) {
      const tools: unknown = req.body.mcp?.tools;
      const bearerTokenEnv: unknown = req.body.mcp?.bearerTokenEnv;
      if (bearerTokenEnv !== undefined && (typeof bearerTokenEnv !== 'string' || !/^VDO_MCP_[A-Z0-9_]{1,48}$/.test(bearerTokenEnv))) {
        res.status(400).json({ error: 'Use a dedicated VDO_MCP_ environment variable for the agent credential.' });
        return;
      }
      const integration = state.integrations.find((item) => item.id === 'mcp');
      if (profile.id !== 'codex-cli' || !repo?.localPath || !integration?.endpointUrl ||
        integration.status !== 'connected' || req.body.mcp?.endpoint !== integration.endpointUrl || (store.getIntegrationSecret('mcp') && !bearerTokenEnv) ||
        !Array.isArray(tools) || tools.length < 1 || tools.length > 10 ||
        !tools.every((tool) => typeof tool === 'string' && /^[a-zA-Z0-9_.-]{1,160}$/.test(tool) && integration.discoveredTools?.includes(tool))) {
        res.status(400).json({ error: 'Select verified tools for a direct Codex mission. Authenticated endpoints require a dedicated environment variable.' });
        return;
      }
      const endpoint = integration.endpointUrl;
      const allowedTools = integration.discoveredTools;
      const resolved = await validateAndResolveExternalUrl(endpoint);
      if (!resolved.ok || resolved.url.protocol !== 'https:' || resolved.url.search || resolved.url.hash ||
        integration.endpointUrl !== endpoint || integration.discoveredTools !== allowedTools || integration.status !== 'connected' ||
        (store.getIntegrationSecret('mcp') && !bearerTokenEnv)) {
        res.status(400).json({ error: 'The MCP endpoint changed or is not a public HTTPS URL without credentials.' });
        return;
      }
      mcp = { endpoint, tools: [...new Set(tools as string[])], bearerTokenEnv };
    }

    // Confine working directory to attached local repo or current workspace root
    const cwd = repo?.localPath && existsSync(resolve(repo.localPath))
      ? resolve(repo.localPath)
      : process.cwd();

    const paneId = `herdr-${profile.id.slice(0, 10)}-${randomUUID().slice(0, 6)}`.replace(/[^a-zA-Z0-9._-]/g, '-');
    const spawnRes = launchMission({
      paneId, cliBinary: profile.binary, cwd, prompt: initialPrompt, mcp,
      repositoryName: repo?.fullName,
      vertical: state.verticals.find((vertical) => vertical.id === verticalId),
    });

    const ts = nowIso();
    const session: HerdrSession = {
      id: `hs-${randomUUID().slice(0, 8)}`,
      paneId: spawnRes.nativePaneId ?? paneId,
      cliId: profile.id,
      cliName: profile.name,
      supportTier: profile.supportTier,
      executionMode: spawnRes.executionMode,
      projectId,
      repositoryId: repo?.id,
      repositoryFullName: repo?.fullName,
      workingDirectory: spawnRes.workingDirectory,
      baseCommitSha: spawnRes.baseCommitSha,
      baseBranch: spawnRes.baseBranch,
      verticalId,
      planId,
      title,
      state: spawnRes.state,
      missionMcpTools: mcp?.tools,
      lastPrompt: initialPrompt ? redactSecrets(initialPrompt) : undefined,
      terminalBuffer: [
        { timestamp: ts, stream: 'system', text: `[Herdr Fabric] Session ${paneId} · CLI=${profile.name} (${profile.supportTier}) · cwd=${spawnRes.workingDirectory}` },
        ...(initialPrompt ? [{ timestamp: ts, stream: 'prompt' as const, text: redactSecrets(initialPrompt) }] : []),
        { timestamp: ts, stream: spawnRes.ok ? 'stdout' : 'system', text: redactSecrets(spawnRes.output) },
      ],
      createdBy: user.email,
      createdAt: ts,
      updatedAt: ts,
    };

    state.herdrSessions.unshift(session);
    if (state.herdrSessions.length > 120) state.herdrSessions.length = 120;

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:session_spawn',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: spawnRes.ok ? 'success' : 'error',
      details: `Created Herdr session ${session.paneId} (${profile.name}, mode=${session.executionMode}, state=${session.state})`,
    });
    recordSpan(`herdr.spawn:${profile.id}`, spawnRes.ok ? 'ok' : 'blocked', started, {
      cliId: profile.id,
      executionMode: session.executionMode,
      supportTier: profile.supportTier,
    });

    res.status(201).json({ session });
  });

  // 5. Send prompt to a Herdr pane
  router.post('/autonomous/herdr/sessions/:id/send', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const session = store.getState().herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const prompt = str(req.body?.prompt, 4000);
    if (!prompt) {
      res.status(400).json({ error: 'Prompt text is required' });
      return;
    }

    const sendRes = sendPromptToHerdrPane(session.paneId, prompt);
    const ts = nowIso();
    session.lastPrompt = redactSecrets(prompt);
    session.terminalBuffer.push({ timestamp: ts, stream: 'prompt', text: redactSecrets(prompt) });
    session.terminalBuffer.push({
      timestamp: ts,
      stream: sendRes.ok ? 'stdout' : 'system',
      text: redactSecrets(sendRes.detail),
    });
    if (session.terminalBuffer.length > 300) {
      session.terminalBuffer = session.terminalBuffer.slice(-300);
    }
    if (sendRes.ok) session.state = 'running';
    session.updatedAt = ts;
    store.save();

    res.json({ session, dispatch: sendRes });
  });

  router.post('/autonomous/herdr/sessions/:id/mcp-approval', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((item) => item.id === paramStr(req.params.id));
    if (!session) { res.status(404).json({ error: 'Herdr session not found.' }); return; }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const { tool, decision } = req.body ?? {};
    if (session.cliId !== 'codex-cli' || session.state === 'stopped' || typeof tool !== 'string' ||
      !session.missionMcpTools?.includes(tool) || (decision !== 'allow' && decision !== 'deny')) {
      res.status(400).json({ error: 'Invalid mission tool approval.' });
      return;
    }
    if (!respondToMissionMcpPrompt(session.paneId, tool, decision)) {
      res.status(409).json({ error: 'The approval prompt changed. Capture the terminal again.' });
      return;
    }
    store.appendAudit({
      actorUserId: user.id, actorEmail: user.email, actorRole: user.role,
      action: 'herdr:mcp_approval', resourceType: 'herdr_session', resourceId: session.id,
      outcome: 'success', details: `${decision} once for vdo_mission.${tool}`,
    });
    res.json({ ok: true });
  });

  // 6. Capture / poll terminal output from Herdr pane
  router.post('/autonomous/herdr/sessions/:id/capture', requirePerm('read', 'herdr_session'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const session = store.getState().herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }

    const cap = captureHerdrPaneOutput(session.paneId);
    const ts = nowIso();
    if (cap.ok) {
      for (const line of cap.lines) {
        session.terminalBuffer.push({ timestamp: ts, stream: 'stdout', text: redactSecrets(line) });
      }
      if (cap.stateHint) session.state = cap.stateHint;
    } else if (cap.error) {
      session.terminalBuffer.push({ timestamp: ts, stream: 'system', text: redactSecrets(cap.error) });
    }
    if (session.terminalBuffer.length > 300) {
      session.terminalBuffer = session.terminalBuffer.slice(-300);
    }
    session.updatedAt = ts;
    store.save();

    res.json({ session, captureOk: cap.ok, notInstalled: Boolean(cap.notInstalled) });
  });

  // 7. Extract structured output & attach verifiable evidence to linked Brain Plan
  router.post('/autonomous/herdr/sessions/:id/collect-evidence', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const state = store.getState();
    const session = state.herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }

    const evidence = extractStructuredEvidenceFromTerminal(session.terminalBuffer);
    if (session.baseCommitSha) {
      try {
        const gitEvidence = inspectMissionDiff(session.workingDirectory, session.baseCommitSha);
        evidence.summary += ` · Git base ${session.baseCommitSha.slice(0, 12)} → HEAD ${gitEvidence.currentCommitSha.slice(0, 12)}`;
        evidence.git = gitEvidence;
      } catch {
        evidence.summary += ' · Git evidence unavailable';
      }
    }
    const targetPlanId = str(req.body?.planId, 80) || session.planId;
    if (targetPlanId && evidence.git) {
      const plan = state.orchestrationPlans.find((p) => p.id === targetPlanId);
      if (plan && (!plan.projectId || canAccessProjectId(user, plan.projectId))) {
        const evId = `ev-${randomUUID().slice(0, 6)}`;
        plan.evidence.push({
          id: evId,
          kind: 'audit_log',
          title: `Observed Git state (${session.cliName} / ${session.paneId})`,
          summary: [`Base ${session.baseCommitSha} → HEAD ${evidence.git.currentCommitSha}`, evidence.git.trackedDiff, evidence.git.status].filter(Boolean).join(' · '),
          verifiedBy: user.email,
          verifiedAt: nowIso(),
        });
        evidence.attachedToPlanId = plan.id;
        evidence.attachedEvidenceId = evId;
      }
    }

    session.structuredEvidence = evidence;
    session.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:collect_evidence',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: 'success',
      details: `${evidence.summary}${evidence.attachedToPlanId ? ` (attached to plan ${evidence.attachedToPlanId})` : ''}`,
    });
    store.save();

    res.json({ session, evidence });
  });

  // 8. Stop a Herdr pane cleanly
  router.post('/autonomous/herdr/sessions/:id/stop', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const session = store.getState().herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }

    const stopRes = stopHerdrPane(session.paneId);
    const ts = nowIso();
    if (stopRes.ok) {
      session.state = 'stopped';
      session.stoppedAt = ts;
    }
    session.updatedAt = ts;
    session.terminalBuffer.push({ timestamp: ts, stream: 'system', text: redactSecrets(stopRes.detail) });

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:session_stop',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: stopRes.ok ? 'success' : 'error',
      details: redactSecrets(stopRes.detail),
    });
    store.save();

    if (!stopRes.ok) {
      res.status(409).json({ error: redactSecrets(stopRes.detail), session });
      return;
    }
    res.json({ session });
  });

  router.post('/autonomous/herdr/sessions/:id/close-worktree', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res: Response) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((entry) => entry.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (!canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    if (session.state !== 'stopped' || !session.baseCommitSha || session.worktreeClosedAt) {
      res.status(409).json({ error: 'Stop the session before closing its active worktree.' });
      return;
    }
    try {
      removeCleanMissionWorktree(session.workingDirectory, session.baseCommitSha);
    } catch (error) {
      res.status(409).json({ error: redactSecrets(error instanceof Error ? error.message : String(error)) });
      return;
    }
    session.worktreeClosedAt = nowIso();
    store.save();
    res.json({ session });
  });

  return router;
}
