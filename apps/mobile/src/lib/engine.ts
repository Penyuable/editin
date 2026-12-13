import { VideoEngine, serializeResolved, toEnginePatches } from '@klipr/engine-js';
import type { Project } from '@klipr/project-model';
import type { Patch } from 'immer';
import { reportError } from './sentry';
import { scheduleSave } from './storage/projects';
import { libraryPaths } from './storage/library';
import { createEditorStore } from './store/editor';

/** Asset ids used by the project (LUTs and fonts), sorted so the set can be used as a key. */
function assetIds(p: Project): { luts: string[]; fonts: string[] } {
  const lutIds = new Set<string>();
  const fontIds = new Set<string>();
  for (const t of p.tracks) {
    for (const c of t.clips) {
      if (c.kind === 'video' && c.grade.lut) lutIds.add(c.grade.lut.assetId);
      if (c.kind === 'text' && c.style.fontAssetId) fontIds.add(c.style.fontAssetId);
    }
  }
  return { luts: [...lutIds].sort(), fonts: [...fontIds].sort() };
}

// Resolved asset paths (never part of the saved project). The database is only asked again when
// the set of LUT/font ids changes, not on every edit.
let resolvedKey = '';
let resolvedCache = '';

async function resolved(p: Project): Promise<string> {
  const { luts, fonts } = assetIds(p);
  const key = `${luts.join(',')}|${fonts.join(',')}`;
  if (key !== resolvedKey) {
    resolvedCache = serializeResolved({ luts: await libraryPaths(luts), fonts: await libraryPaths(fonts) });
    resolvedKey = key;
  }
  return resolvedCache;
}

// Engine calls run strictly in order: a patch must never reach the engine before the project it
// applies to (or before an earlier patch), whatever the timing of the asset lookups.
let queue: Promise<void> = Promise.resolve();

function enqueue(op: string, fn: () => Promise<void>, recover?: () => Promise<void>): void {
  queue = queue.then(fn).catch(async (e: unknown) => {
    reportError(e, { op });
    if (recover) await recover().catch((e2: unknown) => reportError(e2, { op: `${op}.recover` }));
  });
}

/** The app-wide editor store wired to the native engine and autosave. */
export const useEditor = createEditorStore({
  load: (project) => {
    resolvedKey = ''; // library files may have changed since the last project was open
    enqueue('engine.load', async () => {
      await VideoEngine.loadProject(JSON.stringify(project), await resolved(project));
    });
  },
  patch: (patches: Patch[], project) => {
    enqueue(
      'engine.patch',
      async () => {
        await VideoEngine.applyPatches(JSON.stringify(toEnginePatches(patches)), await resolved(project));
      },
      // If a patch cannot be applied (should not happen), resync the whole document.
      async () => {
        await VideoEngine.loadProject(JSON.stringify(project), resolvedCache);
      },
    );
  },
  save: (project) => {
    scheduleSave(project, (e) => reportError(e, { op: 'autosave' }));
  },
  flush: () => flushPreview(),
});

/**
 * Ask the engine to apply pending visual edits to the paused preview now (instead of waiting for
 * its rebuild debounce). Queued after the patches it depends on, never before them.
 */
export function flushPreview(): void {
  enqueue('engine.flush', async () => {
    VideoEngine.flushPreview?.();
  });
}
