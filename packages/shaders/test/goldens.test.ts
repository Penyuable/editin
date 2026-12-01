/**
 * Golden frames for grading. With UPDATE_GOLDENS=1 (npm run gen:goldens) the files in
 * goldens/ are (re)written from the CPU reference; otherwise the committed files must match
 * the reference exactly, so the native GPU tests always compare against the current spec.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GRADE_CASES, GOLDEN_TOLERANCE, SOURCE_SIZE, sourcePattern, tealOrangeLut } from '../src/goldens';
import { decodePng, encodePng } from '../src/png';
import { formatCube, parseCube } from '../src/lut';
import { gradeImage, prepareGrade } from '../src/reference/grade';

const dir = join(__dirname, '..', 'goldens');
const update = process.env.UPDATE_GOLDENS === '1';

function expected(): Record<string, Buffer | string> {
  const src = sourcePattern();
  const { width, height } = SOURCE_SIZE;
  const lut = tealOrangeLut();
  const files: Record<string, Buffer | string> = {
    'source.png': encodePng(width, height, src),
    'test_lut_17.cube': formatCube(lut),
  };
  // Grade against the LUT as parsed from the .cube text, exactly what the native tests load.
  const parsedLut = parseCube(files['test_lut_17.cube'] as string);
  for (const c of GRADE_CASES) files[`${c.name}.png`] = encodePng(width, height, gradeImage(src, prepareGrade(c.grade, c.usesLut ? parsedLut : null)));
  files['cases.json'] = JSON.stringify(
    { tolerance: GOLDEN_TOLERANCE, size: SOURCE_SIZE, source: 'source.png', lut: 'test_lut_17.cube', cases: GRADE_CASES.map((c) => ({ name: c.name, grade: c.grade, lut: !!c.usesLut })) },
    null,
    1,
  ) + '\n';
  return files;
}

describe('golden frames', () => {
  const files = expected();
  if (update) {
    it('writes goldens', () => {
      mkdirSync(dir, { recursive: true });
      for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    });
    return;
  }
  it.each(Object.keys(files))('%s is up to date (run npm run gen:goldens)', (name) => {
    const path = join(dir, name);
    expect(existsSync(path)).toBe(true);
    if (name.endsWith('.png')) {
      const got = decodePng(readFileSync(path));
      const want = decodePng(files[name] as Buffer);
      expect(Buffer.from(got.rgba).equals(Buffer.from(want.rgba))).toBe(true);
    } else {
      expect(readFileSync(path, 'utf8')).toBe(files[name]);
    }
  });
});
