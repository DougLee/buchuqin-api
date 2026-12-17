import type { Prisma } from '@prisma/client';

/**
 * 订单状态机（PRD §11.1 12 态 + IKRSIY arrived「已到店」，现 13 态）
 * （IK93GQ；2026-08-20 履约 v1 简化 IKA0UM/UQ/UP）。
 *
 * 迁移表（--动作(操作角色)-->）：
 *   pending-payment  --pay(用户/支付回调)-->                paid
 *   paid             --outbound(admin 仓库出库，一步)-->      waiting-first-mile（已出库，待配送）
 *   picking          --outbound(历史单兼容出库)-->           waiting-first-mile
 *   waiting-first-mile --accept/grab(骑手抢单，写 riderId，状态不变)--> waiting-first-mile
 *   waiting-first-mile --arrive(骑手到店确认：扫小票码 POST
 *                      /fulfillment/scan-arrive 或手动按钮，IKRSIY)--> arrived（已到店）
 *   arrived          --depart(骑手出发，IKRSIY)-->            first-mile（配送中）
 *   waiting-first-mile --depart(骑手点「开始配送」，到店不强制，IKRSIY)--> first-mile（配送中）
 *   first-mile       --arrive(骑手到楼下+楼长提醒)-->        waiting-handover（楼下待交接）
 *   waiting-handover --handover(骑手拍照交接凭证，状态不变)--> waiting-handover（已交接）
 *   waiting-handover --receive(楼长接货)-->                 last-mile（待送到寝室）
 *   last-mile        --delivered(楼长「已送到寝室」弹窗：凭证/备注二选一)--> delivered（已送达）
 *   （IKA580：start-delivery「开始送往寝室」环节已移除）
 *   delivered        --confirm-receipt(用户确认收货)-->     completed（已完成）
 *
 * v1 简化（2026-08-20 PM 决策）：
 *   - 「扫码取货/配送单」概念移除（IKA0UM）：骑手 depart 前无需 pickup 扫码；
 *   - picking 不在主链路（IKA0UQ）：仓库出库一步到 waiting-first-mile；
 *   - 交接不再扫寝室二维码（IKA0UP）：改为拍照凭证，1 分钟内可复用上次照片。
 *
 * 旁路/终态：
 *   pending-payment --cancel(用户)/超时关单(懒执行+Cron)-->  cancelled
 *   paid            不可自助取消（ADR-0004 试点期不退款，客服人工处理）
 *   waiting-first-mile/first-mile/waiting-handover
 *                   --transfer(骑手转单)/absent(用户不在)/refused(拒收)/mark-exception(admin)--> exception
 *                   （IKRSIY：arrived「已到店」不可转单——IKRQR7 转单门槛维持
 *                   配送中起，到店未出发不放开）
 *   refunded        仅历史数据（ADR-0004：售后审核假退款路径已拆除，无新增入口）
 *
 * 历史单兼容（旧 9 态语义并入新机）：
 *   first-mile 仍可 receive（旧机 arrive 直达 last-mile 的单）；
 *   停留在 picking 的历史单走 outbound 出库。
 *
 * IKKRMV 两种配送模式共用订单状态语义（2026-10-10 钉死）：
 *   Organization.deliveryMode='rider_delivery'（组织 A 骑手小程序履约，现状
 *   链路）| 'staff_delivery'（组织 B 后台员工履约）。模式只切换「谁来推进」，
 *   不新增/不修改任何状态与 timeline 节点——staff_delivery 出库后不进骑手
 *   任务池，由后台订单动作推进：outbound → waiting-first-mile →
 *   staff-deliver → first-mile → staff-complete → delivered（无楼长交接，
 *   waiting-handover/last-mile 交接微状态不经过，见 admin.service.orderAction）。
 *   rider_delivery 组织（含默认值存量组织 A）链路一字不变。
 *
 * timeline 节点（新单 5 步，约定：进入某状态时把对应节点置 done）：
 *   paid(支付成功) / picking(仓库拣货·出库时点亮) / first-mile(送往楼下)
 *   / waiting-handover(楼下待交接) / last-mile(送到寝室)
 *   stepKeyForStatus：waiting-first-mile→picking（出库完成）、delivered→last-mile（送达兜底）；
 *   arrived→picking（IKRSIY：已到店无独立节点，指回已 done 的拣货节点做幂等空转
 *   ——绝不走补录兜底，否则会把「送到寝室」末节点时间误写到店时刻）。
 */
export const ORDER_STATUSES = [
  'pending-payment',
  'paid',
  'picking',
  'waiting-first-mile',
  'arrived',
  'first-mile',
  'waiting-handover',
  'last-mile',
  'delivered',
  'completed',
  'cancelled',
  'exception',
  'refunded',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** 状态的标准中文文案（写库 statusText 的默认口径）。 */
export const ORDER_STATUS_TEXT: Record<OrderStatus, string> = {
  'pending-payment': '等待支付',
  paid: '仓库正在接单',
  picking: '仓库正在拣货',
  'waiting-first-mile': '已出库，待配送员接单',
  arrived: '配送员已到店',
  'first-mile': '配送中，骑手送往楼下',
  'waiting-handover': '已到楼下，等待楼长交接',
  'last-mile': '楼长送往寝室',
  delivered: '已送达寝室',
  completed: '已确认收货',
  cancelled: '订单已取消',
  exception: '履约异常，客服处理中',
  refunded: '已退款',
};

/** 用户端列表/详情的聚合阶段（前端 tab 映射用）。 */
const PHASE_BY_STATUS: Record<
  string,
  'payment' | 'fulfillment' | 'done' | 'exception'
> = {
  'pending-payment': 'payment',
  paid: 'fulfillment',
  picking: 'fulfillment',
  'waiting-first-mile': 'fulfillment',
  arrived: 'fulfillment',
  'first-mile': 'fulfillment',
  'waiting-handover': 'fulfillment',
  'last-mile': 'fulfillment',
  delivered: 'fulfillment',
  completed: 'done',
  cancelled: 'done',
  refunded: 'done',
  exception: 'exception',
  'after-sales': 'exception',
};
export function statusPhase(status: string) {
  return PHASE_BY_STATUS[status] ?? 'done';
}

/** 用户端"进行中"tab 的状态集合（含已送达待确认收货的 delivered）。 */
export const DELIVERING_STATUSES = [
  'paid',
  'picking',
  'waiting-first-mile',
  'arrived',
  'first-mile',
  'waiting-handover',
  'last-mile',
  'delivered',
];

/** 进入该状态时应置 done 的 timeline 节点 key（无对应节点则为 null）。 */
export function stepKeyForStatus(status: string): string | null {
  switch (status) {
    case 'paid':
      return 'paid';
    case 'picking':
    case 'waiting-first-mile':
      // waiting-first-mile = 拣货完成待接，推进到的是拣货节点。
      return 'picking';
    case 'arrived':
      // IKRSIY：已到店无独立 timeline 节点——指回已 done 的拣货节点做幂等空转
      // （markTimelineStep 见 done 即跳过），避免落进末节点补录兜底把
      // 「送到寝室」时间误写成到店时刻。
      return 'picking';
    case 'first-mile':
      return 'first-mile';
    case 'waiting-handover':
      return 'waiting-handover';
    case 'last-mile':
      // IKA580：楼长接货 = 进入"待送到寝室"节点（旧单 timeline 无该节点时跳过）
      return 'ready-to-deliver';
    case 'delivered':
      return 'last-mile';
    default:
      return null;
  }
}

export interface TimelineStepShape {
  key: string;
  title: string;
  description: string;
  done: boolean;
}
/** 新订单的标准 timeline（6 节点；IKA580：楼下待交接后加"待送到寝室"）。 */
export function buildOrderTimeline(buildingRoom: string): TimelineStepShape[] {
  return [
    {
      key: 'paid',
      title: '支付成功',
      description: '订单将进入校园仓',
      done: false,
    },
    {
      key: 'picking',
      // IKA0UQ：出库一步点亮该节点（picking 状态不在 v1 主链路）
      title: '仓库出库',
      description: '拣货出库后等待配送',
      done: false,
    },
    {
      key: 'first-mile',
      title: '送往楼下',
      description: '配送员取货后展示',
      done: false,
    },
    {
      key: 'waiting-handover',
      title: '楼下待交接',
      description: '配送员到达楼下，等待楼长交接',
      done: false,
    },
    {
      key: 'ready-to-deliver',
      // IKA580：楼长接货后、送达寝室前的等待节点
      title: '待送到寝室',
      description: '楼长已接货，即将送达',
      done: false,
    },
    {
      key: 'last-mile',
      title: '送到寝室',
      description: buildingRoom,
      done: false,
    },
  ];
}
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
/** 把进入 status 对应的 timeline 节点置 done（幂等：已 done 的节点不覆盖时间；历史 timeline 缺节点时跳过）。 */
export function markTimelineStep(
  timeline: unknown,
  status: string,
): Prisma.InputJsonValue {
  const steps = Array.isArray(timeline)
    ? timeline.map((x) => ({ ...(x as Record<string, unknown>) }))
    : [];
  const key = stepKeyForStatus(status);
  const step = key ? steps.find((x) => x.key === key) : undefined;
  if (step && !step.done) {
    step.done = true;
    step.time = new Date().toISOString();
  } else if (!step && steps.length) {
    // 补录兜底（2026-10-24 大雄实锤）：目标节点在该配送链进度条上不存在
    // （无楼长链无 last-mile 节点，改状态补录送达时找不到节点）——此前
    // 什么都不写，送达时间恒空，售后 24h 判定误拒。兜底把操作时刻写到
    // 末节点（未写过时间才写），送达时间恒有记录。
    const last = steps[steps.length - 1] as Record<string, unknown>;
    if (last && !last.time) last.time = new Date().toISOString();
  }
  return json(steps);
}

/**
 * 后台整单退款申请/批准的订单状态白名单（IKRSIY #110 追加，道哥
 * 2026-10-31 定稿）：已支付未履约完成的单——未出库（paid/picking）与
 * 已出库未送达——一律可从后台发起整单退款申请，批准通道与创建通道
 * 共用本表，杜绝「创建放行、批准被拦」的口径漂移。
 */
export const PRE_DELIVERY_REFUNDABLE_STATUSES = [
  'paid',
  'picking',
  'waiting-first-mile',
  'arrived',
  'first-mile',
  'waiting-handover',
  'last-mile',
] as const;

const RESTORABLE_REFUND_STATUSES = new Set<string>([
  ...PRE_DELIVERY_REFUNDABLE_STATUSES,
  'delivered',
  'completed',
]);

/**
 * 退款撤销/拒绝/受理失败回滚订单的目标状态（IKRSIY #110 追加）：
 * 未履约完成的快照状态原样回滚，快照缺失/未知兜底 delivered（兼容存量
 * after-sale 数据）。文案由调用方按 ORDER_STATUS_TEXT 取。
 */
export function refundRestoreTarget(beforeStatus: string): string {
  return RESTORABLE_REFUND_STATUSES.has(beforeStatus)
    ? beforeStatus
    : 'delivered';
}

/** 退款申请撤销/拒绝后订单回滚（C 端撤销与后台审核共用口径，仅当订单仍在售后态）。 */
export async function restoreOrderFromRefund(
  tx: Pick<Prisma.TransactionClient, 'order'>,
  orderId: string,
  beforeStatus: string,
): Promise<void> {
  const target = refundRestoreTarget(beforeStatus);
  const statusText = ORDER_STATUS_TEXT[target as OrderStatus] ?? '已送达寝室';
  await tx.order.updateMany({
    where: { id: orderId, status: 'after-sales' },
    data: { status: target, statusText },
  });
}
