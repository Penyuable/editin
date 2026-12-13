import { createDoc, execute } from '../src/history';
import * as timeline from '../src/timeline';
import { project } from './helpers';

test('grade patch paths', () => {
  let doc = createDoc(project());
  const clipId = timeline.insertVideoClips(doc.project, 'trk_v1', ['med_a'], 0)[0]!;
  doc = execute(doc, 'insert', (d) => undefined).doc;

  const r1 = execute(doc, 'grade', (d) => timeline.setGrade(d, clipId, { exposure: 0.5 }));
  console.log('basic patches', JSON.stringify(r1.patches));
  doc = r1.doc;
  const r2 = execute(doc, 'grade', (d) => timeline.setGrade(d, clipId, { hsl: { orange: { h: 0.4, s: 0, l: 0 } } as never }));
  console.log('hsl patches', JSON.stringify(r2.patches));
  doc = r2.doc;
  const r3 = execute(doc, 'grade', (d) => timeline.setGrade(d, clipId, { curves: { ...doc.project.tracks[0]!.clips[0]!.grade.curves, master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }] } }));
  console.log('curve patches', JSON.stringify(r3.patches));
});
