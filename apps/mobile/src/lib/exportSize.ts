/** Output size for the canvas aspect with the given short side (even dimensions for encoders). */
export function exportSize(canvas: { width: number; height: number }, shortSide: number): { width: number; height: number } {
  const s = shortSide / Math.min(canvas.width, canvas.height);
  const even = (v: number) => Math.max(2, Math.round((v * s) / 2) * 2);
  return { width: even(canvas.width), height: even(canvas.height) };
}
