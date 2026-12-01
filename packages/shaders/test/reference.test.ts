import { defaultGrade, type Grade } from '@klipr/project-model';
import { band, gradePixel, hsl2rgb, prepareGrade, rgb2hsl, toGamma, toLinear } from '../src/reference/grade';
import { makeLut, parseCube, formatCube, sampleLut, CubeParseError } from '../src/lut';
import { compareImages, decodePng, encodePng } from '../src/png';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const grade = (p: Partial<Grade>) => prepareGrade({ ...defaultGrade(), ...p }, null);
const close = (a: number[], b: number[], eps = 1e-6) => a.forEach((v, i) => expect(Math.abs(v - b[i]!)).toBeLessThan(eps));

describe('grade reference', () => {
  it('neutral grade is identity', () => {
    for (const c of [[0, 0, 0], [1, 1, 1], [0.2, 0.5, 0.9], [0.73, 0.1, 0.33]] as [number, number, number][]) {
      close(gradePixel(c, grade({})), c, 1e-9);
    }
  });
  it('gamma round trip', () => {
    close(toGamma(toLinear([0.1, 0.5, 0.9])), [0.1, 0.5, 0.9], 1e-12);
  });
  it('+1 stop doubles linear light', () => {
    const out = gradePixel([0.4, 0.4, 0.4], grade({ exposure: 1 }));
    expect(Math.pow(out[0], 2.4) / Math.pow(0.4, 2.4)).toBeCloseTo(2, 6);
  });
  it('white balance keeps neutral luminance and warms', () => {
    const out = gradePixel([0.5, 0.5, 0.5], grade({ temperature: 50 }));
    expect(out[0]).toBeGreaterThan(out[2]);
    const lin = toLinear(out);
    expect(lin[0] * 0.2126 + lin[1] * 0.7152 + lin[2] * 0.0722).toBeCloseTo(Math.pow(0.5, 2.4), 6);
  });
  it('saturation -1 is grayscale', () => {
    const out = gradePixel([0.8, 0.2, 0.3], grade({ saturation: -1 }));
    expect(out[0]).toBeCloseTo(out[1], 9);
    expect(out[1]).toBeCloseTo(out[2], 9);
  });
  it('hsl round trip', () => {
    for (const c of [[0.8, 0.2, 0.3], [0.1, 0.9, 0.5], [0.3, 0.3, 0.9]] as [number, number, number][]) close(hsl2rgb(rgb2hsl(c)), c, 1e-9);
  });
  it('hue bands are a partition of unity', () => {
    const B: [number, number, number][] = [[300, 0, 30], [0, 30, 60], [30, 60, 120], [60, 120, 180], [120, 180, 240], [180, 240, 270], [240, 270, 300], [270, 300, 0]];
    for (let h = 0; h < 360; h += 7.3) {
      expect(B.reduce((s, [p, c, n]) => s + band(h, p, c, n), 0)).toBeCloseTo(1, 9);
    }
  });
  it('HSL adjust leaves grays untouched', () => {
    const pg = grade({ hsl: { red: { h: 1, s: 1, l: 1 }, blue: { h: -1, s: -1, l: -1 } } });
    close(gradePixel([0.5, 0.5, 0.5], pg), [0.5, 0.5, 0.5], 1e-9);
  });
  it('LUT with intensity 0 is a no-op and identity LUT is identity', () => {
    const id = makeLut(33, 'id', (r, g, b) => [r, g, b]);
    const pg = prepareGrade({ ...defaultGrade(), lut: { assetId: 'x', intensity: 1 } }, id);
    close(gradePixel([0.21, 0.63, 0.87], pg), [0.21, 0.63, 0.87], 1e-6);
    const inv = makeLut(17, 'inv', (r, g, b) => [1 - r, 1 - g, 1 - b]);
    const zero = prepareGrade({ ...defaultGrade(), lut: { assetId: 'x', intensity: 0 } }, inv);
    close(gradePixel([0.3, 0.6, 0.9], zero), [0.3, 0.6, 0.9], 1e-9);
  });
});

describe('cube parser', () => {
  it.each([17, 33, 65])('parses size %i and round-trips', (n) => {
    const lut = makeLut(n, 'T', (r, g, b) => [r * 0.5, g, Math.min(1, b + 0.1)]);
    const parsed = parseCube(formatCube(lut));
    expect(parsed.size).toBe(n);
    expect(parsed.title).toBe('T');
    expect(parsed.data.length).toBe(n ** 3 * 3);
    close(sampleLut(parsed, 0.4, 0.4, 0.4), [0.2, 0.4, 0.5], 1e-5);
  });
  it('accepts comments, CRLF, domain and unknown keywords', () => {
    const text = '# c\r\nTITLE "x"\r\nLUT_IN_VIDEO_RANGE\r\nLUT_3D_SIZE 2\r\nDOMAIN_MIN 0 0 0\r\nDOMAIN_MAX 2 2 2\r\n' + '0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n';
    const lut = parseCube(text);
    close(sampleLut(lut, 1, 1, 1), [0.5, 0.5, 0.5], 1e-9);
  });
  it('rejects malformed files', () => {
    expect(() => parseCube('LUT_1D_SIZE 1024')).toThrow(CubeParseError);
    expect(() => parseCube('0 0 0')).toThrow(/before LUT_3D_SIZE/);
    expect(() => parseCube('LUT_3D_SIZE 2\n0 0 0')).toThrow(/expected 8/);
    expect(() => parseCube('LUT_3D_SIZE 99')).toThrow(/unsupported/);
    expect(() => parseCube('LUT_3D_SIZE 2\n0 0 x')).toThrow(/invalid number/);
  });
});

describe('png', () => {
  it('round-trips and compares', () => {
    const px = new Uint8Array(4 * 3 * 2).map((_, i) => (i * 37) & 255);
    const d = decodePng(encodePng(3, 2, px));
    expect(d.width).toBe(3);
    expect(Buffer.from(d.rgba).equals(Buffer.from(px))).toBe(true);
    const other = px.slice();
    other[0] = (other[0]! + 5) & 255;
    expect(compareImages(px, other, 3)).toEqual({ maxDelta: 5, badFraction: 1 / 6 });
  });
});

describe('generated shaders', () => {
  it('cover every effect and transition', () => {
    const table = JSON.parse(readFileSync(join(__dirname, '..', 'generated', 'programs.json'), 'utf8'));
    expect(table.programs.filter((p: { name: string }) => p.name.startsWith('fx_'))).toHaveLength(20);
    expect(table.programs.filter((p: { name: string }) => p.name.startsWith('tro_'))).toHaveLength(15);
    expect(table.programs.filter((p: { name: string }) => p.name.startsWith('tri_'))).toHaveLength(15);
  });
});
