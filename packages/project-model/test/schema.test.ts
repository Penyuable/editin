import { loadProject, migrateRaw, ProjectFormatError, type Migration } from '../src/migrations';
import { ProjectSchema } from '../src/schema';
import { newProject } from '../src/factories';
import { newId } from '../src/ids';
import prdExample from './fixtures/v1-prd-example.json';

describe('schema v1', () => {
  it('accepts a new project', () => {
    expect(ProjectSchema.safeParse(newProject('x')).success).toBe(true);
  });
  it('accepts the PRD section 7 example (completed with required fields)', () => {
    const p = loadProject(prdExample);
    expect(p.tracks[0]!.clips[0]!.id).toBe('clp_1');
  });
  it('rejects overlapping clips, unknown media and too many tracks', () => {
    const base = structuredClone(prdExample) as typeof prdExample;
    const overlap = structuredClone(base);
    overlap.tracks[0]!.clips.push({ ...structuredClone(base.tracks[0]!.clips[0]!), id: 'clp_2', start: 1 });
    expect(ProjectSchema.safeParse(overlap).success).toBe(false);

    const unknownMedia = structuredClone(base);
    unknownMedia.tracks[0]!.clips[0]!.mediaId = 'med_nope';
    expect(ProjectSchema.safeParse(unknownMedia).success).toBe(false);

    const tooMany = newProject('x');
    tooMany.tracks.push({ id: 'trk_v4', type: 'video', muted: false, hidden: false, clips: [] });
    expect(ProjectSchema.safeParse(tooMany).success).toBe(false);
  });
  it('rejects non-increasing keyframes and bad speed', () => {
    const bad = structuredClone(prdExample);
    bad.tracks[0]!.clips[0]!.transform.scale = { keyframes: [{ t: 2, v: 1 }, { t: 1, v: 2 }] } as never;
    expect(ProjectSchema.safeParse(bad).success).toBe(false);
    const slow = structuredClone(prdExample);
    slow.tracks[0]!.clips[0]!.speed = 0.1;
    expect(ProjectSchema.safeParse(slow).success).toBe(false);
  });
});

describe('migrations', () => {
  it('rejects documents from a newer app instead of corrupting them', () => {
    expect(() => migrateRaw({ ...prdExample, schemaVersion: 99 })).toThrow(/newer app/);
  });
  it('rejects garbage', () => {
    expect(() => migrateRaw(null)).toThrow(ProjectFormatError);
    expect(() => migrateRaw({})).toThrow(/schemaVersion/);
  });
  it('runs a migration chain in order', () => {
    const chain: Record<number, Migration> = {
      1: (d) => ({ ...d, a: 1 }),
      2: (d) => ({ ...d, b: (d.a as number) + 1 }),
    };
    const out = migrateRaw({ schemaVersion: 1 }, chain, 3);
    expect(out).toEqual({ schemaVersion: 3, a: 1, b: 2 });
  });
  it('fails loudly on a gap in the chain', () => {
    expect(() => migrateRaw({ schemaVersion: 1 }, {}, 2)).toThrow(/no migration/);
  });
  it('does not mutate the input', () => {
    const input = structuredClone(prdExample);
    loadProject(input);
    expect(input).toEqual(prdExample);
  });
});

describe('ids', () => {
  it('are prefixed, unique and time-sortable', () => {
    const a = newId('prj', 1000);
    const b = newId('prj', 2000);
    expect(a).toMatch(/^prj_[0-9A-Z]{26}$/);
    expect(a < b).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => newId('clp'))).size).toBe(1000);
  });
});
