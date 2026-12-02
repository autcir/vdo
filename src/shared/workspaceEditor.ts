export interface WorkspaceEntry {
  path: string;
  name: string;
  directory: boolean;
}

export interface WorkspaceText {
  path: string;
  text: string;
  revision: string;
}

export type WorkspaceCommand = 'dev' | 'test' | 'build' | 'compose-up' | 'compose-stop' | 'compose-status' | 'compose-logs';

export interface WorkspaceJob {
  id: string;
  command: WorkspaceCommand;
  output: string;
  status: 'running' | 'stopping' | 'finished' | 'failed';
  exitCode?: number | null;
}

export interface WorkspaceMatch {
  path: string;
  line: number;
  text: string;
}

export interface WorkspaceEditorBridge {
  cloneGitHub(slug: string): Promise<string | null>;
  currentFolder(): Promise<string | null>;
  jobs(): Promise<WorkspaceJob[]>;
  run(command: WorkspaceCommand): Promise<void>;
  stop(id: string): Promise<void>;
  chooseRepository(): Promise<string | null>;
  openFolder(hint?: string): Promise<string | null>;
  create(path: string): Promise<WorkspaceText>;
  search(query: string): Promise<WorkspaceMatch[]>;
  list(path: string): Promise<WorkspaceEntry[]>;
  read(path: string): Promise<WorkspaceText>;
  save(file: WorkspaceText): Promise<WorkspaceText>;
  diff(): Promise<{ status: string; patch: string }>;
}
