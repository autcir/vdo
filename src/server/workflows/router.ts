import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { Router } from 'express';
import { z } from 'zod';
import type { WorkflowDefinition, WorkflowRun, WorkflowSummary, WorkflowValue } from '../../shared/workflows';
import type { AuthedBrainRequest, BrainRouterHelpers } from '../brain/router';
import { hasPermission } from '../security';
import type { CommandCenterStore, StoredUser } from '../store';
import { executeNode, graphSchema, orderGraph, skipBranch, workflowNodeSpecs } from './engine';

const saveSchema = z.strictObject({
  id: z.uuid().optional(),
  projectId: z.string().min(1).max(100),
  revision: z.number().int().min(0),
  name: z.string().trim().min(1).max(100),
  graph: graphSchema,
});
const publishSchema = z.strictObject({ revision: z.number().int().positive() });
const runSchema = publishSchema.extend({
  mode: z.enum(['test', 'published']),
  runId: z.uuid(),
  input: z.string().max(8000),
});

function summarize({ versions, ...workflow }: WorkflowDefinition): WorkflowSummary {
  return { ...workflow, versions: versions.map(({ number, publishedAt }) => ({ number, publishedAt })) };
}

export function createWorkflowRouter(store: CommandCenterStore, helpers: BrainRouterHelpers) {
  const router = Router();
  const state = store.getState();
  const { requirePerm, canAccessProject } = helpers;
  const accessible = (req: AuthedBrainRequest, projectId: string) => {
    const project = state.projects.find((item) => item.id === projectId);
    return project && canAccessProject(req.autcirUser!, project);
  };
  const lookup = (req: AuthedBrainRequest) =>
    state.workflows.find((workflow) => workflow.id === req.params.id && accessible(req, workflow.projectId));

  function audit(actor: StoredUser, workflowId: string, action: string, details: string) {
    return {
      actorUserId: actor.id, actorEmail: actor.email, actorRole: actor.role,
      action, resourceType: 'workflow', resourceId: workflowId, outcome: 'success' as const, details,
    };
  }

  function saveWorkflow(workflow: WorkflowDefinition, actor: StoredUser, action: 'save' | 'publish') {
    const workflows = [workflow, ...state.workflows.filter((item) => item.id !== workflow.id)];
    store.appendAudit(audit(actor, workflow.id, `workflow:${action}`, `Workflow draft revision ${workflow.revision}`), { workflows });
  }

  function runChange(run: WorkflowRun) {
    return {
      workflowRuns: [run, ...state.workflowRuns.filter((item) => item.id !== run.id)]
        .filter((item, index) => item.status === 'running' || index < 200),
    };
  }

  function saveRun(run: WorkflowRun) {
    store.saveWorkflowState(runChange(run));
  }

  router.get('/workflows', requirePerm('read', 'workflow'), (req: AuthedBrainRequest, res) => {
    res.json({
      nodes: workflowNodeSpecs,
      workflows: state.workflows.filter((item) => accessible(req, item.projectId))
        .map(summarize),
    });
  });

  router.post('/workflows/validate', requirePerm('read', 'workflow'), (req: AuthedBrainRequest, res) => {
    const data = saveSchema.pick({ projectId: true, graph: true }).safeParse(req.body);
    if (!data.success) return res.status(400).json({ error: 'Invalid workflow definition.' });
    if (!accessible(req, data.data.projectId)) return res.status(404).json({ error: 'Project unavailable.' });
    try {
      const ordered = orderGraph(data.data.graph, true);
      return res.json({ nodeCount: ordered.length });
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
  });

  router.put('/workflows', requirePerm('projects:write', 'workflow'), (req: AuthedBrainRequest, res) => {
    const data = saveSchema.safeParse(req.body);
    if (!data.success) return res.status(400).json({ error: 'Invalid workflow definition.' });
    const { id, revision, projectId, name, graph } = data.data;
    const existing = state.workflows.find((item) => item.id === id);
    if (!accessible(req, projectId) || (id && (!existing || existing.projectId !== projectId))) {
      return res.status(404).json({ error: 'Project or workflow unavailable.' });
    }
    if ((existing?.revision ?? 0) !== revision) return res.status(409).json({ error: 'This draft changed. Reopen it before saving.' });
    if (!existing && state.workflows.filter((item) => item.projectId === projectId).length >= 50) {
      return res.status(409).json({ error: 'This project has reached its limit of 50 workflows.' });
    }
    try {
      orderGraph(graph, false);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
    const workflow = { id: id ?? randomUUID(), projectId, name, revision: revision + 1, draft: graph, versions: existing?.versions ?? [] };
    saveWorkflow(workflow, req.autcirUser!, 'save');
    return res.json({ workflow: summarize(workflow) });
  });

  router.post('/workflows/:id/publish', requirePerm('projects:write', 'workflow'), (req: AuthedBrainRequest, res) => {
    const workflow = lookup(req);
    if (!workflow) return res.status(404).json({ error: 'Workflow unavailable.' });
    if (publishSchema.safeParse(req.body).data?.revision !== workflow.revision) {
      return res.status(409).json({ error: 'This draft changed. Reopen it before publishing.' });
    }
    try {
      orderGraph(workflow.draft, true);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
    const latest = workflow.versions.at(-1);
    if (latest && JSON.stringify(latest.graph) === JSON.stringify(workflow.draft)) return res.json({ workflow: summarize(workflow) });
    const version = { number: (latest?.number ?? 0) + 1, publishedAt: new Date().toISOString(), graph: workflow.draft };
    const published = { ...workflow, versions: [...workflow.versions, version].slice(-30) };
    saveWorkflow(published, req.autcirUser!, 'publish');
    return res.json({ workflow: summarize(published) });
  });

  router.get('/workflows/:id/runs', requirePerm('read', 'workflow'), (req: AuthedBrainRequest, res) => {
    const workflow = lookup(req);
    if (!workflow) return res.status(404).json({ error: 'Workflow unavailable.' });
    return res.json({ runs: state.workflowRuns.filter((run) => run.workflowId === workflow.id).slice(0, 30) });
  });

  router.get('/workflows/:id/runs/:runId', requirePerm('read', 'workflow'), (req: AuthedBrainRequest, res) => {
    const workflow = lookup(req);
    const run = workflow && state.workflowRuns.find((item) => item.id === req.params.runId && item.workflowId === workflow.id);
    return run ? res.json({ run }) : res.status(404).json({ error: 'Workflow run unavailable.' });
  });

  router.post('/workflows/:id/runs/:runId/cancel', requirePerm('runs:manage', 'workflow'), (req: AuthedBrainRequest, res) => {
    const workflow = lookup(req);
    const run = workflow && state.workflowRuns.find((item) => item.id === req.params.runId && item.workflowId === workflow.id);
    if (!run) return res.status(404).json({ error: 'Workflow run unavailable.' });
    if (run.status !== 'running') return res.json({ run });
    const cancelled = { ...run, status: 'cancelled', finishedAt: new Date().toISOString() } as const;
    store.appendAudit(audit(req.autcirUser!, run.workflowId, 'workflow:cancel', `Cancelled workflow run ${run.id}`), runChange(cancelled));
    return res.json({ run: cancelled });
  });

  router.post('/workflows/:id/runs', requirePerm('runs:manage', 'workflow'), (req: AuthedBrainRequest, res) => {
    const workflow = lookup(req);
    if (!workflow) return res.status(404).json({ error: 'Workflow unavailable.' });
    const parsed = runSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid workflow run request.' });
    const { mode, revision, runId, input } = parsed.data;
    const actor = req.autcirUser!;
    const requestDigest = createHash('sha256').update(JSON.stringify([mode, revision, input])).digest('hex');
    const duplicate = state.workflowRuns.find((run) => run.id === runId);
    if (duplicate) {
      if (duplicate.workflowId === workflow.id && duplicate.actorId === actor.id && duplicate.requestDigest === requestDigest) return res.json({ run: duplicate });
      return res.status(409).json({ error: 'Run identifier is already in use.' });
    }
    if (state.workflowRuns.filter((run) => run.status === 'running').length >= 8) {
      return res.status(429).json({ error: 'The workspace has eight active workflow runs.' });
    }
    const published = workflow.versions.at(-1);
    if (revision !== workflow.revision || (mode === 'published' && !published)) {
      return res.status(409).json({ error: 'Reload the workflow and verify that it has a published version.' });
    }

    const graph = mode === 'published' ? published!.graph : workflow.draft;
    let ordered: WorkflowDefinition['draft']['nodes'];
    let initial: WorkflowValue;
    try {
      ordered = orderGraph(graph, true);
      initial = z.json().parse(JSON.parse(input));
    } catch (error) {
      return res.status(400).json({ error: error instanceof SyntaxError || error instanceof z.ZodError
        ? 'Enter valid JSON for the manual trigger.' : (error as Error).message });
    }

    const run: WorkflowRun = {
      id: runId, workflowId: workflow.id, actorId: actor.id, revision,
      version: mode === 'published' ? published!.number : null,
      status: 'running', requestDigest, startedAt: new Date().toISOString(), events: [],
    };
    store.appendAudit(audit(actor, workflow.id, 'workflow:execute', `Accepted workflow run ${run.id}`), runChange(run));
    void executeRun({ ...run }, workflow, ordered, graph, initial).catch(() => {
      const current = state.workflowRuns.find((item) => item.id === run.id);
      if (current?.status !== 'running') return;
      try {
        saveRun({ ...current, status: 'interrupted', finishedAt: new Date().toISOString() });
      } catch {
        console.error('KEPLER workflow state could not be written. Reopen the workspace to recover the run.');
      }
    });
    return res.status(202).json({ run });
  });

  async function executeRun(
    run: WorkflowRun,
    workflow: WorkflowDefinition,
    ordered: WorkflowDefinition['draft']['nodes'],
    graph: WorkflowDefinition['draft'],
    initial: WorkflowValue,
  ) {
    const outputs = new Map<string, WorkflowValue | typeof skipBranch>();
    const parents = new Map(graph.edges.map(({ source, target }) => [target, source]));
    const running = () => state.workflowRuns.some((item) => item.id === run.id && item.status === 'running');
    const stillAuthorized = () => {
      const user = state.users.find((item) => item.id === run.actorId);
      const project = state.projects.find((item) => item.id === workflow.projectId);
      return user?.status === 'active' && project && hasPermission(user.role, 'runs:manage') && canAccessProject(user, project);
    };
    for (const item of ordered) {
      await setImmediate();
      if (!running()) return;
      if (!stillAuthorized()) {
        saveRun({ ...run, status: 'cancelled', finishedAt: new Date().toISOString() });
        return;
      }
      const label = workflowNodeSpecs.find((spec) => spec.type === item.type)!.label;
      const event = (status: WorkflowRun['events'][number]['status']) => ({
        id: randomUUID(), at: new Date().toISOString(), nodeId: item.id, label, status,
      });
      const parent = parents.get(item.id);
      const incoming = parent ? outputs.get(parent) : initial;
      if (incoming === skipBranch) {
        outputs.set(item.id, skipBranch);
        run.events = [...run.events, event('skipped')];
        saveRun({ ...run });
        continue;
      }
      run.events = [...run.events, event('running')];
      saveRun({ ...run });
      try {
        const input = z.json().parse(incoming);
        const value = executeNode(item, { store, projectId: workflow.projectId, input });
        if (value === skipBranch) {
          outputs.set(item.id, skipBranch);
          run.events = [...run.events, event('skipped')];
        } else {
          const output = z.json().parse(value);
          outputs.set(item.id, output);
          run.events = [...run.events, { ...event('succeeded'), output }];
        }
      } catch {
        run.events = [...run.events, { ...event('failed'), error: `${label} could not process its input.` }];
        saveRun({ ...run, status: 'failed', finishedAt: new Date().toISOString() });
        return;
      }
      saveRun({ ...run });
    }
    saveRun({ ...run, status: 'succeeded', finishedAt: new Date().toISOString() });
  }

  return router;
}
