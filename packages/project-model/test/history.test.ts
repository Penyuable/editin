import { createDoc, execute, redo, undo, sealLast, canUndo, HISTORY_LIMIT } from '../src/history';
import * as tl from '../src/timeline';
import { project } from './helpers';

describe('undo/redo', () => {
  it('supports at least 50 undo steps and full redo', () => {
    let doc = createDoc(project());
    const snapshots = [doc.project];
    for (let i = 0; i < 60; i++) {
      doc = execute(doc, 'rename', (d) => tl.renameProject(d, `name ${i}`)).doc;
      snapshots.push(doc.project);
    }
    expect(HISTORY_LIMIT).toBeGreaterThanOrEqual(50);
    for (let i = 59; i >= 0; i--) {
      doc = undo(doc);
      expect(doc.project).toEqual(snapshots[i]);
    }
    expect(canUndo(doc)).toBe(false);
    for (let i = 1; i <= 60; i++) {
      doc = redo(doc);
      expect(doc.project).toEqual(snapshots[i]);
    }
  });

  it('drops the oldest entries past the limit', () => {
    let doc = createDoc(project());
    for (let i = 0; i < HISTORY_LIMIT + 20; i++) doc = execute(doc, 'r', (d) => tl.renameProject(d, String(i))).doc;
    expect(doc.past).toHaveLength(HISTORY_LIMIT);
  });

  it('records nothing when a command throws', () => {
    const doc = createDoc(project());
    expect(() => execute(doc, 'bad', (d) => tl.splitClip(d, 'clp_missing', 1))).toThrow(tl.TimelineError);
    expect(doc.past).toHaveLength(0);
  });

  it('clears redo after a new command', () => {
    let doc = createDoc(project());
    doc = execute(doc, 'a', (d) => tl.renameProject(d, 'a')).doc;
    doc = undo(doc);
    doc = execute(doc, 'b', (d) => tl.renameProject(d, 'b')).doc;
    expect(doc.future).toHaveLength(0);
  });

  it('coalesces a continuous gesture into one step', () => {
    let doc = createDoc(project());
    const ids = execute(doc, 'insert', (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    doc = ids.doc;
    const clip = ids.result[0]!;
    for (const v of [0.1, 0.2, 0.3, 0.4]) doc = execute(doc, 'exposure', (d) => tl.setGrade(d, clip, { exposure: v }), { coalesceKey: 'grade' }).doc;
    doc = sealLast(doc);
    doc = execute(doc, 'exposure', (d) => tl.setGrade(d, clip, { exposure: 1 }), { coalesceKey: 'grade' }).doc;
    expect(doc.past).toHaveLength(3); // insert, drag 1, drag 2
    doc = undo(doc);
    doc = undo(doc);
    const c = tl.findClip(doc.project, clip).clip;
    expect(c.kind === 'video' && c.grade.exposure).toBe(0);
  });

  it('ignores no-op commands', () => {
    const doc = createDoc(project());
    expect(execute(doc, 'noop', () => undefined).doc).toBe(doc);
  });
});
