/**
 * 员工角色统一判定工具：
 * - 配送员（fulltime-rider / parttime-rider）：白天抢单池 & 一级配送（仓库→楼下）
 * - 楼长系（building-manager / intern-building-manager）：白天二级配送（楼下→寝室）
 * - 正式楼长（building-manager）：独享夜宵店经营权、跨楼调配代班、楼长底薪与唯一绑定
 */
export const STAFF_ROLES = [
  'building-manager',
  'intern-building-manager',
  'fulltime-rider',
  'parttime-rider',
] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];

export function isRiderRole(role?: string | null): boolean {
  return role === 'fulltime-rider' || role === 'parttime-rider';
}

export function isAnyManagerRole(role?: string | null): boolean {
  return role === 'building-manager' || role === 'intern-building-manager';
}

export function isFormalManagerRole(role?: string | null): boolean {
  return role === 'building-manager';
}
