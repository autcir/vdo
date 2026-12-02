import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CommandCenterStore, WorkspaceWriteConflict } from './store';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'vdo-store-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

it('keeps damaged workspace data for recovery', () => {
  const path = join(directory, 'workspace.json');
  writeFileSync(path, 'unreadable workspace contents');
  expect(() => new CommandCenterStore(path)).toThrow('Workspace state is unreadable');
  expect(readFileSync(path, 'utf8')).toBe('unreadable workspace contents');
});

it('rejects stale writers without overwriting the committed state', () => {
  const path = join(directory, 'workspace.json');
  const first = new CommandCenterStore(path);
  const stale = new CommandCenterStore(path);
  first.getState().organization.name = 'Saved workspace';
  first.save();
  stale.getState().organization.name = 'Stale write';
  expect(() => stale.save()).toThrow(WorkspaceWriteConflict);
  expect(new CommandCenterStore(path).getState().organization.name).toBe('Saved workspace');
});
