import { useState, type FormEvent } from 'react';
import type { McpRegistryEntry } from '../../../../shared/workspaceTools';
import { api } from '../apiClient';

export function McpCatalog() {
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<McpRegistryEntry[]>();
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');

  async function search(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setEntries(undefined);
    setMessage('');
    try {
      setEntries((await api.searchMcpRegistry(query)).entries);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not reach the MCP Registry.');
    } finally {
      setLoading(false);
    }
  }

  return <section aria-labelledby="vdo-mcp-catalog">
    <h2 id="vdo-mcp-catalog">MCP Registry</h2>
    <form onSubmit={(event) => void search(event)}>
      <label htmlFor="vdo-mcp-query">Find a server</label>
      <div className="vdo-workspace-actions">
        <input id="vdo-mcp-query" className="cc-input" minLength={3} maxLength={120} required value={query}
          onChange={(event) => setQuery(event.target.value)} />
        <button className="cc-btn cc-btn-primary" disabled={loading || Array.from(query.trim()).length < 3}>Search registry</button>
      </div>
    </form>
    <p role="status">{loading ? 'Searching official registry…' : message || (entries?.length === 0 ? 'No active servers matched.' : '')}</p>
    {entries && <ul className="vdo-workspace-items">
      {entries.map((entry) => <li key={entry.name}>
        <div><strong>{entry.name}</strong> <span>{entry.version}</span><p>{entry.description}</p></div>
        <div className="vdo-workspace-actions">
          {entry.source && <a href={entry.source} target="_blank" rel="noreferrer">Source</a>}
          {entry.remote && <button type="button" className="cc-btn" onClick={() => {
            if (!entry.remote) return;
            void navigator.clipboard.writeText(entry.remote).then(
              () => setMessage(`Endpoint copied for ${entry.name}.`),
              () => setMessage('Could not copy the endpoint.'),
            );
          }}>Copy MCP endpoint</button>}
        </div>
      </li>)}
    </ul>}
  </section>;
}
