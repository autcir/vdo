import { useEffect, useRef, useState } from 'react';
import { Code, File, Folder } from 'lucide-react';
import { basicSetup, EditorView } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { json } from '@codemirror/lang-json';
import type { WorkspaceCommand, WorkspaceEntry, WorkspaceJob, WorkspaceText } from '../../../../shared/workspaceEditor';

function CodeSurface({ file, onEdit }: { file: WorkspaceText; onEdit: (text: string) => void }) {
  const parent = useRef<HTMLDivElement>(null);
  const initial = useRef(file);
  const change = useRef(onEdit);
  useEffect(() => { change.current = onEdit; }, [onEdit]);

  useEffect(() => {
    if (!parent.current) return;
    const { path, text } = initial.current;
    const ext = path.split('.').at(-1)?.toLowerCase();
    const language = ext === 'json' ? json() : ext === 'css' ? css() : ext === 'html' ? html() :
      ext && ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)
        ? javascript({ jsx: ['tsx', 'jsx'].includes(ext), typescript: ['ts', 'tsx'].includes(ext) })
        : [];
    const crlf = text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n');
    const view = new EditorView({
      parent: parent.current, doc: text,
      extensions: [
        basicSetup, language,
        EditorView.contentAttributes.of({ 'aria-label': `Edit ${path}` }),
        EditorView.theme({
          '&': { background: 'var(--cc-surface)', color: 'var(--cc-text)', minHeight: '25rem' },
          '.cm-gutters': { background: 'var(--cc-bg)', color: 'var(--cc-text-3)', borderColor: 'var(--cc-border)' },
          '.cm-activeLine,.cm-activeLineGutter': { background: 'var(--cc-surface-hover)' },
          '.cm-content': { caretColor: 'var(--cc-text)', fontFamily: 'var(--cc-font-mono)' },
          '.cm-scroller': { maxHeight: '65vh', overflow: 'auto' },
          '&.cm-focused': { outline: '1px solid var(--cc-accent)' },
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          const value = update.state.doc.toString();
          change.current(crlf ? value.replaceAll('\n', '\r\n') : value);
        }),
      ],
    });
    return () => view.destroy();
  }, []);
  return <div ref={parent} />;
}

type Draft = WorkspaceText & { edited: string };

export function WorkspaceEditorView({ onDirty, directoryHint }: { onDirty: (dirty: boolean) => void; directoryHint?: string }) {
  const bridge = window.yoji?.workspaceEditor;
  const [root, setRoot] = useState('');
  const [directory, setDirectory] = useState('');
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [filter, setFilter] = useState('');
  const [cloneSlug, setCloneSlug] = useState('');
  const [showClone, setShowClone] = useState(false);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [active, setActive] = useState('');
  const [generation, setGeneration] = useState(0);
  const [diff, setDiff] = useState<{ status: string; patch: string }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [jobs, setJobs] = useState<WorkspaceJob[]>([]);
  const [selectedJob, setSelectedJob] = useState('');
  const currentJob = jobs.find((job) => job.id === selectedJob) ?? jobs.at(-1);
  const draft = drafts.find((file) => file.path === active);
  const dirty = drafts.some((file) => file.text !== file.edited);

  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  useEffect(() => {
    if (!dirty) return;
    const confirmExit = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', confirmExit);
    return () => window.removeEventListener('beforeunload', confirmExit);
  }, [dirty]);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge.currentFolder().then(async (path) => {
      if (!path) return;
      const files = await bridge.list('');
      if (!active) return;
      setRoot(path);
      setEntries(files);
    }).catch((error: unknown) => { if (active) setMessage(String(error)); });
    return () => { active = false; };
  }, [bridge]);

  useEffect(() => {
    if (!bridge || !root) return;
    let active = true;
    const poll = () => {
      void bridge.jobs().then((items) => { if (active) setJobs(items); }).catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 1200);
    return () => { active = false; clearInterval(timer); };
  }, [bridge, root]);

  async function startCommand(command: WorkspaceCommand) {
    if (!bridge) return;
    await bridge.run(command);
    setJobs(await bridge.jobs());
    setSelectedJob('');
  }

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await task();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function showFolder(path: string) {
    if (!bridge) return;
    setEntries(await bridge.list(path));
    setDirectory(path);
    setFilter('');
  }

  async function switchFolder(open: () => Promise<string | null>) {
    if (dirty && !window.confirm('Discard unsaved editor changes?')) return;
    const path = await open();
    if (!path) return;
    setRoot(path);
    setDrafts([]);
    setActive('');
    setDiff(undefined);
    setJobs([]);
    setSelectedJob('');
    setShowClone(false);
    await showFolder('');
  }

  async function openFolder() {
    if (bridge) await switchFolder(() => bridge.openFolder(directoryHint));
  }

  async function openEntry(entry: WorkspaceEntry) {
    if (!bridge) return;
    if (entry.directory) {
      await showFolder(entry.path);
      return;
    }
    if (!drafts.some((file) => file.path === entry.path)) {
      const file = await bridge.read(entry.path);
      setDrafts((existing) => [...existing, { ...file, edited: file.text }]);
    }
    setActive(entry.path);
  }

  async function save() {
    if (!bridge || !draft || draft.text === draft.edited) return;
    const saved = await bridge.save({ path: draft.path, revision: draft.revision, text: draft.edited });
    setDrafts((existing) => existing.map((file) => file.path === saved.path ? { ...file, ...saved } : file));
    setDiff(undefined);
    setMessage(`Saved ${saved.path}`);
  }

  async function reload() {
    if (!bridge || !draft || (draft.text !== draft.edited && !window.confirm('Reload and discard unsaved changes to this file?'))) return;
    const file = await bridge.read(draft.path);
    setDrafts((existing) => existing.map((item) => item.path === file.path ? { ...file, edited: file.text } : item));
    setGeneration((value) => value + 1);
  }

  return (
    <div className="vdo-editor-workspace" onKeyDown={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void run(save);
      }
    }}>
      <header className="vdo-workspace-actions">
        <h1>Editor</h1>
        <button type="button" className="cc-btn cc-btn-primary" disabled={!bridge || busy} onClick={() => void run(openFolder)}>{directoryHint && root !== directoryHint ? 'Open mission folder' : 'Open folder'}</button>
        {bridge && <button type="button" className="cc-btn" aria-expanded={showClone} disabled={busy}
          onClick={() => setShowClone((value) => !value)}>Clone GitHub repo</button>}
        {root && <button type="button" className="cc-btn" disabled={busy} onClick={() => void run(async () => {
          if (bridge) setDiff(await bridge.diff());
        })}>Git diff</button>}
      </header>
      {showClone && bridge && <form className="vdo-workspace-actions" onSubmit={(event) => {
        event.preventDefault();
        void run(() => switchFolder(() => bridge.cloneGitHub(cloneSlug.trim())));
      }}>
        <label>Repository<input className="cc-input" value={cloneSlug} placeholder="owner/repository" required
          onChange={(event) => setCloneSlug(event.target.value)} /></label>
        <button type="submit" className="cc-btn" disabled={busy}>Choose destination and clone</button>
      </form>}
      {!bridge && <p>Open VDO desktop to edit local files.</p>}
      <p role="status">{message}</p>
      {root && <div className="vdo-editor-layout">
        <aside aria-label="File explorer">
          <strong title={root}>{root}</strong>
          {directory && <button type="button" className="cc-btn" disabled={busy}
            onClick={() => void run(() => showFolder(directory.split('/').slice(0, -1).join('/')))}>Parent folder</button>}
          <label>
            Filter this folder
            <input className="cc-input" value={filter} onChange={(event) => setFilter(event.target.value)} />
          </label>
          <ul>
            {entries.filter((entry) => entry.name.toLowerCase().includes(filter.toLowerCase())).map((entry) => (
              <li key={entry.path}>
                <button type="button" className="ag-ghost-btn" disabled={busy} title={entry.path}
                  onClick={() => void run(() => openEntry(entry))}>
                  {entry.directory ? <Folder size={14} /> : <File size={14} />}
                  <span>{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section aria-label="Open files">
          {drafts.length > 0 && <div className="vdo-workspace-actions" role="group" aria-label="Open files">
            {drafts.map((file) => <button key={file.path} type="button" className="cc-btn" title={file.path}
              aria-pressed={file.path === active} disabled={busy} onClick={() => setActive(file.path)}>
              {file.path.split('/').at(-1)}{file.edited !== file.text ? ' *' : ''}
            </button>)}
          </div>}
          {draft && <>
            <div className="vdo-workspace-actions vdo-editor-file-toolbar">
              <code>{draft.path}</code>
              <button type="button" className="cc-btn" disabled={busy} onClick={() => void run(reload)}>Reload</button>
              <button type="button" className="cc-btn cc-btn-primary" disabled={busy || draft.text === draft.edited}
                onClick={() => void run(save)}>Save</button>
            </div>
            <CodeSurface key={`${draft.path}:${generation}`} file={{ ...draft, text: draft.edited }} onEdit={(edited) =>
              setDrafts((existing) => existing.map((file) => file.path === draft.path ? { ...file, edited } : file))} />
          </>}
          {!draft && <p><Code size={16} /> Select a file to edit.</p>}
          <details className="vdo-editor-diff">
            <summary>Project tasks and Docker Compose</summary>
            <div className="vdo-workspace-actions" role="group" aria-label="Project commands">
              {([
                ['dev', 'Run dev'], ['test', 'Run tests'], ['build', 'Build'],
                ['compose-up', 'Compose up'], ['compose-stop', 'Compose stop'],
                ['compose-status', 'Compose status'], ['compose-logs', 'Compose logs'],
              ] as const).map(([command, label]) => (
                <button key={command} type="button" className="cc-btn" disabled={busy}
                  onClick={() => void run(() => startCommand(command))}>{label}</button>
              ))}
            </div>
            {jobs.length > 0 && <>
              <div className="vdo-workspace-actions" role="group" aria-label="Task output">
                {jobs.map((job) => <button key={job.id} type="button" className="cc-btn"
                  aria-pressed={currentJob?.id === job.id} onClick={() => setSelectedJob(job.id)}>
                  {job.command} · {job.status}
                </button>)}
              </div>
              {currentJob && <>
                <p>{currentJob.status}{currentJob.exitCode != null ? ` · exit ${currentJob.exitCode}` : ''}</p>
                {currentJob.status === 'running' && <button type="button" className="cc-btn" onClick={() => void run(async () => {
                  if (!bridge) return;
                  await bridge.stop(currentJob.id);
                  setJobs(await bridge.jobs());
                })}>Stop task</button>}
                <pre aria-label="Task output">{currentJob.output || 'No output yet.'}</pre>
              </>}
            </>}
          </details>
          {diff && <details open className="vdo-editor-diff">
            <summary>Git status and tracked diff</summary>
            <pre>{[diff.status, diff.patch].filter(Boolean).join('\n') || 'No changes.'}</pre>
          </details>}
        </section>
      </div>}
    </div>
  );
}
