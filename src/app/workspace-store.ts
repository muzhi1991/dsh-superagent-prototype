/** Isolated SQLite table and 3-method repository (`get`, `byState`, `save`) for `Workspaces`, sharing Store's connection and `atomic()`. */
import type { DatabaseSync } from 'node:sqlite'
import type { WorkspaceRecord, WorkspaceState } from './workspace-model.ts'

export interface WorkspaceStore {
  get(ticketId: string): WorkspaceRecord | undefined
  byState(...states: WorkspaceState[]): WorkspaceRecord[]
  save(record: WorkspaceRecord): void
}

/** Ensures the private `workspace_lifecycle` table and state index exist on the shared SQLite connection. */
export function initWorkspaceTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_lifecycle (
      ticket_id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      state TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workspace_lifecycle_state ON workspace_lifecycle(state);
  `)
}

/** Builds the narrow 3-method repository written solely by `Workspaces`. */
export function workspaceRepository(db: DatabaseSync): WorkspaceStore {
  return {
    get: (ticketId: string): WorkspaceRecord | undefined => {
      const row = db.prepare('SELECT value FROM workspace_lifecycle WHERE ticket_id=?').get(ticketId)
      return row ? JSON.parse(String(row.value)) as WorkspaceRecord : undefined
    },
    byState: (...states: WorkspaceState[]): WorkspaceRecord[] => {
      if (!states.length) return []
      const placeholders = states.map(() => '?').join(',')
      return db.prepare(`SELECT value FROM workspace_lifecycle WHERE state IN (${placeholders}) ORDER BY updated_at ASC`)
        .all(...states)
        .map(row => JSON.parse(String(row.value)) as WorkspaceRecord)
    },
    save: (record: WorkspaceRecord): void => {
      db.prepare('INSERT INTO workspace_lifecycle VALUES (?,?,?,?,?) ON CONFLICT(ticket_id) DO UPDATE SET value=excluded.value, state=excluded.state, generation=excluded.generation, updated_at=excluded.updated_at')
        .run(record.ticketId, JSON.stringify(record), record.state, record.generation, record.updatedAt)
    },
  }
}
