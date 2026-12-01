import { newId, type Grade } from '@klipr/project-model';
import { VideoEngine } from '@klipr/engine-js';
import { Directory, Paths } from 'expo-file-system';
import { db } from './db';

/** Local LUT / preset / font library (F-09, F-10). Synced to the backend by sync.ts. */
export type LibraryItem = {
  id: string;
  type: 'lut' | 'preset';
  name: string;
  path: string | null;
  data: string | null;
  meta: string;
  remote_id: string | null;
  synced: number;
  created_at: number;
};

const lutDir = () => {
  const d = new Directory(Paths.document, 'luts');
  if (!d.exists) d.create({ intermediates: true });
  return d;
};

export async function listLibrary(type: LibraryItem['type']): Promise<LibraryItem[]> {
  return (await db()).getAllAsync<LibraryItem>('SELECT * FROM library WHERE type = ? ORDER BY created_at DESC', type);
}

/** Validate + copy a .cube file natively, then index it. Throws E_LUT_INVALID for bad files. */
export async function importLut(sourceUri: string, name: string): Promise<LibraryItem> {
  const id = newId('lut');
  const dest = `${lutDir().uri.replace(/\/$/, '')}/${id}.cube`;
  const info = await VideoEngine.importLut(sourceUri, dest);
  const item: LibraryItem = {
    id, type: 'lut', name: name || info.title || 'LUT', path: info.path, data: null,
    meta: JSON.stringify({ size: info.size, title: info.title }), remote_id: null, synced: 0, created_at: Date.now(),
  };
  await (await db()).runAsync(
    'INSERT INTO library (id, type, name, path, data, meta, remote_id, synced, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    item.id, item.type, item.name, item.path, item.data, item.meta, item.remote_id, item.synced, item.created_at,
  );
  return item;
}

/** Save a full grade as a look preset. */
export async function savePreset(name: string, grade: Grade): Promise<LibraryItem> {
  const item: LibraryItem = {
    id: newId('pst'), type: 'preset', name, path: null, data: JSON.stringify(grade), meta: '{}', remote_id: null, synced: 0, created_at: Date.now(),
  };
  await (await db()).runAsync(
    'INSERT INTO library (id, type, name, path, data, meta, remote_id, synced, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    item.id, item.type, item.name, item.path, item.data, item.meta, item.remote_id, item.synced, item.created_at,
  );
  return item;
}

export async function deleteLibraryItem(id: string): Promise<void> {
  await (await db()).runAsync('DELETE FROM library WHERE id = ?', id);
}

/** Asset id -> local file URI for the ids that exist locally. */
export async function libraryPaths(ids: string[]): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const rows = await (await db()).getAllAsync<{ id: string; path: string | null }>(
    `SELECT id, path FROM library WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  return Object.fromEntries(rows.filter((r) => r.path).map((r) => [r.id, r.path!]));
}
