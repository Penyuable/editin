import { Directory, File, Paths } from 'expo-file-system';
import { reportError } from '../sentry';

/** Exports older than this are leftovers (saved to the gallery, or never saved). */
const STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Removes old export outputs (`export_*.mp4`) and partial files (`.export_*.part.mp4`) from the
 * cache directory. A running export is never older than a day, so it is never touched.
 */
export function cleanStaleExports(now = Date.now()): void {
  try {
    for (const entry of new Directory(Paths.cache).list()) {
      if (!(entry instanceof File)) continue;
      const name = entry.name;
      if (!/^\.?export_.*\.mp4$/.test(name)) continue;
      const modified = entry.lastModified ?? 0;
      if (modified > 0 && now - modified > STALE_MS) entry.delete();
    }
  } catch (e) {
    reportError(e, { op: 'export.cleanStale' });
  }
}
