/**
 * Text in/out animation state (canonical; ported to TextAnim.kt / TextAnim.swift and checked
 * with test-vectors/text-anim.json). Applied on top of the clip transform.
 */
export type TextAnimType = 'none' | 'fade' | 'slideUp' | 'slideDown' | 'slideLeft' | 'slideRight' | 'zoom' | 'typewriter';

export type TextAnimState = {
  /** Opacity multiplier. */
  opacity: number;
  /** Position offset in canvas units. */
  dx: number;
  dy: number;
  /** Scale multiplier. */
  scale: number;
  /** Fraction of characters visible (typewriter). */
  reveal: number;
};

const SLIDE = 0.1;

function apply(type: TextAnimType, p: number, s: TextAnimState): void {
  const q = 1 - p;
  switch (type) {
    case 'fade':
      s.opacity *= p;
      break;
    case 'slideUp':
      s.dy += q * SLIDE;
      s.opacity *= p;
      break;
    case 'slideDown':
      s.dy -= q * SLIDE;
      s.opacity *= p;
      break;
    case 'slideLeft':
      s.dx += q * SLIDE;
      s.opacity *= p;
      break;
    case 'slideRight':
      s.dx -= q * SLIDE;
      s.opacity *= p;
      break;
    case 'zoom':
      s.scale *= 0.5 + 0.5 * p;
      s.opacity *= p;
      break;
    case 'typewriter':
      s.reveal = Math.min(s.reveal, p);
      break;
    case 'none':
      break;
  }
}

/** `local` = seconds since the clip start; `duration` = clip duration. */
export function textAnimState(
  animIn: { type: TextAnimType; duration: number },
  animOut: { type: TextAnimType; duration: number },
  local: number,
  duration: number,
): TextAnimState {
  const s: TextAnimState = { opacity: 1, dx: 0, dy: 0, scale: 1, reveal: 1 };
  if (animIn.duration > 0 && local < animIn.duration) apply(animIn.type, Math.max(0, local / animIn.duration), s);
  const remaining = duration - local;
  if (animOut.duration > 0 && remaining < animOut.duration) apply(animOut.type, Math.max(0, remaining / animOut.duration), s);
  return s;
}
