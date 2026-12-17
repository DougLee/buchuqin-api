import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { campusOrganizationId } from '../common/organization';

/**
 * 芯烨云（XPYUN）云打印小票（IKBT6N）。
 *
 * 支付成功即出票（2026-08-28 定版，当仓库备货单）：BusinessService 支付回调
 * fire-and-forget 出票；订单抽屉补打走 AdminService.reprintReceipt（写审计日志）。
 * 校区自主绑定（IKBW0Q）：校区在后台绑定终端（Printer 表，一校区一台），
 * 打印按订单校区取绑定 SN；未绑定的校区回落 env 单机（试点兼容）。
 * 多联打印（IKCZOX；IKD6H4 调整联序）：Printer.copies 1/2/3——1=单联无联名
 * （旧票面），2=商家联+客户联，3=再加骑手联；一次 POST 拼 N 张票（每联尾
 * <CUT>），原子同成败，失败走补打兜底；出纸顺序商家→客户→骑手（卷纸后打在外）。
 * 库位（IKD6H4）：商品明细下缩进显示「【库位:区域-编号】」，attachLocations 实时注入。
 * 排版四项（IKRSJ2，2026-10-30 道哥拍板）：收件/联系人挪金额区之后、感谢语
 * 之前；品名 <CB> 大字按 16 半角位折行、「x数量 ￥价」贴右独立行；库位受
 * Campus.receiptShowLocation 开关（默认 true，字段 schema 后补宽位读取）；
 * 二维码不动（内容=orderNo，IKRSIY 骑手到店扫码码源）。
 * 金额去尾零+右对齐留 1 列边距（2026-09-05 道哥反馈：￥11.00 打满 32 列被挤行，
 * 末尾 0 成孤行——去尾零从根上缩短，对齐按 31 列留余量）。
 *
 * 账号 env 门控 + 静默降级（同 NotificationsService 模式）：
 * - XPYUN_USER / XPYUN_USERKEY：开发者账号（admin.xpyun.net 控制台），账号级
 * - XPYUN_PRINTER_SN：试点期 env 单机 SN，仅作未绑定校区的回落
 * 凭证未配置记 debug 跳过；发送失败仅 warn，绝不阻断出库事务。
 * 调用方一律 fire-and-forget（void 调用，勿 await 进事务）。
 *
 * 接口要点（open.xpyun.net 文档 v1.9+）：
 * - POST https://open.xpyun.net/api/openapi/xprinter/print，JSON
 * - 公共参数 user + timestamp(10 位秒) + sign = SHA1(user+UserKEY+timestamp) 40 位小写
 * - content 为排版文本 ≤ 12K；成功 code=0，data=云打印订单号
 * - 58mm 纸 16 汉字/行（32 半角位）；80mm 24/48（预留 WIDE 宏切换）
 */

/** 58mm 每行半角位宽（16 个汉字）。 */
const LINE_WIDTH = 32;
/** <CB> 放大段每行可用半角位（IKRSJ2 品名大字）：双倍宽高下标称列 ×2 占物理
 *  列，一行只容 LINE_WIDTH/2=16 半角位（8 汉字）——品名按此宽度折行。 */
const BIG_LINE_WIDTH = LINE_WIDTH / 2;

export interface ReceiptOrderContext {
  id: string;
  orderNo: string;
  campusId: string;
  /** IKSN21（道哥 2026-11-04）：小票二维码=微信 URL Link，微信扫一扫直达
   *  配送小程序到店确认页（pages/arrive/scan?no=orderNo）；空/未生成=回落
   *  orderNo 文本码（旧票面行为，兼容存量扫码链路）。printOrderReceipt
   *  统一生成一次传入（多联共用同一码）。 */
  arriveUrl?: string;
  /** 当日分拣序号（IKHFDZ）：printOrderReceipt 取号后回填——补打路径调用方
   *  带出已有序号则复用（同单同号）。 */
  dailySeq?: number | null;
  /** 票头仓库名（Campus.warehouseName，调用方带出）。 */
  warehouseName?: string;
  deliveryMode: string;
  deliverySlot?: string | null;
  estimatedArrival?: string | null;
  remark?: string | null;
  createdAt: Date | string;
  /** 支付时落库的地址快照（Address 记录全量 json）。 */
  address?: {
    buildingName?: string;
    room?: string;
    contactName?: string;
    phone?: string;
  } | null;
  items?: Array<{
    product?: {
      /** 快照自带商品 id（attachLocations 按 it 查实时库位）。 */
      id?: string;
      name?: string;
      price?: number;
      /** 库位（IKD6H4）：打印时实时查商品表注入，快照不含。 */
      location?: string;
      locationCode?: string;
    };
    quantity: number;
  }> | null;
  /** 以下金额单位均为分（IK8W5K）。 */
  productAmount: number;
  deliveryFee: number;
  discount: number;
  payableAmount: number;
}

/** 排版标签（open.xpyun.net 开放平台标签规范）。 */
const TAG = {
  center: (s: string) => `<C>${s}</C>`,
  /** 双倍宽高加粗：票头店名。 */
  big: (s: string) => `<CB>${s}</CB>`,
  bold: (s: string) => `<B>${s}</B>`,
  qr: (s: string) => `<QR>${s}</QR>`,
} as const;

/** 联次标签（IKD6H4 调整 IKCZOX 初版）：下标即出纸顺序，copies=N 取前 N 个。
 *  1=商家单张；2=商家+客户；3=商家+客户+骑手（骑手联最外先揭，客户联贴袋）。 */
const COPY_LABELS = ['商家联', '客户联', '骑手联'] as const;

/** IKFFHO：联间发送间隔 sleep（ms）——发送侧延迟，非出纸回执间隔。 */
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

@Injectable()
export class PrinterService {
  private readonly logger = new Logger(PrinterService.name);
  constructor(private readonly db: PrismaService) {}
  private static readonly PRINT_URL =
    'https://open.xpyun.net/api/openapi/xprinter/print';
  private static readonly ADD_URL =
    'https://open.xpyun.net/api/openapi/xprinter/addPrinters';

  /** 账号级凭证是否已配置（终端 SN 可来自校区绑定记录，不在此列）。 */
  get accountConfigured(): boolean {
    return Boolean(process.env.XPYUN_USER && process.env.XPYUN_USERKEY);
  }

  /** sign = SHA1(user + UserKEY + timestamp)，40 位小写（开放平台约定）。 */
  static sign(user: string, userKey: string, timestamp: number): string {
    return createHash('sha1')
      .update(`${user}${userKey}${timestamp}`)
      .digest('hex');
  }

  /** IKSN21（道哥 2026-11-04）：微信 URL Link 生成——小票二维码升级为
   *  「微信扫一扫直达配送小程序到店确认页」。凭证按订单校区所属组织
   *  （deliveryWxAppId/Secret），无组织归属回落 env 单机试点口径
   *  （WX_APPID_DELIVERY/WX_SECRET_DELIVERY，同 auth wechatCredentials）。
   *  env_version 走 env WX_ENV_VERSION（测试环境配 trial 才能扫开体验版，
   *  默认 release）。有效期 30 天（接口上限）足够订单流转。
   *  失败（凭证缺/token 错/配额/接口异常）一律 warn + 返回 undefined——
   *  二维码回落 orderNo 文本码，绝不阻塞打印主流程。打印低频，token 不做
   *  缓存（每次打印两次微信调用 ≈ 数百 ms，fire-and-forget 不占事务）。 */
  private async generateArriveLink(
    campusId: string,
    orderNo: string,
  ): Promise<string | undefined> {
    try {
      const organizationId = await campusOrganizationId(this.db, campusId);
      const org = organizationId
        ? await this.db.organization.findUnique({
            where: { id: organizationId },
            select: { deliveryWxAppId: true, deliveryWxSecret: true },
          })
        : null;
      const appid =
        org?.deliveryWxAppId?.trim() || process.env.WX_APPID_DELIVERY;
      const secret =
        org?.deliveryWxSecret?.trim() || process.env.WX_SECRET_DELIVERY;
      if (!appid || !secret) {
        this.logger.debug(
          '配送小程序凭证未配置（组织与 env 均无），小票二维码回落订单号文本',
        );
        return undefined;
      }
      const tokenRes = await fetch(
        `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${appid}&secret=${secret}`,
      );
      const tokenData = (await tokenRes.json().catch(() => null)) as {
        access_token?: string;
        errmsg?: string;
      } | null;
      if (!tokenData?.access_token)
        throw new Error(
          `access_token 获取失败: ${tokenData?.errmsg ?? '无返回'}`,
        );
      const linkRes = await fetch(
        `https://api.weixin.qq.com/wxa/generate_urllink?access_token=${tokenData.access_token}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: 'pages/arrive/scan',
            query: `no=${orderNo}`,
            env_version: process.env.WX_ENV_VERSION || 'release',
            is_expire: true,
            expire_interval: 30,
          }),
        },
      );
      const linkData = (await linkRes.json().catch(() => null)) as {
        errcode?: number;
        errmsg?: string;
        url_link?: string;
      } | null;
      if (!linkData?.url_link)
        throw new Error(
          `URL Link 生成失败(${linkData?.errcode}): ${linkData?.errmsg ?? '无返回'}`,
        );
      return linkData.url_link;
    } catch (error) {
      this.logger.warn(
        `小票到店链接生成失败，二维码回落订单号文本: ${
          error instanceof Error ? error.message : error
        }`,
      );
      return undefined;
    }
  }

  /** 推送已排版文本到云打印机（凭证未配置静默跳过；失败抛错由调用方兜底）。
   *  snOverride：校区绑定打印机的终端号（IKBW0Q）；缺省回落 env 单机。
   *  cacheIfOffline（IKCJ35）：mode=1 离线暂存——设备不在线时订单缓存云端队列，
   *  恢复在线后自动打出（expiresIn 有效期内）。订单小票开、测试打印不开。 */
  async printRaw(
    content: string,
    snOverride?: string,
    opts?: { cacheIfOffline?: boolean },
  ): Promise<void> {
    const user = process.env.XPYUN_USER;
    const userKey = process.env.XPYUN_USERKEY;
    const sn = snOverride ?? process.env.XPYUN_PRINTER_SN;
    if (!user || !userKey || !sn) {
      this.logger.debug(
        '芯烨云凭证未配置（XPYUN_USER/USERKEY/PRINTER_SN），跳过打印',
      );
      return;
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await fetch(PrinterService.PRINT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({
        user,
        timestamp,
        sign: PrinterService.sign(user, userKey, timestamp),
        sn,
        content,
        // IKCJ35：订单小票离线暂存（默认 0 实时拒单，2026-09-01 离线 19 分钟丢两单）；
        // 4 小时有效——备货单过夜无意义，不取 86400 上限。
        ...(opts?.cacheIfOffline ? { mode: 1, expiresIn: 14400 } : {}),
      }),
    });
    const data = (await res.json().catch(() => null)) as {
      code?: number;
      msg?: string;
    } | null;
    if (!res.ok || !data || data.code !== 0)
      throw new Error(
        `芯烨云打印失败(${data?.code ?? res.status}): ${data?.msg ?? '无返回'}`,
      );
  }

  /** 库位实时注入（IKD6H4）：按 items 快照里的 product id 查当前库位——
   *  分拣要的是「现在放哪」，补打老订单同样正确；已删商品该行跳过库位。
   *  调用时机：组装 ReceiptOrderContext 之后、推送之前。 */
  async attachLocations(
    items?: ReceiptOrderContext['items'],
  ): Promise<ReceiptOrderContext['items']> {
    const lines = items ?? [];
    const ids = lines
      .map((line) => line.product?.id)
      .filter((id): id is string => typeof id === 'string' && Boolean(id));
    if (!ids.length) return lines;
    const rows = await this.db.product.findMany({
      where: { id: { in: ids } },
      select: { id: true, location: true, locationCode: true },
    });
    const locMap = new Map(rows.map((row) => [row.id, row]));
    return lines.map((line) => {
      const hit = line.product?.id ? locMap.get(line.product.id) : undefined;
      return {
        ...line,
        product: {
          ...line.product,
          location: hit?.location || undefined,
          locationCode: hit?.locationCode || undefined,
        },
      };
    });
  }

  /** 订单小票：构建 58mm 票面并推送（snOverride 见 printRaw，IKBW0Q）。
   *  copies（IKCZOX）：1=旧票面无联名；2/3 按联序标联名。
   *  gapSeconds（IKFFHO）：联间发送间隔秒数 0-10。0=单次 POST 拼 N 联（现状，
   *  原子同成败）；>0 拆逐联推送——上一联受理成功后 sleep N 秒发下一联。发送侧
   *  延迟而非出纸间隔（云打印无出纸回执，出纸间隔 ≈ N + 打印耗时 2-4 秒）；各联
   *  独立失败仅 warn 后续联照发，失败联靠订单抽屉补打兜底；离线暂存（IKCJ35）
   *  恢复后云端连续出纸、间隔失效（兜底场景出全联优先）。
   *  库位仅商家联显示（IKD6H4 道哥反馈）：库位是分拣信息，客户/骑手无需看到——
   *  多联时仅第一联（商家联）带库位，其余联剥掉 location/locationCode。 */
  async printOrderReceipt(
    order: ReceiptOrderContext,
    snOverride?: string,
    copies = 1,
    gapSeconds = 0,
  ): Promise<void> {
    // IKHFDZ 当日分拣序号：无号先取（每校区每自然日从 1，INSERT ON CONFLICT
    // 原子自增防并发重号）；有号复用（补打同单同号）。打印失败号已消耗即留空洞（定版）。
    if (order.dailySeq == null) {
      const date = shanghaiDateKey(new Date());
      const rows: { seq: number }[] = await this.db.$queryRaw`
        INSERT INTO "CampusDailySeq" ("id", "campusId", "date", "seq")
        VALUES (${`seq-${order.campusId}-${date}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}, ${order.campusId}, ${date}, 1)
        ON CONFLICT ("campusId", "date") DO UPDATE SET "seq" = "CampusDailySeq"."seq" + 1
        RETURNING "seq"`;
      order.dailySeq = rows[0]?.seq ?? null;
      if (order.dailySeq != null) {
        await this.db.order
          .update({
            where: { id: order.id },
            data: { dailySeq: order.dailySeq },
          })
          .catch(() => undefined); // 回写失败不阻塞出票（票面已带号）
      }
    }
    const n = Math.min(Math.max(1, Math.floor(copies)), COPY_LABELS.length);
    // IKRSJ2 库位打印开关：Campus.receiptShowLocation（Boolean，默认 true）。
    // 字段由主分支 schema 迁移补齐（本分支零 schema 变更），此处整行取出后
    // 宽位断言读取——字段未就位时恒 undefined → 默认 true（库位照打）；
    // schema 落地后此处零改动生效。关闭=全联不打库位（含商家联）。
    // IKSN21：二维码升级为微信 URL Link（道哥 2026-11-04）——微信扫一扫
    // 直达配送小程序到店确认页；生成失败回落 orderNo 文本码（旧行为，兼容
    // 存量小程序内扫码链路）。多联共用同一码，构建前生成一次。
    const campusRow = (await this.db.campus.findUnique({
      where: { id: order.campusId },
    })) as {
      receiptShowLocation?: boolean;
      receiptShowQrcode?: boolean;
    } | null;
    const showLocation = campusRow?.receiptShowLocation ?? true;
    // 小票二维码开关（道哥 2026-11-04）：关=不打票尾二维码及文案行，
    // 也不浪费微信调用（URL Link 不生成）
    const showQrcode = campusRow?.receiptShowQrcode ?? true;
    const arriveUrl = showQrcode
      ? await this.generateArriveLink(order.campusId, order.orderNo)
      : undefined;
    if (arriveUrl) order.arriveUrl = arriveUrl;
    const parts =
      n <= 1
        ? [this.buildReceipt(order, undefined, showLocation, showQrcode)]
        : COPY_LABELS.slice(0, n).map((label, index) => {
            if (index === 0)
              return this.buildReceipt(order, label, showLocation, showQrcode);
            return this.buildReceipt(
              {
                ...order,
                items: order.items?.map((line) => ({
                  ...line,
                  product: {
                    ...line.product,
                    location: undefined,
                    locationCode: undefined,
                  },
                })),
              },
              label,
              showLocation,
              showQrcode,
            );
          });
    const gap = Math.min(Math.max(0, Math.floor(gapSeconds)), 10);
    if (gap <= 0 || n <= 1) {
      await this.printRaw(parts.join('\n'), snOverride, {
        cacheIfOffline: true,
      });
      return;
    }
    // IKFFHO：逐联推送（间隔>0 才走），fire-and-forget 语义下 sleep 不占调用方事务
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await sleep(gap * 1000);
      try {
        await this.printRaw(parts[i], snOverride, { cacheIfOffline: true });
      } catch (error) {
        this.logger.warn(
          `订单 ${order.orderNo} 第 ${i + 1} 联（${COPY_LABELS[i]}）推送失败` +
            `（后续联照发，可订单抽屉补打）: ${
              error instanceof Error ? error.message : error
            }`,
        );
      }
    }
  }

  /** 绑定终端到开发者账号（IKBW0Q）：POST addPrinters，items=[{sn,name}]。
   *  芯烨云没有按台密钥——归属校验在云端（SN 与账号绑定，错误码 1001），
   *  此前误引入 key 参数（易联云/飞鹅的设计）已移除（IKC3FF 实证）。
   *  幂等：终端已存在（failMsg 1011 PRINTER_EXIST）视为绑定成功；
   *  其余失败原样透传云端提示。 */
  async addPrinter(sn: string, name?: string): Promise<void> {
    const user = process.env.XPYUN_USER;
    const userKey = process.env.XPYUN_USERKEY;
    if (!user || !userKey)
      throw new BadRequestException(
        '芯烨云账号未配置（XPYUN_USER/XPYUN_USERKEY），请联系平台管理员',
      );
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await fetch(PrinterService.ADD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({
        user,
        timestamp,
        sign: PrinterService.sign(user, userKey, timestamp),
        items: [{ sn, name: name || sn }],
      }),
    });
    const data = (await res.json().catch(() => null)) as {
      code?: number;
      msg?: string;
      data?: { success?: string[]; fail?: string[]; failMsg?: string[] };
    } | null;
    if (!res.ok || !data || data.code !== 0)
      throw new BadRequestException(
        `芯烨云绑定失败(${data?.code ?? res.status}): ${data?.msg ?? '无返回'}`,
      );
    const failMsg = (data.data?.failMsg ?? []).join('; ');
    // 1011 PRINTER_EXIST = 终端已在账号下，视为绑定成功
    if (failMsg && !/1011|EXIST/i.test(failMsg))
      throw new BadRequestException(`芯烨云绑定失败: ${failMsg}`);
  }

  /** 测试小票（IKBW0Q）：绑定后连通性验证，58mm 简票。 */
  async printTest(sn: string): Promise<void> {
    const lines = [
      TAG.center(TAG.big('不出寝食社')),
      TAG.center('打印机测试小票'),
      '-'.repeat(LINE_WIDTH),
      `时间：${fmtTime(new Date())}`,
      `终端：${sn}`,
      '-'.repeat(LINE_WIDTH),
      TAG.center('连通正常，可打印订单小票'),
      '<CUT>',
    ];
    await this.printRaw(lines.join('\n'), sn);
  }

  /** 票面构建：表头/商品清单/金额/收件信息/订单号二维码/感谢语/切刀。
   *  copyLabel（IKCZOX）：多联时票头联名行（仓库名/标语之后、分隔线之前）。
   *  showLocation（IKRSJ2）：库位打印开关（Campus.receiptShowLocation，默认
   *  true）——关闭时全联不打库位行；直接调用本方法不传=打（旧票面兼容）。 */
  buildReceipt(
    order: ReceiptOrderContext,
    copyLabel?: string,
    showLocation = true,
    showQrcode = true,
  ): string {
    const address = order.address ?? {};
    const lines: string[] = [];
    // 票头：当日分拣序号大字（IKHFDZ，仅商家联/单联——分拣锚点）+ 仓库名大字 + 平台名（+ 联名）
    if (order.dailySeq != null && (!copyLabel || copyLabel === '商家联'))
      lines.push(TAG.center(TAG.big(`单号 ${order.dailySeq}`)));
    lines.push(TAG.center(TAG.big(order.warehouseName || '不出寝食社')));
    lines.push(TAG.center('校园寝售 · 极速到寝'));
    if (copyLabel) lines.push(TAG.center(TAG.bold(`— ${copyLabel} —`)));
    lines.push('-'.repeat(LINE_WIDTH));
    lines.push(`订单号：${order.orderNo}`);
    lines.push(`下单时间：${fmtTime(order.createdAt)}`);
    lines.push(
      `配送方式：${order.deliveryMode === 'instant' ? '即时达' : '预约达'}` +
        (order.estimatedArrival ? ` ${order.estimatedArrival}` : ''),
    );
    if (order.remark) lines.push(`备注：${order.remark}`);
    lines.push('-'.repeat(LINE_WIDTH));
    // 商品清单（IKRSJ2 品名放大）：品名整行大字（<CB> 双倍宽高，物理行只容
    // 16 半角位=8 汉字，按半宽折行），「x数量 ￥价格」贴右独立一行——老
    // 「名价同行」布局在放大字号下必挤行，itemLineWrap 已随 IKRSJ2 移除。
    // 库位独立缩进行（IKD6H4 分拣备货单）：区域+编号都带，未配库位跳过；
    // showLocation=false 整单不打（IKRSJ2 校区开关，含商家联）。
    // 标签用中文「库位:」——▸ 等几何符号不在 GBK，芯烨云渲染成问号（¥ 同坑）
    for (const line of order.items ?? []) {
      const name = line.product?.name ?? '未知商品';
      const price = line.product?.price;
      // 商品区字号定版（道哥 2026-11-04）：品名/数量价格/库位统一 <B>
      // 放大一号加粗（本机型无纯加粗档），票头店名/单号保持 <CB> 大字；
      // wrapText 宽度不变（<B> 同为宽放大一倍，一行 16 半角位）
      for (const seg of wrapText(name, BIG_LINE_WIDTH))
        lines.push(TAG.bold(seg));
      lines.push(
        itemLine(
          '',
          TAG.bold(
            `x${line.quantity}${price == null ? '' : ' ' + yuan(price)}`,
          ),
        ),
      );
      const loc = [line.product?.location, line.product?.locationCode]
        .filter(Boolean)
        .join('-');
      // 库位行（道哥 2026-11-04 再次要求放大）：<B> 放大加粗靠左，比品名
      // <CB> 小一号。整行独立标签（同品名既有稳定用法），无行内混排——
      // 此前「排版乱套」疑似为样张中行内混排（实付 <B>￥x</B>）所致，非
      // 独立标签行问题。缩进取消防折行（15 位恰好一行）。【】GBK 安全
      if (loc && showLocation) lines.push(TAG.bold(`【库位:${loc}】`));
      // 商品块间空行（道哥 2026-11-04）：库位/价格与下一个商品品名太挤，
      // 空一行分隔；末个商品后同样留白，与金额区分隔线拉开呼吸感
      lines.push('');
    }
    lines.push('-'.repeat(LINE_WIDTH));
    lines.push(itemLine('商品金额', yuan(order.productAmount)));
    lines.push(itemLine('配送费', yuan(order.deliveryFee)));
    if (order.discount > 0)
      lines.push(itemLine('优惠', `-${yuan(order.discount)}`));
    lines.push(itemLine('实付', TAG.bold(yuan(order.payableAmount))));
    lines.push('-'.repeat(LINE_WIDTH));
    // 收件/联系人（IKRSJ2 挪位；IKX5I3 反馈155 道哥 2026-11-19）：放大到
    // 与商品清单同级（<B> 放大加粗 + BIG_LINE_WIDTH 半宽逐字折行）——拣货
    // 装袋时票尾即地址，最后一眼核对收件人。脱敏口径不变。
    const receiverLine = `收件：${[address.buildingName, address.room].filter(Boolean).join(' ') || '—'}`;
    for (const seg of wrapText(receiverLine, BIG_LINE_WIDTH))
      lines.push(TAG.bold(seg));
    if (address.contactName || address.phone) {
      const contactLine =
        `联系人：${address.contactName ?? ''} ${maskPhone(address.phone)}`.trim();
      for (const seg of wrapText(contactLine, BIG_LINE_WIDTH))
        lines.push(TAG.bold(seg));
    }
    // 票尾二维码（IKSN21 道哥 2026-11-04）：URL Link=微信扫一扫直达配送小
    // 程序到店确认页，文案「骑手扫码 · 到店取货」；生成失败回落 orderNo
    // 文本码（仓管/客服扫码查单 + 小程序内扫码旧行为），文案随之回旧口径。
    // receiptShowQrcode=false 整段不渲染（感谢语+切刀保留）
    if (showQrcode) {
      lines.push(TAG.center(TAG.qr(order.arriveUrl ?? order.orderNo)));
      lines.push(
        TAG.center(order.arriveUrl ? '骑手扫码 · 到店取货' : '扫码核验订单'),
      );
    }
    lines.push(TAG.center('感谢惠顾，欢迎再次下单'));
    lines.push('<CUT>');
    return lines.join('\n');
  }
}

/** 半角位宽：CJK 全角记 2，其余记 1。 */
function charWidth(ch: string): number {
  return /[\u2E80-\u9FFF\uF900-\uFAFF\uFF01-\uFF60\u3000-\u303F]/.test(ch)
    ? 2
    : 1;
}
/** 上海时区自然日 YYYY-MM-DD（IKHFDZ 发号日界：与票面时区口径一致） */
function shanghaiDateKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}
/** 品名折行（IKHFDZ 同批；IKRSJ2 起供品名大字半宽折行）：按 textWidth
 *  （中文 2 列/ASCII 1 列）逐字累计切行 */
function wrapText(s: string, width: number): string[] {
  const out: string[] = [];
  let cur = '';
  let w = 0;
  for (const ch of s) {
    const cw = textWidth(ch);
    if (w + cw > width) {
      out.push(cur);
      cur = ch;
      w = cw;
    } else {
      cur += ch;
      w += cw;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}
function textWidth(s: string): number {
  return [...s].reduce((n, ch) => n + charWidth(ch), 0);
}
/** 按 halfwidth 位截断（含省略号）。 */
function truncate(s: string, max: number): string {
  let w = 0;
  const out: string[] = [];
  for (const ch of s) {
    const cw = charWidth(ch);
    if (w + cw > max - 1) return out.join('') + '…';
    out.push(ch);
    w += cw;
  }
  return s;
}
/** 左右两栏拼行：左侧截断，右侧贴右边距。
 *  量宽前剥掉 <B> 等排版标签（渲染指令不占列，此前按原文近似导致实付行空格失真）；
 *  右列含 <B>/<CB> 时物理宽度 ×2——本机型该标签实测为放大加粗，放大段每个标称
 *  列占 2 物理列，不按 2 倍算实付必换行（2026-09-05 道哥票面实拍二次实证）；
 *  右对齐整体按 LINE_WIDTH-1 留 1 列安全边距——58mm 机型混排行打满 32 列实测会把
 *  末字符挤到下一行。 */
function itemLine(left: string, right: string): string {
  const bare = (s: string) => s.replace(/<[^>]+>/g, '');
  const scale = /<B>|<CB>/.test(right) ? 2 : 1;
  const rightW = Math.max(textWidth(bare(right)) * scale, 4);
  const wLeft = textWidth(bare(left));
  // 放大段（<B>）右缘留 4 列空隙、空格基准 11（2026-09-05 道哥实测票定版：
  // 大字贴边显挤）；数位变长空格自适应收缩，物理宽永不超 31 列
  const pad =
    scale > 1
      ? Math.max(1, Math.min(11, LINE_WIDTH - 5 - wLeft - rightW))
      : Math.max(1, LINE_WIDTH - 1 - wLeft - rightW);
  const fixedLeft = truncate(left, LINE_WIDTH - 1 - rightW);
  return fixedLeft + ' '.repeat(pad) + right;
}
/** 金额格式化：全角 ￥——半角 ¥(U+00A5) 不在 GBK 字符集，打印时会被云端静默丢弃。
 *  去掉多余尾零（2026-09-05 道哥决策）：￥11.00 → ￥11、￥3.50 → ￥3.5，
 *  数值语义不变，字符串更短——58mm 行宽紧张的根治手段。 */
const yuan = (fen: number) => `￥${parseFloat((Number(fen) / 100).toFixed(2))}`;
/** 小票时间固定按东八区渲染：API 容器时区是 UTC（无 TZ），getHours() 等本地
 *  方法在容器里会少 8 小时；业务是中国校园场景，显式锁 Asia/Shanghai 不依赖部署环境。 */
const SHANGHAI_TIME = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function fmtTime(t: Date | string): string {
  const d = t instanceof Date ? t : new Date(t);
  const parts = Object.fromEntries(
    SHANGHAI_TIME.formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
function maskPhone(phone?: string): string {
  if (!phone) return '';
  return phone.length === 11
    ? `${phone.slice(0, 3)}****${phone.slice(7)}`
    : phone;
}
