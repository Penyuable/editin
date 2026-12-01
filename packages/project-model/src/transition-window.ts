export type TransitionWindow = {
  /** Timeline time of the cut (A.end == B.start). */
  cut: number;
  /** Seconds of the window before the cut (taken from B's head handle). */
  before: number;
  /** Seconds of the window after the cut (taken from A's tail handle). */
  after: number;
};

/**
 * Where a transition actually runs (canonical; ported to TransitionWindow.kt/.swift and checked
 * with test-vectors/transitions.json). The window is centered on the cut when both clips have
 * enough extra source ("handles"); otherwise it shifts toward the side that has footage, and is
 * shortened when neither has enough. `before + after < requested` means "shortened".
 */
export function transitionWindowFor(requested: number, cut: number, tailHandle: number, headHandle: number): TransitionWindow {
  const before = Math.min(headHandle, Math.max(requested / 2, requested - tailHandle));
  const after = Math.min(tailHandle, requested - before);
  return { cut, before: Math.max(0, before), after: Math.max(0, after) };
}
