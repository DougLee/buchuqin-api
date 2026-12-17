import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

/* ==================== 成本 capability 输出裁剪（IKKRMY，2026-10-10） ==================== */

/** 商品行成本字段：进货价/批发价/本地采购价/采购来源（校区行与组织行共用）。 */
export const PRODUCT_COST_FIELDS = [
  'costPrice',
  'wholesalePrice',
  'localPurchasePrice',
  'procurementMode',
  'supplyMode',
] as const;

/** 订单行内成本快照字段（支付时写入）+ 列表回查的当前进货价估算。 */
export const ORDER_ITEM_COST_FIELDS = [
  'unitGrossCost',
  'unitWholesaleCost',
  'unitPurchaseCost',
  'costSource',
  'unitsPerCase',
  'currentUnitPurchaseCost',
] as const;

/** 报表/看板毛利口径字段：成本合计、毛利额与毛利率（含看板 margin/profit）。 */
export const REPORT_COST_FIELDS = [
  'costTotal',
  'marginTotal',
  'gross',
  'marginRate',
  'marginRawRate',
  'margin',
  'profit',
] as const;

/** 浅拷贝并删除指定键（裁剪统一原语；缺省不拷贝场景仅用于本地构造对象）。 */
function omitCostKeys<T>(row: T, keys: readonly string[]): T {
  const rest = { ...(row as Record<string, unknown>) };
  for (const k of keys) delete rest[k];
  return rest as T;
}

/** 商品行裁剪：剔除 PRODUCT_COST_FIELDS（含组织目录行 supplyMode 口径）。 */
export function trimProductCost<T extends object>(row: T): T {
  return omitCostKeys(row, PRODUCT_COST_FIELDS);
}

/** 订单行裁剪：剔除 items[].product 上的成本快照字段（快照属内部数据，
 *  与 C 端 stripCostSnapshot 同一黑名单再加列表估算字段）。 */
export function trimOrderCost<T extends { items?: unknown }>(row: T): T {
  const items = row.items as Array<
    { product?: object } | null | undefined
  > | null;
  if (!Array.isArray(items)) return row;
  return {
    ...row,
    items: items.map((line) =>
      line?.product && typeof line.product === 'object'
        ? {
            ...line,
            product: omitCostKeys(line.product, ORDER_ITEM_COST_FIELDS),
          }
        : line,
    ),
  };
}

/** 报表/看板裁剪：totals/kpis/campusRows/caliber/rows 容器内剔除毛利口径字段。 */
export function trimReportCost<T extends object>(report: T): T {
  const out = { ...(report as Record<string, unknown>) };
  for (const key of ['totals', 'kpis', 'campusRows', 'caliber', 'rows']) {
    const v = out[key];
    if (Array.isArray(v))
      out[key] = (v as unknown[]).map((r) =>
        r && typeof r === 'object' ? omitCostKeys(r, REPORT_COST_FIELDS) : r,
      );
    else if (v && typeof v === 'object')
      out[key] = omitCostKeys(v, REPORT_COST_FIELDS);
  }
  return out as T;
}

/**
 * 晚到支付退款来源（Refund.source，IKY6QE）：订单已关闭（超时/用户取消）后
 * 微信才收款成功，系统自动全额原路退回。区别于 pre-delivery（货未出仓的
 * 悔单退款，会回补库存）与 after-sale（送达后售后，按比例冲佣金）。
 */
export const LATE_PAYMENT_SOURCE = 'late-payment';

/** IKB5P8：审计动作中文名（动态流与审计列表共用）；未收录的动作回落「后台操作」，
 *  原始代码（promotion.create 等）不再透出到界面。 */
export const AUDIT_ACTION_TEXTS: Record<string, string> = {
  'account.create': '创建账号',
  'account.update': '更新账号',
  'account.delete': '删除账号',
  'banner.create': '创建 Banner',
  'banner.update': '更新 Banner',
  'banner.delete': '删除 Banner',
  'building.create': '创建楼栋',
  'building.update': '更新楼栋',
  'building.delete': '删除楼栋',
  'campus.create': '创建校区',
  'campus.update': '更新校区',
  'campus.updateDeliveryConfig': '更新配送配置',
  'category.create': '创建类别',
  'category.update': '更新类别',
  'category.delete': '删除类别',
  'commission-rule.create': '创建提成规则',
  'commission-rule.update': '更新提成规则',
  'coupon.create': '创建优惠券',
  'coupon.update': '更新优惠券',
  'coupon.issue': '发放优惠券',
  'coupon.delete': '删除优惠券',
  // IKRSIX #97：手动采购记录（零星采购台账）
  'purchase-record.create': '新增采购记录',
  'dispatch-invitation.create': '创建调配邀请',
  'dispatch-invitation.cancel': '取消调配邀请',
  'inventory.adjust': '调整库存',
  // IKY6QE 追加：夜宵押金账务审计文案
  'night.deposit.deduct': '押金判责扣除',
  'night.deposit.add': '押金补录',
  'inventory.stock-in': '采购入库',
  'inventory.stocktake': '盘点校准',
  'inventory.purchase-apply': '提交采购申请',
  'inventory.purchase-audit': '采购审核',
  'restock.batch-create': '创建订货批次',
  'restock.batch-update': '更新订货批次',
  'restock.batch-close': '关闭订货批次',
  'restock.order-save': '保存订货单',
  'restock.order-submit': '提交订货单',
  'restock.order-withdraw': '撤回订货单',
  'restock.order-confirm': '确认订货单',
  'purchase.generate': '生成采购单',
  'purchase.receive': '采购验收入库',
  'purchase.close': '关闭采购单',
  'purchase.reopen': '重开采购单',
  'restock.order-reject': '驳回订货单',
  'restock.order-revoke': '撤销订货确认',
  'restock.ship': '订货分拨发货',
  'restock.receipt': '订货确认到货',
  'room.import': '批量导入寝室',
  'location.create': '创建库位',
  'location.update': '更新库位',
  'location.delete': '删除库位',
  'order.cancel': '取消订单',
  'order.advance': '推进订单',
  'order.outbound': '订单出库',
  'order.mark-exception': '标记订单异常',
  // IKY6QE：晚到支付（订单已关闭后收到付款）系统自动全额原路退款
  'refund.late-payment.auto': '晚到支付自动退款',
  'order.print-receipt': '补打小票',
  'order.manual-status': '手动改单状态',
  'product.create': '创建商品',
  'product.update': '更新商品',
  'product.import': '导入商品',
  'product.procurement-switch': '切换采购来源',
  'product.pull-upstream': '同步官方商品',
  'promotion.create': '创建促销',
  'promotion.update': '更新促销',
  'room.create': '创建房间',
  'room.delete': '删除房间',
  'settlement.confirm': '确认结算单',
  'settlement.pay': '支付结算单',
  'staff.create': '创建人员',
  'staff.update': '更新人员',
  'staff.delete': '删除人员',
  'wechat-group.upsert': '更新微信群码',
  'wechat-group.delete': '删除微信群码',
};

/** IKB5P8：审计对象中文名（account/banner/... → 人话），未知对象回落「后台数据」。 */
export const AUDIT_ENTITY_TEXTS: Record<string, string> = {
  'admin-account': '后台账号',
  banner: 'Banner',
  building: '楼栋',
  campus: '校区',
  category: '商品类别',
  coupon: '优惠券',
  product: '商品',
  location: '库位',
  promotion: '促销活动',
  room: '房间',
  'bm-bill': '结算单',
  'commission-rule': '提成规则',
  'dispatch-invitation': '调配邀请',
  'wechat-group': '微信群码',
  'restock-batch': '订货批次',
  'purchase-order': '采购单',
  'restock-shipment': '发货单',
  'restock-order': '订货单',
  staff: '履约人员',
  order: '订单',
};

/** 后台多领域子服务共享上下文（审计、操作人回查、跨校区类别对齐、数值转换）。 */
export class AdminSharedContext {
  constructor(readonly db: PrismaService) {}

  num(x: unknown) {
    return Number(x);
  }

  /** IKB5P8：operator 存的是账号 id，回查昵称/用户名；查不到（含历史测试号）回落「系统」。 */
  async operatorNames(ids: string[]) {
    const uniq = [...new Set(ids.filter(Boolean))];
    if (!uniq.length) return new Map<string, string>();
    const rows = await this.db.adminAccount.findMany({
      where: { id: { in: uniq } },
      select: { id: true, nickname: true, username: true },
    });
    return new Map(rows.map((r) => [r.id, r.nickname || r.username]));
  }

  /**
   * 类别重映射到目标校区（IKKA1S）：官方模板类别 → 本校区同名副本，
   * 缺失自动建（资料跟模板）。官方库导入/发货建行等跨校区商品落地的类别对齐。
   */
  async remapCategoryToCampus(
    officialCategoryId: string,
    campusId: string,
    tx: Prisma.TransactionClient = this.db,
  ): Promise<string> {
    const template = await tx.category.findUnique({
      where: { id: officialCategoryId },
    });
    if (!template) throw new BadRequestException('商品分类不存在');
    if (template.campusId === campusId) return template.id;
    const local = await tx.category.upsert({
      where: { campusId_name: { campusId, name: template.name } },
      update: { name: template.name },
      create: {
        campusId,
        name: template.name,
        sort: template.sort,
        image: template.image,
        hidden: false,
      },
      select: { id: true },
    });
    return local.id;
  }

  async audit(
    operator: string,
    action: string,
    entityType: string,
    entityId: string,
    before: unknown,
    after: unknown,
    campusId: string,
    required = false,
  ) {
    try {
      await this.db.auditLog.create({
        data: {
          campusId,
          operator,
          action,
          entityType,
          entityId,
          before: before as Prisma.InputJsonValue,
          after: after as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      if (required)
        throw new ServiceUnavailableException('审计服务暂不可用，请稍后重试');
      console.warn(
        `[audit] 审计写入失败（不影响业务操作）: ${action} ${entityType}/${entityId}`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}
