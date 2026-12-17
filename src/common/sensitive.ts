/**
 * 敏感字段展示/留痕工具（RBAC V1 2026-09-19）：
 * 身份证号在任何日志/审计/低权响应中一律掩码（保前 2 后 2 供核对）。
 */
export function maskIdCard(no: string | null | undefined): string {
  const s = (no ?? '').trim();
  if (!s) return '';
  if (s.length <= 4) return '****';
  return `${s.slice(0, 2)}${'*'.repeat(Math.max(0, s.length - 4))}${s.slice(-2)}`;
}

/** 手机号脱敏：11 位保留前 3 后 4，中间四位打码；空值返回空串，非 11 位原样返回。 */
export function maskPhone(phone?: string | null): string {
  if (!phone) return '';
  return phone.length === 11
    ? `${phone.slice(0, 3)}****${phone.slice(7)}`
    : phone;
}
