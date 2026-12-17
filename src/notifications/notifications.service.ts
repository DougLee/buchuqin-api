import { dayManagerForBuilding } from '../common/day-manager';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { createHash } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import {
  campusOrganizationId,
  campusStaffDelivery,
} from '../common/organization';
import { campusWechatConfig } from '../common/wechat-org';

/** 订单最小形态（渠道推送只需这些字段，避免服务间循环依赖具体类型）。 */
export interface OrderPushContext {
  businessType?: 'day' | 'night' | 'parcel';
  id: string;
  userId: string;
  orderNo: string;
  status: string;
  statusText: string;
  payableAmount?: number; // 金额单位:分
  address?: unknown;
}

interface DeliveryWechatConfig {
  appId: string;
  secret: string;
  templateId: string;
  brandName: string;
}

/**
 * IKP34J 服务号组织级配置：组织行 gzh 四项（gzhAppId/gzhSecret/gzhToken/
 * gzhTemplateId）齐备才按组织路由；token 用于回调验签，templateId 用于
 * 模板消息发送，appId/secret 用于 access_token。env 兜底配置同构。
 */
interface GzhWechatConfig {
  appId: string;
  secret: string;
  token: string;
  templateId: string;
}

/**
 * 消息通知渠道扇出（IK8W5M，PRD §15.1 矩阵）。
 *
 * 站内信已实现（Notification 模型，业务服务直接写入）；本服务负责 App 外渠道：
 * - 小程序订阅消息：ADR-0004 精简为支付成功 + 已送达两条（其余状态不再推）
 * - 短信兜底：已送达、退款结果（服务商待定，预留接入点）
 * - 楼长企微：关键节点（需企微自建应用，另行立项，预留接入点）
 *
 * 全部 env 门控 + 静默降级：凭证未配置记 debug 日志跳过；发送失败仅 warn 不抛出，
 * 绝不阻断订单业务流。调用方一律 fire-and-forget（void 调用，勿 await 进事务）。
 *
 * 凭证（ADR-0004 发版批次对齐）：WX_APPID_USER/WX_SECRET_USER（同微信登录/支付），
 * 模板精简为 2 条（WX_TMPL_PAID/WX_TMPL_DELIVERED，2026-08-21 已配置并完成
 * 字段对齐 IKA57K）。短信/企微仍为预留接入点。
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  /**
   * 微信 access_token 缓存（7200s 有效期，提前 5 分钟刷新）。
   * IKKRMT：缓存 key 加 appid 维度隔离——组织 A（env WX_APPID_USER）单 key
   * 行为等价；组织 B 独立 AppID 各自缓存，互不驱逐/互不串票。
   */
  private wxTokens = new Map<string, { token: string; expiresAt: number }>();
  private gzhSyncPromises = new Map<string, Promise<void>>();
  private lastGzhSyncByOrg = new Map<string, number>();

  constructor(private readonly db: PrismaService) {}

  /** 订单状态推送：按 PRD §15.1 矩阵映射状态 → 订阅消息事件，已送达附带短信兜底。 */
  async orderStatusPush(order: OrderPushContext): Promise<void> {
    const event = NotificationsService.STATUS_EVENT[order.status];
    if (!event) return; // 非通知节点（如 cancelled/exception 由其他入口处理）
    await this.sendSubscribeMessage(order, event);
    if (order.status === 'delivered' && order.businessType !== 'parcel')
      await this.sendSms(order, '已送达');
  }

  /** 退款结果推送：订阅消息 + 短信兜底（PRD §15.1）。 */
  async refundResultPush(
    userId: string,
    orderNo: string,
    amountFen: number,
    approved: boolean,
  ): Promise<void> {
    const order: OrderPushContext = {
      id: '',
      userId,
      orderNo,
      status: 'refunded',
      statusText: approved ? '退款成功' : '售后已拒绝',
      payableAmount: amountFen,
    };
    await this.sendSubscribeMessage(order, 'refund');
    await this.sendSms(order, order.statusText);
  }

  /* ---------- IKPNZJ 微信小程序发货信息自动上报（资金解冻前置） ---------- */

  /**
   * IKPNZJ：微信资金管控——支付成功货款进冻结池，商家须上报发货信息、用户
   * 确认收货后才解冻（小满 39 笔被通知）。出库节点（business.outbound 成功
   * 后）fire-and-forget 调用；任何失败仅 warn，绝不阻断出库主流程。
   *
   * 凭证与商户号同口径路由：上报 order_key 的 mchid 必须等于**收款商户号**
   * （错配微信按支付单不存在拒收），而收款走 campusWechatConfig 严格 7 字段
   * 口径（组织齐备 → 组织 AppID + 组织 mchId；否则 env 全套）——故上报照抄
   * 收款口径取凭证，不能复用 orderWxCredentials 的宽松口径（wxAppId+wxSecret
   * 两字段即命中），否则会出现「组织 appid + env mchid」的跨口径组合。
   * order_key 用 order_number_type=1（mchid + out_trade_no，out_trade_no 即
   * orderNo，与 payments 下单一致）：Order 表未持久化微信 transaction_id
   * （回调仅进异常日志），商户侧单号是唯一稳定键。
   * access_token 复用 wechatAccessToken（stable_token，按 appid 分桶缓存）。
   */
  async uploadShippingInfo(
    order: OrderPushContext & { campusId?: string },
  ): Promise<void> {
    try {
      const row = await this.db.order.findUnique({
        where: { id: order.id },
        select: { campusId: true, package: true, items: true },
      });
      const org = await campusWechatConfig(
        this.db,
        order.campusId ?? row?.campusId,
      );
      const appId = org?.appId ?? process.env.WX_APPID_USER;
      const secret = org?.secret ?? process.env.WX_SECRET_USER;
      const mchId = org?.mchId ?? process.env.WX_MCH_ID;
      if (!appId || !secret || !mchId) {
        this.logger.warn(
          `发货信息上报跳过（组织凭证/商户号未配置）→ ${order.orderNo}`,
        );
        return;
      }
      const user = await this.db.user.findUnique({
        where: { id: order.userId },
        select: { openid: true },
      });
      if (!user?.openid) {
        this.logger.warn(`发货信息上报跳过（用户无 openid）→ ${order.orderNo}`);
        return;
      }
      // IKV42M 道哥 2026-11-13 拍板：统一上报 2 同城配送。无楼长
      // （customer-pickup）单骑手仍从仓库同城配送到宿舍楼下（末端 50 米
      // 用户自取）——报 4「用户自提」文案误导且与履约事实不符。1 实体物流
      // （需快递单号）与 3 虚拟商品不适用本系统。
      const logisticsType = 2;
      const items = Array.isArray(row?.items)
        ? (row.items as Array<{
            product?: { name?: string };
            quantity?: number;
            name?: string;
          }>)
        : [];
      const token = await this.wechatAccessToken(appId, secret);
      const res = await fetch(
        `https://api.weixin.qq.com/wxa/sec/order/upload_shipping_info?access_token=${token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            order_key: {
              order_number_type: 1,
              mchid: mchId,
              out_trade_no: order.orderNo,
            },
            logistics_type: logisticsType,
            delivery_mode: 1, // 统一发货（本系统一单一包裹，非分拆）
            shipping_list: [
              { item_desc: NotificationsService.shippingItemDesc(items) },
            ],
            upload_time: NotificationsService.rfc3339Cn(new Date()),
            payer: { openid: user.openid },
          }),
          signal: AbortSignal.timeout(8000),
        },
      );
      const body = (await res.json()) as { errcode?: number; errmsg?: string };
      if (
        body.errcode === 10060002 ||
        body.errcode === 10060003 ||
        body.errcode === 10060023
      ) {
        // 微信幂等：已发货再报会消耗该支付单唯一一次「重新发货」机会，停手。
        this.logger.warn(
          `发货信息重复上报，微信幂等拒绝（已忽略，勿重试）→ ${order.orderNo}: ${body.errcode} ${body.errmsg}`,
        );
        return;
      }
      if (body.errcode) throw new Error(`${body.errcode} ${body.errmsg}`);
      this.logger.log(
        `发货信息上报成功 → ${order.orderNo} logistics_type=${logisticsType}`,
      );
    } catch (error) {
      this.logger.warn(
        `发货信息上报失败（已忽略，不阻断出库）: order=${order.orderNo} ${(error as Error).message}`,
      );
    }
  }

  /**
   * IKPNZJ item_desc 组装：商品名*数量 拼接（文档样式「微信红包抱枕*1个」，
   * 必填，限 120 字以内——超长微信 10060009 拒收）。items 为支付时快照
   * OrderLine[]（product.name）；老数据顶层 name 兼容。空兜底「校园好物」。
   */
  private static shippingItemDesc(
    items: Array<{
      product?: { name?: string };
      quantity?: number;
      name?: string;
    }>,
  ): string {
    const text =
      items
        .map((item) => {
          const name = item.product?.name ?? item.name ?? '';
          return name ? `${name}*${item.quantity ?? 1}个` : '';
        })
        .filter(Boolean)
        .join('、') || '校园好物';
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  }

  /**
   * IKPNZJ upload_time：RFC3339 格式（微信 268485216 校验，非时间戳）。
   * 容器跑 UTC、订单客群在国内——按北京时间 +8 偏移拼接 +08:00 尾缀
   * （fmtCn 同款思路，避免引时区库）。
   */
  private static rfc3339Cn(date: Date): string {
    return new Date(date.getTime() + 8 * 3600_000)
      .toISOString()
      .replace('Z', '+08:00');
  }

  /** 企业微信账号按员工 ID 显式绑定，缺少绑定时跳过本渠道。 */
  async wecomToStaff(staffId: string, text: string): Promise<void> {
    const corpId = process.env.WECOM_CORPID;
    const secret = process.env.WECOM_CORPSECRET;
    const agentId = process.env.WECOM_AGENTID;
    const mapping = process.env.WECOM_STAFF_USERIDS;
    if (!corpId || !secret || !agentId || !mapping) return;
    try {
      const receiver: unknown = JSON.parse(mapping)?.[staffId];
      if (
        typeof receiver !== 'string' ||
        !receiver.trim() ||
        receiver.includes('|') ||
        receiver.toLowerCase() === '@all'
      )
        return;
      const tokenRes = await fetch(
        `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${corpId}&corpsecret=${secret}`,
      );
      const tokenBody = (await tokenRes.json()) as {
        access_token?: string;
        errcode?: number;
      };
      if (!tokenBody.access_token)
        throw new Error(`gettoken ${tokenBody.errcode}`);
      const sendRes = await fetch(
        `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${tokenBody.access_token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            touser: receiver,
            msgtype: 'text',
            agentid: Number(agentId),
            text: { content: text },
          }),
        },
      );
      const sendBody = (await sendRes.json()) as { errcode?: number };
      if (sendBody.errcode) throw new Error(`send ${sendBody.errcode}`);
    } catch (error) {
      this.logger.warn(`企微推送失败（已忽略）: ${(error as Error).message}`);
    }
  }

  /**
   * IKKRMT：订单 → 组织小程序凭证（订阅消息侧只需 appid/secret）。
   * 订单不存在/校区无组织归属/组织行 wxAppId+wxSecret 未配全 → null（env
   * 兜底=组织 A 现状）。解析失败静默回落 env，绝不阻塞推送链路。
   */
  private async orderWxCredentials(order: {
    id: string;
    orderNo: string;
    businessType?: 'day' | 'night' | 'parcel';
  }): Promise<{ appId: string; secret: string } | null> {
    try {
      const row =
        order.businessType === 'parcel'
          ? await this.db.parcelOrder.findUnique({
              where: { id: order.id },
              select: { campusId: true },
            })
          : order.businessType === 'night'
            ? await this.db.nightOrder
                .findFirst({
                  where: order.id
                    ? { id: order.id }
                    : { orderNo: order.orderNo },
                  select: { store: { select: { campusId: true } } },
                })
                .then((value) =>
                  value ? { campusId: value.store.campusId } : null,
                )
            : await this.db.order.findFirst({
                where: order.id ? { id: order.id } : { orderNo: order.orderNo },
                select: { campusId: true },
              });
      const organizationId = await campusOrganizationId(this.db, row?.campusId);
      if (!organizationId) return null;
      const org = await this.db.organization.findUnique({
        where: { id: organizationId },
        select: { wxAppId: true, wxSecret: true },
      });
      if (!org?.wxAppId || !org.wxSecret)
        return (order.businessType === 'night' ||
          order.businessType === 'parcel') &&
          organizationId !== 'org-a'
          ? { appId: '', secret: '' }
          : null;
      return { appId: org.wxAppId, secret: org.wxSecret };
    } catch {
      return order.businessType === 'night' || order.businessType === 'parcel'
        ? { appId: '', secret: '' }
        : null;
    }
  }

  /** 状态 → 通知事件映射（PRD §15.1：支付成功/出库/一级配送中/即将到楼/已送达/退款）。 */
  private static readonly STATUS_EVENT: Record<string, string> = {
    paid: 'paid',
    picking: 'picking',
    'first-mile': 'first-mile',
    'waiting-handover': 'arriving',
    delivered: 'delivered',
    refunded: 'refund',
  };

  /** 事件 → 订阅消息模板 ID 环境变量（微信公众平台申请后配置）。 */
  private static readonly TEMPLATE_ENV: Record<string, string> = {
    paid: 'WX_TMPL_PAID',
    picking: 'WX_TMPL_PICKING',
    'first-mile': 'WX_TMPL_FIRST_MILE',
    arriving: 'WX_TMPL_ARRIVING',
    delivered: 'WX_TMPL_DELIVERED',
    refund: 'WX_TMPL_REFUND',
  };

  /**
   * 小程序订阅消息（env 门控）：模板 ID env 齐备才发送。
   * IKKRMT 订阅消息按组织路由：订单所属组织配置了 wxAppId/wxSecret 时用
   * 组织凭证取 access_token（缓存按 appid 隔离，互不串票）；组织 A 现状
   * （组织行未配/无归属）→ env 凭证，行为一字不变。模板 ID 仍取 env——
   * 组织级模板未入库，组织 B 订单用 env 模板跨 AppID 发送会被微信拒，
   * 走既有 warn 静默降级（不阻塞订单流）。
   */
  private async sendSubscribeMessage(
    order: OrderPushContext,
    event: string,
  ): Promise<void> {
    const templateId =
      process.env[NotificationsService.TEMPLATE_ENV[event] ?? ''];
    const org = await this.orderWxCredentials(order);
    const appId = org?.appId ?? process.env.WX_APPID_USER;
    const secret = org?.secret ?? process.env.WX_SECRET_USER;
    if (!appId || !secret || !templateId) {
      this.logger.debug(
        `订阅消息未配置（${event}），跳过 → ${order.orderNo} ${order.statusText}`,
      );
      return;
    }
    try {
      const user = await this.db.user.findUnique({
        where: { id: order.userId },
        select: { openid: true },
      });
      if (!user?.openid) {
        this.logger.debug(`用户无 openid，跳过订阅消息 → ${order.orderNo}`);
        return;
      }
      // IKA57K：字段对齐道哥实际申请的两条模板（2026-08-21 gettemplate 拉取）——
      // 付款成功：thing11 商品名称 / date3 付款时间 / amount2 付款金额 / time13 订单时间
      // 配送完成：character_string2 订单编号 / thing3 配送地址 / time6 送达时间 / thing7 商品名称
      // （此前 thing1/phrase2 占位与模板不匹配，线上 47003 data.thing11.value is empty）
      const query = {
        where: { id: order.id },
        select: { items: true, address: true, createdAt: true, paidAt: true },
      } as const;
      const parcel =
        order.businessType === 'parcel' && order.id
          ? await this.db.parcelOrder.findUnique({
              where: { id: order.id },
              select: {
                buildingName: true,
                createdAt: true,
                effectiveAt: true,
              },
            })
          : null;
      const row = parcel
        ? {
            items: [{ name: '跑腿服务' }],
            address: { buildingName: parcel.buildingName },
            createdAt: parcel.createdAt,
            paidAt: parcel.effectiveAt,
          }
        : order.id && order.businessType !== 'parcel'
          ? order.businessType === 'night'
            ? await this.db.nightOrder.findUnique(query)
            : await this.db.order.findUnique(query)
          : null;
      const items = Array.isArray(row?.items)
        ? (row.items as Array<{ name?: string; product?: { name?: string } }>)
        : [];
      const addr = (row?.address ?? {}) as Record<string, unknown>;
      const clip = (text: string) =>
        text.length > 20 ? `${text.slice(0, 19)}…` : text;
      const itemSummary = clip(
        items
          .map((item) => item.name ?? item.product?.name ?? '')
          .filter(Boolean)
          .join('、') || '校园好物',
      );
      const addressText = clip(
        [
          addr.buildingName as string | undefined,
          addr.floor != null ? `${addr.floor}楼` : '',
          addr.room as string | undefined,
        ]
          .filter(Boolean)
          .join(' ') || '校园内地址',
      );
      const token = await this.wechatAccessToken(appId, secret);
      const data: Record<string, { value: string }> =
        event === 'paid'
          ? {
              thing11: { value: itemSummary },
              date3: {
                value: NotificationsService.fmtCn(row?.paidAt ?? new Date()),
              },
              amount2: {
                value: `${((order.payableAmount ?? 0) / 100).toFixed(2)}元`,
              },
              time13: {
                value: NotificationsService.fmtCn(row?.createdAt ?? new Date()),
              },
            }
          : event === 'delivered'
            ? {
                character_string2: { value: order.orderNo.slice(0, 32) },
                thing3: { value: addressText },
                time6: {
                  value: NotificationsService.fmtCn(new Date(), true),
                },
                thing7: { value: itemSummary },
              }
            : {
                // 其余事件暂无已申请模板（env 未配 → 上面已跳过），留通用兜底
                thing1: { value: order.orderNo.slice(0, 20) },
                phrase2: { value: order.statusText.slice(0, 5) },
              };
      const res = await fetch(
        `https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=${token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            touser: user.openid,
            template_id: templateId,
            page: `${order.businessType === 'parcel' ? 'pages/parcel/detail' : order.businessType === 'night' ? 'pages/night/order-detail' : 'pages/orders/detail'}?id=${encodeURIComponent(order.id)}`,
            data,
          }),
        },
      );
      const body = (await res.json()) as { errcode?: number; errmsg?: string };
      if (body.errcode) throw new Error(`${body.errcode} ${body.errmsg}`);
    } catch (error) {
      this.logger.warn(
        `订阅消息推送失败（已忽略）: ${(error as Error).message}`,
      );
    }
  }

  /* ---------- 履约端订阅消息（IKDQP9 骑手/楼长通知，2026-09-07 道哥拍板） ---------- */
  /** 履约端 access_token 必须按 AppID 隔离，多个组织不能共享同一张票。 */
  private deliveryTokens = new Map<
    string,
    { token: string; expiresAt: number }
  >();

  /** 校区 → 组织履约端配置；组织 A 未登记时兼容原 env 配置。 */
  private async deliveryWechatConfig(
    campusId: string,
  ): Promise<DeliveryWechatConfig | null> {
    const organizationId = await campusOrganizationId(this.db, campusId);
    const org = organizationId
      ? await this.db.organization.findUnique({
          where: { id: organizationId },
          select: {
            id: true,
            name: true,
            shortName: true,
            deliveryWxAppId: true,
            deliveryWxSecret: true,
            deliveryNotifyTemplateId: true,
          },
        })
      : null;
    if (org?.deliveryWxAppId && org.deliveryWxSecret) {
      const templateId = org.deliveryNotifyTemplateId?.trim();
      if (!templateId) return null;
      return {
        appId: org.deliveryWxAppId,
        secret: org.deliveryWxSecret,
        templateId,
        brandName: org.shortName || org.name,
      };
    }
    // 历史 env 只属于旧平台组织。其他组织未完整登记履约端凭证时必须停发，
    // 不能拿平台 AppID 给另一个组织的骑手推送消息。
    if (org && org.id !== 'org-a') return null;
    const appId = process.env.WX_APPID_DELIVERY?.trim();
    const secret = process.env.WX_SECRET_DELIVERY?.trim();
    const templateId =
      process.env.DELIVERY_NOTIFY_TEMPLATE_ID?.trim() ||
      'uqDmjNXOnCQH-QCfLE6ch8vTaDfXtiIxfklqmVv026M';
    return appId && secret
      ? {
          appId,
          secret,
          templateId,
          brandName: org?.shortName || org?.name || '不出寝食社',
        }
      : null;
  }

  private async deliveryAccessToken(
    config: DeliveryWechatConfig,
  ): Promise<string> {
    const cached = this.deliveryTokens.get(config.appId);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    // IKG9J2：stable_token 有效期内返回同一张票——测试/生产同 appid 不再互踩
    const res = await fetch('https://api.weixin.qq.com/cgi-bin/stable_token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credential',
        appid: config.appId,
        secret: config.secret,
        force_refresh: false,
      }),
    });
    const body = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      errcode?: number;
      errmsg?: string;
    };
    if (!body.access_token)
      throw new Error(`delivery token ${body.errcode} ${body.errmsg}`);
    this.deliveryTokens.set(config.appId, {
      token: body.access_token,
      expiresAt: Date.now() + ((body.expires_in ?? 7200) - 300) * 1000,
    });
    return body.access_token;
  }

  /**
   * 单个员工订阅消息推送（IKDQP9）：额度记账随发送回写——成功 -1、
   * 43101 清零并记 failedAt（驱动骑手端低水位提示）；记账只做展示，
   * 不做推送门控（永远尝试发送）。
   */
  /**
   * 一键获取本机手机号（道哥 2026-10-20 骑手端自助改号增强）：wx button
   * open-type=getPhoneNumber 的 code 换真实手机号——按员工校区走组织履约
   * 凭证路由（deliveryWechatConfig），调 getuserphonenumber。微信对该接口
   * 按次计费且需认证小程序，失败抛业务错由前端引导手输兜底。
   */
  async fetchDeliveryPhoneNumber(
    campusId: string,
    code: string,
  ): Promise<string> {
    const config = await this.deliveryWechatConfig(campusId);
    if (!config) throw new Error('履约端微信凭证未配置，无法获取手机号');
    const token = await this.deliveryAccessToken(config);
    const res = await fetch(
      `https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${token}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(6000),
      },
    );
    const result = (await res.json()) as {
      errcode?: number;
      errmsg?: string;
      phone_info?: { phoneNumber?: string; purePhoneNumber?: string };
    };
    const phone =
      result.phone_info?.purePhoneNumber || result.phone_info?.phoneNumber;
    if (!res.ok || result.errcode !== 0 || !phone)
      throw new Error(
        result.errmsg || `获取手机号失败（${result.errcode ?? res.status}）`,
      );
    return phone;
  }

  private async sendStaffSubscribe(
    staffId: string,
    openid: string,
    data: Record<string, { value: string }>,
    config: DeliveryWechatConfig,
    page = 'pages/tasks/index',
  ): Promise<'ok' | 'no-quota' | 'fail'> {
    try {
      const token = await this.deliveryAccessToken(config);
      const res = await fetch(
        `https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=${token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            touser: openid,
            template_id: config.templateId,
            page,
            data,
          }),
        },
      );
      const body = (await res.json()) as { errcode?: number; errmsg?: string };
      if (body.errcode === 0) {
        // 成功：额度 -1（地板 0，记账不为负）
        await this.db.staff.updateMany({
          where: { id: staffId, notifyQuota: { gt: 0 } },
          data: { notifyQuota: { decrement: 1 } },
        });
        return 'ok';
      }
      if (body.errcode === 43101) {
        // 额度耗尽：清零校准 + 记录失败时间（骑手端低水位提示依据）
        await this.db.staff.update({
          where: { id: staffId },
          data: { notifyQuota: 0, notifyQuotaFailedAt: new Date() },
        });
        return 'no-quota';
      }
      throw new Error(`${body.errcode} ${body.errmsg}`);
    } catch (error) {
      this.logger.warn(
        `员工订阅消息推送失败（已忽略）staff=${staffId}: ${(error as Error).message}`,
      );
      return 'fail';
    }
  }

  /**
   * 出库待接单 → 通知本校区全部骑手（IKDQP9 策略：同校区所有骑手，
   * 不限在线状态）。fire-and-forget，由业务触发点调用。
   * IKI3ZP 双通道路由：已绑定服务号（gzhOpenid）优先走服务号模板消息
   * （关注即可推，无额度概念），发送失败自动回退订阅消息；未绑定走原
   * 订阅消息。每骑手一次触达，不重复。
   * IKKRMV：staff_delivery（后台员工配送）组织的校区出库不派单——骑手任务
   * 池同步为空（FulfillmentService.tasks/availableTasks 跳过），此处静默
   * 跳过（不通知）；rider_delivery 校区链路一字不变。
   */
  async notifyRidersOnFirstMile(order: {
    id: string;
    orderNo: string;
    campusId: string;
    payableAmount: number;
    deliveryMode: string;
    address: unknown;
  }): Promise<void> {
    if (await campusStaffDelivery(this.db, order.campusId)) return;
    try {
      const deliveryConfig = await this.deliveryWechatConfig(order.campusId);
      if (!deliveryConfig) {
        this.logger.debug(
          `校区履约端消息配置不完整，跳过派单通知 campus=${order.campusId}`,
        );
        return;
      }
      const riders = await this.db.staff.findMany({
        where: {
          campusId: order.campusId,
          status: { not: 'deleted' },
          openid: { not: null },
          role: { in: ['fulltime-rider', 'parttime-rider'] },
        },
        select: { id: true, openid: true, gzhOpenid: true },
      });
      if (!riders.length) return;
      const addr = (order.address ?? {}) as Record<string, unknown>;
      const building = String(addr.buildingName ?? '');
      const room = String(addr.room ?? '');
      const yuan = (order.payableAmount / 100).toFixed(2);
      const data = {
        thing6: { value: `${building}新单待接 ¥${yuan}`.slice(0, 20) },
        thing5: {
          value: `待骑手接单 · ${order.deliveryMode === 'instant' ? '即时达' : '2小时达'}`,
        },
        thing9: { value: `${building} ${room}`.trim().slice(0, 20) },
        name7: { value: deliveryConfig.brandName.slice(0, 20) },
        time8: { value: NotificationsService.fmtCn(new Date()) },
      };
      // IKP34J：服务号按订单校区组织路由——组织四项配齐走组织自有服务号，
      // org-a/无归属走 env（现状）；非 org-a 未配齐 → null = 跳过服务号通道，
      // 骑手静默降级订阅消息兜底。
      const gzhCfg = await this.gzhConfig(order.campusId);
      await Promise.all(
        riders.map(async (r) => {
          if (gzhCfg) {
            // IKXLV5：按（骑手, 本组织服务号）取绑定；无行回读旧列垫片
            const boundOpenid = await this.resolveStaffGzhOpenid(
              r.id,
              gzhCfg.appId,
              r.gzhOpenid,
            );
            if (boundOpenid) {
              try {
                await this.sendGzhTemplate(
                  boundOpenid,
                  this.gzhDispatchData(order),
                  gzhCfg,
                  deliveryConfig.appId,
                  'pages/tasks/index',
                  { scene: 'rider-dispatch', staffId: r.id, orderId: order.id },
                );
                return; // 服务号成功即触达，不发订阅消息
              } catch (error) {
                // 取关/接口异常 → 回退订阅消息（该骑手仍有 openid 授权额度体系）
                this.logger.warn(
                  `服务号派单失败回退订阅消息 staff=${r.id}: ${(error as Error).message}`,
                );
              }
            }
          }
          await this.sendStaffSubscribe(
            r.id,
            r.openid as string,
            data,
            deliveryConfig,
          );
        }),
      );
    } catch (error) {
      this.logger.warn(
        `出库骑手通知失败（已忽略）: ${(error as Error).message}`,
      );
    }
  }

  /**
   * 到楼下待交接（订单进入 waiting-handover，骑手 arrive 触发）→ 通知该楼栋
   * 绑定的**全部楼长与实习楼长**（2026-09-09 道哥反馈：同楼栋可配多人，
   * 此前 role 只查 'building-manager' 漏了 intern-building-manager）。
   * 楼长定位：订单地址快照 buildingId 优先，回退楼栋名匹配
   * （address JSON = business.service createOrder 时 json(address) 全量
   * 写入的 Address 模型，字段名 buildingId/buildingName）。fire-and-forget，
   * 失败静默不阻塞履约主流程。
   */
  async notifyManagerOnArrive(orderId: string): Promise<void> {
    await this.notifyBuildingManagers(
      orderId,
      '骑手已到楼下',
      (b) => `${b}包裹到楼待交接`,
      '到楼楼长通知失败（已忽略）',
    );
  }

  /** 配送中通知（道哥 2026-09-09）：骑手 depart 进入 first-mile 即提醒
   *  楼长「包裹已出发」，与「到楼下」构成双时点提醒。 */
  async notifyManagersOnDepart(orderId: string): Promise<void> {
    await this.notifyBuildingManagers(
      orderId,
      '骑手已取件出发',
      (b) => `${b}包裹配送中`,
      '配送中楼长通知失败（已忽略）',
    );
  }

  /**
   * 夜宵店新单提醒（IKSW1F）：夜宵订单支付成功即推本店楼长（订阅消息，
   * 与白天楼长到楼通知同模板同额度记账）。fire-and-forget 由业务触发点
   * void 调用；任何失败静默不阻断支付主流程。
   */
  /**
   * 夜宵新单通知楼长（IKY6QE 追加，道哥 2026-11-27 拍板）：**双渠道并行**——
   * 服务号模板消息（免额度、跟随状态）与小程序订阅消息（消耗授权存量）**都发**，
   * 两条触达互不依赖、互不吞并；任一失败只告警不影响另一条。
   * - 服务号：按（楼长, 组织服务号）查绑定表 + 旧列垫片；未绑定/发送失败仅告警
   * - 订阅消息：楼长无 openid 时跳过（43101 额度耗尽由 sendStaffSubscribe 内处理）
   */
  async notifyNightManagerNewOrder(payload: {
    orderId: string;
    staffId: string;
    campusId: string;
    orderNo: string;
    amountFen: number;
    buildingName: string;
  }): Promise<void> {
    try {
      const deliveryConfig = await this.deliveryWechatConfig(payload.campusId);
      if (!deliveryConfig) return;
      const staff = await this.db.staff.findUnique({
        where: {
          id: payload.staffId,
          campusId: payload.campusId,
          role: 'building-manager',
          nightStores: {
            some: {
              campusId: payload.campusId,
              orders: { some: { id: payload.orderId } },
            },
          },
        },
        select: { id: true, openid: true, status: true, gzhOpenid: true },
      });
      if (!staff || staff.status === 'deleted') return;
      const page = `pages/night/order-detail?id=${encodeURIComponent(payload.orderId)}`;
      const yuan = (payload.amountFen / 100).toFixed(2);
      const gzhCfg = await this.gzhConfig(payload.campusId);
      if (gzhCfg) {
        const bound = await this.resolveStaffGzhOpenid(
          staff.id,
          gzhCfg.appId,
          staff.gzhOpenid,
        );
        if (bound) {
          try {
            await this.sendGzhTemplate(
              bound,
              {
                character_string2: { value: payload.orderNo },
                amount3: { value: `¥${yuan}` },
                thing4: { value: payload.buildingName.slice(0, 20) },
                time5: { value: NotificationsService.fmtCn(new Date(), true) },
              },
              gzhCfg,
              deliveryConfig.appId,
              page,
              {
                scene: 'night-new-order',
                staffId: staff.id,
                orderId: payload.orderId,
              },
            );
          } catch (error) {
            this.logger.warn(
              `夜宵新单服务号通知失败（订阅消息照发）staff=${staff.id}: ${(error as Error).message}`,
            );
          }
        }
      }
      if (staff.openid) {
        await this.sendStaffSubscribe(
          staff.id,
          staff.openid,
          {
            thing6: {
              value: `${payload.buildingName}夜宵新单 ¥${yuan}`.slice(0, 20),
            },
            thing5: { value: '夜宵订单待接单' },
            thing9: { value: payload.buildingName.slice(0, 20) },
            name7: { value: deliveryConfig.brandName.slice(0, 20) },
            time8: { value: NotificationsService.fmtCn(new Date()) },
          },
          deliveryConfig,
          page,
        );
      }
    } catch (error) {
      this.logger.warn(
        `夜宵新单楼长通知失败（已忽略）: ${(error as Error).message}`,
      );
    }
  }

  /** 楼栋楼长通知（IKEAGE 双角色）：按订单地址楼栋匹配全部楼长/实习楼长，
   *  逐个走订阅消息（额度记账内部处理）；任何异常静默不阻塞履约。 */
  private async notifyBuildingManagers(
    orderId: string,
    subText: string,
    headline: (buildingName: string) => string,
    errorLabel: string,
  ): Promise<void> {
    try {
      const order = await this.db.order.findUnique({
        where: { id: orderId },
        select: {
          campusId: true,
          address: true,
          orderNo: true,
          payableAmount: true,
        },
      });
      if (!order) return;
      const deliveryConfig = await this.deliveryWechatConfig(order.campusId);
      if (!deliveryConfig) return;
      // IKXOTD：组织服务号配置（gzh 四项不齐 → null → 全员订阅消息，现状不变）
      const gzhCfg = await this.gzhConfig(order.campusId);
      const addr = (order.address ?? {}) as Record<string, unknown>;
      const buildingId = String(addr.buildingId ?? '');
      const buildingName = String(addr.buildingName ?? '');
      const room = String(addr.room ?? '');
      const where = dayManagerForBuilding(
        order.campusId,
        buildingId,
        buildingName,
      );
      if (!where) return;
      const managers = await this.db.staff.findMany({
        where,
        select: { id: true, role: true, openid: true, gzhOpenid: true },
      });
      if (!managers.length) return;
      const data = {
        thing6: { value: headline(buildingName).slice(0, 20) },
        thing5: { value: subText },
        thing9: { value: `${buildingName} ${room}`.trim().slice(0, 20) },
        name7: { value: deliveryConfig.brandName.slice(0, 20) },
        time8: { value: NotificationsService.fmtCn(new Date()) },
      };
      const gzhData = {
        character_string2: { value: order.orderNo },
        amount3: { value: `¥${((order.payableAmount ?? 0) / 100).toFixed(2)}` },
        thing4: {
          value: `${buildingName} ${room}`.trim().slice(0, 20) || '校园订单',
        },
        time5: { value: NotificationsService.fmtCn(new Date(), true) },
      };
      await Promise.all(
        managers.map(async (m) => {
          const page = `pages/task/detail?id=${encodeURIComponent(`task-${m.role}-${orderId}`)}`;
          if (gzhCfg) {
            // IKXOTD：服务号优先（绑定表 + 旧列垫片）——关注即可推、免额度；
            // 失败/未绑定回退订阅消息（与骑手派单同构）
            const boundOpenid = await this.resolveStaffGzhOpenid(
              m.id,
              gzhCfg.appId,
              m.gzhOpenid,
            );
            if (boundOpenid) {
              try {
                await this.sendGzhTemplate(
                  boundOpenid,
                  gzhData,
                  gzhCfg,
                  deliveryConfig.appId,
                  page,
                  {
                    scene:
                      subText === '骑手已到楼下'
                        ? 'manager-arrive'
                        : 'manager-depart',
                    staffId: m.id,
                    orderId,
                  },
                );
                return; // 服务号成功即触达，不发订阅消息
              } catch (error) {
                this.logger.warn(
                  `服务号楼长提醒失败回退订阅消息 staff=${m.id}: ${(error as Error).message}`,
                );
              }
            }
          }
          if (!m.openid) return;
          await this.sendStaffSubscribe(
            m.id,
            m.openid,
            data,
            deliveryConfig,
            page,
          );
        }),
      );
    } catch (error) {
      this.logger.warn(`${errorLabel}: ${(error as Error).message}`);
    }
  }

  /**
   * 夜宵售后申请通知楼长（IKXW9K）：用户提交售后 → 推送夜宵店楼长处理。
   * 收件人=夜宵店绑定的楼长（单点，非楼栋扫描）；双通道路由与楼长交接
   * 提醒同构——服务号优先（IKXLV5 绑定表+垫片），失败/未绑定回退订阅消息。
   */
  async notifyNightManagerAfterSale(orderId: string): Promise<void> {
    try {
      const order = await this.db.nightOrder.findUnique({
        where: { id: orderId },
        select: {
          orderNo: true,
          payableAmount: true,
          address: true,
          store: { select: { campusId: true, managerStaffId: true } },
        },
      });
      if (!order || !order.store.managerStaffId) return;
      const deliveryConfig = await this.deliveryWechatConfig(
        order.store.campusId,
      );
      if (!deliveryConfig) return;
      const gzhCfg = await this.gzhConfig(order.store.campusId);
      const manager = await this.db.staff.findFirst({
        where: {
          id: order.store.managerStaffId,
          campusId: order.store.campusId,
          role: 'building-manager',
          nightStores: { some: { orders: { some: { id: orderId } } } },
          status: { not: 'deleted' },
        },
        select: { id: true, openid: true, gzhOpenid: true },
      });
      if (!manager) return;
      const page = 'pages/night/aftersales';
      const addr = (order.address ?? {}) as Record<string, unknown>;
      const data = {
        thing6: { value: '收到新的售后申请' },
        thing5: { value: '用户申请售后，请及时处理' },
        thing9: { value: String(addr.buildingName ?? '').slice(0, 20) },
        name7: { value: deliveryConfig.brandName.slice(0, 20) },
        time8: { value: NotificationsService.fmtCn(new Date()) },
      };
      const gzhData = {
        character_string2: { value: order.orderNo },
        amount3: { value: `¥${((order.payableAmount ?? 0) / 100).toFixed(2)}` },
        thing4: { value: '收到新的售后申请' },
        time5: { value: NotificationsService.fmtCn(new Date(), true) },
      };
      if (gzhCfg) {
        const bound = await this.resolveStaffGzhOpenid(
          manager.id,
          gzhCfg.appId,
          manager.gzhOpenid,
        );
        if (bound) {
          try {
            await this.sendGzhTemplate(
              bound,
              gzhData,
              gzhCfg,
              deliveryConfig.appId,
              page,
              {
                scene: 'night-after-sale',
                staffId: manager.id,
                orderId,
              },
            );
            return; // 服务号成功即触达，不发订阅消息
          } catch (error) {
            this.logger.warn(
              `服务号售后通知失败回退订阅消息 staff=${manager.id}: ${(error as Error).message}`,
            );
          }
        }
      }
      if (!manager.openid) return;
      await this.sendStaffSubscribe(
        manager.id,
        manager.openid,
        data,
        deliveryConfig,
        page,
      );
    } catch (error) {
      this.logger.warn(
        `售后申请楼长通知失败（已忽略）: ${(error as Error).message}`,
      );
    }
  }

  /**
   * 北京时间格式化（订阅消息 time/date 字段展示用）。容器跑 UTC，订单客群在
   * 中国（湖工大），直接 +8 偏移避免引时区库；模板示例格式 "2020-09-24 11:20:56"。
   */
  private static fmtCn(date: Date, withSeconds = false): string {
    const t = new Date(date.getTime() + 8 * 3600_000);
    const iso = t.toISOString();
    return withSeconds
      ? iso.slice(0, 19).replace('T', ' ')
      : iso.slice(0, 16).replace('T', ' ');
  }

  /**
   * 微信 access_token：stable_token 模式（IKG9J2），带缓存与提前刷新。
   * IKKRMT：appid/secret 可注入（订单所属组织配置了 wxAppId/wxSecret 时传
   * 组织凭证——订阅消息按组织路由）；缺省 env（组织 A 现状，单 key 等价）。
   */
  private async wechatAccessToken(
    appId?: string | null,
    secret?: string | null,
  ): Promise<string> {
    const appid = appId || process.env.WX_APPID_USER;
    const appSecret = secret || process.env.WX_SECRET_USER;
    if (!appid || !appSecret) throw new Error('订阅消息小程序凭证未配置');
    const cached = this.wxTokens.get(appid);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    // IKG9J2：stable_token 有效期内返回同一张票——测试/生产同 appid 不再互踩
    const res = await fetch('https://api.weixin.qq.com/cgi-bin/stable_token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credential',
        appid,
        secret: appSecret,
        force_refresh: false,
      }),
    });
    const body = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      errcode?: number;
      errmsg?: string;
    };
    if (!body.access_token)
      throw new Error(`token ${body.errcode} ${body.errmsg}`);
    this.wxTokens.set(appid, {
      token: body.access_token,
      expiresAt: Date.now() + ((body.expires_in ?? 7200) - 300) * 1000,
    });
    return body.access_token;
  }

  /**
   * 短信兜底（预留接入点）：已送达/退款结果。服务商未定（阿里云/腾讯云短信），
   * SMS_ENABLED=true 时仅提示待接入；凭证就绪后在此实现真实发送。
   */
  private async sendSms(order: OrderPushContext, scene: string): Promise<void> {
    if (process.env.SMS_ENABLED !== 'true') {
      this.logger.debug(`短信渠道未启用，跳过 → ${order.orderNo} ${scene}`);
      return;
    }
    // TODO(短信服务商): 接入真实短信 SDK（需道哥提供服务商凭证与签名/模板）。
    this.logger.warn(
      `短信渠道已启用但服务商未接入，跳过 → ${order.orderNo} ${scene}`,
    );
  }

  /* ---------- 服务号派单推送（IKI3ZP）：关注即可推，订阅消息兜底 ---------- */

  /**
   * IKP34J：服务号 access_token 按 appId 分桶（照 deliveryTokens 模式）——
   * 组织自有服务号与 env 服务号（组织 A 历史配置）各持各的票，互不驱逐。
   */
  private gzhTokens = new Map<string, { token: string; expiresAt: number }>();

  /** env 服务号配置（WX_GZH_* 四项齐备才非 null）——组织 A 历史兼容路径。 */
  private envGzhConfig(): GzhWechatConfig | null {
    const appId = process.env.WX_GZH_APPID?.trim();
    const secret = process.env.WX_GZH_SECRET?.trim();
    const token = process.env.WX_GZH_TOKEN?.trim();
    const templateId = process.env.WX_GZH_TEMPLATE_ID?.trim();
    return appId && secret && token && templateId
      ? { appId, secret, token, templateId }
      : null;
  }

  /**
   * 服务号配置按组织路由（IKP34J）：campusId → 校区组织 → 组织行 gzh 四项
   * （gzhAppId/gzhSecret/gzhToken/gzhTemplateId）齐备 → 组织自有服务号；
   * 无组织归属或组织 A（env WX_GZH_* 本就属于旧平台组织）→ 回落 env，现状
   * 行为一字不变；**非 org-a 组织登记不全（四项缺任一）→ null**——服务号
   * 通道整体停发、静默降级订阅消息，绝不能拿组织 A 的服务号给组织 B 的
   * 骑手推送（同 deliveryWechatConfig 的停发铁律）。发送方 null 时跳过
   * 服务号通道，骑手仍走订阅消息兜底。
   */
  private async gzhConfig(
    campusId: string | null | undefined,
  ): Promise<GzhWechatConfig | null> {
    const organizationId = await campusOrganizationId(this.db, campusId);
    const org = organizationId
      ? await this.db.organization.findUnique({
          where: { id: organizationId },
          select: {
            id: true,
            gzhAppId: true,
            gzhSecret: true,
            gzhToken: true,
            gzhTemplateId: true,
          },
        })
      : null;
    if (org?.gzhAppId && org.gzhSecret && org.gzhToken && org.gzhTemplateId) {
      return {
        appId: org.gzhAppId,
        secret: org.gzhSecret,
        token: org.gzhToken,
        templateId: org.gzhTemplateId,
      };
    }
    if (org && org.id !== 'org-a') return null;
    return this.envGzhConfig();
  }

  /** 服务号 access_token（stable_token，按 appId 分桶缓存；与小程序票互不干扰）。 */
  private async gzhAccessToken(config: {
    appId: string;
    secret: string;
  }): Promise<string> {
    const cached = this.gzhTokens.get(config.appId);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    const res = await fetch('https://api.weixin.qq.com/cgi-bin/stable_token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credential',
        appid: config.appId,
        secret: config.secret,
        force_refresh: false,
      }),
    });
    const body = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      errcode?: number;
      errmsg?: string;
    };
    if (!body.access_token)
      throw new Error(`gzh token ${body.errcode} ${body.errmsg}`);
    this.gzhTokens.set(config.appId, {
      token: body.access_token,
      expiresAt: Date.now() + ((body.expires_in ?? 7200) - 300) * 1000,
    });
    return body.access_token;
  }

  /**
   * IKXLV5：服务号 AppID → 组织 id。组织行登记的 gzhAppId 直查；org-a 的
   * 服务号是 env 配置（组织行无 gzhAppId），按 env 值对上。查不到返回 null
   * （未知来源服务号的事件只验签不绑定）。
   */
  private async organizationIdByGzhAppId(
    appId: string,
  ): Promise<string | null> {
    const org = await this.db.organization.findFirst({
      where: { gzhAppId: appId },
      select: { id: true },
    });
    if (org) return org.id;
    if (appId && appId === process.env.WX_GZH_APPID?.trim()) return 'org-a';
    return null;
  }

  /**
   * IKXLV5：取员工在指定服务号下应使用的 gzh openid。权威查 StaffGzhBinding
   * （staffId + gzhAppId）；无行时回读旧列垫片（legacyOpenid，org-a 时期
   * 存量绑定/兼容写入值），仍无则 null → 调用方走订阅消息回退。
   */
  private async resolveStaffGzhOpenid(
    staffId: string,
    gzhAppId: string,
    legacyOpenid: string | null,
  ): Promise<string | null> {
    const binding = await this.db.staffGzhBinding.findUnique({
      where: { staffId_gzhAppId: { staffId, gzhAppId } },
      select: { gzhOpenid: true },
    });
    return binding?.gzhOpenid ?? legacyOpenid ?? null;
  }

  private async upsertUserGzhBinding(
    userId: string,
    gzhAppId: string,
    gzhOpenid: string,
    unionId: string,
  ): Promise<void> {
    await this.db.userGzhBinding.upsert({
      where: { userId_gzhAppId: { userId, gzhAppId } },
      create: { userId, gzhAppId, gzhOpenid, unionId },
      update: { gzhOpenid, unionId },
    });
  }

  /**
   * 查询 C 端用户当前校区对应的服务号关注状态与引导二维码：
   * - gzhQrcodeUrl：优先组织配置，org-a/无归属回落 env WX_GZH_QRCODE_URL 或平台默认二维码；
   * - gzhBound：是否已绑定本组织服务号（用于跑腿取件推送）。
   */
  async resolveUserGzhInfo(
    userId: string,
    campusId: string,
  ): Promise<{ gzhBound: boolean; gzhQrcodeUrl: string }> {
    const FALLBACK_QR =
      process.env.WX_GZH_QRCODE_URL?.trim() ||
      'https://static.buchuqin.com/uploads/2026/09/5baac03f-0cb7-42ad-a499-066ae779b85e.jpg';
    const [organizationId, cfg] = await Promise.all([
      campusOrganizationId(this.db, campusId),
      this.gzhConfig(campusId),
    ]);
    const org = organizationId
      ? await this.db.organization.findUnique({
          where: { id: organizationId },
          select: { id: true, gzhQrcodeUrl: true },
        })
      : null;
    const gzhQrcodeUrl =
      org?.gzhQrcodeUrl?.trim() ||
      (!org || org.id === 'org-a' ? FALLBACK_QR : '');
    let gzhBound = false;
    if (cfg && this.db.userGzhBinding) {
      const binding = await this.db.userGzhBinding
        .findUnique({
          where: { userId_gzhAppId: { userId, gzhAppId: cfg.appId } },
          select: { id: true },
        })
        .catch(() => null);
      gzhBound = !!binding;
    }
    return { gzhBound, gzhQrcodeUrl };
  }

  /**
   * 补齐老用户 unionId 并按需对账当前组织的服务号关注状态：
   * - code（uni.login）用于在不清 token 的前提下给存量用户静默补写 User.unionId；
   * - force=true（用户点击「我已关注，刷新状态」）触发本组织单飞对账（10s 冷却），兼容老粉丝与测试环境。
   */
  async syncUserGzhForCampus(
    userId: string,
    campusId: string,
    code?: string,
    force = false,
  ): Promise<{ gzhBound: boolean; gzhQrcodeUrl: string; hasUnionId: boolean }> {
    const [user, organizationId, cfg] = await Promise.all([
      this.db.user.findUnique({
        where: { id: userId },
        select: { id: true, openid: true, unionId: true },
      }),
      campusOrganizationId(this.db, campusId),
      this.gzhConfig(campusId),
    ]);
    let unionId = user?.unionId?.trim() || '';
    if (!unionId && code?.trim()) {
      try {
        const org = organizationId
          ? await this.db.organization.findUnique({
              where: { id: organizationId },
              select: { wxAppId: true, wxSecret: true },
            })
          : null;
        const appId =
          org?.wxAppId?.trim() ||
          (!organizationId || organizationId === 'org-a'
            ? process.env.WX_APPID_USER?.trim() ||
              process.env.WX_APPID?.trim() ||
              ''
            : '');
        const secret =
          org?.wxSecret?.trim() ||
          (!organizationId || organizationId === 'org-a'
            ? process.env.WX_SECRET_USER?.trim() ||
              process.env.WX_SECRET?.trim() ||
              ''
            : '');
        if (appId && secret) {
          const res = await fetch(
            `https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(secret)}&js_code=${encodeURIComponent(code.trim())}&grant_type=authorization_code`,
            { signal: AbortSignal.timeout(5000) },
          );
          const session = (await res.json()) as {
            openid?: string;
            unionid?: string;
            errcode?: number;
          };
          if (
            !session.errcode &&
            session.unionid &&
            (!user?.openid || !session.openid || session.openid === user.openid)
          ) {
            await this.db.user
              .update({
                where: { id: userId },
                data: { unionId: session.unionid },
              })
              .catch(() => undefined);
            unionId = session.unionid;
          }
        }
      } catch (error) {
        this.logger.warn(
          `补齐用户 unionId 失败（已忽略）user=${userId}: ${(error as Error).message}`,
        );
      }
    }

    if (cfg && unionId && this.db.userGzhBinding) {
      const existing = await this.db.userGzhBinding
        .findUnique({
          where: { userId_gzhAppId: { userId, gzhAppId: cfg.appId } },
          select: { id: true },
        })
        .catch(() => null);
      if (!existing) {
        // 先查本地员工绑定表是否有同一 unionId，零微信调用即可秒绑
        const staffHit = await this.db.staffGzhBinding
          .findFirst({
            where: { gzhAppId: cfg.appId, unionId },
            select: { gzhOpenid: true },
          })
          .catch(() => null);
        if (staffHit?.gzhOpenid) {
          await this.upsertUserGzhBinding(
            userId,
            cfg.appId,
            staffHit.gzhOpenid,
            unionId,
          ).catch(() => undefined);
        } else if (force) {
          await this.syncGzhBindings({
            organizationId: organizationId || 'org-a',
            force: true,
          });
        }
      }
    }

    const info = await this.resolveUserGzhInfo(userId, campusId);
    return { ...info, hasUnionId: !!unionId };
  }

  /**
   * 定时兜底对账服务号关注列表（每 10 分钟）：
   * 仅对开启跑腿的组织同步 C 端绑定，且带单飞锁与本地 unionId 跳过缓存。
   */
  @Cron('0 */10 * * * *')
  async scheduledGzhSync(): Promise<void> {
    await this.syncGzhBindings();
  }

  /**
   * 跑腿订单各节点统一向已关注服务号的下单人推送服务号模板消息，
   * 点击直达用户端小程序对应跑腿订单详情页。未配置或未关注时静默跳过。
   */
  async notifyParcelOrderProgress(
    order: {
      id: string;
      campusId: string;
      buyerId: string;
      stationName: string;
      buildingName: string;
      fee: number;
      discount: number;
    },
    stage:
      | 'accepted'
      | 'picked_up'
      | 'delivered'
      | 'completed'
      | 'released'
      | 'closed'
      | 'refunded'
      | 'resolved',
  ): Promise<void> {
    try {
      const cfg = await this.gzhConfig(order.campusId);
      if (!cfg || !this.db.userGzhBinding) return;
      const binding = await this.db.userGzhBinding.findUnique({
        where: {
          userId_gzhAppId: { userId: order.buyerId, gzhAppId: cfg.appId },
        },
        select: { gzhOpenid: true },
      });
      if (!binding?.gzhOpenid) {
        this.logger.log(
          `跑腿服务号推送跳过（用户未关注服务号）stage=${stage} order=${order.id} buyer=${order.buyerId}`,
        );
        return;
      }
      const organizationId = await campusOrganizationId(
        this.db,
        order.campusId,
      );
      const org = organizationId
        ? await this.db.organization.findUnique({
            where: { id: organizationId },
            select: { wxAppId: true },
          })
        : null;
      const userAppId =
        org?.wxAppId?.trim() ||
        process.env.WX_APPID_USER?.trim() ||
        process.env.WX_APPID?.trim() ||
        '';
      const templateId =
        process.env.WX_GZH_PARCEL_PICKUP_TEMPLATE_ID?.trim() || cfg.templateId;
      const payable = Math.max(0, order.fee - order.discount);
      const summaryByStage: Record<typeof stage, string> = {
        accepted: `已接单·正前往${order.stationName}`,
        picked_up: `已取件·正送往${order.buildingName}`,
        delivered: '已送达·请核验收货码',
        completed: '已完成·感谢使用跑腿服务',
        released: '已退回大厅·重新匹配中',
        closed: payable > 0 ? '订单已关闭·款项原路退回' : '跑腿订单已关闭',
        refunded: '已发起退款·请留意到账',
        resolved: '异常已处理·点击查看说明',
      };
      const summary = summaryByStage[stage].slice(0, 20);
      const payload = {
        character_string2: { value: order.id.slice(-16) },
        amount3: { value: `¥${(payable / 100).toFixed(2)}` },
        thing4: { value: summary },
        time5: { value: NotificationsService.fmtCn(new Date(), true) },
      };
      const attempts: Array<{ label: string; appId: string; page: string }> = [
        ...(userAppId
          ? [
              {
                label: 'detail',
                appId: userAppId,
                page: `pages/parcel/detail?id=${encodeURIComponent(order.id)}`,
              },
              {
                label: 'orders',
                appId: userAppId,
                page: 'pages/orders/index',
              },
            ]
          : []),
        { label: 'plain', appId: '', page: '' },
      ];
      let lastError: unknown;
      for (const attempt of attempts) {
        try {
          await this.sendGzhTemplate(
            binding.gzhOpenid,
            payload,
            { ...cfg, templateId },
            attempt.appId,
            attempt.page,
          );
          this.logger.log(
            `跑腿服务号推送成功 stage=${stage} tier=${attempt.label} order=${order.id} buyer=${order.buyerId}`,
          );
          return;
        } catch (error) {
          lastError = error;
          const msg = (error as Error).message || '';
          // 用户取关/无效openid/模板ID无效属于不可通过降级跳转修复的错误，直接终止
          if (/\b(43004|40003|40037)\b/.test(msg)) break;
          this.logger.warn(
            `跑腿服务号推送(${attempt.label})失败，准备降级重试 stage=${stage} order=${order.id}: ${msg}`,
          );
        }
      }
      this.logger.warn(
        `跑腿服务号推送最终失败（已忽略）stage=${stage} order=${order.id}: ${(lastError as Error)?.message || String(lastError)}`,
      );
    } catch (error) {
      this.logger.warn(
        `跑腿服务号推送失败（已忽略）stage=${stage} order=${order.id}: ${(error as Error).message}`,
      );
    }
  }

  /** 专职跑腿员超时自动派单提醒（优先走 UserGzhBinding，缺省按同 unionId 查 StaffGzhBinding 兜底，含 3 级自动降级）。 */
  async notifyParcelRunnerAssigned(
    order: {
      id: string;
      campusId: string;
      stationName: string;
      buildingName: string;
      reward: number;
    },
    runnerId: string,
  ): Promise<void> {
    try {
      const cfg = await this.gzhConfig(order.campusId);
      if (!cfg) return;
      let gzhOpenid: string | null = null;
      if (this.db.userGzhBinding) {
        const ub = await this.db.userGzhBinding
          .findUnique({
            where: {
              userId_gzhAppId: { userId: runnerId, gzhAppId: cfg.appId },
            },
            select: { gzhOpenid: true },
          })
          .catch(() => null);
        gzhOpenid = ub?.gzhOpenid ?? null;
      }
      if (!gzhOpenid && this.db.staffGzhBinding) {
        const u = await this.db.user.findUnique({
          where: { id: runnerId },
          select: { unionId: true },
        });
        if (u?.unionId) {
          const sb = await this.db.staffGzhBinding
            .findFirst({
              where: { gzhAppId: cfg.appId, unionId: u.unionId },
              select: { gzhOpenid: true },
            })
            .catch(() => null);
          gzhOpenid = sb?.gzhOpenid ?? null;
        }
      }
      if (!gzhOpenid) {
        this.logger.log(
          `跑腿专职派单服务号推送跳过（专职未关注服务号）order=${order.id} runner=${runnerId}`,
        );
        return;
      }
      const organizationId = await campusOrganizationId(
        this.db,
        order.campusId,
      );
      const org = organizationId
        ? await this.db.organization.findUnique({
            where: { id: organizationId },
            select: { wxAppId: true },
          })
        : null;
      const userAppId =
        org?.wxAppId?.trim() ||
        process.env.WX_APPID_USER?.trim() ||
        process.env.WX_APPID?.trim() ||
        '';
      const templateId =
        process.env.WX_GZH_PARCEL_PICKUP_TEMPLATE_ID?.trim() || cfg.templateId;
      const summary = `专职派单·前往${order.stationName}取件`.slice(0, 20);
      const payload = {
        character_string2: { value: order.id.slice(-16) },
        amount3: { value: `¥${(Math.max(0, order.reward) / 100).toFixed(2)}` },
        thing4: { value: summary },
        time5: { value: NotificationsService.fmtCn(new Date(), true) },
      };
      const attempts: Array<{ label: string; appId: string; page: string }> = [
        ...(userAppId
          ? [
              {
                label: 'detail',
                appId: userAppId,
                page: `pages/parcel/detail?id=${encodeURIComponent(order.id)}`,
              },
              { label: 'orders', appId: userAppId, page: 'pages/orders/index' },
            ]
          : []),
        { label: 'plain', appId: '', page: '' },
      ];
      for (const attempt of attempts) {
        try {
          await this.sendGzhTemplate(
            gzhOpenid,
            payload,
            { ...cfg, templateId },
            attempt.appId,
            attempt.page,
            { scene: 'parcel-auto-assign', orderId: order.id },
          );
          this.logger.log(
            `跑腿专职派单服务号推送成功 tier=${attempt.label} order=${order.id} runner=${runnerId}`,
          );
          return;
        } catch (error) {
          const msg = (error as Error).message || '';
          if (/\b(43004|40003|40037)\b/.test(msg)) break;
        }
      }
    } catch (error) {
      this.logger.warn(
        `跑腿专职派单服务号推送失败（已忽略）order=${order.id} runner=${runnerId}: ${(error as Error).message}`,
      );
    }
  }

  /** 兼容别名：拍照取件节点推送。 */
  async notifyParcelPickedUp(order: {
    id: string;
    campusId: string;
    buyerId: string;
    stationName: string;
    buildingName: string;
    fee: number;
    discount: number;
  }): Promise<void> {
    return this.notifyParcelOrderProgress(order, 'picked_up');
  }

  /** IKXLV5：绑定 upsert + 旧列兼容写（垫片数据源保持最新）。 */
  private async upsertStaffGzhBinding(
    staffId: string,
    gzhAppId: string,
    gzhOpenid: string,
    unionId: string,
  ): Promise<void> {
    await this.db.staffGzhBinding.upsert({
      where: { staffId_gzhAppId: { staffId, gzhAppId } },
      create: { staffId, gzhAppId, gzhOpenid, unionId },
      update: { gzhOpenid, unionId },
    });
    // 旧列兼容写：唯一约束已放开，多组织下覆盖式写入无害（垫片口径）
    await this.db.staff
      .update({ where: { id: staffId }, data: { gzhOpenid } })
      .catch(() => undefined);
  }

  /**
   * 回调候选 Token 遍历（IKP34J 多租户）：env WX_GZH_TOKEN（组织 A 历史配置）
   * + 全部组织行非空 gzhToken。对签 = sha1(sort(token,timestamp,nonce))，本地
   * 哈希零成本——谁命中谁的配置生效（拿命中者的 appId/secret 换 access_token
   * 拉 unionid）；组织行只配了 Token 未配齐 appId/secret 时仅参与验签，命中后
   * 无法换取票据（记 warn 跳过 user/info）。DB 异常降级为仅 env 候选。
   */
  private async gzhTokenCandidates(): Promise<
    Array<{ token: string; appId: string | null; secret: string | null }>
  > {
    const candidates: Array<{
      token: string;
      appId: string | null;
      secret: string | null;
    }> = [];
    const envToken = process.env.WX_GZH_TOKEN?.trim();
    if (envToken)
      candidates.push({
        token: envToken,
        appId: process.env.WX_GZH_APPID?.trim() ?? null,
        secret: process.env.WX_GZH_SECRET?.trim() ?? null,
      });
    try {
      const orgs = await this.db.organization.findMany({
        where: { gzhToken: { not: null } },
        select: {
          gzhToken: true,
          gzhAppId: true,
          gzhSecret: true,
        },
      });
      for (const o of orgs) {
        if (o.gzhToken)
          candidates.push({
            token: o.gzhToken,
            appId: o.gzhAppId,
            secret: o.gzhSecret,
          });
      }
    } catch (error) {
      this.logger.warn(
        `回调候选组织 Token 加载失败（仅 env 兜底）: ${(error as Error).message}`,
      );
    }
    return candidates;
  }

  /**
   * 服务号回调入口（IKI3ZP；IKP34J 多租户）：
   * - GET：URL 有效性验证——候选 Token（env + 全组织 gzhToken）逐个对签
   *   sha1(sort(token,timestamp,nonce))，命中即原样回 echostr，全部不中 403
   * - POST：事件推送 XML——subscribe/unsubscribe 按 openid 查 unionid 匹配
   *   Staff.unionId 自动绑定/解绑 gzhOpenid（unionid 跨服务号通用，同开放
   *   平台）。命中后始终回 'success'（非 200 微信会重试）。
   */
  async handleGzhCallback(
    query: Record<string, string>,
    rawBody: string,
  ): Promise<string> {
    const { signature, timestamp, nonce, echostr } = query;
    if (!signature || !timestamp || !nonce) return 'bad request';
    const hit = (await this.gzhTokenCandidates()).find(
      (c) =>
        createHash('sha1')
          .update([c.token, timestamp, nonce].sort().join(''))
          .digest('hex') === signature,
    );
    if (!hit) throw new ForbiddenException('signature mismatch');
    if (echostr) return echostr; // GET 验证
    // POST 事件：固定结构 XML，正则提取（不引 XML 依赖）
    const pick = (tag: string) => {
      const m =
        rawBody.match(new RegExp(`<${tag}><!\\[CDATA\\[([^\\]]*)\\]\\]>`)) ??
        rawBody.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
      return m?.[1] ?? '';
    };
    const openid = pick('FromUserName');
    const event = pick('Event');
    if (!openid) return 'success';
    if (event === 'subscribe') {
      try {
        if (!hit.appId || !hit.secret)
          throw new Error('命中组织的 gzhAppId/gzhSecret 未配齐，无法换票');
        const token_ = await this.gzhAccessToken({
          appId: hit.appId,
          secret: hit.secret,
        });
        const res = await fetch(
          `https://api.weixin.qq.com/cgi-bin/user/info?access_token=${token_}&openid=${openid}&lang=zh_CN`,
          { signal: AbortSignal.timeout(5000) },
        );
        const info = (await res.json()) as { unionid?: string };
        if (info.unionid) {
          // IKXLV5：按「来源服务号 + unionid + 组织校区」匹配员工——同一微信
          // 在多个组织做员工时，本服务号的事件只绑本组织的工号
          const organizationId = await this.organizationIdByGzhAppId(hit.appId);
          const staff = organizationId
            ? await this.db.staff.findFirst({
                where: {
                  unionId: info.unionid,
                  campus: { organizationId },
                },
                select: { id: true },
              })
            : null;
          if (staff)
            await this.upsertStaffGzhBinding(
              staff.id,
              hit.appId,
              openid,
              info.unionid,
            );
          if (this.db.userGzhBinding) {
            const matchedUsers = await this.db.user
              .findMany({
                where: {
                  unionId: info.unionid,
                  ...(organizationId ? { campus: { organizationId } } : {}),
                },
                select: { id: true },
              })
              .catch(() => []);
            for (const u of matchedUsers) {
              await this.upsertUserGzhBinding(
                u.id,
                hit.appId,
                openid,
                info.unionid,
              ).catch(() => undefined);
            }
          }
          this.logger.log(
            `服务号关注：openid=${openid.slice(0, 8)}… unionid 匹配 ${staff ? '成功' : '无员工（该组织下未用工号绑定过小程序）'}`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `服务号关注绑定失败（已忽略）: ${(error as Error).message}`,
        );
      }
    } else if (event === 'unsubscribe') {
      // IKXLV5：按来源服务号精确解绑，其他组织的绑定不受影响；
      // 旧列匹配时一并清（垫片口径保持一致）
      if (hit.appId) {
        await this.db.staffGzhBinding
          .deleteMany({ where: { gzhAppId: hit.appId, gzhOpenid: openid } })
          .catch(() => undefined);
        if (this.db.userGzhBinding) {
          await this.db.userGzhBinding
            .deleteMany({ where: { gzhAppId: hit.appId, gzhOpenid: openid } })
            .catch(() => undefined);
        }
      }
      await this.db.staff.updateMany({
        where: { gzhOpenid: openid },
        data: { gzhOpenid: null },
      });
    }
    return 'success';
  }

  /**
   * 服务号模板消息发送（IKI3ZP；IKP34J 按组织路由）：关注即可推，无额度
   * 概念；模板取命中配置（组织行或 env），miniprogram 字段跳履约小程序
   * 任务页（要求同开放平台，已确认）。失败抛错由调用方回退。
   *
   * 道哥 2026-12-08：成功也记一条日志。此前只有失败才留痕，排查「服务号
   * 推送没有了」时无法区分「都成功了」和「根本没触发」（大雄排查实证：
   * 日志里 0 条，实测通道正常）。成功打 INFO（含场景与员工，便于按人核对），
   * 失败仍由调用方打 WARN——两条对称，grep 同一个 scene 前缀即可看全貌。
   * openid 只记前 8 位（足以定位到人，不整段落日志）。
   */
  private async sendGzhTemplate(
    openid: string,
    data: Record<string, { value: string }>,
    config: GzhWechatConfig,
    deliveryAppId: string,
    page = 'pages/tasks/index',
    scene: { scene: string; staffId?: string; orderId?: string } = {
      scene: 'unknown',
    },
  ): Promise<void> {
    const token = await this.gzhAccessToken(config);
    const bodyPayload: Record<string, unknown> = {
      touser: openid,
      template_id: config.templateId,
      data,
    };
    if (deliveryAppId) {
      bodyPayload.miniprogram = {
        appid: deliveryAppId,
        pagepath: page,
      };
    }
    const res = await fetch(
      `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${token}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(6000),
      },
    );
    const body = (await res.json()) as {
      errcode?: number;
      errmsg?: string;
      msgid?: string | number;
    };
    if (body.errcode !== 0)
      throw new Error(`gzh send ${body.errcode} ${body.errmsg}`);
    // 道哥 2026-12-08：成功留痕（此前只有失败才打日志，无法区分「都成功」与「没触发」）
    this.logger.log(
      `服务号消息已发送 scene=${scene.scene}` +
        ` staff=${scene.staffId ?? '-'} order=${scene.orderId ?? '-'}` +
        ` openid=${openid.slice(0, 8)}… appid=${config.appId}` +
        ` msgid=${body.msgid ?? '-'}`,
    );
  }

  /**
   * 服务号绑定对账（IKI3ZP 时序缝隙兜底）：code2session 只在用户已关注
   * 服务号时返回 unionid——「先绑定后关注」的骑手，关注事件到达时
   * Staff.unionId 还是空，匹配不上即漏绑。此兜底拉服务号关注者全量列表，
   * 逐个查 unionid 匹配员工表补绑。
   * IKXLV5：遍历 env（org-a）+ 全部 gzh 凭证配齐的组织，逐组织对账——
   * 每个服务号的关注者只匹配该组织校区的员工，补绑写入 StaffGzhBinding
   * （+旧列兼容写）。触发时机：登录补录 unionId 后 fire-and-forget；
   * 骑手量级小（几十人/组织），user/info 调用量可控。
   */
  async syncGzhBindings(options?: {
    organizationId?: string;
    force?: boolean;
  }): Promise<void> {
    const scopeKey = options?.organizationId || '__all__';
    const running = this.gzhSyncPromises.get(scopeKey);
    if (running) return running;
    const cooldown = options?.force ? 10_000 : 60_000;
    const last = this.lastGzhSyncByOrg.get(scopeKey) ?? 0;
    if (Date.now() - last < cooldown) return;
    this.lastGzhSyncByOrg.set(scopeKey, Date.now());
    const task = this.runSyncGzhBindings(options?.organizationId).finally(
      () => {
        this.gzhSyncPromises.delete(scopeKey);
      },
    );
    this.gzhSyncPromises.set(scopeKey, task);
    return task;
  }

  private async runSyncGzhBindings(onlyOrgId?: string): Promise<void> {
    const configs: Array<{
      appId: string;
      secret: string;
      organizationId: string;
      parcelEnabled: boolean;
    }> = [];
    const seenAppIds = new Set<string>();
    try {
      const orgs = await this.db.organization.findMany({
        where: {
          ...(onlyOrgId ? { id: onlyOrgId } : {}),
          gzhAppId: { not: null },
          gzhSecret: { not: null },
          gzhToken: { not: null },
          gzhTemplateId: { not: null },
        },
        select: {
          id: true,
          gzhAppId: true,
          gzhSecret: true,
          parcelEnabled: true,
        },
      });
      for (const o of orgs) {
        if (o.gzhAppId && o.gzhSecret && !seenAppIds.has(o.gzhAppId)) {
          seenAppIds.add(o.gzhAppId);
          configs.push({
            appId: o.gzhAppId,
            secret: o.gzhSecret,
            organizationId: o.id,
            parcelEnabled: o.parcelEnabled === true,
          });
        }
      }
    } catch (error) {
      this.logger.warn(
        `对账组织配置加载失败（仅 env 兜底）: ${(error as Error).message}`,
      );
    }
    const envCfg = this.envGzhConfig();
    if (
      envCfg &&
      (!onlyOrgId || onlyOrgId === 'org-a') &&
      !seenAppIds.has(envCfg.appId)
    ) {
      const orgA = await this.db.organization
        .findUnique({ where: { id: 'org-a' }, select: { parcelEnabled: true } })
        .catch(() => null);
      seenAppIds.add(envCfg.appId);
      configs.push({
        appId: envCfg.appId,
        secret: envCfg.secret,
        organizationId: 'org-a',
        parcelEnabled: orgA?.parcelEnabled === true,
      });
    }
    let bound = 0;
    for (const cfg of configs) {
      try {
        const token = await this.gzhAccessToken({
          appId: cfg.appId,
          secret: cfg.secret,
        });
        const openids: string[] = [];
        let next = '';
        // 分页拉全量关注者（每页最多 10000）
        for (let i = 0; i < 10; i++) {
          const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/user/get?access_token=${token}${next ? `&next_openid=${next}` : ''}`,
            { signal: AbortSignal.timeout(6000) },
          );
          const body = (await res.json()) as {
            count?: number;
            data?: { openid?: string[] };
            next_openid?: string;
            errcode?: number;
          };
          openids.push(...(body.data?.openid ?? []));
          if (!body.next_openid || !body.count) break;
          next = body.next_openid;
        }
        // 按 500 条分批预取已绑定记录，消除逐 openid 双 findUnique N+1
        const CHUNK_SIZE = 500;
        for (let offset = 0; offset < openids.length; offset += CHUNK_SIZE) {
          const chunk = openids.slice(offset, offset + CHUNK_SIZE);
          const [staffBindings, userBindings] = await Promise.all([
            this.db.staffGzhBinding.findMany({
              where: { gzhAppId: cfg.appId, gzhOpenid: { in: chunk } },
              select: { id: true, gzhOpenid: true, unionId: true },
            }),
            cfg.parcelEnabled && this.db.userGzhBinding
              ? this.db.userGzhBinding
                  .findMany({
                    where: { gzhAppId: cfg.appId, gzhOpenid: { in: chunk } },
                    select: { id: true, gzhOpenid: true, unionId: true },
                  })
                  .catch(() => [])
              : Promise.resolve([]),
          ]);
          const staffByOpenid = new Map(
            staffBindings.map((b) => [b.gzhOpenid, b]),
          );
          const userByOpenid = new Map(
            userBindings.map((b) => [b.gzhOpenid, b]),
          );
          for (const openid of chunk) {
            const knownStaff = staffByOpenid.get(openid) ?? null;
            const knownUser = userByOpenid.get(openid) ?? null;
            // 未开启跑腿的组织保持原策略：员工已绑即跳过；已开启跑腿的组织任一侧已绑即用本地 unionId 补绑，不再重复调微信 user/info
            if (!cfg.parcelEnabled && knownStaff) continue;
            if (knownStaff && knownUser) continue;
            let unionId = knownStaff?.unionId || knownUser?.unionId || '';
            if (!unionId) {
              const res = await fetch(
                `https://api.weixin.qq.com/cgi-bin/user/info?access_token=${token}&openid=${openid}&lang=zh_CN`,
                { signal: AbortSignal.timeout(5000) },
              );
              const info = (await res.json()) as {
                unionid?: string;
                subscribe?: number;
              };
              if (!info.unionid || info.subscribe !== 1) continue;
              unionId = info.unionid;
            }
            if (!knownStaff) {
              const staff = await this.db.staff.findFirst({
                where: {
                  unionId,
                  campus: { organizationId: cfg.organizationId },
                },
                select: { id: true },
              });
              if (staff) {
                await this.upsertStaffGzhBinding(
                  staff.id,
                  cfg.appId,
                  openid,
                  unionId,
                );
                bound++;
              }
            }
            if (cfg.parcelEnabled && !knownUser && this.db.userGzhBinding) {
              const matchedUsers = await this.db.user
                .findMany({
                  where: {
                    unionId,
                    campus: { organizationId: cfg.organizationId },
                  },
                  select: { id: true },
                })
                .catch(() => []);
              for (const u of matchedUsers) {
                await this.upsertUserGzhBinding(
                  u.id,
                  cfg.appId,
                  openid,
                  unionId,
                ).catch(() => undefined);
                bound++;
              }
            }
          }
        }
      } catch (error) {
        this.logger.warn(
          `服务号绑定对账失败（已忽略，继续下一组织）appId=${cfg.appId}: ${(error as Error).message}`,
        );
      }
    }
    if (bound) this.logger.log(`服务号绑定对账完成：新补绑 ${bound}`);
  }

  /**
   * 派单消息服务号模板数据（IKI3ZP）：类目模板「新订单通知」（编号 42995），
   * 字段 character_string2=订单编号 / amount3=订单金额 / thing4=客户姓名 /
   * time5=下单时间。
   */
  private gzhDispatchData(order: {
    orderNo: string;
    payableAmount: number;
    address: unknown;
  }): Record<string, { value: string }> {
    const addr = (order.address ?? {}) as Record<string, unknown>;
    return {
      character_string2: { value: order.orderNo },
      amount3: { value: `¥${(order.payableAmount / 100).toFixed(2)}` },
      thing4: { value: String(addr.contactName ?? '客户').slice(0, 20) },
      time5: { value: NotificationsService.fmtCn(new Date(), true) },
    };
  }
}
