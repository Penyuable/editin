/** Sortable, collision-resistant ids: <prefix>_<10 time chars><16 random chars> (Crockford base32). */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

type RandomSource = (bytes: Uint8Array) => void;

let randomSource: RandomSource = (bytes) => {
  const c = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => void } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
};

/** Lets the app plug in expo-crypto on runtimes without Web Crypto. */
export function setRandomSource(fn: RandomSource): void {
  randomSource = fn;
}

export type IdPrefix = 'prj' | 'trk' | 'clp' | 'med' | 'fx' | 'lut' | 'pst';

export function newId(prefix: IdPrefix, now: number = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = new Uint8Array(16);
  randomSource(bytes);
  let rand = '';
  for (const b of bytes) rand += ALPHABET[b % 32];
  return `${prefix}_${time}${rand}`;
}
