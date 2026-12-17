/** 分 → 元字符串（固定 2 位小数，如 1250 → "12.50"）。 */
export function formatYuan(fen: number): string {
  return (fen / 100).toFixed(2);
}
