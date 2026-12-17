import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  createSign,
  createVerify,
  createDecipheriv,
  randomUUID,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaService } from '../database/prisma.service';
import { BusinessService } from '../business/business.service';
import { campusWechatConfig, normalizePem } from '../common/wechat-org';
import type { OrderPayHooks } from '../business/order-pay-hooks';

/** 微信支付 v3 商户 API 主机（下单/证书下载都走这里，不是 api.weixin.qq.com）。 */
const WX_PAY_HOST = 'https://api.mch.weixin.qq.com';

/** 支付通知 URL 派生退款通知 URL，避免多组织配置再增加一套易漂移字段。 */
export function refundNotifyUrl(paymentNotifyUrl: string) {
  let url: URL;
  try {
    url = new URL(paymentNotifyUrl);
  } catch {
    throw new BadRequestException('微信支付回调地址配置错误');
  }
  url.pathname = url.pathname.endsWith('/wechat/notify')
    ? url.pathname.replace(/\/wechat\/notify$/, '/wechat/refund-notify')
    : `${url.pathname.replace(/\/$/, '')}/refund-notify`;
  return url.toString();
}

/**
 * 微信退款请求已发出，但本地无法确认微信是否受理。
 * 这与微信明确返回业务拒绝不同：调用方必须保持订单锁定，
 * 并使用同一 out_refund_no 查单，不得回滚订单继续履约。
 */
export class WechatRefundOutcomeUnknownError extends Error {
  constructor() {
    super('微信退款受理结果待确认');
    this.name = 'WechatRefundOutcomeUnknownError';
  }
}

/**
 * 微信支付公钥 PEM 清理（2026-10-16）：trim + 剥 compose env_file 残留的
 * 首尾引号 + 单行 \n 转义还原。清理后不含 BEGIN 行的（抄错文件/空占位）
 * 返回 null——残留引号的 PEM 喂 createPublicKey 会炸 ERR_OSSL_UNSUPPORTED
 * （测试环境实证，原实现组织 A 回调同样被炸）。
 */
function cleanWxPayPublicKey(raw?: string | null): string | null {
  if (!raw) return null;
  let key = raw.trim();
  if (key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1);
  if (key.includes('\\n')) key = key.replaceAll('\\n', '\n');
  key = key.trim();
  return key.includes('BEGIN PUBLIC KEY') ? key : null;
}

/**
 * 微信支付凭证统一形态（IKKRMT 按组织路由）：
 * - 组织 B：Organization 行微信 7 字段齐备 → 独立商户号 + 独立 AppID
 *   （ADR-0001 决策 1 钉死：独立经营主体，资金彻底隔离，组织 A env 冻结）
 * - 组织 A / 未命中组织配置：env 兜底（现状行为一字不变）
 * organizationId 仅组织配置携带（订阅消息模板路由用），env 路径无此字段。
 */
interface WxPayCreds {
  appId: string;
  mchId: string;
  apiV3Key: string;
  serialNo: string;
  privateKey: string;
  notifyUrl: string;
  organizationId?: string;
}

export interface WechatTrade {
  out_trade_no?: string;
  trade_state?: string;
  transaction_id?: string;
  /** 微信支付成功时间（rfc3339），仅 trade_state=SUCCESS 时有值 */
  success_time?: string;
  appid?: string;
  mchid?: string;
  amount?: { total?: number; currency?: string };
}

/**
 * 夜宵支付成功处理器（IKSW1F）：PaymentsService 回调验签/解密后的业务分发口，
 * 由 night 模块实现并注册（setter 注入防循环依赖）。outTradeNo 前缀路由：
 * YX*=夜宵订单支付、ND*=楼长押金缴纳。实现必须幂等。
 */
export interface NightPaymentHandler {
  onPaid(outTradeNo: string, transactionId?: string): Promise<void>;
}

/**
 * 晚到支付处理器（IKY6QE）：订单已关闭（超时/用户取消）后微信才通知收款成功。
 * 由 AdminService 实现并注册（setter 注入，避免 admin ↔ payments 循环依赖）：
 * 记录支付事实（paidAt + 交易单号）并自动全额原路退款。实现必须幂等。
 */
export interface LatePaymentHandler {
  handleLatePayment(
    order: {
      id: string;
      userId: string;
      orderNo: string;
      campusId: string;
      payableAmount: number;
      statusText: string;
    },
    transactionId: string | null,
  ): Promise<void>;
}

/** 微信 v3 time_expire 要求的北京时间格式：yyyy-MM-DDTHH:mm:ss+08:00 */
function rfc3339Beijing(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(
    shifted.getUTCDate(),
  )}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(
    shifted.getUTCSeconds(),
  )}+08:00`;
}

/**
 * 微信支付后端（IK8W5I → ADR-0004 真实化）：
 * - 组织 A env 兜底：WX_APPID_USER + WX_MCH_ID/WX_APIV3_KEY/WX_SERIAL_NO/
 *   WX_PRIVATE_KEY(_PATH)/WX_NOTIFY_URL 齐备才可用；缺失且订单未命中组织
 *   配置时 prepay/notify 一律 501，无 mock 回退（演示支付通道 POST
 *   /orders/:id/pay 已随 ADR-0004 删除）。
 * - IKKRMT 支付路由：下单/查单/退款/退款查询按订单所属组织（campusId →
 *   organizationId → Organization 行微信配置）取凭证；组织行配置不齐 →
 *   env（组织 A 现状）。
 * - 回调 /payments/wechat/notify：平台证书验签（Wechatpay-Signature，防伪造
 *   回调）+ 时间戳防重放 + APIv3 AES-256-GCM 解密（密钥按组织路由，见
 *   notify 内注释）+ business.pay 条件更新幂等。
 */
@Injectable()
export class PaymentsService implements OrderPayHooks {
  private readonly logger = new Logger(PaymentsService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly business: BusinessService,
  ) {
    // IKY6QE：向 BusinessService 注册支付钩子（关单前查微信、关单后通知微信
    // 关闭订单）。setter 注入方向与 payments → business 的既有依赖一致，不成环；
    // 单测里 business 为桩时静默跳过（无钩子路径）。
    business.registerPayHooks?.(this);
  }
  /**
   * 夜宵支付处理器（IKSW1F）：setter 注入（NightOrderService 构造时注册），
   * 避免 payments ↔ night 模块循环依赖。回调命中 YX/ND 前缀商户单号时分发；
   * 实现方必须幂等（重复回调只落账一次）。
   */
  private nightHandler: NightPaymentHandler | null = null;
  registerNightPaymentHandler(handler: NightPaymentHandler) {
    this.nightHandler = handler;
  }
  private parcelHandler?: {
    paid: (trade: WechatTrade) => Promise<void>;
    refund: (refundNo: string) => Promise<void>;
  };

  registerParcelHandler(
    handler: NonNullable<PaymentsService['parcelHandler']>,
  ) {
    this.parcelHandler = handler;
  }

  async parcelMerchant(campusId: string) {
    const creds = await this.campusCreds(campusId);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    return { appId: creds.appId, merchantId: creds.mchId };
  }

  async parcelPrepay(
    campusId: string,
    trade: {
      id: string;
      amount: number;
      appId: string;
      merchantId: string;
      expiresAt: Date;
    },
    openid: string,
  ) {
    const creds = await this.campusCreds(campusId);
    if (
      !creds ||
      creds.mchId !== trade.merchantId ||
      creds.appId !== trade.appId
    )
      throw new BadRequestException('原支付商户配置已变化');
    return this.jsapiPrepay(creds, {
      outTradeNo: trade.id,
      amount: trade.amount,
      description: '校园跑腿服务',
      openid,
      timeExpire: trade.expiresAt,
    });
  }

  async parcelTradeState(
    campusId: string,
    trade: { id: string; merchantId: string; appId: string },
  ) {
    const creds = await this.campusCreds(campusId);
    if (
      !creds ||
      creds.mchId !== trade.merchantId ||
      creds.appId !== trade.appId
    )
      throw new BadRequestException('原支付商户配置已变化');
    return this.queryWechatTrade(trade.id, creds, true);
  }

  async dispatchParcelRefund(refundNo: string) {
    if (!refundNo.startsWith('PFR')) return false;
    if (!this.parcelHandler)
      throw new HttpException(
        '跑腿退款服务尚未就绪',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    await this.parcelHandler.refund(refundNo);
    return true;
  }
  /** 晚到支付处理器（IKY6QE）：AdminService 构造时注册。 */
  private latePaymentHandler: LatePaymentHandler | null = null;
  registerLatePaymentHandler(handler: LatePaymentHandler) {
    this.latePaymentHandler = handler;
  }
  /** 预下单最小剩余支付时间：不足则不再发起支付（微信要求失效时间留足余量，用户也来不及完成）。 */
  static readonly PREPAY_MIN_REMAINING_MS = 60_000;
  private privateKeyCache: string | null = null;
  /** 微信平台证书缓存：serialNo → PEM（验签用），未知序列号时刷新一次。 */
  private platformCerts = new Map<string, string>();
  private platformCertsFetchedAt = 0;

  /** 支付商户侧配置是否齐备（不齐备 → prepay/notify 501）。 */
  configured() {
    return Boolean(
      process.env.WX_APPID_USER &&
      process.env.WX_MCH_ID &&
      process.env.WX_APIV3_KEY &&
      process.env.WX_SERIAL_NO &&
      (process.env.WX_PRIVATE_KEY_PATH || process.env.WX_PRIVATE_KEY) &&
      process.env.WX_NOTIFY_URL,
    );
  }
  /** env 凭证（组织 A 兜底路径）；未配置返回 null。 */
  private envCreds(): WxPayCreds | null {
    if (!this.configured()) return null;
    return {
      appId: process.env.WX_APPID_USER!,
      mchId: process.env.WX_MCH_ID!,
      apiV3Key: process.env.WX_APIV3_KEY!,
      serialNo: process.env.WX_SERIAL_NO!,
      privateKey: normalizePem(this.envPrivateKey()),
      notifyUrl: process.env.WX_NOTIFY_URL!,
    };
  }
  private envPrivateKey() {
    if (this.privateKeyCache) return this.privateKeyCache;
    const pem = process.env.WX_PRIVATE_KEY
      ? process.env.WX_PRIVATE_KEY
      : readFileSync(process.env.WX_PRIVATE_KEY_PATH!, 'utf8');
    this.privateKeyCache = pem;
    return pem;
  }
  /** 校区 → 微信支付凭证：组织行配置齐备用组织（组织 B 独立商户号），
   *  否则 env 兜底（组织 A 现状）；两边都不齐返回 null。 */
  private async campusCreds(
    campusId?: string | null,
  ): Promise<WxPayCreds | null> {
    const org = await campusWechatConfig(this.db, campusId);
    if (org)
      return {
        appId: org.appId,
        mchId: org.mchId,
        apiV3Key: org.apiV3Key,
        serialNo: org.serialNo,
        privateKey: org.privateKey,
        notifyUrl: org.notifyUrl,
        organizationId: org.organizationId,
      };
    return this.envCreds();
  }
  /** 商户单号 → 订单 → 校区 → 凭证（查单/退款路由；订单不存在回落 env）。 */
  private async orderCreds(orderNo: string): Promise<WxPayCreds | null> {
    const order = await this.db.order.findUnique({
      where: { orderNo },
      select: { campusId: true },
    });
    return this.campusCreds(order?.campusId);
  }
  /** 退款单号（=Refund.id）→ 原订单 → 凭证；退款按**原订单所属组织**路由，
   *  不接受任何请求参数切换（IKKRMT AC：退款商户号与原收款商户号必须一致，
   *  否则微信侧「订单不属于该商户」直接失败）。 */
  private async refundCreds(refundNo: string): Promise<WxPayCreds | null> {
    const refund = await this.db.refund.findUnique({
      where: { id: refundNo },
      select: { order: { select: { campusId: true } } },
    });
    return this.campusCreds(refund?.order.campusId);
  }
  /** 微信支付 v3 请求签名（商户私钥 SHA256withRSA，私钥按组织路由）。 */
  private sign(message: string, privateKey: string) {
    const signer = createSign('RSA-SHA256');
    signer.update(message);
    return signer.sign(privateKey, 'base64');
  }
  private authorization(
    method: string,
    urlPath: string,
    body: string,
    creds: WxPayCreds,
  ) {
    const timestamp = Math.floor(Date.now() / 1000).toString(),
      nonce = randomUUID().replace(/-/g, ''),
      signature = this.sign(
        `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`,
        creds.privateKey,
      );
    return `WECHATPAY2-SHA256-RSA2048 mchid="${creds.mchId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${creds.serialNo}",signature="${signature}"`;
  }

  /**
   * JSAPI 统一下单：返回小程序 wx.requestPayment 所需参数。
   * 未配置商户参数（订单未命中组织配置且 env 不齐）→ 501 硬错误
   * （ADR-0004：不再有 mock 演示通道）。
   * IKKRMT 支付路由：按订单 campusId → organizationId 取组织凭证——组织 B
   * 用组织 AppID/独立商户号/组织证书签名，回调 URL 用组织 notifyDomain；
   * 组织行配置不齐（组织 A 现状）→ env 逻辑一字不变。
   */
  async prepay(userId: string, orderId: string) {
    const order = await this.db.order.findFirst({
      where: { id: orderId, userId },
    });
    if (!order) throw new NotFoundException('订单不存在');
    if (order.status !== 'pending-payment')
      throw new BadRequestException('当前状态不可支付');
    // IKY6QE：微信侧有效期 = 我们的支付窗（下单 + 15 分钟）。此前预下单不带
    // 失效时间，我们这边超时关单后微信仍可付款成功，钱到了只能人工退款。
    // 剩余不足 1 分钟不再发起支付：微信要求失效时间留足余量，用户也来不及
    // 完成，引导重新下单。失效时间由下单时刻推导（非当前时间），同一订单重复
    // 预下单报文一致，微信按同单号幂等返回。
    const expiresAt = new Date(
      order.createdAt.getTime() + BusinessService.PAYMENT_TIMEOUT_MS,
    );
    if (
      expiresAt.getTime() - Date.now() <
      PaymentsService.PREPAY_MIN_REMAINING_MS
    )
      throw new BadRequestException('订单已临近支付超时，请重新下单');
    const creds = await this.campusCreds(order.campusId);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    const amount = Number(order.payableAmount);
    const user = await this.db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { openid: true },
    });
    if (!user.openid)
      throw new BadRequestException(
        '当前用户无微信 openid，无法发起小程序支付（请用微信登录账号支付）',
      );
    const payParams = await this.jsapiPrepay(creds, {
      outTradeNo: order.orderNo,
      amount,
      openid: user.openid,
      description: `不出寝食社订单 ${order.orderNo}`,
      timeExpire: expiresAt,
    });
    return {
      orderId: order.id,
      orderNo: order.orderNo,
      amount,
      // 订阅消息模板（ADR-0004 两条）：随预下单下发，小程序支付前请求授权。
      // IKKRMT：组织 B 订单下发空数组（env 模板属于组织 A 小程序，跨 AppID
      // 无效；组织级模板 ID 未入库，前端拿到空数组即静默跳过授权）。
      subscribeTemplates: creds.organizationId ? [] : this.subscribeTemplates(),
      payParams,
    };
  }

  /**
   * JSAPI 统一下单公共通道（IKSW1F 夜宵店重构抽出）：day prepay 与夜宵
   * prepayNight 共用——报文/签名/错误处理与原 prepay 内联实现逐字节一致。
   */
  private async jsapiPrepay(
    creds: WxPayCreds,
    opts: {
      outTradeNo: string;
      amount: number;
      openid: string;
      description: string;
      /** IKY6QE：微信订单失效时间（time_expire）；缺省不传（夜宵通道维持现状） */
      timeExpire?: Date;
    },
  ) {
    const appid = creds.appId;
    const body = JSON.stringify({
      appid,
      mchid: creds.mchId,
      description: opts.description,
      out_trade_no: opts.outTradeNo,
      notify_url: creds.notifyUrl,
      ...(opts.timeExpire
        ? { time_expire: rfc3339Beijing(opts.timeExpire) }
        : {}),
      // 金额单位:分（IK8W5K）：payableAmount 已是整数分，直接作为微信支付 total。
      amount: { total: opts.amount, currency: 'CNY' },
      payer: { openid: opts.openid },
    });
    const urlPath = '/v3/pay/transactions/jsapi';
    let response: Response;
    try {
      response = await fetch(`${WX_PAY_HOST}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: this.authorization('POST', urlPath, body, creds),
        },
        body,
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new HttpException('微信支付服务暂不可用', HttpStatus.BAD_GATEWAY);
    }
    const result = (await response.json()) as {
      prepay_id?: string;
      code?: string;
      message?: string;
    };
    if (!response.ok || !result.prepay_id)
      throw new HttpException(
        `微信下单失败：${result.message ?? response.status}`,
        HttpStatus.BAD_GATEWAY,
      );
    // 小程序支付参数（wx.requestPayment）。paySign 用所属组织的商户证书签。
    const timeStamp = Math.floor(Date.now() / 1000).toString(),
      nonceStr = randomUUID().replace(/-/g, ''),
      pkg = `prepay_id=${result.prepay_id}`;
    return {
      appId: appid,
      timeStamp,
      nonceStr,
      package: pkg,
      signType: 'RSA',
      paySign: this.sign(
        `${appid}\n${timeStamp}\n${nonceStr}\n${pkg}\n`,
        creds.privateKey,
      ),
    };
  }

  /**
   * 夜宵通道 JSAPI 下单（IKSW1F）：夜宵订单（YX 前缀）与押金缴纳（ND 前缀）
   * 共用；amount 为整数分。业务校验（订单归属/状态、押金档位）由调用方
   * （night 服务）完成，这里只做凭证路由与微信交互。
   */
  async nightDepositRoute(campusId: string, payerAppId?: string) {
    const creds = await this.campusCreds(campusId);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    return { payMerchantId: creds.mchId, payAppId: payerAppId || creds.appId };
  }

  async nightPrepay(opts: {
    campusId: string;
    outTradeNo: string;
    amount: number;
    openid: string;
    description: string;
    /** IKSW1F 押金场景：楼长在履约端小程序拉起支付，payer openid 属履约端
     *  AppID——传履约端 AppID 覆盖下单 appid（商户号必须已绑定该 AppID，
     *  未绑定微信侧报 appid/openid 不匹配，属上线配置项）。缺省=用户端口径。 */
    payerAppId?: string;
    expectedMerchantId?: string;
    expectedAppId?: string;
    timeExpire?: Date;
  }) {
    const creds = await this.campusCreds(opts.campusId);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    const effective = opts.payerAppId
      ? { ...creds, appId: opts.payerAppId }
      : creds;
    if (
      (opts.expectedMerchantId &&
        opts.expectedMerchantId !== effective.mchId) ||
      (opts.expectedAppId && opts.expectedAppId !== effective.appId)
    )
      throw new BadRequestException('原支付单商户配置已变化，请联系平台处理');
    return {
      ...(await this.jsapiPrepay(effective, opts)),
      merchantId: effective.mchId,
    };
  }

  /**
   * 夜宵通道主动查单（IKSW1F）：按商户单号查交易状态，供押金缴纳/夜宵订单
   * 支付结果轮询兜底（回调链路故障时以查单为准落账，与白天 status 兜底同构）。
   */
  async nightTradeState(
    outTradeNo: string,
    campusId: string,
    expectedMerchantId?: string | null,
  ): Promise<{ tradeState?: string; transactionId?: string }> {
    const creds = await this.campusCreds(campusId);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    if (expectedMerchantId && creds.mchId !== expectedMerchantId)
      throw new BadRequestException('原支付单商户配置已变化，请联系平台核对');
    const trade = await this.queryWechatTrade(
      outTradeNo,
      creds,
      outTradeNo.startsWith('ND'),
    );
    if (trade.trade_state === 'SUCCESS')
      await this.assertNightTrade(outTradeNo, trade, campusId);
    return {
      tradeState: trade.trade_state,
      transactionId: trade.transaction_id,
    };
  }

  /** Verify the business amount and original merchant before applying a signed
   * callback or a gateway query. A successful trade for another tenant is not payment. */
  private async assertNightTrade(
    tradeNo: string,
    trade: WechatTrade,
    campusId?: string,
  ) {
    const target = tradeNo.startsWith('ND')
      ? await this.db.nightDepositOrder
          .findUnique({
            where: { outTradeNo: tradeNo },
            include: { store: { select: { campusId: true } } },
          })
          .then((row) => (row ? { ...row, expected: row.amount } : null))
      : await this.db.nightOrder
          .findUnique({
            where: { orderNo: tradeNo },
            include: { store: { select: { campusId: true } } },
          })
          .then((row) =>
            row ? { ...row, expected: row.payableAmount } : null,
          );
    if (!target || (campusId && target.store.campusId !== campusId))
      throw new BadRequestException('夜宵支付单归属不匹配');
    const creds = await this.campusCreds(target.store.campusId);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    let fallbackAppId = creds.appId;
    if (tradeNo.startsWith('ND') && !target.payAppId) {
      const org = creds.organizationId
        ? await this.db.organization.findUnique({
            where: { id: creds.organizationId },
            select: { deliveryWxAppId: true },
          })
        : null;
      fallbackAppId =
        org?.deliveryWxAppId || process.env.WX_APPID_DELIVERY || fallbackAppId;
    }
    if (
      !Number.isSafeInteger(trade.amount?.total) ||
      trade.amount?.total !== target.expected ||
      trade.amount?.currency !== 'CNY' ||
      trade.mchid !== (target.payMerchantId || creds.mchId) ||
      trade.appid !== (target.payAppId || fallbackAppId) ||
      (trade.out_trade_no && trade.out_trade_no !== tradeNo)
    )
      throw new BadRequestException(
        '夜宵支付金额、币种或商户信息不匹配，已阻止落账',
      );
  }

  /**
   * 微信 v3 退款申请（IKHZKA）：原路退回。
   * - out_refund_no = Refund.id（每单一条申请，重试同号幂等，微信去重）
   * - amount.total 必须为原订单实付金额，refund ≤ total（部分退款）
   * - 受理成功返回微信退款单号与状态（SUCCESS 即到账 / PROCESSING 处理中，
   *   终态由调用方 queryRefund 补齐，v1 不依赖退款回调）
   * - IKKRMT 退款路由：按**原订单所属组织**取商户凭证（见 refundCreds 注释，
   *   组织 B 独立商户号退款必须走组织 B 商户号），组织 A env 路径不变
   */
  async applyWechatRefund(
    orderNo: string,
    totalFen: number,
    refundFen: number,
    refundNo: string,
    reason: string,
    // IKSW1F 夜宵通道：夜宵订单/押金退款无 Refund 行可回查，调用方显式带
    // 原收款校区路由凭证；缺省 undefined=白天路径（按 Refund→Order 回查），
    // 存量调用方行为零变化
    campusIdOverride?: string,
    expectedMerchantId?: string,
  ): Promise<{ refundId: string; status: string }> {
    const creds = campusIdOverride
      ? await this.campusCreds(campusIdOverride)
      : await this.orderCreds(orderNo);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    if (expectedMerchantId && creds.mchId !== expectedMerchantId)
      throw new WechatRefundOutcomeUnknownError();
    const body = JSON.stringify({
      out_trade_no: orderNo,
      out_refund_no: refundNo,
      reason: reason.slice(0, 80) || '用户退款',
      notify_url: refundNotifyUrl(creds.notifyUrl),
      amount: { refund: refundFen, total: totalFen, currency: 'CNY' },
    });
    const urlPath = '/v3/refund/domestic/refunds';
    let response: Response;
    try {
      response = await fetch(`${WX_PAY_HOST}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: this.authorization('POST', urlPath, body, creds),
        },
        body,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new WechatRefundOutcomeUnknownError();
    }
    const result = (await response.json().catch(() => ({}))) as {
      refund_id?: string;
      status?: string;
      message?: string;
    };
    if (response.status >= 500) throw new WechatRefundOutcomeUnknownError();
    if (!response.ok)
      throw new HttpException(
        `微信退款失败：${result.message ?? response.status}`,
        HttpStatus.BAD_GATEWAY,
      );
    // 2xx 却缺退款单号不能当成明确拒绝：请求可能已受理，只是响应被截断。
    if (!result.refund_id) throw new WechatRefundOutcomeUnknownError();
    return {
      refundId: result.refund_id,
      status: result.status ?? 'PROCESSING',
    };
  }

  /**
   * 按商户退款单号查退款终态：SUCCESS/PROCESSING/ABNORMAL/CLOSED。
   * 直连商户查单**不带 query 参数**（带 mchid 微信报 400 PARAM_ERROR「未在API
   * 文档中定义的参数」，2026-09-23 测试环境实测；mchid 从鉴权头取）。
   * IKKRMT：凭证按原订单所属组织路由（组织 B 退款单只能在组织 B 商户号下查）。
   */
  async queryWechatRefund(
    refundNo: string,
    // IKSW1F 夜宵通道：夜宵退款单（NR 前缀）无 Refund 行，调用方显式带校区；
    // 缺省=白天路径（Refund 行回查）零变化
    campusIdOverride?: string,
    options: { preserveUnknown?: boolean; expectedMerchantId?: string } = {},
  ): Promise<{
    status: string;
    refundId?: string;
  }> {
    const creds = campusIdOverride
      ? await this.campusCreds(campusIdOverride)
      : await this.refundCreds(refundNo);
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    if (
      options.expectedMerchantId &&
      creds.mchId !== options.expectedMerchantId
    )
      throw new WechatRefundOutcomeUnknownError();
    const urlPath = `/v3/refund/domestic/refunds/${refundNo}`;
    let response: Response;
    try {
      response = await fetch(`${WX_PAY_HOST}${urlPath}`, {
        headers: {
          Accept: 'application/json',
          Authorization: this.authorization('GET', urlPath, '', creds),
        },
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new HttpException('微信查退款服务暂不可用', HttpStatus.BAD_GATEWAY);
    }
    if (response.status === 404)
      return { status: options.preserveUnknown ? 'NOTFOUND' : 'ABNORMAL' };
    if (!response.ok) {
      // IK9SO7 教训：失败必留报文，只抛状态码无从排查
      const detail = await response.text();
      this.logger.error(
        `微信查退款失败 status=${response.status} refundNo=${refundNo} body=${detail.slice(0, 300)}`,
      );
      throw new HttpException(
        `微信查退款失败（${response.status}）`,
        HttpStatus.BAD_GATEWAY,
      );
    }
    const result = (await response.json()) as {
      status?: string;
      refund_id?: string;
    };
    return {
      status: result.status ?? 'PROCESSING',
      refundId: result.refund_id,
    };
  }

  /** 订阅消息模板 ID（ADR-0004 精简两条；未配置返回空数组，前端静默跳过授权）。 */
  subscribeTemplates(): string[] {
    return [process.env.WX_TMPL_PAID, process.env.WX_TMPL_DELIVERED].filter(
      (id): id is string => Boolean(id),
    );
  }

  /** 查单：订单支付状态（供前端轮询支付结果）。 */
  async status(userId: string, orderId: string) {
    let order = await this.db.order.findFirst({
      where: { id: orderId, userId },
    });
    if (!order) throw new NotFoundException('订单不存在');
    // IK9SO7 兜底：回调链路故障（公钥/证书配置错误、微信重试中）时，前端支付
    // 完成后的这次查询主动向微信查单，SUCCESS 即落账——不依赖回调也能推进。
    if (
      order.status === 'pending-payment' &&
      Date.now() - order.createdAt.getTime() > 30_000
    ) {
      try {
        const trade = await this.queryWechatTrade(order.orderNo);
        if (trade.trade_state === 'SUCCESS') {
          await this.applyPayment(
            order,
            trade.transaction_id,
            trade.success_time,
          );
          order = await this.db.order.findUniqueOrThrow({
            where: { id: order.id },
          });
        }
      } catch {
        // 查单/落账失败不阻塞本地状态返回（异常单已由 applyPayment 内部处理）
      }
    }
    return {
      orderId: order.id,
      orderNo: order.orderNo,
      status: order.status,
      statusText: order.statusText,
      paid: order.paidAt != null,
      paidAt: order.paidAt?.toISOString() ?? null,
      amount: Number(order.payableAmount),
    };
  }

  /**
   * 支付回调（微信服务器 → 本服务，公网公开）：
   * - 验签：Wechatpay-Signature 用微信平台证书 RSA-SHA256 校验
   *   `${timestamp}\n${nonce}\n${rawBody}\n`，防伪造回调把订单置已支付；
   * - 防重放：timestamp 偏离当前超 5 分钟拒绝；
   * - 幂等：复用 business.pay（条件更新抢占支付权，重复通知/并发回调只生效一次）。
   *
   * IKKRMT 回调路由：回调报文外层无 appid，out_trade_no 在密文里——先用 env
   * APIv3 密钥（组织 A）解密，失败再遍历已配置组织的 mchApiV3Key（GCM 认证
   * 标签天然甄别密钥归属：错钥必解败，不存在误判）；解密出 event.appid /
   * out_trade_no 即完成「报文 → 组织 → 订单」的反查。组织 A 回调永远命中
   * 第一把钥匙，行为一字不变。验签信任锚（平台公钥/平台证书）仍为 env——
   * 组织表 7 字段无平台公钥项（IKKRMS 字段集），不构成本期路由缺口。
   */
  async notify(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    body: {
      event_type?: string;
      resource?: {
        ciphertext?: string;
        nonce?: string;
        associated_data?: string;
      };
    },
  ) {
    if (!this.configured())
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    await this.verifyNotifySignature(headers, rawBody);
    const resource = body.resource;
    if (!resource?.ciphertext || !resource.nonce)
      throw new BadRequestException('回调报文缺少加密资源');
    const decrypted = await this.decryptEventResource(
      resource.ciphertext,
      resource.nonce,
      resource.associated_data ?? '',
    );
    const event = JSON.parse(decrypted) as {
      appid?: string;
      mchid?: string;
      out_trade_no?: string;
      transaction_id?: string;
      trade_state?: string;
      success_time?: string;
      amount?: { total?: number; currency?: string };
    };
    if (event.trade_state !== 'SUCCESS')
      return { code: 'SUCCESS', message: '非成功交易，忽略' };
    if (event.out_trade_no?.startsWith('PFT')) {
      if (!this.parcelHandler)
        throw new HttpException(
          '跑腿支付服务尚未就绪',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      await this.parcelHandler.paid(event);
      return { code: 'SUCCESS', message: 'OK' };
    }
    const order = await this.db.order.findUnique({
      where: { orderNo: event.out_trade_no ?? '' },
    });
    if (!order) {
      // IKSW1F 夜宵通道路由：白天订单未命中 → 按商户单号前缀分发夜宵处理器
      // （YX=夜宵订单支付 / ND=楼长押金缴纳）。处理器由 Night 服务启动时注册
      // （setter 注入避免模块循环依赖）；未注册（单测/极端时序）按忽略处理，
      // 微信会重试回调，服务就绪后幂等落账。
      const tradeNo = event.out_trade_no ?? '';
      if (
        this.nightHandler &&
        (tradeNo.startsWith('YX') || tradeNo.startsWith('ND'))
      ) {
        try {
          await this.assertNightTrade(tradeNo, event);
          await this.nightHandler.onPaid(tradeNo, event.transaction_id);
        } catch (error) {
          this.logger.error(
            `夜宵支付落账失败：outTradeNo=${tradeNo} wxTradeId=${event.transaction_id ?? '未知'} ` +
              `reason=${error instanceof Error ? error.message : String(error)}`,
          );
          // 返回非 SUCCESS 让微信重试（幂等由 night 处理器保证）
          return { code: 'FAIL', message: '夜宵订单处理失败，请重试' };
        }
        return { code: 'SUCCESS', message: 'OK' };
      }
      return { code: 'SUCCESS', message: '订单不存在，忽略' };
    }
    // IKY6QE：落账的技术性故障由 applyPayment 原样上抛 → 控制器回 5xx → 微信重试
    await this.applyPayment(order, event.transaction_id, event.success_time);
    return { code: 'SUCCESS', message: 'OK' };
  }

  /** 微信退款结果回调：与支付回调复用验签、组织密钥遍历和防重放。 */
  async refundNotify(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    body: {
      resource?: {
        ciphertext?: string;
        nonce?: string;
        associated_data?: string;
      };
    },
  ) {
    await this.verifyNotifySignature(headers, rawBody);
    const resource = body.resource;
    if (!resource?.ciphertext || !resource.nonce)
      throw new BadRequestException('回调报文缺少加密资源');
    const decrypted = await this.decryptEventResource(
      resource.ciphertext,
      resource.nonce,
      resource.associated_data ?? '',
    );
    const event = JSON.parse(decrypted) as {
      out_refund_no?: string;
      refund_id?: string;
      refund_status?: string;
    };
    if (!event.out_refund_no || !event.refund_status)
      throw new BadRequestException('退款回调缺少退款单号或状态');
    return {
      refundNo: event.out_refund_no,
      refundId: event.refund_id,
      status: event.refund_status,
    };
  }

  /**
   * 回调资源解密的密钥路由（IKKRMT）：候选键 = env APIv3Key（组织 A，优先）
   * + 已配置组织行的 mchApiV3Key。任一命中即返回明文；全败抛错（验签已过，
   * 解密失败只可能是密钥配置漂移，留日志便于定位）。
   */
  private async decryptEventResource(
    ciphertext: string,
    nonce: string,
    associatedData: string,
  ): Promise<string> {
    const candidates: Array<{ label: string; key: string | null | undefined }> =
      [{ label: 'env(组织A)', key: process.env.WX_APIV3_KEY }];
    const orgs = await this.db.organization.findMany({
      where: { mchApiV3Key: { not: null } },
      select: { id: true, name: true, mchApiV3Key: true },
    });
    for (const org of orgs)
      candidates.push({
        label: `org:${org.id}(${org.name})`,
        key: org.mchApiV3Key,
      });
    for (const c of candidates) {
      if (!c.key) continue;
      try {
        const plain = this.decryptResource(
          ciphertext,
          nonce,
          associatedData,
          c.key,
        );
        if (c.label !== 'env(组织A)')
          this.logger.log(`回调解密命中组织密钥 ${c.label}`);
        return plain;
      } catch {
        // 该候选键解不开（GCM authTag 校验失败），试下一把
      }
    }
    this.logger.error('回调解密失败：env 与全部组织 APIv3 密钥均未命中');
    throw new UnauthorizedException('回调解密失败');
  }

  /**
   * 落账（notify 回调、status 查单补偿、关单前查单、定时对账共用）。
   * 幂等——已支付单 pay 直接返回。
   * IKY6QE 重构（道哥 2026-11-26）：按失败性质分流，不再一律冻结成异常单。
   * - 成功：落账事务只记录事实 + 兑现下单时已锁定的库存（不可失败，见
   *   BusinessService.pay），同时记录微信交易单号；
   * - 业务拒绝且订单已关闭（超时/用户取消后才收到钱）→ 晚到支付：记录支付
   *   事实并自动全额原路退款；
   * - 其余业务拒绝 → 冻结为异常单并告警（同时记录支付时间与交易单号）；
   * - 技术性故障（数据库异常、事务超时等）→ 原样上抛：回调回 5xx，微信重试。
   */
  private async applyPayment(
    order: {
      id: string;
      userId: string;
      orderNo: string;
      campusId: string;
    },
    transactionId?: string,
    successTime?: string,
  ) {
    try {
      await this.business.pay(order.userId, order.id, { transactionId });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const businessRejection =
        error instanceof HttpException && error.getStatus() < 500;
      if (!businessRejection) {
        // 绝不冻结成异常单：上抛后回调返回 5xx，微信按其重试策略反复通知直到落账成功
        this.logger.error(
          `支付落账技术性失败（已请求微信重试）：order=${order.id} orderNo=${order.orderNo} ` +
            `wxTradeId=${transactionId ?? '未知'} reason=${reason}`,
        );
        throw error;
      }
      const current = await this.db.order.findUnique({
        where: { id: order.id },
        select: {
          id: true,
          userId: true,
          orderNo: true,
          campusId: true,
          payableAmount: true,
          status: true,
          statusText: true,
        },
      });
      if (current?.status === 'cancelled') {
        this.logger.warn(
          `晚到支付，自动原路退款：order=${order.id} orderNo=${order.orderNo} ` +
            `wxTradeId=${transactionId ?? '未知'}`,
        );
        await this.handleLatePayment(current, transactionId ?? null);
        return;
      }
      const frozen = await this.db.order.updateMany({
        where: { id: order.id, status: 'pending-payment' },
        data: {
          status: 'exception',
          statusText: '支付已收到但订单异常，请联系客服处理',
          // 钱已收到是事实：记录支付时间与交易单号，报表与追溯不再漏记
          paidAt: successTime ? new Date(successTime) : new Date(),
          ...(transactionId ? { wxTransactionId: transactionId } : {}),
        },
      });
      // 微信重复回调时第二次不命中（已是 exception），不重复通知/告警
      if (frozen.count) {
        await this.db.notification.create({
          data: {
            userId: order.userId,
            type: 'order',
            orderId: order.id,
            businessType: 'day',
            title: '订单异常提醒',
            content: `订单 ${order.orderNo} 的支付已收到，但处理出现异常，客服会尽快联系你处理，请勿重复支付。`,
          },
        });
        this.logger.error(
          `支付落账失败转异常单：order=${order.id} orderNo=${order.orderNo} ` +
            `wxTradeId=${transactionId ?? '未知'} reason=${reason}`,
        );
      }
    }
  }

  private async handleLatePayment(
    order: {
      id: string;
      userId: string;
      orderNo: string;
      campusId: string;
      payableAmount: number;
      statusText: string;
    },
    transactionId: string | null,
  ) {
    if (!this.latePaymentHandler)
      // 抛错 → 调用方上抛 → 微信重试 / 对账下一轮重试，不吞
      throw new Error('晚到支付处理器未注册（AdminService 未就绪）');
    await this.latePaymentHandler.handleLatePayment(order, transactionId);
  }

  /** 按 trade 落账（已向微信确认 SUCCESS）：重读订单最新状态后进入 applyPayment 分流。 */
  private async landTradedOrder(order: { id: string }, trade: WechatTrade) {
    const current = await this.db.order.findUnique({ where: { id: order.id } });
    if (!current) return;
    await this.applyPayment(current, trade.transaction_id, trade.success_time);
  }

  /**
   * IKY6QE：对账——向微信查单，已收款则落账（回调丢失/延迟的兜底；订单已
   * 关闭的走晚到支付自动退款）。返回 paid=微信已收款且已处理，unpaid=未支付。
   * 查单失败原样上抛，调用方下一轮重试。
   */
  async reconcilePaidOrder(order: {
    id: string;
    userId: string;
    orderNo: string;
    campusId: string;
  }): Promise<'paid' | 'unpaid'> {
    const trade = await this.queryWechatTrade(order.orderNo);
    if (trade.trade_state !== 'SUCCESS') return 'unpaid';
    await this.landTradedOrder(order, trade);
    return 'paid';
  }

  /** OrderPayHooks：关单前查微信（抛错=查不清，调用方本轮不关单）。 */
  async settleBeforeClose(order: {
    id: string;
    userId: string;
    orderNo: string;
    campusId: string;
  }): Promise<boolean> {
    const trade = await this.queryWechatTrade(order.orderNo);
    // 用户正在输密码/确认中：结果未定，本轮不能关
    if (trade.trade_state === 'USERPAYING')
      throw new HttpException(
        '微信侧用户支付中，本轮暂不关单',
        HttpStatus.CONFLICT,
      );
    if (trade.trade_state !== 'SUCCESS') return false;
    await this.landTradedOrder(order, trade);
    return true;
  }

  /**
   * OrderPayHooks：通知微信关闭订单（POST /v3/pay/transactions/out-trade-no/
   * {out_trade_no}/close），阻止订单关闭后的付款。尽力而为：404=微信侧无此单
   * （从未拉起支付）、已支付/已关闭等 4xx 均无需处理；其余失败只记日志，由
   * 对账与晚到支付自动退款兜底。
   */
  async closeWechatOrder(
    order: {
      orderNo: string;
      campusId: string;
      expectedMerchantId?: string;
    },
    expectedMerchantId?: string,
  ): Promise<void> {
    const expected = expectedMerchantId ?? order.expectedMerchantId;
    const creds = await this.campusCreds(order.campusId).catch(() => null);
    if (!creds || (expected && creds.mchId !== expected)) return;
    const urlPath = `/v3/pay/transactions/out-trade-no/${order.orderNo}/close`;
    const body = JSON.stringify({ mchid: creds.mchId });
    let response: Response;
    try {
      response = await fetch(`${WX_PAY_HOST}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: this.authorization('POST', urlPath, body, creds),
        },
        body,
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      this.logger.warn(
        `关闭微信订单请求失败 order=${order.orderNo}（由对账与晚到支付退款兜底）`,
      );
      return;
    }
    if (!response.ok && response.status !== 404) {
      const detail = await response.text().catch(() => '');
      this.logger.warn(
        `关闭微信订单未成功 order=${order.orderNo} status=${response.status} body=${detail.slice(0, 200)}`,
      );
    }
  }

  /**
   * 主动查单（IK9SO7 兜底）：按商户单号向微信查询交易状态。
   * 签名串的 url 必须带 query（微信 v3 规范），失败抛错由调用方决定兜底。
   * IKKRMT：凭证按订单所属组织路由（mchid 取对应商户号）。
   */
  private async queryWechatTrade(
    orderNo: string,
    override?: WxPayCreds,
    verifyMissing = false,
  ): Promise<WechatTrade> {
    const creds = override ?? (await this.orderCreds(orderNo));
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    const urlPath = `/v3/pay/transactions/out-trade-no/${orderNo}?mchid=${creds.mchId}`;
    let response: Response;
    try {
      response = await fetch(`${WX_PAY_HOST}${urlPath}`, {
        headers: {
          Accept: 'application/json',
          Authorization: this.authorization('GET', urlPath, '', creds),
        },
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new HttpException('微信查单服务暂不可用', HttpStatus.BAD_GATEWAY);
    }
    if (response.status === 404) {
      if (verifyMissing) {
        const detail = (await response.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (
          detail?.code !== 'ORDER_NOT_EXIST' &&
          detail?.code !== 'ORDERNOTEXIST'
        )
          throw new HttpException(
            orderNo.startsWith('ND')
              ? '微信未能确认该押金单状态'
              : '微信未能确认原交易是否存在',
            HttpStatus.BAD_GATEWAY,
          );
      }
      return { trade_state: 'NOTFOUND' };
    }
    if (!response.ok)
      throw new HttpException(
        `微信查单失败（${response.status}）`,
        HttpStatus.BAD_GATEWAY,
      );
    return (await response.json()) as WechatTrade;
  }

  /** APIv3 回调资源解密：AES-256-GCM（key=APIv3Key，尾 16 字节为 authTag）。
   *  IKKRMT：密钥按组织路由（env=组织 A / 组织行 mchApiV3Key），见调用方。 */
  private decryptResource(
    ciphertext: string,
    nonce: string,
    associatedData: string,
    apiV3Key: string,
  ) {
    const buf = Buffer.from(ciphertext, 'base64');
    const authTag = buf.subarray(buf.length - 16);
    const data = buf.subarray(0, buf.length - 16);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(apiV3Key, 'utf8'),
      Buffer.from(nonce, 'utf8'),
    );
    decipher.setAuthTag(authTag);
    decipher.setAAD(Buffer.from(associatedData, 'utf8'));
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      'utf8',
    );
  }

  /** 回调验签：平台证书 + RSA-SHA256 + 5 分钟时间戳容差（防伪造/防重放）。 */
  private async verifyNotifySignature(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
  ) {
    const pick = (name: string) => {
      const value = headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    const signature = pick('wechatpay-signature'),
      timestamp = pick('wechatpay-timestamp'),
      nonce = pick('wechatpay-nonce'),
      serial = pick('wechatpay-serial');
    if (!signature || !timestamp || !nonce || !serial)
      throw new UnauthorizedException('回调缺少验签头');
    // IK9SO7 排查：serial 只用于「选哪把钥」，真正的信任锚是验签本身。
    this.logger.debug(`回调验签头 serial=${serial}`);
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300)
      throw new UnauthorizedException('回调时间戳超出容差');
    // 候选钥遍历（2026-10-16 小满回调实锤多组织公钥场景）：验签发生在解密
    // 前、报文不含组织信息——逐把试验签，本地 RSA 运算无成本，任一命中即过。
    // 坏 PEM 候选（配置漂移/引号残留）在 try 里跳过不炸整个回调。
    const signed = `${timestamp}\n${nonce}\n${rawBody}\n`;
    for (const keyPem of await this.notifyVerifyKeys(serial)) {
      try {
        const verifier = createVerify('RSA-SHA256');
        verifier.update(signed);
        if (verifier.verify(keyPem, signature, 'base64')) return;
      } catch {
        // 该候选不是可解析公钥（或格式坏），试下一把
      }
    }
    this.logger.error(`回调验签失败 serial=${serial}`);
    throw new UnauthorizedException('回调验签失败');
  }

  /**
   * 回调验签候选钥（组织级路由，2026-10-16）：
   * - 公钥模式（serial=PUB_KEY_ID_*，2024+ 新入驻商户）：候选 = 全部配置了
   *   wxPayPublicKey 的组织行 + env 公钥（组织 A 兜底）。serial 仅是模式
   *   信号，公钥本身才是信任锚——不能按 serial 选单把钥（组织行无 ID 字段，
   *   且 IK9SO7 已证 serial 可能与配置 ID 不完全一致）。
   * - 平台证书模式（hex 序列号，老商户）：单候选 = 下载缓存的平台证书，现状。
   * env 公钥做 robust 清理（剥引号/还原 \n）——compose env_file 注入不剥
   * 引号，残留引号会让 createPublicKey 解析炸 ERR_OSSL_UNSUPPORTED（测试
   * 环境实证），顺带修复组织 A 回调。
   */
  private async notifyVerifyKeys(serial: string): Promise<string[]> {
    if (!serial.startsWith('PUB_KEY_ID_')) {
      const cert = await this.platformCertificate(serial);
      return [cert];
    }
    const orgs = await this.db.organization.findMany({
      where: { wxPayPublicKey: { not: null } },
      select: { wxPayPublicKey: true },
    });
    const candidates = orgs
      .map((o) => cleanWxPayPublicKey(o.wxPayPublicKey ?? ''))
      .filter((k): k is string => Boolean(k));
    const envKey = cleanWxPayPublicKey(process.env.WX_WXPAY_PUBLIC_KEY);
    if (envKey) candidates.push(envKey);
    if (!candidates.length)
      this.logger.error('公钥模式回调但无任何候选公钥（组织行/env 均未配置）');
    return candidates;
  }

  /**
   * 微信支付公钥验签（2024 年后新入驻商户）已并入 notifyVerifyKeys 候选钥
   * 遍历——env 单把钥升级为「组织行公钥 + env 兜底」多组织路由。
   */

  /** 取指定序列号的微信平台证书（缓存 miss 先刷新一次再判定）。 */
  private async platformCertificate(serial: string): Promise<string> {
    if (!this.platformCerts.has(serial))
      await this.refreshPlatformCertificates();
    const cert = this.platformCerts.get(serial);
    if (!cert) throw new UnauthorizedException('未知的微信平台证书序列号');
    return cert;
  }

  /**
   * 下载微信平台证书（GET /v3/certificates，商户私钥签名请求，
   * 响应用 APIv3Key AES-GCM 解密）。60 秒内不重复拉取。
   * IKKRMT 注：平台证书属于「微信 ↔ 本服务」的信任锚（组织表 7 字段无
   * 平台公钥项），下载与缓存仍走 env 商户凭证——组织 B 商户若需独立平台
   * 证书，等字段扩展后再按组织分桶。
   */
  private async refreshPlatformCertificates() {
    if (
      this.platformCerts.size &&
      Date.now() - this.platformCertsFetchedAt < 60_000
    )
      return;
    const creds = this.envCreds();
    if (!creds)
      throw new HttpException('微信支付未配置', HttpStatus.NOT_IMPLEMENTED);
    const urlPath = '/v3/certificates';
    let response: Response;
    try {
      response = await fetch(`${WX_PAY_HOST}${urlPath}`, {
        headers: {
          Accept: 'application/json',
          Authorization: this.authorization('GET', urlPath, '', creds),
        },
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new HttpException(
        '微信平台证书服务暂不可用',
        HttpStatus.BAD_GATEWAY,
      );
    }
    if (!response.ok) {
      const detail = await response.text();
      // IK9SO7：公钥模式商户（2024+）调 /v3/certificates 微信返回
      // 406 PARAM_ERROR——此前报文被吞只剩 502，微信无限重试且无从排查
      this.logger.error(
        `微信平台证书下载失败 status=${response.status} body=${detail.slice(0, 200)}`,
      );
      throw new HttpException(
        `微信平台证书下载失败（${response.status}）`,
        HttpStatus.BAD_GATEWAY,
      );
    }
    const result = (await response.json()) as {
      data?: Array<{
        serial_no: string;
        encrypt_certificate: {
          ciphertext: string;
          nonce: string;
          associated_data?: string;
        };
      }>;
    };
    for (const item of result.data ?? []) {
      const encrypted = item.encrypt_certificate;
      this.platformCerts.set(
        item.serial_no,
        this.decryptResource(
          encrypted.ciphertext,
          encrypted.nonce,
          encrypted.associated_data ?? '',
          creds.apiV3Key,
        ),
      );
    }
    this.platformCertsFetchedAt = Date.now();
  }
}
