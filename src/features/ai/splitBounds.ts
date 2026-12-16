export function clampSplitWidth(value: number, min: number, max: number): number {
  const safeMax = Math.max(min, max);
  return Math.round(Math.min(safeMax, Math.max(min, value)));
}
