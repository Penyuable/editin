import { loadProject, type Project } from '@klipr/project-model';
import { create } from 'zustand';
import { api, isSignedIn } from './auth';
import { db, kvGet, kvSet } from './storage/db';
import { readProject, removeProjectFiles, saveProject } from './storage/projects';
import { reportError } from './sentry';

/**
 * Offline-first project sync (TUGAS 6.2).
 * - Every local save marks the project dirty (storage/projects.ts).
 * - push: PUT /v1/projects/{id} with If-Match = last known server version; 409 stores the
 *   server copy as a conflict for the user to resolve (keep mine / keep theirs / keep both).
 * - pull: GET /v1/projects?updated_since= ; newer server copies replace clean local copies.
 * - Failures back off exponentially per project (1 s .. 10 min, with jitter).
 */
export type Conflict = { projectId: string; server: Project | null; serverVersion: number; deleted: boolean };

type SyncState = { running: boolean; conflicts: Conflict[]; lastSyncAt: number | null; setConflicts: (c: Conflict[]) => void };
export const useSync = create<SyncState>((set) => ({ running: false, conflicts: [], lastSyncAt: null, setConflicts: (conflicts) => set({ conflicts }) }));

export type SyncDeps = {
  now: () => number;
  random: () => number;
};
const defaultDeps: SyncDeps = { now: Date.now, random: Math.random };

export function backoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(600_000, 1000 * 2 ** Math.min(attempts, 20));
  return Math.round(base * (0.75 + random() * 0.5));
}

type Row = { project_id: string; server_version: number; dirty: number; attempts: number; next_attempt_at: number; conflict: string | null };

export async function syncOnce(deps: SyncDeps = defaultDeps): Promise<void> {
  if (!(await isSignedIn())) return;
  if (useSync.getState().running) return;
  useSync.setState({ running: true });
  try {
    await push(deps);
    await pull();
    useSync.setState({ lastSyncAt: deps.now() });
  } finally {
    await refreshConflicts();
    useSync.setState({ running: false });
  }
}

async function push(deps: SyncDeps): Promise<void> {
  const d = await db();
  const rows = await d.getAllAsync<Row & { deleted: number | null }>(
    `SELECT s.*, p.deleted FROM sync_state s LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.dirty = 1 AND s.conflict IS NULL AND s.next_attempt_at <= ?`,
    deps.now(),
  );
  for (const row of rows) {
    try {
      if (row.deleted) {
        const r = await api.DELETE('/v1/projects/{id}', { params: { path: { id: row.project_id } } });
        if (r.response.ok || r.response.status === 404) {
          await d.runAsync('DELETE FROM sync_state WHERE project_id = ?', row.project_id);
          await d.runAsync('DELETE FROM projects WHERE id = ?', row.project_id);
          removeProjectFiles(row.project_id);
          continue;
        }
        throw new Error(`delete failed ${r.response.status}`);
      }
      const project = await readProject(row.project_id);
      const r = await api.PUT('/v1/projects/{id}', {
        params: { path: { id: project.id }, header: { 'If-Match': String(row.server_version) } },
        body: { name: project.name, data: project as unknown as { schemaVersion: number; id: string } },
      });
      if (r.data) {
        // Only clear dirty if nothing changed locally while the request was in flight.
        const still = await readProject(project.id);
        const unchanged = JSON.stringify(still) === JSON.stringify(project);
        await d.runAsync('UPDATE sync_state SET server_version = ?, dirty = ?, attempts = 0, next_attempt_at = 0 WHERE project_id = ?', r.data.version, unchanged ? 0 : 1, project.id);
      } else if (r.response.status === 409) {
        const body = r.error as unknown as { error: { code: string }; server: { version: number; data: unknown; deletedAt?: string | null } };
        const conflict: Conflict = {
          projectId: project.id,
          server: body.server.deletedAt ? null : safeLoad(body.server.data),
          serverVersion: body.server.version,
          deleted: !!body.server.deletedAt,
        };
        await d.runAsync('UPDATE sync_state SET conflict = ? WHERE project_id = ?', JSON.stringify(conflict), project.id);
      } else {
        throw new Error(`push failed ${r.response.status}`);
      }
    } catch (e) {
      await d.runAsync('UPDATE sync_state SET attempts = attempts + 1, next_attempt_at = ? WHERE project_id = ?', deps.now() + backoffMs(row.attempts + 1, deps.random), row.project_id);
      if (!(e instanceof TypeError)) reportError(e, { op: 'sync.push' }); // TypeError = offline
    }
  }
}

function safeLoad(raw: unknown): Project | null {
  try {
    return loadProject(raw);
  } catch {
    return null;
  }
}

async function pull(): Promise<void> {
  const d = await db();
  let since = (await kvGet('sync.updated_since')) ?? '1970-01-01T00:00:00Z';
  for (;;) {
    const r = await api.GET('/v1/projects', { params: { query: { updated_since: since, limit: 200 } } });
    if (!r.data) return;
    for (const s of r.data.items) {
      const local = await d.getFirstAsync<Row>('SELECT * FROM sync_state WHERE project_id = ?', s.id);
      if (local && (local.dirty || local.conflict)) continue; // local edits win until pushed / resolved
      if (local && local.server_version >= s.version) continue;
      if (s.deletedAt) {
        await d.runAsync('DELETE FROM projects WHERE id = ?', s.id);
        await d.runAsync('DELETE FROM sync_state WHERE project_id = ?', s.id);
        removeProjectFiles(s.id);
        continue;
      }
      const full = await api.GET('/v1/projects/{id}', { params: { path: { id: s.id } } });
      const project = full.data ? safeLoad(full.data.data) : null;
      if (!project) continue; // newer schema than this app understands: leave it on the server
      await saveProject(project);
      await d.runAsync('UPDATE sync_state SET server_version = ?, dirty = 0 WHERE project_id = ?', s.version, s.id);
    }
    if (r.data.items.length > 0) {
      since = r.data.items[r.data.items.length - 1]!.updatedAt;
      await kvSet('sync.updated_since', since);
    }
    if (!r.data.hasMore) return;
  }
}

async function refreshConflicts(): Promise<void> {
  const rows = await (await db()).getAllAsync<{ conflict: string }>('SELECT conflict FROM sync_state WHERE conflict IS NOT NULL');
  useSync.getState().setConflicts(rows.map((r) => JSON.parse(r.conflict) as Conflict));
}

/** Resolve a 409 (shown to the user as a choice, TUGAS 6.2). */
export async function resolveConflict(c: Conflict, choice: 'mine' | 'server' | 'both'): Promise<void> {
  const d = await db();
  try {
    if (choice === 'mine') {
      // Overwrite (or restore) on the server: base our next PUT on the server's current version.
      await d.runAsync('UPDATE sync_state SET server_version = ?, dirty = 1, conflict = NULL, attempts = 0, next_attempt_at = 0 WHERE project_id = ?', c.serverVersion, c.projectId);
    } else if (choice === 'server') {
      if (c.deleted || !c.server) {
        await d.runAsync('DELETE FROM projects WHERE id = ?', c.projectId);
        await d.runAsync('DELETE FROM sync_state WHERE project_id = ?', c.projectId);
        removeProjectFiles(c.projectId);
      } else {
        await saveProject(c.server);
        await d.runAsync('UPDATE sync_state SET server_version = ?, dirty = 0, conflict = NULL WHERE project_id = ?', c.serverVersion, c.projectId);
      }
    } else {
      const mine = await readProject(c.projectId);
      const { newId } = await import('@klipr/project-model');
      const copy: Project = { ...mine, id: newId('prj'), name: `${mine.name} (2)` };
      await saveProject(copy);
      if (c.server && !c.deleted) {
        await saveProject(c.server);
        await d.runAsync('UPDATE sync_state SET server_version = ?, dirty = 0, conflict = NULL WHERE project_id = ?', c.serverVersion, c.projectId);
      } else {
        await d.runAsync('DELETE FROM projects WHERE id = ?', c.projectId);
        await d.runAsync('DELETE FROM sync_state WHERE project_id = ?', c.projectId);
        removeProjectFiles(c.projectId);
      }
    }
  } finally {
    await refreshConflicts();
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Periodic background sync while the app is in the foreground. */
export function startSyncLoop(intervalMs = 15_000): () => void {
  const tick = () => void syncOnce().catch((e) => reportError(e, { op: 'sync' }));
  tick();
  timer = setInterval(tick, intervalMs);
  return () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
}
