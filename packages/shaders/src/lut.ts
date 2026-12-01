/**
 * Adobe/Resolve .cube 3D LUT parser (reference; native ports: CubeLut.kt / CubeLut.swift).
 * Data order: red changes fastest, then green, then blue.
 */
export type CubeLut = {
  title: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  /** size³ RGB triplets, red fastest. */
  data: Float32Array;
};

export class CubeParseError extends Error {
  constructor(message: string, readonly line?: number) {
    super(line ? `line ${line}: ${message}` : message);
    this.name = 'CubeParseError';
  }
}

/** PRD F-09 sizes; other sizes in 2..65 are accepted too since many tools export e.g. 32. */
export const STANDARD_SIZES = [17, 33, 65] as const;
export const MAX_SIZE = 65;

export function parseCube(text: string): CubeLut {
  let title = '';
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  let data: Float32Array | null = null;
  let n = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (raw === '' || raw.startsWith('#')) continue;
    const lineNo = i + 1;
    const head = raw.split(/\s+/)[0]!;
    if (/^[A-Z_0-9]+$/.test(head) && !/^[-+.\d]/.test(head)) {
      const rest = raw.slice(head.length).trim();
      switch (head) {
        case 'TITLE':
          title = rest.replace(/^"|"$/g, '');
          break;
        case 'LUT_3D_SIZE': {
          size = Number(rest);
          if (!Number.isInteger(size) || size < 2 || size > MAX_SIZE) throw new CubeParseError(`unsupported LUT_3D_SIZE ${rest}`, lineNo);
          data = new Float32Array(size * size * size * 3);
          break;
        }
        case 'LUT_1D_SIZE':
          throw new CubeParseError('1D LUTs are not supported', lineNo);
        case 'DOMAIN_MIN':
          domainMin = triple(rest, lineNo);
          break;
        case 'DOMAIN_MAX':
          domainMax = triple(rest, lineNo);
          break;
        case 'LUT_3D_INPUT_RANGE': {
          const [a, b] = rest.split(/\s+/).map(Number);
          if (!Number.isFinite(a) || !Number.isFinite(b)) throw new CubeParseError('bad LUT_3D_INPUT_RANGE', lineNo);
          domainMin = [a!, a!, a!];
          domainMax = [b!, b!, b!];
          break;
        }
        default:
          // Unknown keywords are ignored for compatibility (e.g. LUT_IN_VIDEO_RANGE).
          break;
      }
      continue;
    }
    if (!data) throw new CubeParseError('data before LUT_3D_SIZE', lineNo);
    if (n >= size * size * size) throw new CubeParseError('too many data lines', lineNo);
    const [r, g, b] = triple(raw, lineNo);
    data[n * 3] = r;
    data[n * 3 + 1] = g;
    data[n * 3 + 2] = b;
    n++;
  }
  if (!data) throw new CubeParseError('missing LUT_3D_SIZE');
  if (n !== size * size * size) throw new CubeParseError(`expected ${size ** 3} entries, got ${n}`);
  for (let c = 0; c < 3; c++) if (!(domainMax[c]! > domainMin[c]!)) throw new CubeParseError('DOMAIN_MAX must be greater than DOMAIN_MIN');
  return { title, size, domainMin, domainMax, data };
}

function triple(s: string, line: number): [number, number, number] {
  const parts = s.split(/\s+/);
  if (parts.length !== 3) throw new CubeParseError('expected 3 numbers', line);
  const v = parts.map(Number);
  if (!v.every(Number.isFinite)) throw new CubeParseError('invalid number', line);
  return [v[0]!, v[1]!, v[2]!];
}

/** Serialize (used to build test fixtures and synthetic LUTs). */
export function formatCube(lut: CubeLut): string {
  const out = [`TITLE "${lut.title}"`, `LUT_3D_SIZE ${lut.size}`, `DOMAIN_MIN ${lut.domainMin.join(' ')}`, `DOMAIN_MAX ${lut.domainMax.join(' ')}`];
  for (let i = 0; i < lut.data.length; i += 3) out.push(`${fmt(lut.data[i]!)} ${fmt(lut.data[i + 1]!)} ${fmt(lut.data[i + 2]!)}`);
  return out.join('\n') + '\n';
}

function fmt(v: number): string {
  return v.toFixed(6);
}

/** Build a LUT from a color function (synthetic looks and tests). */
export function makeLut(size: number, title: string, fn: (r: number, g: number, b: number) => [number, number, number]): CubeLut {
  const data = new Float32Array(size ** 3 * 3);
  let i = 0;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const o = fn(r / (size - 1), g / (size - 1), b / (size - 1));
        data[i++] = o[0];
        data[i++] = o[1];
        data[i++] = o[2];
      }
  return { title, size, domainMin: [0, 0, 0], domainMax: [1, 1, 1], data };
}

/** Trilinear lookup exactly as the GPU samples a linear-filtered 3D texture. */
export function sampleLut(lut: CubeLut, r: number, g: number, b: number): [number, number, number] {
  const n = lut.size;
  const norm = (v: number, c: number) => Math.min(1, Math.max(0, (v - lut.domainMin[c]!) / (lut.domainMax[c]! - lut.domainMin[c]!)));
  const x = norm(r, 0) * (n - 1);
  const y = norm(g, 1) * (n - 1);
  const z = norm(b, 2) * (n - 1);
  const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
  const x1 = Math.min(x0 + 1, n - 1), y1 = Math.min(y0 + 1, n - 1), z1 = Math.min(z0 + 1, n - 1);
  const fx = x - x0, fy = y - y0, fz = z - z0;
  const at = (xi: number, yi: number, zi: number, c: number) => lut.data[((zi * n + yi) * n + xi) * 3 + c]!;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c00 = at(x0, y0, z0, c) * (1 - fx) + at(x1, y0, z0, c) * fx;
    const c10 = at(x0, y1, z0, c) * (1 - fx) + at(x1, y1, z0, c) * fx;
    const c01 = at(x0, y0, z1, c) * (1 - fx) + at(x1, y0, z1, c) * fx;
    const c11 = at(x0, y1, z1, c) * (1 - fx) + at(x1, y1, z1, c) * fx;
    const c0 = c00 * (1 - fy) + c10 * fy;
    const c1 = c01 * (1 - fy) + c11 * fy;
    out[c] = c0 * (1 - fz) + c1 * fz;
  }
  return out;
}
