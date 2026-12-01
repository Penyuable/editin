import { VideoEngine, serializeResolved, toEnginePatches, type ResolvedAssets } from '@klipr/engine-js';
import type { Project } from '@klipr/project-model';
import type { Patch } from 'immer';
import { reportError } from './sentry';
import { saveProject } from './storage/projects';
import { libraryPaths } from './storage/library';
import { createEditorStore } from './store/editor';

/** Resolve asset ids used by the project to local files (never part of the saved project). */
async function resolveAssets(p: Project): Promise<ResolvedAssets> {
  const lutIds = new Set<string>();
  const fontIds = new Set<string>();
  for (const t of p.tracks) {
    for (const c of t.clips) {
      if (c.kind === 'video' && c.grade.lut) lutIds.add(c.grade.lut.assetId);
      if (c.kind === 'text' && c.style.fontAssetId) fontIds.add(c.style.fontAssetId);
    }
  }
  return { luts: await libraryPaths([...lutIds]), fonts: await libraryPaths([...fontIds]) };
}

let resolvedCache = '';

/** The app-wide editor store wired to the native engine and autosave. */
export const useEditor = createEditorStore({
  load: (project) => {
    void (async () => {
      resolvedCache = serializeResolved(await resolveAssets(project));
      await VideoEngine.loadProject(JSON.stringify(project), resolvedCache);
    })().catch((e) => reportError(e, { op: 'engine.load' }));
  },
  patch: (patches: Patch[], project) => {
    void (async () => {
      resolvedCache = serializeResolved(await resolveAssets(project));
      await VideoEngine.applyPatches(JSON.stringify(toEnginePatches(patches)), resolvedCache);
    })().catch(async (e) => {
      // If a patch cannot be applied (should not happen), resync the whole document.
      reportError(e, { op: 'engine.patch' });
      await VideoEngine.loadProject(JSON.stringify(project), resolvedCache).catch(() => undefined);
    });
  },
  save: (project) => {
    saveProject(project).catch((e) => reportError(e, { op: 'autosave' }));
  },
});
