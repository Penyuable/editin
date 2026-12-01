import { loadProject, projectDuration, type Project } from '@klipr/project-model';
import { VideoEngine } from '@klipr/engine-js';
import { Directory, File, Paths } from 'expo-file-system';
import { db } from './db';

/**
 * Project persistence (TUGAS 3.5).
 * - The JSON document is written with VideoEngine.writeFileAtomic: temp file + fsync + rename
 *   (WARN-07), so a crash mid-write leaves the previous complete version.
 * - Every change is saved (no debounce). Writes are serialized per project; while one is in
 *   flight only the newest pending snapshot is kept, so at most the in-flight edit is at risk.
 * - Loading always migrates + validates (WARN-06); a corrupt file falls back to the .bak copy.
 */
const dir = () => new Directory(Paths.document, 'projects');
const fileFor = (id: string) => new File(dir(), `${id}.json`);
const backupFor = (id: string) => new File(dir(), `${id}.bak.json`);

type Pending = { project: Project; resolve: () => void; reject: (e: unknown) => void }[];
const inflight = new Map<string, Promise<void>>();
const pending = new Map<string, Pending>();

function ensureDir(): void {
  const d = dir();
  if (!d.exists) d.create({ intermediates: true });
}

async function writeNow(project: Project): Promise<void> {
  ensureDir();
  const json = JSON.stringify(project);
  const f = fileFor(project.id);
  // Keep the previous good version as a backup before replacing it (both writes are atomic).
  if (f.exists) await VideoEngine.writeFileAtomic(backupFor(project.id).uri, await f.text());
  await VideoEngine.writeFileAtomic(f.uri, json);
  const d = await db();
  await d.withTransactionAsync(async () => {
    await d.runAsync(
      `INSERT INTO projects (id, name, updated_at, duration) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at, duration = excluded.duration, deleted = 0`,
      project.id, project.name, Date.now(), projectDuration(project),
    );
    await d.runAsync(
      `INSERT INTO sync_state (project_id, dirty) VALUES (?, 1)
       ON CONFLICT(project_id) DO UPDATE SET dirty = 1, attempts = 0, next_attempt_at = 0`,
      project.id,
    );
  });
}

/** Save a project snapshot. Resolves when this (or a newer) snapshot is on disk. */
export function saveProject(project: Project): Promise<void> {
  return new Promise((resolve, reject) => {
    const q = pending.get(project.id) ?? [];
    q.push({ project, resolve, reject });
    pending.set(project.id, q);
    if (!inflight.has(project.id)) void drain(project.id);
  });
}

async function drain(id: string): Promise<void> {
  while (pending.get(id)?.length) {
    const batch = pending.get(id)!;
    pending.set(id, []);
    const latest = batch[batch.length - 1]!.project;
    const p = writeNow(latest);
    inflight.set(id, p);
    try {
      await p;
      batch.forEach((b) => b.resolve());
    } catch (e) {
      batch.forEach((b) => b.reject(e));
    } finally {
      inflight.delete(id);
    }
  }
}

/** Wait for all queued writes (call when the app goes to background). */
export async function flushSaves(): Promise<void> {
  await Promise.all([...inflight.values()]);
}

export async function readProject(id: string): Promise<Project> {
  try {
    return loadProject(await fileFor(id).json());
  } catch (e) {
    const bak = backupFor(id);
    if (bak.exists) return loadProject(await bak.json());
    throw e;
  }
}

export type ProjectRow = { id: string; name: string; updated_at: number; duration: number; thumbnail: string | null };

export async function listProjects(): Promise<ProjectRow[]> {
  return (await db()).getAllAsync<ProjectRow>('SELECT id, name, updated_at, duration, thumbnail FROM projects WHERE deleted = 0 ORDER BY updated_at DESC');
}

/** Local soft delete; the sync worker propagates it and then removes the files. */
export async function deleteProject(id: string): Promise<void> {
  const d = await db();
  await d.runAsync('UPDATE projects SET deleted = 1, updated_at = ? WHERE id = ?', Date.now(), id);
  await d.runAsync('INSERT INTO sync_state (project_id, dirty) VALUES (?, 1) ON CONFLICT(project_id) DO UPDATE SET dirty = 1, attempts = 0, next_attempt_at = 0', id);
}

export function removeProjectFiles(id: string): void {
  for (const f of [fileFor(id), backupFor(id)]) if (f.exists) f.delete();
}

export async function setThumbnail(id: string, uri: string): Promise<void> {
  await (await db()).runAsync('UPDATE projects SET thumbnail = ? WHERE id = ?', uri, id);
}
