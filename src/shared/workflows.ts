export type WorkflowValue = null | boolean | number | string | WorkflowValue[] | { [key: string]: WorkflowValue };

export interface WorkflowNodeSpec {
  type: string;
  version: 1;
  label: string;
  description: string;
  category: 'Triggers' | 'Engineering' | 'Control flow' | 'Data';
  input: 'json' | null;
  output: 'json';
  fields: { key: string; label: string; required: boolean; options?: { value: string; label: string }[] }[];
  permission: 'read';
}

export interface WorkflowGraph {
  nodes: {
    id: string;
    type: string;
    version: 1;
    position: { x: number; y: number };
    config: Record<string, string>;
  }[];
  edges: { source: string; target: string }[];
}

export interface WorkflowDefinition {
  id: string;
  projectId: string;
  name: string;
  revision: number;
  draft: WorkflowGraph;
  versions: { number: number; publishedAt: string; graph: WorkflowGraph }[];
}

export type WorkflowSummary = Omit<WorkflowDefinition, 'versions'> & {
  versions: Omit<WorkflowDefinition['versions'][number], 'graph'>[];
};

export interface WorkflowRun {
  id: string;
  workflowId: string;
  revision: number;
  version: number | null;
  actorId: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  requestDigest: string;
  startedAt: string;
  finishedAt?: string;
  events: {
    id: string;
    at: string;
    nodeId: string;
    label: string;
    status: 'running' | 'succeeded' | 'failed' | 'skipped';
    output?: WorkflowValue;
    error?: string;
  }[];
}
