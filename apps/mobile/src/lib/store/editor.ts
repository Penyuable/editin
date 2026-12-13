import {
  canRedo,
  canUndo,
  createDoc,
  execute,
  redo,
  redoPatches,
  sealLast,
  undo,
  undoPatches,
  TimelineError,
  type EditorDoc,
  type Project,
  type Recipe,
} from '@klipr/project-model';
import type { Patch } from 'immer';
import { create } from 'zustand';

/** Side effects the store triggers (native engine + persistence); injectable for tests. */
export type EditorEffects = {
  load: (project: Project) => void;
  patch: (patches: Patch[], project: Project) => void;
  save: (project: Project) => void;
  /** Apply pending visual edits to the paused preview immediately (optional, engine only). */
  flush?: () => void;
};

export type EditorState = {
  doc: EditorDoc | null;
  selectedClipId: string | null;
  playhead: number;
  playing: boolean;
  lastError: string | null;
  open: (project: Project) => void;
  close: () => void;
  /** Run a timeline command; returns its result or undefined when it was rejected. */
  run: <R>(label: string, recipe: Recipe<R>, opts?: { coalesceKey?: string }) => R | undefined;
  /** End a continuous gesture (slider/trim) so the next edit is a new undo step. */
  endGesture: () => void;
  undo: () => void;
  redo: () => void;
  select: (clipId: string | null) => void;
  setPlayhead: (t: number) => void;
  setPlaying: (p: boolean) => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
};

export function createEditorStore(effects: EditorEffects) {
  return create<EditorState>((set, get) => ({
    doc: null,
    selectedClipId: null,
    playhead: 0,
    playing: false,
    lastError: null,

    open: (project) => {
      set({ doc: createDoc(project), selectedClipId: null, playhead: 0, playing: false, lastError: null });
      effects.load(project);
    },

    close: () => set({ doc: null, selectedClipId: null }),

    run: (label, recipe, opts) => {
      const doc = get().doc;
      if (!doc) return undefined;
      try {
        const r = execute(doc, label, recipe, opts);
        if (r.patches.length > 0) {
          set({ doc: r.doc, lastError: null });
          effects.patch(r.patches, r.doc.project);
          effects.save(r.doc.project);
        }
        return r.result;
      } catch (e) {
        if (e instanceof TimelineError) {
          set({ lastError: e.message });
          return undefined;
        }
        throw e;
      }
    },

    endGesture: () => {
      const doc = get().doc;
      if (doc) set({ doc: sealLast(doc) });
      // A slider/gesture just finished: show its result without waiting for the engine debounce.
      effects.flush?.();
    },

    undo: () => {
      const doc = get().doc;
      if (!doc || !canUndo(doc)) return;
      const patches = undoPatches(doc);
      const next = undo(doc);
      set({ doc: next });
      effects.patch(patches, next.project);
      effects.save(next.project);
    },

    redo: () => {
      const doc = get().doc;
      if (!doc || !canRedo(doc)) return;
      const patches = redoPatches(doc);
      const next = redo(doc);
      set({ doc: next });
      effects.patch(patches, next.project);
      effects.save(next.project);
    },

    select: (clipId) => set({ selectedClipId: clipId }),
    setPlayhead: (t) => set({ playhead: Math.max(0, t) }),
    setPlaying: (p) => set({ playing: p }),
    canUndo: () => !!get().doc && canUndo(get().doc!),
    canRedo: () => !!get().doc && canRedo(get().doc!),
  }));
}
