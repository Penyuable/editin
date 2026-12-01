/**
 * Command-pattern undo/redo on top of Immer patches (TUGAS 3.2).
 * Each executed command stores forward and inverse patches, so history is cheap in memory
 * even for large projects. Continuous gestures (slider drags, trims) pass a coalesceKey so a
 * whole drag becomes one undo step.
 */
import { applyPatches, enablePatches, produceWithPatches, type Draft, type Patch } from 'immer';
import type { Project } from './schema';

enablePatches();

export const HISTORY_LIMIT = 100; // PRD requires >= 50

export type HistoryEntry = {
  label: string;
  patches: Patch[];
  inverse: Patch[];
  coalesceKey?: string;
};

export type EditorDoc = {
  project: Project;
  past: HistoryEntry[];
  future: HistoryEntry[];
};

export function createDoc(project: Project): EditorDoc {
  return { project, past: [], future: [] };
}

export type Recipe<R> = (draft: Draft<Project>) => R;

/**
 * Run a command. Throws whatever the recipe throws, leaving `doc` untouched.
 * Returns the new doc and the recipe's return value.
 */
export function execute<R>(
  doc: EditorDoc,
  label: string,
  recipe: Recipe<R>,
  opts: { coalesceKey?: string } = {},
): { doc: EditorDoc; result: R; patches: Patch[] } {
  let result!: R;
  const [project, patches, inverse] = produceWithPatches(doc.project, (d) => {
    result = recipe(d);
  });
  if (patches.length === 0) return { doc, result, patches };
  const last = doc.past[doc.past.length - 1];
  let past: HistoryEntry[];
  if (opts.coalesceKey && last && last.coalesceKey === opts.coalesceKey && doc.future.length === 0) {
    past = [...doc.past.slice(0, -1), { label, coalesceKey: opts.coalesceKey, patches: [...last.patches, ...patches], inverse: [...inverse, ...last.inverse] }];
  } else {
    past = [...doc.past, { label, patches, inverse, coalesceKey: opts.coalesceKey }];
    if (past.length > HISTORY_LIMIT) past = past.slice(past.length - HISTORY_LIMIT);
  }
  return { doc: { project, past, future: [] }, result, patches };
}

/** Patches that undo() would apply (for incremental engine updates). */
export function undoPatches(doc: EditorDoc): Patch[] {
  return doc.past[doc.past.length - 1]?.inverse ?? [];
}

/** Patches that redo() would apply. */
export function redoPatches(doc: EditorDoc): Patch[] {
  return doc.future[0]?.patches ?? [];
}

/** Ends a coalescing gesture so the next command with the same key starts a new undo step. */
export function sealLast(doc: EditorDoc): EditorDoc {
  const last = doc.past[doc.past.length - 1];
  if (!last?.coalesceKey) return doc;
  return { ...doc, past: [...doc.past.slice(0, -1), { ...last, coalesceKey: undefined }] };
}

export function canUndo(doc: EditorDoc): boolean {
  return doc.past.length > 0;
}

export function canRedo(doc: EditorDoc): boolean {
  return doc.future.length > 0;
}

export function undo(doc: EditorDoc): EditorDoc {
  const entry = doc.past[doc.past.length - 1];
  if (!entry) return doc;
  return {
    project: applyPatches(doc.project, entry.inverse),
    past: doc.past.slice(0, -1),
    future: [{ ...entry, coalesceKey: undefined }, ...doc.future],
  };
}

export function redo(doc: EditorDoc): EditorDoc {
  const entry = doc.future[0];
  if (!entry) return doc;
  return { project: applyPatches(doc.project, entry.patches), past: [...doc.past, entry], future: doc.future.slice(1) };
}
