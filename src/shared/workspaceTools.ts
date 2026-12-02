export interface GitHubWorkspace {
  repository: { nameWithOwner: string; url: string; description: string; hasIssuesEnabled: boolean };
  pulls: { number: number; title: string; state: string; url: string }[];
  issues: { number: number; title: string; state: string; url: string }[];
  runs: { displayTitle: string; status: string; conclusion: string; url: string }[];
}

export interface DockerContainer {
  ID: string;
  Names: string;
  Image: string;
  State: string;
  Status: string;
  Ports: string;
}

export interface McpRegistryEntry {
  name: string;
  version: string;
  description: string;
  source?: string;
  remote?: string;
}

export interface WorkspaceUpdateInfo {
  current: string;
  update?: { version: string; url: string };
}
