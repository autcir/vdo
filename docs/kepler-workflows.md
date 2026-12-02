# KEPLER workflow workspace

## Implementation map

| Area | Source of truth |
| --- | --- |
| Project membership and permissions | Existing Command Center Express API and workspace store |
| Visual editor and node inspector | Command Center renderer, React Flow and the backend node registry |
| Workflow drafts, published graph versions, runs and events | Existing atomic workspace state file |
| Project snapshot | Existing task, repository and project intelligence records |
| Planning, model routing, approvals and agent dispatch | Central Brain, Governor and the existing execution adapters |

A draft may contain loose nodes. The server validates node versions, configuration keys, edges and topology on save. Publishing or execution additionally requires one manual trigger, complete configuration and a path from the trigger to each node. A saved revision prevents a stale editor from overwriting a newer draft. Publishing stores a separate graph version.

Manual runs accept JSON. A project snapshot reads repository index provenance and task counts for that workflow’s project. A comparison node checks a JSON scalar and can skip its downstream nodes. To build two branches, connect the same source to two comparison nodes and set one to **Equals** and the other to **Does not equal**. Branches execute in dependency order. A failed node ends the run.

Test runs use the saved draft and published runs use the latest published graph. The backend persists the start, per-node events and terminal result. The renderer polls for active runs and refreshes execution history. Cancellation takes effect at a node boundary. After a process interruption, reopening shows the run as interrupted and retains its saved events. Start a new run to execute again. The local store keeps up to 30 published versions per workflow and approximately 200 recent runs across the workspace, retaining any in-flight runs. Execution events record JSON that project members can read. Use non-secret JSON as trigger input.

Brain collaboration creates a project-scoped session and sends the workflow topology and the operator’s question to the existing Brain planner. It uses the project’s existing routing and approval rules. The workflow editor submits plans with task creation disabled. The full Brain view carries the same session and project into review.

## Compatibility

KEPLER uses the existing Electron application ID, profile directory, deep-link and renderer protocols, desktop launcher ID and state format. Existing theme preferences retain their identifiers. The release channel keeps its old version-free asset aliases and a verified versioned AppImage alias for the previous Linux updater. The KEPLER updater accepts both branded and legacy asset names after verifying the immutable release and its selected asset. The project keeps the upstream license and attribution.

## Release gaps

Workflow nodes currently cover manual input, project snapshots, field selection, comparisons and JSON output. Scheduled and inbound triggers, integration-backed workflow nodes, fan-in, parallel execution, loops, nested workflows, retries and resumable dispatch require further implementation. The workflow authoring engine uses local state. Managed EROS persistence and cross-machine workflow scheduling require a separate integration. Existing Brain, Herdr, OpenHands and MCP surfaces are available according to their existing configuration and permissions.

## Verification

Base commit `1c08a7760f7d9ac98864f9b5098a573e913e67a3`. The diff covers the shared workflow contract, server API and state store, Command Center renderer, Electron identity and release configuration, orbital assets, dependency locks and notices.

| Check | Result |
| --- | --- |
| `bun run typecheck` | Exit 0 |
| `bun run test src/server/api.test.ts src/server/store.test.ts src/server/brain/engine.test.ts src/renderer/src/command-center/themes.test.ts scripts/releaseAuto.test.ts` | Exit 0, 52 tests |
| `pnpm exec vitest run scripts/notices.test.ts` in a frozen pnpm install | Exit 0, 8 tests |
| `bun run build:electron` | Exit 0 |
| `electron-builder --linux dir --x64 --publish never` with the local Electron 45.5.0 distribution and isolated output | Exit 0, unpacked executable, ASAR, and notices present |
| Chromium on `http://127.0.0.1:34917` and native Electron using separate local state | Exit 0 in both. Validated and published a connected graph, ran the draft and published version, inspected persisted output `0`, and received a Brain plan. Electron resolved the profile under the legacy directory. |

The screenshot in the README shows the isolated Chromium run. Herdr 0.9.5 was present, and its CLI help was inspected. External EROS, OpenHands, MCP and Herdr execution, sign-off by the full CI matrix, and signed or installable release artifacts were outside the verified paths.
