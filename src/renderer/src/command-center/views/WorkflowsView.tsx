import { useEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, type Connection, type Edge, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react';
import { ArrowDownToLine, Box, FlaskConical, FolderOpen, GitFork, Play, Plus, Redo2, Undo2, Zap } from 'lucide-react';
import type { BrainSession, Project } from '../../../../shared/commandCenter';
import type { WorkflowSummary, WorkflowGraph, WorkflowNodeSpec, WorkflowRun } from '../../../../shared/workflows';
import { api } from '../apiClient';
import '@xyflow/react/dist/style.css';
import './workflows.css';

type CanvasNode = Node<{ spec: WorkflowNodeSpec; config: Record<string, string> }, 'kepler'>;
const emptyGraph: WorkflowGraph = { nodes: [], edges: [] };
const edgeId = (edge: WorkflowGraph['edges'][number]) => `${edge.source}:${edge.target}`;

function WorkflowTile({ data, selected }: NodeProps<CanvasNode>) {
  const { spec } = data;
  const Icon = spec.category === 'Triggers' ? Zap : spec.type === 'output' ? ArrowDownToLine : Box;
  return (
    <div className="kw-tile" data-selected={selected}>
      {spec.input && <Handle type="target" position={Position.Left} />}
      <span className="kw-node-category"><Icon size={14} />{spec.category}</span>
      <strong>{spec.label}</strong>
      {spec.type !== 'output' && <Handle type="source" position={Position.Right} />}
    </div>
  );
}

const nodeTypes = { kepler: WorkflowTile };
const tileSize = { width: 184, height: 64 };
const edgeDefaults = { markerEnd: { type: MarkerType.ArrowClosed, color: '#4fa3ff' } };

function canConnect(graph: WorkflowGraph, { source, target }: WorkflowGraph['edges'][number]) {
  const from = graph.nodes.find((node) => node.id === source);
  const to = graph.nodes.find((node) => node.id === target);
  if (!from || !to || from.type === 'output' || to.type === 'manual' || graph.edges.some((edge) => edge.target === target)) return false;
  const parents = new Map(graph.edges.map((edge) => [edge.target, edge.source]));
  let ancestor: string | undefined = source;
  while (ancestor) {
    if (ancestor === target) return false;
    ancestor = parents.get(ancestor);
  }
  return true;
}

export function WorkflowsView({ projects, onDirty, onBrain }: { projects: Project[]; onDirty: (dirty: boolean) => void; onBrain: (projectId: string, sessionId?: string) => void }) {
  const [catalog, setCatalog] = useState<WorkflowNodeSpec[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [projectId, setProjectId] = useState('');
  const activeProject = projectId || projects[0]?.id || '';
  const [definition, setDefinition] = useState<WorkflowSummary>();
  const [graph, setGraph] = useState(emptyGraph);
  const [name, setName] = useState('Untitled workflow');
  const [selection, setSelection] = useState<string[]>([]);
  const [edgeSelection, setEdgeSelection] = useState<string[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [tab, setTab] = useState<'Editor' | 'Executions' | 'Test'>('Editor');
  const [run, setRun] = useState<WorkflowRun>();
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [input, setInput] = useState('{}');
  const [brainPrompt, setBrainPrompt] = useState('');
  const [brainSession, setBrainSession] = useState<BrainSession>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [validation, setValidation] = useState<{ graph: WorkflowGraph; message: string }>();
  const [ready, setReady] = useState(false);
  const [grid, setGrid] = useState(true);
  const [past, setPast] = useState<WorkflowGraph[]>([]);
  const [future, setFuture] = useState<WorkflowGraph[]>([]);
  const clipboard = useRef<WorkflowGraph | null>(null);
  const moveStart = useRef<WorkflowGraph | null>(null);
  const flow = useRef<ReactFlowInstance<CanvasNode, Edge> | null>(null);
  const selected = graph.nodes.find((node) => node.id === selection[0]);
  const spec = catalog.find((item) => item.type === selected?.type);
  const dirty = name !== (definition?.name ?? 'Untitled workflow') || JSON.stringify(graph) !== JSON.stringify(definition?.draft ?? emptyGraph);

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  useEffect(() => {
    let active = true;
    void api.listWorkflows().then((result) => {
      if (!active) return;
      setCatalog(result.nodes);
      setWorkflows(result.workflows);
      setReady(true);
    }).catch((error: Error) => { if (active) setProblem(error.message); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!definition || tab !== 'Executions') return;
    let active = true;
    const refresh = () => void api.workflowRuns(definition.id).then(({ runs: next }) => {
      if (active) setRuns(next);
    }).catch((error: Error) => { if (active) setProblem(error.message); });
    refresh();
    const timer = window.setInterval(refresh, 4000);
    return () => { active = false; window.clearInterval(timer); };
  }, [definition?.id, tab]);

  useEffect(() => {
    if (run?.status !== 'running') return;
    let active = true;
    const refresh = () => void api.workflowRun(run.workflowId, run.id).then(({ run: next }) => {
      if (!active) return;
      setRun((current) => current?.id === next.id && current.status === 'running' ? next : current);
      setRuns((items) => items.map((item) => item.id === next.id ? next : item));
    }).catch((error: Error) => { if (active) setProblem(error.message); });
    const timer = window.setInterval(refresh, 900);
    return () => { active = false; window.clearInterval(timer); };
  }, [run?.id, run?.status, run?.workflowId]);

  function open(workflow?: WorkflowSummary) {
    if (dirty && !window.confirm('Discard unsaved workflow changes?')) return false;
    setDefinition(workflow);
    setGraph(workflow?.draft ?? emptyGraph);
    setName(workflow?.name ?? 'Untitled workflow');
    setSelection([]);
    setEdgeSelection([]);
    setSourceId('');
    setPast([]);
    setFuture([]);
    setRun(undefined);
    setBrainPrompt('');
    setBrainSession(undefined);
    setRuns([]);
    setProblem('');
    setValidation(undefined);
    setTab('Editor');
    return true;
  }

  function edit(next: WorkflowGraph) {
    setPast((items) => [...items.slice(-39), graph]);
    setFuture([]);
    setGraph(next);
  }

  function undo() {
    const previous = past.at(-1);
    if (!previous) return;
    setFuture([graph, ...future]);
    setPast(past.slice(0, -1));
    setGraph(previous);
  }

  function redo() {
    const next = future[0];
    if (!next) return;
    setPast([...past, graph]);
    setFuture(future.slice(1));
    setGraph(next);
  }

  function addNode(item: WorkflowNodeSpec, position?: { x: number; y: number }) {
    if (graph.nodes.length >= 24) return;
    const id = crypto.randomUUID();
    edit({
      ...graph,
      nodes: [...graph.nodes, {
        id, type: item.type, version: item.version, config: {},
        position: position ?? { x: 45 + (graph.nodes.length % 3) * 230, y: 80 + Math.floor(graph.nodes.length / 3) * 130 },
      }],
    });
    setSelection([id]);
    setTab('Editor');
  }

  function connect({ source, target }: Pick<Connection, 'source' | 'target'>) {
    const connection = { source, target };
    if (!canConnect(graph, connection)) return;
    edit({ ...graph, edges: [...graph.edges, connection] });
    setSourceId('');
  }

  function arrange() {
    const columns = new Map<number, number>();
    const parents = new Map(graph.edges.map(({ source, target }) => [target, source]));
    const nodes = graph.nodes.map((node) => {
      let depth = 0;
      for (let parent = parents.get(node.id); parent; parent = parents.get(parent)) depth += 1;
      const row = columns.get(depth) ?? 0;
      columns.set(depth, row + 1);
      return { ...node, position: { x: depth * 230 + 30, y: row * 120 + 40 } };
    });
    edit({ ...graph, nodes });
    requestAnimationFrame(() => { void flow.current?.fitView({ padding: 0.18 }); });
  }

  async function save() {
    const { workflow } = await api.saveWorkflow({ id: definition?.id, projectId: activeProject, revision: definition?.revision ?? 0, name, graph });
    updateWorkflow(workflow);
    return workflow;
  }

  function updateWorkflow(workflow: WorkflowSummary) {
    setGraph(workflow.draft);
    setDefinition(workflow);
    setName(workflow.name);
    setWorkflows((items) => [workflow, ...items.filter((item) => item.id !== workflow.id)]);
  }

  async function perform(action: () => Promise<unknown>) {
    setProblem('');
    setBusy(true);
    try { await action(); }
    catch (error) { setProblem((error as Error).message); }
    finally { setBusy(false); }
  }

  async function askBrain() {
    const session = brainSession ?? (await api.createBrainSession({ title: `Workflow · ${name}`, projectId: activeProject })).session;
    setBrainSession(session);
    const description = graph.nodes.map((node, index) => {
      const parent = graph.edges.find((edge) => edge.target === node.id);
      const parentIndex = graph.nodes.findIndex((entry) => entry.id === parent?.source);
      return `${index + 1}. ${node.type} v${node.version}${parentIndex >= 0 ? ` (from ${parentIndex + 1})` : ''}`;
    }).join('\n');
    const result = await api.sendBrainMessage(session.id, {
      projectId: activeProject,
      createTasks: false,
      content: `${brainPrompt.trim()}

Workflow: ${name}
${description}`,
    });
    setBrainSession(result.session);
    setBrainPrompt('');
  }

  async function execute(mode: 'test' | 'published') {
    const workflow = mode === 'test' && (!definition || dirty) ? await save() : definition;
    if (!workflow) return;
    const result = await api.runWorkflow(workflow.id, { mode, revision: workflow.revision, input, runId: crypto.randomUUID() });
    setRun(result.run);
    setRuns((items) => [result.run, ...items.filter((item) => item.id !== result.run.id)]);
  }

  const nodes = useMemo<CanvasNode[]>(() => graph.nodes.flatMap((node) => {
    const item = catalog.find((entry) => entry.type === node.type);
    return item ? [{
      id: node.id, type: 'kepler', position: node.position, selected: selection.includes(node.id),
      ...tileSize, measured: tileSize,
      handles: [
        ...(item.input ? [{ id: null, type: 'target' as const, position: Position.Left, x: -5, y: 27, width: 10, height: 10 }] : []),
        ...(item.type !== 'output' ? [{ id: null, type: 'source' as const, position: Position.Right, x: 179, y: 27, width: 10, height: 10 }] : []),
      ],
      data: { spec: item, config: node.config },
    }] : [];
  }), [graph.nodes, catalog, selection]);
  const edges = useMemo<Edge[]>(() => graph.edges.map((edge) => ({
    ...edge, id: edgeId(edge), selected: edgeSelection.includes(edgeId(edge)), type: 'smoothstep',
  })), [graph.edges, edgeSelection]);
  const version = definition?.versions.at(-1)?.number;

  return (
    <section className="kw-workspace" aria-label="Workflow workspace" aria-busy={busy}>
      <fieldset className="kw-command" disabled={busy || !ready}>
        <div>
          <label htmlFor="kw-project">Project</label>
          <select id="kw-project" value={activeProject} onChange={(event) => {
            if (open()) setProjectId(event.target.value);
          }}>
            <option value="" disabled>Choose a project</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="kw-open">Saved workflows</label>
          <select id="kw-open" value={definition?.id ?? ''} disabled={!activeProject} onChange={(event) => open(workflows.find((item) => item.id === event.target.value))}>
            <option value="">New workflow</option>
            {workflows.filter((item) => item.projectId === activeProject).map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select>
        </div>
        <div className="kw-name">
          <label htmlFor="kw-name">Workflow name</label>
          <input id="kw-name" value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
        </div>
        <span className="kw-version">{dirty ? 'Unsaved changes' : version ? `Published v${version}` : definition ? 'Draft saved' : 'New draft'}</span>
        <button className="cc-btn cc-btn-outline" disabled={!activeProject || !dirty} onClick={() => void perform(save)}>Save draft</button>
        <button className="cc-btn cc-btn-primary" disabled={!activeProject || !graph.nodes.length} onClick={() => void perform(async () => {
          const workflow = dirty || !definition ? await save() : definition;
          updateWorkflow((await api.publishWorkflow(workflow.id, workflow.revision)).workflow);
        })}>Publish</button>
      </fieldset>
      {problem && <div role="alert" className="kw-error">{problem}</div>}
      {!activeProject ? <div className="kw-empty"><FolderOpen size={24} /><h2>Choose a project to build a workflow</h2><p>Create a project from Projects to get started.</p></div> : (
        <>
          <div className="kw-tools">
            <div className="kw-tabs" aria-label="Workflow views">
              {(['Editor', 'Executions', 'Test'] as const).map((item) => <button key={item} type="button" aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}
            </div>
            {tab === 'Editor' && <div className="kw-tools-actions">
              <button className="cc-btn cc-btn-ghost" title="Undo" aria-label="Undo" disabled={!past.length || busy} onClick={undo}><Undo2 size={16} /></button>
              <button className="cc-btn cc-btn-ghost" title="Redo" aria-label="Redo" disabled={!future.length || busy} onClick={redo}><Redo2 size={16} /></button>
              <button className="cc-btn cc-btn-ghost" disabled={!graph.nodes.length || busy} onClick={arrange}>Arrange</button>
              <button className="cc-btn cc-btn-ghost" aria-pressed={grid} onClick={() => setGrid(!grid)}>Grid</button>
              <button className="cc-btn cc-btn-ghost" disabled={busy || !graph.nodes.length} onClick={() => void perform(async () => {
                const { nodeCount } = await api.validateWorkflow({ projectId: activeProject, graph });
                setValidation({ graph, message: `${nodeCount} ${nodeCount === 1 ? 'node ready' : 'nodes ready'} to run` });
              })}>Validate</button>
              <span role="status" className="kw-version">{validation?.graph === graph ? validation.message : ''}</span>
            </div>}
          </div>
          {tab === 'Editor' && <div className="kw-editor">
            <aside className="kw-library" aria-label="Node library">
              <h2>Node library</h2>
              {(['Triggers', 'Engineering', 'Control flow', 'Data'] as const).map((category) => <div key={category} className="kw-category">
                <h3>{category}</h3>
                {catalog.filter((item) => item.category === category).map((item) => (
                  <button className="kw-library-node" key={item.type} disabled={busy || graph.nodes.length >= 24}
                    draggable={!busy} onDragStart={(event) => event.dataTransfer.setData('application/kepler-node', item.type)}
                    onClick={() => addNode(item)}><Plus size={14} />{item.label}</button>
                ))}
              </div>)}
            </aside>
            <div className="kw-canvas" onKeyDown={(event) => {
              if ((!event.ctrlKey && !event.metaKey) || event.altKey || busy) return;
              const key = event.key.toLowerCase();
              if (key === 'z') {
                event.preventDefault();
                if (event.shiftKey) redo(); else undo();
              }
              if (key === 'c' && selection.length) {
                event.preventDefault();
                clipboard.current = {
                  nodes: graph.nodes.filter((node) => selection.includes(node.id)),
                  edges: graph.edges.filter((edge) => selection.includes(edge.source) && selection.includes(edge.target)),
                };
              }
              const copied = clipboard.current;
              if (key === 'v' && copied && graph.nodes.length + copied.nodes.length <= 24) {
                event.preventDefault();
                const ids = new Map(copied.nodes.map((node) => [node.id, crypto.randomUUID()]));
                const additions = copied.nodes.map((node) => ({
                  ...node, id: ids.get(node.id)!, position: { x: node.position.x + 32, y: node.position.y + 32 },
                }));
                edit({
                  nodes: [...graph.nodes, ...additions],
                  edges: [...graph.edges, ...copied.edges.map((edge) => ({ source: ids.get(edge.source)!, target: ids.get(edge.target)! }))],
                });
                setSelection(additions.map((node) => node.id));
              }
            }} onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
              event.preventDefault();
              const item = catalog.find((entry) => entry.type === event.dataTransfer.getData('application/kepler-node'));
              if (item && !busy) addNode(item, flow.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
            }}>
              {!graph.nodes.length && <div className="kw-canvas-empty"><GitFork size={28} /><p>Add a manual trigger to start</p></div>}
              <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} defaultEdgeOptions={edgeDefaults} onInit={(instance) => { flow.current = instance; }}
                fitView minZoom={0.25} maxZoom={2} snapToGrid={grid} snapGrid={[16, 16]} className="dark"
                nodesDraggable={!busy} nodesConnectable={!busy} edgesReconnectable={false}
                isValidConnection={(connection) => canConnect(graph, connection)} onConnect={connect}
                onNodeDragStart={() => { moveStart.current = graph; }}
                onNodeDragStop={() => {
                  if (!moveStart.current) return;
                  const previous = moveStart.current;
                  moveStart.current = null;
                  setPast((items) => [...items.slice(-39), previous]);
                  setFuture([]);
                }}
                deleteKeyCode={busy ? null : ['Backspace', 'Delete']}
                onDelete={({ nodes: removedNodes, edges: removedEdges }) => {
                  const removed = new Set(removedNodes.map((node) => node.id));
                  const links = new Set(removedEdges.map((edge) => edge.id));
                  edit({
                    nodes: graph.nodes.filter((node) => !removed.has(node.id)),
                    edges: graph.edges.filter((edge) => !links.has(edgeId(edge)) && !removed.has(edge.source) && !removed.has(edge.target)),
                  });
                  setSelection((current) => current.filter((id) => !removed.has(id)));
                  setEdgeSelection((current) => current.filter((id) => !links.has(id)));
                }}
                onNodesChange={(changes) => {
                  setSelection((current) => {
                    const next = new Set(current);
                    for (const change of changes) if (change.type === 'select') {
                      if (change.selected) next.add(change.id); else next.delete(change.id);
                    }
                    return next.size === current.length && current.every((id) => next.has(id)) ? current : [...next];
                  });
                  const positions = [...changes].flatMap((change) => change.type === 'position' && change.position ? [[change.id, change.position] as const] : []);
                  if (positions.length) {
                    const byId = new Map(positions);
                    const next = { ...graph, nodes: graph.nodes.map((node) => ({ ...node, position: byId.get(node.id) ?? node.position })) };
                    if (moveStart.current) setGraph(next); else edit(next);
                  }
                }}
                onEdgesChange={(changes) => {
                  setEdgeSelection((current) => {
                    const next = new Set(current);
                    for (const change of changes) if (change.type === 'select') {
                      if (change.selected) next.add(change.id); else next.delete(change.id);
                    }
                    return next.size === current.length && current.every((id) => next.has(id)) ? current : [...next];
                  });
                }}>
                {grid && <Background gap={20} size={1} color="#35465b" />}
                <Controls showInteractive={false} />
                {nodes.length > 0 && <MiniMap pannable zoomable nodeColor="#465875" maskColor="#0a0f19aa" />}
              </ReactFlow>
            </div>
            <aside className="kw-inspector" aria-label="Node properties">
              <h2>Properties</h2>
              {selected && spec ? <>
                <strong>{spec.label}</strong>
                <p>{spec.description}</p>
                <p>Contract v{spec.version} · {spec.input ? 'JSON input' : 'Trigger'}</p>
                {spec.fields.map((field) => {
                  const value = selected.config[field.key] ?? '';
                  const id = `kw-field-${field.key}`;
                  const change = (next: string) => edit({
                    ...graph, nodes: graph.nodes.map((node) => node.id === selected.id ? {
                      ...node, config: { ...node.config, [field.key]: next },
                    } : node),
                  });
                  return <div key={id}>
                    <label htmlFor={id}>{field.label}{field.required ? ' (required)' : ''}</label>
                    {field.options ? <select id={id} disabled={busy} required={field.required} value={value}
                      onChange={(event) => change(event.target.value)}>
                      <option value="">Choose an option</option>
                      {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select> : <input id={id} disabled={busy} maxLength={200} required={field.required} value={value}
                      onChange={(event) => change(event.target.value)} />}
                  </div>;
                })}
                {spec.input && <div>
                  <label htmlFor="kw-input-node">Upstream node</label>
                  {graph.edges.some((edge) => edge.target === selected.id) ?
                    <button className="cc-btn cc-btn-outline" id="kw-input-node" disabled={busy} onClick={() => edit({ ...graph, edges: graph.edges.filter((edge) => edge.target !== selected.id) })}>Disconnect input</button> :
                    <div className="kw-connect">
                      <select id="kw-input-node" value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
                        <option value="">Choose a source</option>
                        {nodes.filter((node) => canConnect(graph, { source: node.id, target: selected.id })).map((node) => <option key={node.id} value={node.id}>{node.data.spec.label} · {node.id.slice(0, 4)}</option>)}
                      </select>
                      <button className="cc-btn cc-btn-outline" disabled={busy || !sourceId} onClick={() => connect({ source: sourceId, target: selected.id })}>Connect</button>
                    </div>}
                </div>}
                <button className="cc-btn cc-btn-ghost" disabled={busy} onClick={() => {
                  edit({ nodes: graph.nodes.filter((node) => !selection.includes(node.id)), edges: graph.edges.filter((edge) => !selection.includes(edge.source) && !selection.includes(edge.target)) });
                  setSelection([]);
                }}>{selection.length > 1 ? 'Remove selected nodes' : 'Remove node'}</button>
              </> : <p>Select a node to inspect its contract and configuration.</p>}
            </aside>
          </div>}
          {tab === 'Test' && <div className="kw-test">
            <h2>Manual execution</h2>
            <label htmlFor="kw-run-input">Trigger input (JSON)</label>
            <textarea id="kw-run-input" maxLength={8000} value={input} onChange={(event) => setInput(event.target.value)} />
            <div className="kw-tools-actions">
              <button className="cc-btn cc-btn-primary" disabled={busy || !graph.nodes.length} onClick={() => void perform(() => execute('test'))}><FlaskConical size={15} />{dirty ? 'Save and test draft' : 'Test draft'}</button>
              <button className="cc-btn cc-btn-outline" disabled={busy || !version} onClick={() => void perform(() => execute('published'))}><Play size={15} />Run published{version ? ` v${version}` : ''}</button>
            </div>
          </div>}
          {tab === 'Executions' && <div className="kw-history">
            <h2>Execution history</h2>
            {!runs.length && <p>No executions for this workflow yet.</p>}
            {runs.map((item) => <button className="cc-btn cc-btn-outline" key={item.id} aria-pressed={run?.id === item.id} onClick={() => setRun(item)}>
              {new Date(item.startedAt).toLocaleString()} · {item.version === null ? 'Draft test' : `v${item.version}`} · {item.status}
            </button>)}
          </div>}
          <div className="kw-operation-panels">
          <section className="kw-collaboration" aria-labelledby="kw-brain-title">
            <header>
              <h2 id="kw-brain-title">Brain collaboration</h2>
              <button className="cc-btn cc-btn-ghost" onClick={() => onBrain(activeProject, brainSession?.id)}>Open Brain</button>
            </header>
            <div className="kw-brain-messages" aria-live="polite">
              {brainSession?.messages.filter((message) => message.role === 'brain').slice(-2).map((message) => (
                <p key={message.id}>{message.content}</p>
              ))}
            </div>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (brainPrompt.trim()) void perform(askBrain);
            }}>
              <label htmlFor="kw-brain-prompt">What should Brain review?</label>
              <div className="kw-prompt">
                <input id="kw-brain-prompt" required disabled={busy} maxLength={1000} value={brainPrompt} onChange={(event) => setBrainPrompt(event.target.value)} />
                <button className="cc-btn cc-btn-outline" disabled={busy || !brainPrompt.trim()} type="submit">Ask Brain</button>
              </div>
            </form>
          </section>
          <div className="kw-console">
            <header><h2>Execution log</h2>{run && <span aria-live="polite">{run.status} · {run.id.slice(0, 8)}</span>}
              {run?.status === 'running' && <button className="cc-btn cc-btn-outline" disabled={busy} onClick={() =>
                void perform(async () => { setRun((await api.cancelWorkflowRun(run.workflowId, run.id)).run); })
              }>Cancel run</button>}
            </header>
            {run ? run.events.map((event) => <details key={event.id}>
              <summary>{new Date(event.at).toLocaleTimeString()} · {event.label} · {event.status}</summary>
              {event.output !== undefined && <pre>{JSON.stringify(event.output, null, 2)}</pre>}
              {event.error && <p>{event.error}</p>}
            </details>) : <p>Test a draft or select an execution to inspect its events.</p>}
          </div>
          </div>
        </>
      )}
    </section>
  );
}
