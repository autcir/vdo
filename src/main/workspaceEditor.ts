import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { app, BrowserWindow, dialog, type WebContents } from 'electron';
import { ipcHandle } from './guard';
import { localDockerInvocation } from './workspaceTools';
import { redactSecrets } from '../server/security';
import type { WorkspaceCommand, WorkspaceJob, WorkspaceMatch } from '../shared/workspaceEditor';

const maxText = 1024 * 1024;
const excluded = new Set(['.git', 'node_modules', '.vdo']);
const execute = promisify(execFile);

export function registerWorkspaceEditor(isMain: (window: BrowserWindow | null) => boolean): void {
  const roots = new WeakMap<WebContents, string>();
  const jobs = new Map<string, { root: string; view: WorkspaceJob; child: ChildProcess }>();

  function folderRecord() {
    return join(app.getPath('userData'), 'last-workspace.json');
  }

  function rememberFolder(sender: WebContents, root: string) {
    const record = folderRecord();
    const temporary = record + '.' + randomUUID();
    mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temporary, JSON.stringify(root), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, record);
    } finally {
      rmSync(temporary, { force: true });
    }
    roots.set(sender, root);
  }

  function stopJob(job: { view: WorkspaceJob; child: ChildProcess }) {
    if (job.view.status !== 'running') return;
    if (process.platform !== 'win32' && job.child.pid) {
      try { process.kill(-job.child.pid, 'SIGTERM'); } catch { job.child.kill(); }
    } else {
      job.child.kill();
    }
    job.view.status = 'stopping';
  }

  app.once('will-quit', () => jobs.forEach(stopJob));

  function rootFor(sender: WebContents): string {
    const root = roots.get(sender);
    if (!root || !isMain(BrowserWindow.fromWebContents(sender))) throw new Error('Open a workspace folder first.');
    return root;
  }

  function scoped(root: string, value: unknown): string {
    if (typeof value !== 'string' || value.length > 4096 || isAbsolute(value) || /[\0\\]/.test(value)) {
      throw new Error('Invalid workspace path.');
    }
    const parts = value ? value.split('/') : [];
    if (parts.some((part) => !part || part === '.' || part === '..' || excluded.has(part))) {
      throw new Error('Invalid workspace path.');
    }
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Symbolic links are outside the editor scope.');
    }
    const resolved = realpathSync(current);
    const child = relative(root, resolved);
    if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
      throw new Error('The path is outside the workspace.');
    }
    return resolved;
  }

  function readFile(file: string, path: string) {
    if (!lstatSync(file).isFile()) throw new Error('Select a regular text file.');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > maxText) throw new Error('Select a regular text file up to 1 MiB.');
      const data = readFileSync(fd);
      if (data.length > maxText || data.includes(0)) throw new Error('Select a UTF-8 text file up to 1 MiB.');
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      return { path, text, revision: createHash('sha256').update(data).digest('hex') };
    } finally {
      closeSync(fd);
    }
  }

  ipcHandle('workspace-editor:choose-repository', async ({ sender }) => {
    const window = BrowserWindow.fromWebContents(sender);
    if (!window || !isMain(window)) throw new Error('Repository selection is available in the main window.');
    const result = await dialog.showOpenDialog(window, { title: 'Choose a local Git repository', properties: ['openDirectory'] });
    return result.canceled || !result.filePaths[0] ? null : realpathSync(result.filePaths[0]);
  });

  ipcHandle('workspace-editor:open', async ({ sender }, hint: unknown) => {
    const window = BrowserWindow.fromWebContents(sender);
    if (!window || !isMain(window)) throw new Error('The editor is available in the main window.');
    const defaultPath = typeof hint === 'string' && hint.length <= 4096 && isAbsolute(hint) && !hint.includes('\0') ? hint : undefined;
    const result = await dialog.showOpenDialog(window, { title: 'Open VDO workspace', defaultPath, properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const root = realpathSync(resolve(result.filePaths[0]));
    rememberFolder(sender, root);
    return root;
  });

  ipcHandle('workspace-editor:clone', async ({ sender }, input: unknown) => {
    const owner = BrowserWindow.fromWebContents(sender);
    if (!owner || !isMain(owner)) throw new Error('The editor is available in the main window.');
    if (typeof input !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input)) {
      throw new Error('Enter a GitHub repository as owner/repository.');
    }
    const result = await dialog.showOpenDialog(owner, {
      title: 'Choose a destination for the GitHub clone', properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const target = join(realpathSync(result.filePaths[0]), input.split('/')[1]);
    if (existsSync(target)) throw new Error('A file or folder already uses that repository name.');
    await execute('gh', ['repo', 'clone', `github.com/${input}`, target], {
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
      timeout: 120000, maxBuffer: 512 * 1024,
    });
    const root = realpathSync(target);
    rememberFolder(sender, root);
    return root;
  });

  ipcHandle('workspace-editor:list', ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    return readdirSync(scoped(root, input), { withFileTypes: true })
      .filter((entry) => !excluded.has(entry.name) && (entry.isDirectory() || entry.isFile()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((entry) => ({
        path: input ? `${input}/${entry.name}` : entry.name, name: entry.name, directory: entry.isDirectory(),
      }));
  });

  ipcHandle('workspace-editor:read', ({ sender }, input: unknown) =>
    readFile(scoped(rootFor(sender), input), input as string));

  ipcHandle('workspace-editor:save', ({ sender }, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('Invalid editor request.');
    const { path, text, revision } = input as Record<string, unknown>;
    if (typeof text !== 'string' || Buffer.byteLength(text) > maxText || text.includes('\0') || typeof revision !== 'string') {
      throw new Error('The editor accepts UTF-8 text files up to 1 MiB.');
    }
    const target = scoped(rootFor(sender), path);
    if (readFile(target, path as string).revision !== revision) throw new Error('The file changed on disk. Reload it before saving.');
    const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, text, { flag: 'wx', mode: lstatSync(target).mode & 0o777 });
      if (readFile(target, path as string).revision !== revision) throw new Error('The file changed on disk. Reload it before saving.');
      renameSync(temporary, target);
      return readFile(target, path as string);
    } finally {
      rmSync(temporary, { force: true });
    }
  });

  ipcHandle('workspace-editor:current', ({ sender }) => {
    if (!isMain(BrowserWindow.fromWebContents(sender))) return null;
    const active = roots.get(sender);
    if (active) return active;
    try {
      const path: unknown = JSON.parse(readFileSync(folderRecord(), 'utf8'));
      if (typeof path !== 'string' || !isAbsolute(path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) return null;
      roots.set(sender, path);
      return path;
    } catch {
      return null;
    }
  });

  ipcHandle('workspace-editor:create', ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (typeof input !== 'string' || input.length > 4096 || isAbsolute(input)) throw new Error('Enter a filename inside the workspace.');
    const paths = input.split('/');
    const name = paths.pop() ?? '';
    if (!name || name === '.' || name === '..' || excluded.has(name) || /[\\:\0]/.test(name)) {
      throw new Error('Enter a valid filename.');
    }
    const target = join(scoped(root, paths.join('/')), name);
    writeFileSync(target, '', { flag: 'wx', mode: 0o600 });
    return readFile(target, input);
  });

  ipcHandle('workspace-editor:search', async ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (typeof input !== 'string' || !input.trim() || input.length > 240 || /[\r\n\0]/.test(input)) {
      throw new Error('Enter a search term up to 240 characters.');
    }
    let output: string;
    try {
      ({ stdout: output } = await execute('rg', [
        '--no-config', '--json', '--fixed-strings', '--ignore-case', '--max-count', '6',
        '--max-filesize', '1M', '--glob', '!node_modules/**', '--glob', '!.vdo/**', '--', input.trim(), '.',
      ], { cwd: root, timeout: 8000, maxBuffer: 2 * 1024 * 1024 }));
    } catch (error) {
      const failure = error as { code?: string | number };
      if (failure.code === 1) return [];
      if (failure.code === 'ENOENT') throw new Error('Install ripgrep to search across this project.');
      throw new Error('Search exceeded its limits or could not read the project. Try a more specific term.');
    }
    const matches: WorkspaceMatch[] = [];
    for (const line of output.trim().split('\n')) {
      if (!line) continue;
      const result = JSON.parse(line) as { type: string; data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number } };
      if (result.type !== 'match') continue;
      const path = result.data?.path?.text?.replace(/^\.\//, '');
      const text = result.data?.lines?.text;
      const lineNumber = result.data?.line_number;
      if (!path || text === undefined || !lineNumber || path.split('/').some((part) => excluded.has(part))) continue;
      matches.push({ path, line: lineNumber, text: redactSecrets(text.trim()).slice(0, 320) });
      if (matches.length === 100) break;
    }
    return matches;
  });

  ipcHandle('workspace-editor:jobs', ({ sender }) => {
    const root = rootFor(sender);
    return [...jobs.values()].filter((job) => job.root === root).map((job) => ({
      ...job.view, output: redactSecrets(job.view.output),
    }));
  });

  ipcHandle('workspace-editor:stop', ({ sender }, id: unknown) => {
    const root = rootFor(sender);
    const job = typeof id === 'string' ? jobs.get(id) : undefined;
    if (!job || job.root !== root) throw new Error('Task not found in this workspace.');
    stopJob(job);
  });

  ipcHandle('workspace-editor:run', async ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (typeof input !== 'string' || !/^(dev|test|build|compose-(up|stop|status|logs))$/.test(input)) {
      throw new Error('Unsupported workspace command.');
    }
    const command = input as WorkspaceCommand;
    const env = { ...process.env };
    delete env.AUTCIR_ENCRYPTION_KEY;
    delete env.ELECTRON_RUN_AS_NODE;
    let binary: string;
    let args: string[];
    if (command.startsWith('compose-')) {
      const file = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']
        .find((name) => existsSync(join(root, name)));
      if (!file) throw new Error('No Compose file found in the workspace root.');
      const action = command === 'compose-up' ? ['up', '-d'] : command === 'compose-stop' ? ['stop'] :
        command === 'compose-status' ? ['ps', '--all'] : ['logs', '--tail', '150', '--no-color'];
      const docker = await localDockerInvocation(['compose', '--file', scoped(root, file), ...action]);
      delete env.DOCKER_CONTEXT;
      delete env.DOCKER_HOST;
      binary = 'docker';
      args = docker.args;
    } else {
      const manifest = JSON.parse(readFile(scoped(root, 'package.json'), 'package.json').text) as { scripts?: Record<string, unknown> };
      if (typeof manifest.scripts?.[command] !== 'string') throw new Error(`The workspace has no ${command} script.`);
      binary = existsSync(join(root, 'bun.lock')) ? 'bun' : existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
      args = ['run', command];
    }
    if (rootFor(sender) !== root) throw new Error('The active workspace changed.');
    const active = [...jobs.values()].filter(({ view }) => view.status === 'running' || view.status === 'stopping');
    if (active.some((job) => job.root === root && job.view.command === command)) throw new Error('This task is already running.');
    if (active.length >= 8) throw new Error('Stop a running task before starting another.');
    for (const [id, job] of jobs) {
      if (jobs.size < 20) break;
      if (job.view.status === 'finished' || job.view.status === 'failed') jobs.delete(id);
    }
    const id = randomUUID();
    const child = spawn(binary, args, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const view: WorkspaceJob = { id, command, status: 'running', output: '' };
    jobs.set(id, { root, view, child });
    const append = (data: Buffer) => { view.output = (view.output + data.toString('utf8')).slice(-48_000); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (error) => {
      append(Buffer.from(error.message));
      view.status = 'failed';
    });
    child.once('close', (code) => {
      view.exitCode = code;
      view.status = code === 0 || view.status === 'stopping' ? 'finished' : 'failed';
    });
  });

  ipcHandle('workspace-editor:diff', async ({ sender }) => {
    const root = rootFor(sender);
    const git = async (args: string[]) => (await execute('git', ['--no-pager', '-C', root, ...args], {
      timeout: 5000, maxBuffer: 512 * 1024,
    })).stdout;
    const [status, patch] = await Promise.all([
      git(['status', '--short', '--untracked-files=normal']),
      git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--', '.']),
    ]);
    return { status, patch };
  });
}
