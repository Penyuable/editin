import type { Patch } from 'immer';
import type { EnginePatch } from './types';

/**
 * Convert Immer patches to the engine's patch format. Values are plain JSON already
 * (projects are JSON documents). Immer only produces add/replace/remove for plain objects/arrays.
 */
export function toEnginePatches(patches: readonly Patch[]): EnginePatch[] {
  return patches.map((p) => {
    if (p.op !== 'add' && p.op !== 'replace' && p.op !== 'remove') throw new Error(`unsupported patch op ${String(p.op)}`);
    return p.op === 'remove' ? { op: p.op, path: [...p.path] } : { op: p.op, path: [...p.path], value: p.value };
  });
}
