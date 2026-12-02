/**
 * Schema migrations (WARN-06). To change the project structure:
 *   1. bump CURRENT_SCHEMA_VERSION in schema.ts,
 *   2. add MIGRATIONS[<old version>] converting a doc of that version to the next,
 *   3. add a fixture of the old version under test/fixtures and a test that migrates it.
 * Migrations operate on plain JSON and must never throw for valid older documents.
 */
import { CURRENT_SCHEMA_VERSION, ProjectSchema, type Project } from './schema';

export type JsonObject = Record<string, unknown>;
export type Migration = (doc: JsonObject) => JsonObject;

/** MIGRATIONS[n] upgrades a version-n document to version n+1. */
export const MIGRATIONS: Readonly<Record<number, Migration>> = {};

export class ProjectFormatError extends Error {
  constructor(message: string, readonly issues?: unknown) {
    super(message);
    this.name = 'ProjectFormatError';
  }
}

export function migrateRaw(
  raw: unknown,
  migrations: Readonly<Record<number, Migration>> = MIGRATIONS,
  target: number = CURRENT_SCHEMA_VERSION,
): JsonObject {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ProjectFormatError('project must be a JSON object');
  // JSON round-trip instead of structuredClone: projects are plain JSON and Hermes may lack it.
  let doc = JSON.parse(JSON.stringify(raw)) as JsonObject;
  let v = doc.schemaVersion;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ProjectFormatError('missing or invalid schemaVersion');
  if (v > target) throw new ProjectFormatError(`project was created by a newer app (schemaVersion ${v}); please update the app`);
  while (v < target) {
    const m = migrations[v];
    if (!m) throw new ProjectFormatError(`no migration from schemaVersion ${v}`);
    doc = m(doc);
    v += 1;
    doc.schemaVersion = v;
  }
  return doc;
}

/** Migrate any supported version to the current one and validate it. */
export function loadProject(raw: unknown): Project {
  const doc = migrateRaw(raw);
  const parsed = ProjectSchema.safeParse(doc);
  if (!parsed.success) throw new ProjectFormatError('project failed validation', parsed.error.issues);
  return parsed.data;
}
