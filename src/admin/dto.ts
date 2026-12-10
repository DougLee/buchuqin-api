import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/** 条码选填（IKFQQ0）：空/缺省落 null（schema String?），填了才校验 8-14 位数字；
 *  空串在 Transform 归一为 undefined，避免库内存空串撞复合唯一索引。 */
export class BarcodeDto {
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  @IsString()
  @Matches(/^\d{8,14}$/, { message: '条码必须是 8-14 位数字' })
  barcode?: string;
}

/** 条码查询（录入弹窗带价查资料）必须有条码，不参与选填化（IKFQQ0）。 */
export class LookupBarcodeDto {
  @IsString()
  @Matches(/^\d{8,14}$/, { message: '条码必须是 8-14 位数字' })
  barcode!: string;
}

export class InventoryTxnQueryDto {
  @IsOptional() @IsString() campus?: string;
  @IsOptional() @IsString() productId?: string;
  @IsOptional() @IsString() keyword?: string;
  @IsOptional() @IsString() page?: string;
  @IsOptional() @IsString() pageSize?: string;
  @IsOptional() @IsString() productName?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsString() operator?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  start?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  end?: string;
}

/** 校区从官方商品库导入（IKAJSO）：官方库商品 id 数组，批量多选。 */
export class ImportProductsDto {
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(50)
  productIds!: string[];
}

export class CreateProductDto extends BarcodeDto {
  @IsString() @MaxLength(80) name!: string;
  @IsOptional() @IsString() @MaxLength(120) subtitle?: string;
  @IsString() categoryId!: string;
  /** IKC1AC：官方行=批发价格，校区行=实际售价。 */
  @Type(() => Number) @IsNumber() @Min(0) price!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) originalPrice?: number;
  /** 进货价（IKC1AC）：仅官方库建档接受，校区出口一律剔除。 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) costPrice?: number;
  /** 批发价格（IKC1AC）：仅官方库建档接受，缺省取 price。 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) wholesalePrice?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  localPurchasePrice?: number;
  @Type(() => Number) @IsInt() @Min(0) stock!: number;
  @IsOptional() @IsString() tag?: string;
  @IsOptional() @IsString() image?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weight?: number;
  /** 详情多图（IK9SNS）：COS URL 数组，顺序即详情页轮播顺序。 */
  @IsOptional()
  @IsArray()
  @Matches(/^https?:\/\//, {
    each: true,
    message: '图片地址必须是 http(s) URL',
  })
  @MaxLength(500, { each: true })
  @ArrayMaxSize(9)
  images?: string[];
  /** 库位（IK9U40 / IKA0VG）：库位管理字典里的区域名。 */
  @IsOptional() @IsString() @MaxLength(20) location?: string;
  /** 库位编号（IKA0VG）：区域内具体位置，规则人工控制，可不填。 */
  @IsOptional() @IsString() @MaxLength(20) locationCode?: string;
  /** 单位属性（IKFOPU）：零售单位空 = 展示处不显示单位文字。 */
  @IsOptional() @IsString() @MaxLength(6) retailUnit?: string;
  @IsOptional() @IsString() @MaxLength(6) wholesaleUnit?: string;
  /** 每件含量：批发单位包含的零售单位数，1~999，无件概念填 1。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999)
  unitsPerCase?: number;
  /** 商品介绍（IKAHAU）：纯文本多行 ≤2000 字，空 = C 端不渲染区块。 */
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  /** 周期限购（IKQZY7）：none/once/weekly/monthly，校区行配置 */
  @IsOptional() @IsIn(['none', 'once', 'weekly', 'monthly'])
  purchaseLimit?: 'none' | 'once' | 'weekly' | 'monthly';
}
/**
 * 商品改价专用端点（蛋词体系字段级分权，2026-09-19）：
 * 价格字段单独成 PATCH /admin/products/:id/price，判权走 products.price 按钮模式。
 * 单位分；至少传一个价格字段（controller 校验）。
 */
export class UpdateProductPriceDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) originalPrice?: number;
  /** 进货价：仅官方库行接受（service 校验 campus）。 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) costPrice?: number;
  /** 批发价：仅官方库行接受（service 校验 campus）。 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) wholesalePrice?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  localPurchasePrice?: number;
}
/** 身份证补录专用端点（POST /admin/recruit-applications/:id/idcard）。 */
export class UpdateRecruitIdcardDto {
  @IsOptional() @IsString() @MaxLength(30) idCardNo?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) idCardImages?: string[];
}
/** 建菜单节点（code 后端生成，结构可后续调整）。 */
export class CreateAdminMenuDto {
  @IsString() @MinLength(1) @MaxLength(30) name!: string;
  @IsIn([0, 1, 2]) type!: number;
  @IsOptional() @IsString() parentCode?: string;
  @IsOptional() @IsString() parentId?: string | null;
  @IsOptional() @IsString() @MaxLength(240) viewPath?: string;
  @IsOptional() @IsBoolean() keepAlive?: boolean;
  @IsOptional() @IsBoolean() isShow?: boolean;
  /** URL 模式串（"METHOD /admin/…"），按钮行通常必填、目录行留空。 */
  @IsOptional() @IsArray() @IsString({ each: true }) perms?: string[];
  @IsOptional() @IsString() @MaxLength(120) path?: string;
  @IsOptional() @IsString() @MaxLength(40) icon?: string;
  @IsOptional() @Type(() => Number) @IsInt() orderNum?: number;
}
/** 修改菜单：所有菜单均可维护结构与表现字段。 */
export class UpdateAdminMenuDto {
  @IsOptional() @IsString() @MaxLength(240) viewPath?: string;
  @IsOptional() @IsBoolean() keepAlive?: boolean;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(30) name?: string;
  @IsOptional() @IsString() @MaxLength(40) icon?: string;
  @IsOptional() @Type(() => Number) @IsInt() orderNum?: number;
  @IsOptional() @IsBoolean() isShow?: boolean;
  @IsOptional() @IsIn([0, 1, 2]) type?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) perms?: string[];
  @IsOptional() @IsString() @MaxLength(120) path?: string;
  @IsOptional() @IsString() parentId?: string | null;
}
/** 商品改价/改库存/换头图（IK9RWX）：image 走 COS 上传后的公网 URL。
 *  资料可编辑（IKAHAT）：名称/副标题/分类/原价/标签/重量并入 PATCH。 */
export class UpdateProductDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) price?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) stock?: number;
  /** 上下架（IKC1AB）：hq 官方库放行/回收、校区自管本地上架。 */
  @IsOptional() @IsIn(['on-sale', 'off-sale']) status?: 'on-sale' | 'off-sale';
  /** 进货价（IKC1AC）：仅官方库行接受（service 校验 campus）。 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) costPrice?: number;
  /** 批发价格（IKC1AC）：仅官方库行接受（service 校验 campus）。 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) wholesalePrice?: number;
  @IsOptional() @IsIn(['HQ', 'LOCAL']) procurementMode?: 'HQ' | 'LOCAL';
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  localPurchasePrice?: number;
  /** 资料字段（IKAHAT）：全部可选（PATCH 语义），空白 name 由 service 拒绝。 */
  @IsOptional() @IsString() @MaxLength(80) name?: string;
  @IsOptional() @IsString() @MaxLength(120) subtitle?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) originalPrice?: number;
  @IsOptional() @IsString() tag?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weight?: number;
  @IsOptional() @IsString() categoryId?: string;
  @IsOptional()
  @Matches(/^https?:\/\//, { message: '图片地址必须是 http(s) URL' })
  @MaxLength(500)
  image?: string;
  /** 详情多图（IK9SNS）：整组提交覆盖，空数组清空回退单图。 */
  @IsOptional()
  @IsArray()
  @Matches(/^https?:\/\//, {
    each: true,
    message: '图片地址必须是 http(s) URL',
  })
  @MaxLength(500, { each: true })
  @ArrayMaxSize(9)
  images?: string[];
  /** 库位（IKA0VG）：字典区域名 + 编号手填。 */
  @IsOptional() @IsString() @MaxLength(20) location?: string;
  @IsOptional() @IsString() @MaxLength(20) locationCode?: string;
  /** 单位属性（IKFOPU）：PATCH 语义可选；校区同步行由 service 剔除（只读）。 */
  @IsOptional() @IsString() @MaxLength(6) retailUnit?: string;
  @IsOptional() @IsString() @MaxLength(6) wholesaleUnit?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999)
  unitsPerCase?: number;
  /** 商品介绍（IKAHAU）：整段覆盖，空串清空。 */
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  /** 周期限购（IKQZY7）：PATCH 可选；官方库行恒 none（service 校验）。 */
  @IsOptional() @IsIn(['none', 'once', 'weekly', 'monthly'])
  purchaseLimit?: 'none' | 'once' | 'weekly' | 'monthly';
}
/**
 * 组织商品目录（IKKRMX / ADR-0001 决策 4）：组织层建档/编辑。
 * 字段语义与校区行不同：price=组织供货价（组织对内各校区供货）、
 * costPrice=组织进货价（自主采购口径下必填）、wholesalePrice=平台批发价快照
 * （平台供货口径的成本基数）；supplyMode=采购来源（'platform'=平台供货 /
 * 'local'=自主采购，与校区行 procurementMode 正交）。
 */
export class CreateOrgProductDto extends CreateProductDto {
  @IsOptional()
  @IsIn(['platform', 'local'])
  supplyMode?: 'platform' | 'local';
}
export class UpdateOrgProductDto extends UpdateProductDto {
  @IsOptional()
  @IsIn(['platform', 'local'])
  supplyMode?: 'platform' | 'local';
}
/** 组织目录→组织内校区导入（IKKRMX）：目标校区必须属于该组织（service 校验）。 */
export class ImportOrgProductDto {
  @IsString() campusId!: string;
}
/** 首页 Banner（IK9RX2）：后台可管；color 为预置主题键（green/orange/dark）或自定义 hex。 */
export class CreateBannerDto {
  @IsOptional() @IsIn(['day', 'night']) businessType?: 'day' | 'night';
  @IsString() @MinLength(1) @MaxLength(30) title!: string;
  @IsOptional() @IsString() @MaxLength(50) subtitle?: string;
  @IsOptional() @IsString() @MaxLength(20) badge?: string;
  @IsString()
  @Matches(/^(green|orange|dark|#[0-9a-fA-F]{6})$/, {
    message: '主题色必须是 green/orange/dark 或 #RRGGBB',
  })
  color!: string;
  /** Banner 背景图：COS 上传后的公网 URL，空 = 纯色主题帧。 */
  @IsOptional()
  @Matches(/^https?:\/\//, { message: '图片地址必须是 http(s) URL' })
  @MaxLength(500)
  image?: string;
  /** 图文详情（IK9SNN）：多行文本，https:// 开头的行渲染为图片；空 = 不可点。 */
  @IsOptional() @IsString() @MaxLength(5000) content?: string;
  /** 详情长图（IKC1AD）：点击 Banner 进详情页通铺展示的主口径；空 = 不可点。 */
  @IsOptional() @IsString() @MaxLength(500) detailImage?: string;
  /** 展示位置（IKA57F）：缺省 home 首页轮播。 */
  @IsOptional() @IsIn(['home', 'pay-success']) placement?:
    'home' | 'pay-success';
  /** 点击跳转（IKE9YC）：none 无 / page 站内页面；跳转优先于图文详情。 */
  @IsOptional() @IsIn(['none', 'page']) linkType?: 'none' | 'page';
  /** 站内页面路径（支持带参，如 pages/coupons/index、pages/product/detail?id=x）。 */
  @IsOptional() @IsString() @MaxLength(200) linkUrl?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
  /** 投放校区（IKAJSL Banner 归总部）：空串 = 全部校区；仅 hq 操作者生效。 */
  @IsOptional() @IsString() campusId?: string;
}
export class UpdateBannerDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(30) title?: string;
  @IsOptional() @IsString() @MaxLength(50) subtitle?: string;
  @IsOptional() @IsString() @MaxLength(20) badge?: string;
  /** 详情长图（IKC1AD）：空串语义清空（Banner 回到不可点）。 */
  @IsOptional() @IsString() @MaxLength(500) detailImage?: string;
  @IsOptional()
  @IsString()
  @Matches(/^(green|orange|dark|#[0-9a-fA-F]{6})$/, {
    message: '主题色必须是 green/orange/dark 或 #RRGGBB',
  })
  color?: string;
  @IsOptional()
  @Matches(/^https?:\/\//, { message: '图片地址必须是 http(s) URL' })
  @MaxLength(500)
  image?: string;
  /** 图文详情（IK9SNN）：空串语义清空（Banner 回到不可点）。 */
  @IsOptional() @IsString() @MaxLength(5000) content?: string;
  /** 展示位置（IKA57F）：undefined 跳过更新。 */
  @IsOptional() @IsIn(['home', 'pay-success']) placement?:
    'home' | 'pay-success';
  /** 点击跳转（IKE9YC）：undefined 跳过；跳转优先于图文详情。 */
  @IsOptional() @IsIn(['none', 'page']) linkType?: 'none' | 'page';
  /** 站内页面路径：空串语义清空。 */
  @IsOptional() @IsString() @MaxLength(200) linkUrl?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
  @IsOptional() @IsIn(['active', 'hidden']) status?: 'active' | 'hidden';
}
/** 促销活动（ADR-0006 / IKAHFF）：type 区分秒杀/临期，price 为促销价（分），
 *  必须低于商品现价；同商品时间窗重叠由 service 拒绝（同期唯一生效）。 */
/** 首页推荐位保存（IKH0EK）：全量有序商品 id 列表（编辑态一次性提交） */
export class SaveFeaturedDto {
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(50)
  productIds!: string[];
}

export class CreatePromotionDto {
  @IsString() productId!: string;
  @IsIn(['seckill', 'clearance']) type!: 'seckill' | 'clearance';
  @Type(() => Number) @IsInt() @Min(1) price!: number;
  @IsDateString() startsAt!: string;
  @IsDateString() endsAt!: string;
}
export class UpdatePromotionDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) price?: number;
  @IsOptional() @IsDateString() startsAt?: string;
  @IsOptional() @IsDateString() endsAt?: string;
  /** active/disabled：进行中停用立即生效（C 端读时回落）。 */
  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
}
/** 配送费/起送门槛配置（IK9SO6）：金额单位分。 */
export class UpdateDeliveryConfigDto {
  @Type(() => Number) @IsInt() @Min(0) deliveryFeeInstant!: number;
  @Type(() => Number) @IsInt() @Min(0) deliveryFeeScheduled!: number;
  @Type(() => Number) @IsInt() @Min(0) deliveryThreshold!: number;
  // 打烊停单（IKGI1C）：每日打烊窗 HH:mm（跨零点合法，相等 = 不打烊）+
  // 手动闭店开关；三字段均可选，不传不动原值
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: '打烊开始时间须为 HH:mm' })
  closeStart?: string;
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: '打烊结束时间须为 HH:mm' })
  closeEnd?: string;
  @IsOptional() @IsBoolean() manualClosed?: boolean;
  /** 无楼长提示（IKHMKR 校区自定义）：空串=回落默认文案；≤60 字 */
  @IsOptional()
  @IsString()
  @MaxLength(60, { message: '提示文案最多 60 字' })
  noManagerTip?: string;
  /** 预约达营销文案（IKSN20）：结算页「2小时送达」卡片营销行；空串=回落默认 */
  @IsOptional()
  @IsString()
  @MaxLength(40, { message: '营销文案最多 40 字' })
  scheduledGiftText?: string;
  /** 商品详情页「配送到寝」说明三段（IKSN20）：空串=各自回落默认文案 */
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: '标题最多 20 字' })
  deliveryStoryTitle?: string;
  @IsOptional()
  @IsString()
  @MaxLength(30, { message: '主句最多 30 字' })
  deliveryStoryMain?: string;
  @IsOptional()
  @IsString()
  @MaxLength(80, { message: '说明最多 80 字' })
  deliveryStoryDesc?: string;
  /** 订单自动出库开关（IKM55A）：可选不传不动；开启=paid 单 N 秒后 Cron 自动出库 */
  @IsOptional()
  @IsBoolean()
  autoOutboundEnabled?: boolean;
  /** 小票库位打印开关（IKRSJ2）：关=小票全联不打库位行；不传不动原值 */
  @IsOptional()
  @IsBoolean()
  receiptShowLocation?: boolean;
  /** 小票二维码打印开关：关=不打票尾二维码及文案行；不传不动原值 */
  @IsOptional()
  @IsBoolean()
  receiptShowQrcode?: boolean;
  /** 自动出库延迟秒数（IKM55A）：10~600，默认 60 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(10, { message: '自动出库延迟至少 10 秒' })
  @Max(600, { message: '自动出库延迟最多 600 秒' })
  autoOutboundDelaySeconds?: number;
  /** 楼长销售额展示开关（IKRSIZ #108）：关=配送端工作台不下发销售额 */
  @IsOptional()
  @IsBoolean()
  managerSalesVisible?: boolean;
  /** 楼长提成模式（IKRSIX #112）：per-order=按单固定（配送费直取）；rate=销售比例 */
  @IsOptional()
  @IsIn(['per-order', 'rate'])
  managerCommissionMode?: string;
  /** 楼长提成比例（IKRSIX #112，万分比 5%=500）：仅 rate 模式消费；0=比例未配 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  managerCommissionRate?: number;
  /** 企微微信客服链接（IKRSIY #195）：空串=未配置走旧客服弹层；≤200 字 */
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: '客服链接最多 200 字' })
  serviceKfUrl?: string;
  /** 企微企业 ID（IKRSIY #195）：openCustomerServiceChat 的 corpAccessId，空=拉不起 */
  serviceKfCorpId?: string;
  /** 用户订单详情下发骑手/楼长真实电话开关（IKRSIY #107） */
  @IsOptional()
  @IsBoolean()
  showDeliveryContacts?: boolean;
  /** 到店前退款是否退配送费的校区级覆盖（IKRSIY #91）：默认不退 */
  @IsOptional()
  @IsBoolean()
  refundDeliveryFeeBeforeArrive?: boolean;
}
export class CreateCouponDto {
  @IsString() @MaxLength(40) name!: string;
  // IKDCVO：partner 异业券不参与下单，amount/threshold 须传 0 → Min(0)
  // 放行；platform 金额券的正数约束按 kind 在 service 校验。
  @Type(() => Number) @IsNumber() @Min(0) amount!: number;
  @Type(() => Number) @IsNumber() @Min(0) threshold!: number;
  /** IKDEN2：不传 = 不限量（null）；传则 ≥1 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) total?: number;
  // 不传 = 长期有效（IKDCVO）。
  @IsOptional() @IsString() expiresAt?: string;
  @IsOptional() @IsIn(['platform', 'partner']) kind?: string;
  // IKSW1F 夜宵券（T52 双向隔离）：不传=day（存量行为零变化）；night=夜宵
  // 专用券（夜宵领券入口/夜宵订单可用，白天链路全拒）。创建后不可改
  // （UpdateCouponDto 不收此字段）。
  @IsOptional() @IsIn(['day', 'night']) businessType?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) nightProductIds?: string[];
  @IsOptional() @IsIn(['manual', 'lottery', 'signup']) trigger?: string;
  @IsOptional() @IsString() @MaxLength(60) remark?: string;
  /** 支付后推荐（道哥 2026-09-08）：支付成功页领券卡展示 */
  @IsOptional() @IsBoolean() featuredAfterPay?: boolean;
  /** 每人限领张数（IKKEWS）：默认 1；>1 时同券同用户可持多张 */
  /** 每人限领张数（IKKEWS）：0=不限制 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) perUserLimit?: number;
  /** 定向券（IKKEWS）：领券中心不显示、领取接口拒绝，只能定向发放触达 */
  @IsOptional() @IsBoolean() targetedOnly?: boolean;
}
/**
 * 优惠券编辑（IKDERC）：全字段可选，至少传一个。
 * 已发放（claimed>0）时面额/门槛锁定（资金口径）；总量不得小于已发数，
 * null=转不限量；expiresAt null=转长期。kind/trigger 不开放编辑。
 */
export class UpdateCouponDto {
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) nightProductIds?: string[];
  @IsOptional() @IsIn(['active', 'paused']) status?: 'active' | 'paused';
  /** 支付后推荐（道哥 2026-09-08）：支付成功页领券卡展示。 */
  @IsOptional() @IsBoolean() featuredAfterPay?: boolean;
  /** 每人限领张数（IKKEWS）：默认 1 */
  /** 每人限领张数（IKKEWS）：0=不限制 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) perUserLimit?: number;
  /** 定向券标记（IKKEWS）：领券中心不可见，仅定向发放 */
  @IsOptional() @IsBoolean() targetedOnly?: boolean;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(40) name?: string;
  @IsOptional() @IsString() @MaxLength(60) remark?: string;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  amount?: number | null;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  threshold?: number | null;
  /** null = 转不限量（IKDEN2 口径） */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  total?: number | null;
  /** null = 转长期有效；传 ISO 日期串改固定日期 */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  expiresAt?: string | null;
}
/** 批量放行/回收（IKCKX4）：官方库放行回收、校区批量上下架共用 */
export class BatchProductStatusDto {
  @IsArray() @IsString({ each: true }) ids!: string[];
  @IsIn(['on-sale', 'off-sale']) status!: 'on-sale' | 'off-sale';
}
export class IssueCouponDto {
  /** IKD6FI：userIds 与定向条件（phones/buildingId/floor/roomNos）至少给一种，并集去重 */
  @IsOptional() @IsArray() @IsString({ each: true }) userIds?: string[];
  /** 按绑定手机号指定用户（邮箱/昵称不可靠，需求指定手机号口径） */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(500)
  phones?: string[];
  /** 按寝室地址定向：楼栋必填，楼层/寝室号可选收窄 */
  @IsOptional() @IsString() buildingId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) floor?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) roomNos?: string[];
  /** IKKEWS：本次给每个命中用户发放的张数（默认 1；上限=每人限领−已持有） */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) count?: number;
}
/** 盘点校准（IKD6FJ）：提交实际清点数量，系统自动算差额落账。 */
export class StocktakeDto {
  @IsString() productId!: string;
  @Type(() => Number) @IsInt() @Min(0) countedQty!: number;
  // IKRSIX #85（道哥 2026-10-30）：盘点原因收敛枚举——盘点统计页按原因聚合
  // （线下销售/赠送/货损/丢损），自由文本没法归类。落流水仍带「盘点校准：」前缀。
  @IsOptional()
  @IsIn(['线下销售', '赠送', '货损', '丢损'])
  reason?: string;
}
/** 采购申请（IKD6FJ）：校区提交 → hq 审核 → 通过后入库。 */
export class CreatePurchaseRequestDto {
  @IsString() productId!: string;
  @Type(() => Number) @IsInt() @Min(1) quantity!: number;
  @IsOptional() @IsString() @MaxLength(120) reason?: string;
}
/**
 * 手动采购记录（IKRSIX #97）：校区自主零星采购台账，纯登记不动库存——
 * 与订货批次流（RestockOrder/PurchaseOrder）无关。金额一律整数分（IK8W5K）。
 */
export class CreatePurchaseRecordDto {
  @IsString() @MinLength(1) @MaxLength(80) productName!: string;
  /** 入库数量（零售单位，正整数） */
  @Type(() => Number) @IsInt() @Min(1) qty!: number;
  /** 自主采购价（分/零售单位，允许 0=赠品/自产） */
  @Type(() => Number) @IsInt() @Min(0) price!: number;
  /** 商品过期时间（ISO 日期串），可空=不登记效期 */
  @IsOptional() @IsDateString() expiresAt?: string;
  /** 入库日期（ISO 日期串） */
  @IsDateString() purchasedAt!: string;
  @IsOptional() @IsString() @MaxLength(200) remark?: string;
}
export class AuditPurchaseRequestDto {
  @IsIn(['approved', 'rejected']) action!: 'approved' | 'rejected';
  @IsOptional() @IsString() @MaxLength(120) note?: string;
}
/** 订货批次（IKFOQ0）：总部创建，窗口内校区按件订货。
 *  IKFOQ0 第二轮（道哥拍板）：商品范围恒等官方库在售全集，不再勾选。 */
export class CreateRestockBatchDto {
  @IsString() @MinLength(1) @MaxLength(60) name!: string;
  @IsDateString() startAt!: string;
  @IsDateString() endAt!: string;
}
export class UpdateRestockBatchDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) name?: string;
  @IsOptional() @IsDateString() startAt?: string;
  @IsOptional() @IsDateString() endAt?: string;
}
/** 订货行：按批发单位（件）计，换算按官方行 unitsPerCase 快照。 */
export class RestockOrderItemDto {
  @IsString() productId!: string;
  @Type(() => Number) @IsInt() @Min(1) cases!: number;
  @IsOptional() @IsString() @MaxLength(60) remark?: string;
}
/** 保存订货单：items 全量替换（草稿/驳回态可改）。 */
export class SaveRestockOrderDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => RestockOrderItemDto)
  items!: RestockOrderItemDto[];
}
/** 订货审核（IKFOQ0/IKJC1R）：confirm 确认、reject 驳回、revoke 撤销回待审核。 */
export class AuditRestockOrderDto {
  @IsIn(['confirm', 'reject', 'revoke']) action!:
    'confirm' | 'reject' | 'revoke';
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}
export class CreateBuildingDto {
  @IsString() @MaxLength(30) name!: string;
  @Type(() => Number) @IsInt() @Min(1) floors!: number;
  @IsBoolean() hasElevator!: boolean;
  @IsIn(['male', 'female', 'mixed']) gender!: 'male' | 'female' | 'mixed';
}
export class UpdateBuildingDto {
  @IsOptional() @IsString() @MaxLength(30) name?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) floors?: number;
  @IsOptional() @IsBoolean() hasElevator?: boolean;
  @IsOptional() @IsIn(['male', 'female', 'mixed']) gender?: string;
}
export class CreateRoomDto {
  @Type(() => Number) @IsInt() @Min(1) floor!: number;
  @IsString() @MaxLength(10) roomNo!: string;
}
const STAFF_STATUSES = ['online', 'paused', 'offline'] as const;
/** 楼长系含实习楼长（2026-09-14 道哥放开后台手建，此前仅招募审批可产出）。 */
const STAFF_ROLES = [
  'building-manager',
  'intern-building-manager',
  'fulltime-rider',
  'parttime-rider',
] as const;
export class CreateStaffDto {
  @IsOptional() @IsBoolean() dayDuty?: boolean;
  @IsOptional() @IsString() @MinLength(1) nightStoreId?: string | null;
  @IsString() @MaxLength(20) name!: string;
  @IsIn(STAFF_ROLES) role!: string;
  @IsString() @MaxLength(20) staffNo!: string;
  /** 联系电话（IKP0AP）：后台联系配送员/楼长端拨号用，格式同 servicePhone。
   *  道哥定稿「新建必填」：API 层可选收（强制必填破坏存量调用），必填校验由
   *  admin 前端承担；空/缺省落空串=未录入，骑手端可自助补录。 */
  @IsOptional() @Matches(/^[0-9-]{3,20}$/, { message: '联系电话格式不正确' })
  phone?: string;
  @IsOptional() @IsString() buildingId?: string;
  @IsOptional() @IsIn(STAFF_STATUSES) status?: string;
  /** 服务范围（IKGVOO，2026-09-18 道哥）：可选所属校区，缺省回落账号绑定校区 */
  @IsOptional() @IsString() campusId?: string;
}
export class UpdateStaffDto {
  @IsOptional() @IsBoolean() confirmDuties?: boolean;
  @IsOptional() @IsBoolean() expectedDayDuty?: boolean;
  @IsOptional() @IsString() @MinLength(1) expectedDayBuildingId?: string | null;
  @IsOptional() @IsString() @MinLength(1) expectedNightStoreId?: string | null;
  @IsOptional() @IsBoolean() dayDuty?: boolean;
  @IsOptional() @IsString() @MinLength(1) nightStoreId?: string | null;
  @IsOptional() @IsString() @MaxLength(20) name?: string;
  @IsOptional()
  @IsIn(STAFF_ROLES)
  role?: string;
  @IsOptional() @IsString() @MaxLength(20) staffNo?: string;
  /** 联系电话（IKP0AP）：员工编辑透传，格式同 servicePhone（3-20 位数字与-） */
  @IsOptional() @Matches(/^[0-9-]{3,20}$/, { message: '联系电话格式不正确' })
  phone?: string;
  @IsOptional() @IsString() buildingId?: string | null;
  @IsOptional() @IsIn(STAFF_STATUSES) status?: string;
  /** 改派服务范围（IKGVOO）：改派时已绑楼栋自动清空为「待分配」 */
  @IsOptional() @IsString() campusId?: string;
}
export class StockInDto {
  @IsString() productId!: string;
  @Type(() => Number) @IsInt() @Min(1) quantity!: number;
  @IsString() @MaxLength(120) reason!: string;
}
export class AdjustStockDto {
  @IsString() productId!: string;
  @Type(() => Number) @IsInt() delta!: number;
  @IsString() @MaxLength(120) reason!: string;
}
/** 提成规则（IK8W5L）：四维（楼栋/楼层/重量档/模式）组合 → 单价。 */
export class CreateCommissionRuleDto {
  @IsOptional() @IsString() buildingId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) floor?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weightFrom?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weightTo?: number;
  @IsOptional() @IsIn(['instant', 'scheduled']) mode?: string;
  @Type(() => Number) @IsNumber() @Min(0.01) price!: number;
  @IsOptional() @IsString() effectiveAt?: string;
}
export class UpdateCommissionRuleDto {
  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0.01) price?: number;
}
/** 调配邀请（IK8W5Y）：平台邀请楼长代管请假楼长的楼栋。 */
export class CreateDispatchInvitationDto {
  @IsString() targetStaffId!: string;
  @IsString() buildingId!: string;
  @IsString() startAt!: string;
  @IsString() endAt!: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) reward?: number;
}

/** 后台账号管理（IK9KWO → RBAC V1 2026-09-19）：授权=角色+生效范围条目，
 *  全量重设语义；权限永远经角色获得（不做账号直授权）。 */
export class AccountGrantDto {
  /** 角色编码（须为已存在角色，内置超管除外——超管为 platform 授权同码） */
  @IsString() roleCode!: string;
  /** platform=平台级（跨校区）| campus=指定校区（campusId 必填） */
  @IsIn(['platform', 'campus']) scope!: 'platform' | 'campus';
  @IsOptional() @IsString() campusId?: string;
}
export class CreateAccountDto {
  @Matches(/^[a-zA-Z0-9_]{3,20}$/, {
    message: '用户名需为 3-20 位字母/数字/下划线',
  })
  username!: string;
  @IsString() @MinLength(8, { message: '密码至少 8 位' }) password!: string;
  @IsOptional() @IsString() @MaxLength(30) nickname?: string;
  /** 初始授权（可空=建号后再配；roleCode/scope/campusId 由 RBAC 服务校验） */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AccountGrantDto)
  grants?: AccountGrantDto[];
  /**
   * IKKRMP（ADR-0001）固定数据边界层级：platform 跨组织 | org 组织级 |
   * campus 校区级。缺省 NULL=历史推导（campusId 空或 campus-hq→平台级，
   * 其余→校区级）。仅超管可设（accounts 写端点 isSuperOnlyOperation 拦截）。
   */
  @IsOptional()
  @IsIn(['platform', 'org', 'campus'])
  orgLevel?: 'platform' | 'org' | 'campus';
  /** 组织级账号固定组织（orgLevel='org' 必填且须已存在；platform/campus 不得指定） */
  @IsOptional() @IsString() organizationId?: string | null;
}
export class UpdateAccountDto {
  @IsOptional() @IsString() @MaxLength(30) nickname?: string;
  /** 重置密码（超管操作，无需旧密码；重置后该账号全部会话失效）。 */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: '密码至少 8 位' })
  password?: string;
  /** active | disabled（停用即登录+鉴权双拒） */
  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
  /** 全量重设授权（整体替换） */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AccountGrantDto)
  grants?: AccountGrantDto[];
  /** IKKRMP：改固定层级；显式 null=清除回历史推导 */
  @IsOptional()
  @IsIn(['platform', 'org', 'campus'])
  orgLevel?: 'platform' | 'org' | 'campus' | null;
  /** IKKRMP：改固定组织；显式 null=清除（合并后状态校验见 RBAC 服务） */
  @IsOptional() @IsString() organizationId?: string | null;
}
/** 商品类别（全局字典）：名称 + 排序 + 类别图 + 可见性开关（IKC9M4），
 *  删除时有关联商品拒绝。 */
export class CreateCategoryDto {
  @IsString() @MinLength(1) @MaxLength(20) name!: string;
  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
  /** 类别图（IK9RX0）：COS 上传后的公网 URL，空 = 无图。 */
  @IsOptional()
  @Matches(/^https?:\/\//, { message: '类别图必须是 http(s) URL' })
  @MaxLength(500)
  image?: string;
  /** 在小程序显示（IKC9M4）：false = C 端全链路隐藏该类目及其商品。 */
  @IsOptional() @Type(() => Boolean) hidden?: boolean;
}
export class UpdateCategoryDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20) name?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
  // IKC1AA：允许空串 = 恢复默认图标（用户端回落本地哈希图标）；非空须为图片 URL
  @IsOptional()
  @Matches(/^$|^https?:\/\//, { message: '类别图必须是 http(s) URL' })
  @MaxLength(500)
  image?: string;
  /** 在小程序显示（IKC9M4）：false = C 端全链路隐藏该类目及其商品。 */
  @IsOptional() @Type(() => Boolean) hidden?: boolean;
}

/** 库位字典（IKA0VG）：人工维护库位区域列表，商品表单下拉选择。 */
export class CreateLocationDto {
  @IsString() @MinLength(1) @MaxLength(20) name!: string;
  @IsOptional() @IsString() @MaxLength(100) note?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
}
export class UpdateLocationDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20) name?: string;
  @IsOptional() @IsString() @MaxLength(100) note?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
}
/** 手动改订单状态（IKA0UT）：运营兜底工具，原因必填进审计日志。 */
export class UpdateOrderStatusDto {
  @IsString() status!: string;
  @IsOptional() @IsString() @MaxLength(200) reason?: string;
}
/** 微信群二维码新增/替换（IKAJSY）：buildingId 空/缺省 = 校级大群。 */
export class UpsertWechatGroupDto {
  @IsOptional() @IsString() buildingId?: string;
  /** COS 上传后的公网 URL。 */
  @IsString() @MinLength(1) @MaxLength(500) image!: string;
}
/** 校区本体管理（IKAJSL）：仅总部长可建/改校区（新校区接入入口）。 */
export class CreateCampusDto {
  /**
   * 平台账号新建校区时必填；组织账号提交的值会被服务端忽略并强制使用账号所属组织。
   */
  @IsOptional() @IsString() @MinLength(1) organizationId?: string;
  @IsString() @MinLength(2) @MaxLength(30) name!: string;
  @IsString() @MinLength(2) @MaxLength(15) shortName!: string;
  @IsString() @MinLength(2) @MaxLength(30) warehouseName!: string;
  @IsOptional() @IsString() @MaxLength(100) address?: string;
  /** 配送费/起送门槛（IK9SO6 分制）：可选，缺省用模型默认。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  deliveryFeeInstant?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  deliveryFeeScheduled?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) deliveryThreshold?: number;
  /** 楼长月度底薪（IKDOIU，分）：0 = 无底薪（纯提成+调整）。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  buildingManagerBaseSalary?: number;
}
export class UpdateCampusDto {
  /** Enrollment is restricted to super-admins and the owning organization's administrators. */
  @IsOptional() @IsBoolean() nightEnabled?: boolean;
  @IsOptional() @IsBoolean() parcelEnabled?: boolean;
  /** 仅平台账号可调整；组织账号由控制器锁定在本组织。 */
  @IsOptional() @IsString() @MinLength(1) organizationId?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(30) name?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(15) shortName?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(30) warehouseName?: string;
  @IsOptional() @IsString() @MaxLength(100) address?: string;
  @IsOptional() @IsIn(['active', 'inactive']) status?: 'active' | 'inactive';
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  deliveryFeeInstant?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  deliveryFeeScheduled?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) deliveryThreshold?: number;
  /** 楼长月度底薪（IKDOIU，分）：0 = 无底薪（纯提成+调整）。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  buildingManagerBaseSalary?: number;
  /** 客服电话（IKHMF1 校区自定义）：座机/400/手机号，3-20 位数字与- */
  @IsOptional()
  @Matches(/^[0-9-]{3,20}$/, { message: '客服电话格式不正确' })
  servicePhone?: string;
  /** IKKTWM 校区客服微信二维码（COS 图；空串=未配置回落拨号）。
   *  必须带装饰器：全局 ValidationPipe whitelist 会剥离无装饰器字段
   *  （2026-10-16 道哥反馈保存不生效的根因——接口报成功但静默丢） */
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: '二维码地址过长' })
  serviceQrcode?: string;
  /** 售后福利群二维码（IKQXSD）：空串=未配置，用户端售后页不渲染 */
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: '二维码地址过长' })
  afterSalesGroupQrcode?: string;
  /** 订单自动出库（IKM55A）：校区级开关+延迟秒数，可选不传不动 */
  @IsOptional()
  @IsBoolean()
  autoOutboundEnabled?: boolean;
  /** 小票库位打印开关（IKRSJ2）：关=小票全联不打库位行；不传不动原值 */
  @IsOptional()
  @IsBoolean()
  receiptShowLocation?: boolean;
  /** 小票二维码打印开关：关=不打票尾二维码及文案行；不传不动原值 */
  @IsOptional()
  @IsBoolean()
  receiptShowQrcode?: boolean;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(10, { message: '自动出库延迟至少 10 秒' })
  @Max(600, { message: '自动出库延迟最多 600 秒' })
  autoOutboundDelaySeconds?: number;
  /** 无楼长提示（IKHMKR 校区自定义）：空串=回落默认文案；≤60 字（弹窗一行） */
  @IsOptional()
  @IsString()
  @MaxLength(60, { message: '提示文案最多 60 字' })
  noManagerTip?: string;
  /** 预约达营销文案（IKSN20）：结算页「2小时送达」卡片营销行；空串=回落默认 */
  @IsOptional()
  @IsString()
  @MaxLength(40, { message: '营销文案最多 40 字' })
  scheduledGiftText?: string;
  /** 商品详情页「配送到寝」说明三段（IKSN20）：空串=各自回落默认文案 */
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: '标题最多 20 字' })
  deliveryStoryTitle?: string;
  @IsOptional()
  @IsString()
  @MaxLength(30, { message: '主句最多 30 字' })
  deliveryStoryMain?: string;
  @IsOptional()
  @IsString()
  @MaxLength(80, { message: '说明最多 80 字' })
  deliveryStoryDesc?: string;
  /** 群二维码弹窗文案（IKRSJ3 #114 校区自定义）：空串=回落默认文案 */
  @IsOptional()
  @IsString()
  @MaxLength(100, { message: '弹窗文案最多 100 字' })
  groupQrcodeTip?: string;
  /** 栏目标签文案（IKS0W7 校区级可配）：C 端分类页侧栏/段标题与首页栏目名；
   *  空串=回落前端默认文案。必须带装饰器：whitelist 会剥离无装饰器字段 */
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: '标签文案最多 20 字' })
  seckillLabel?: string;
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: '标签文案最多 20 字' })
  featuredLabel?: string;
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: '标签文案最多 20 字' })
  homeFeaturedLabel?: string;
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: '标签文案最多 20 字' })
  clearanceLabel?: string;
  /** 楼长销售额展示开关（IKRSIZ #108）：关=配送端工作台不下发销售额 */
  @IsOptional()
  @IsBoolean()
  managerSalesVisible?: boolean;
  /** 楼长提成模式（IKRSIX #112）：per-order=按单固定（配送费直取）；rate=销售比例 */
  @IsOptional()
  @IsIn(['per-order', 'rate'])
  managerCommissionMode?: string;
  /** 楼长提成比例（IKRSIX #112，万分比 5%=500）：仅 rate 模式消费；0=比例未配 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  managerCommissionRate?: number;
  /** 企微微信客服链接（IKRSIY #195）：https://work.weixin.qq.com/kfid/xxx；
   *  空串=未配置，用户端走旧客服弹层。必须带装饰器：全局 ValidationPipe
   *  whitelist 会剥离无装饰器字段（见 serviceQrcode 2026-10-16 案例） */
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: '客服链接最多 200 字' })
  serviceKfUrl?: string;
  /** 企微企业 ID（IKRSIY #195）：openCustomerServiceChat 的 corpAccessId，空=拉不起 */
  serviceKfCorpId?: string;
  /** 用户订单详情下发骑手/楼长真实电话开关（IKRSIY #107）：关=详情不带 deliveryChain */
  @IsOptional()
  @IsBoolean()
  showDeliveryContacts?: boolean;
  /** 到店前退款是否退配送费的校区级覆盖（IKRSIY #91）：默认不退 */
  @IsOptional()
  @IsBoolean()
  refundDeliveryFeeBeforeArrive?: boolean;
  /** 打烊窗/手动闭店（平台账号管理任意校区配送营业配置）：均可选不传不动 */
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: '打烊开始时间须为 HH:mm' })
  closeStart?: string;
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: '打烊结束时间须为 HH:mm' })
  closeEnd?: string;
  @IsOptional() @IsBoolean() manualClosed?: boolean;
}

/* ---------- 组织 CRUD + 开通（IKKRMS，ADR-0001）：平台端开通组织 B ---------- */

/**
 * 组织新增（超管）。name/shortName/wxAppId 三必填且全局唯一（服务层查重，
 * 表层不加唯一索引——组织 A 基线 wxAppId=NULL 不参与比较）。
 * wxAppId 是 ADR 决策锚点：一经登记，AppID→组织映射即生效（IKKRMO
 * resolveOrganizationByAppId 命中即限定组织校区集合），错登记=组织 B
 * 小程序登录直接串组织，故唯一性在登记/改配两个入口都强校验。
 */
export class CreateOrganizationDto {
  @IsOptional() @IsBoolean() nightEnabled?: boolean;
  @IsOptional() @IsBoolean() parcelEnabled?: boolean;
  @IsString() @MinLength(2) @MaxLength(50) name!: string;
  @IsString() @MinLength(1) @MaxLength(20) shortName!: string;
  /** 组织小程序 AppID（必填唯一；登记即生效，见类注释 ADR 锚点） */
  @IsString()
  @Matches(/^wx[0-9a-f]{16}$/, { message: 'AppID 须为 wx 开头 18 位' })
  wxAppId!: string;
  /** 组织小程序 Secret（敏感，只写不回读） */
  @IsOptional() @IsString() @MinLength(1) wxSecret?: string;
  /** 组织履约端小程序 AppID（可随后补配；全平台唯一） */
  @IsOptional()
  @Matches(/^wx[0-9a-f]{16}$/, { message: '履约端 AppID 须为 wx 开头 18 位' })
  deliveryWxAppId?: string;
  /** 组织履约端小程序 Secret（敏感，只写不回读） */
  @IsOptional() @IsString() @MinLength(1) deliveryWxSecret?: string;
  /** 履约端新订单提醒模板 ID（模板归属于履约端 AppID） */
  @IsOptional() @IsString() @MinLength(1) deliveryNotifyTemplateId?: string;
  /** 微信支付商户号（ADR-0001 决策 1：组织 B 独立商户号） */
  @IsOptional() @IsString() @MinLength(1) mchId?: string;
  /** 商户 APIv3 密钥（敏感，只写不回读） */
  @IsOptional() @IsString() @MinLength(1) mchApiV3Key?: string;
  /** 商户证书序列号 */
  @IsOptional() @IsString() @MinLength(1) serialNo?: string;
  /** 商户私钥 PEM（敏感，只写不回读） */
  @IsOptional() @IsString() @MinLength(1) privateKey?: string;
  /** 回调域名（组织 B 独立回调，路由属 IKKRMT） */
  @IsOptional() @IsString() @MinLength(1) notifyDomain?: string;
  /** 微信支付公钥 PEM（2024+ 新商户回调验签；非敏感可回读） */
  @IsOptional() @IsString() @MinLength(1) wxPayPublicKey?: string;
  /** IKP34J 组织服务号 AppID（gzh 四项配齐才按组织路由服务号消息） */
  @IsOptional()
  @Matches(/^wx[0-9a-f]{16}$/, { message: '服务号 AppID 须为 wx 开头 18 位' })
  gzhAppId?: string;
  /** 组织服务号 AppSecret（敏感，只写不回读） */
  @IsOptional() @IsString() @MinLength(1) gzhSecret?: string;
  /** 服务号回调验签 Token（与微信公众平台服务器配置一致） */
  @IsOptional() @IsString() @MinLength(1) gzhToken?: string;
  /** 服务号模板消息模板 ID（模板归服务号 AppID） */
  @IsOptional() @IsString() @MinLength(1) gzhTemplateId?: string;
  /** 服务号关注引导二维码 URL（履约端 profile 下发；非敏感可回读） */
  @IsOptional() @IsString() @MinLength(1) gzhQrcodeUrl?: string;
}
/**
 * 组织编辑（超管；微信配置随 PATCH 一并更新）。合并语义：未传字段不动；
 * wxSecret/mchApiV3Key/privateKey 三个敏感字段**只写不回读**——更新传值
 * =覆盖，显式传 null =清除，不传 =保留；其余非敏感字段空串 =清空。
 */
export class UpdateOrganizationDto {
  @IsOptional() @IsBoolean() nightEnabled?: boolean;
  @IsOptional() @IsBoolean() parcelEnabled?: boolean;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(50) name?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20) shortName?: string;
  /** 换绑 AppID（唯一性强校验同创建；登记即生效） */
  @IsOptional()
  @Matches(/^wx[0-9a-f]{16}$/, { message: 'AppID 须为 wx 开头 18 位' })
  wxAppId?: string | null;
  /** 传值=覆盖，显式 null=清除（wxAppId 清空=回落 env 单组织兼容路径） */
  @IsOptional() @IsString() @MinLength(1) wxSecret?: string | null;
  @IsOptional()
  @Matches(/^wx[0-9a-f]{16}$/, { message: '履约端 AppID 须为 wx 开头 18 位' })
  deliveryWxAppId?: string | null;
  @IsOptional() @IsString() @MinLength(1) deliveryWxSecret?: string | null;
  @IsOptional()
  @IsString()
  deliveryNotifyTemplateId?: string | null;
  @IsOptional() @IsString() @MinLength(1) mchId?: string | null;
  @IsOptional() @IsString() @MinLength(1) mchApiV3Key?: string | null;
  @IsOptional() @IsString() @MinLength(1) serialNo?: string | null;
  @IsOptional() @IsString() @MinLength(1) privateKey?: string | null;
  @IsOptional() @IsString() @MinLength(1) notifyDomain?: string | null;
  /** 微信支付公钥 PEM（非敏感，空串=清除；2024+ 新商户回调验签信任锚） */
  @IsOptional() @IsString() wxPayPublicKey?: string | null;
  /** IKP34J 服务号 AppID（null=清除，清后该校区的服务号路由按 gzhConfig 口径回落/停发） */
  @IsOptional()
  @Matches(/^wx[0-9a-f]{16}$/, { message: '服务号 AppID 须为 wx 开头 18 位' })
  gzhAppId?: string | null;
  /** 服务号 Secret（同 wxSecret 口径：传值=覆盖，显式 null=清除，不传=保留） */
  @IsOptional() @IsString() @MinLength(1) gzhSecret?: string | null;
  /** 回调验签 Token（非敏感，null=清除） */
  @IsOptional() @IsString() gzhToken?: string | null;
  /** 服务号模板 ID（非敏感，null=清除） */
  @IsOptional() @IsString() gzhTemplateId?: string | null;
  /** 引导二维码 URL（非敏感，null=清除） */
  @IsOptional() @IsString() gzhQrcodeUrl?: string | null;
}
/** 组织启停（超管）：停用后该组织校区/账号的处置属 IKKRMP，本阶段不消费。 */
export class OrganizationStatusDto {
  @IsIn(['active', 'disabled']) status!: 'active' | 'disabled';
}
/**
 * 开通组织一条龙（超管）：组织管理员账号 + 首个校区一次提交。幂等——
 * 已有管理员或校区时返回现状不重复建（部分开通可续开，重复提交零副作用）。
 */
export class OrganizationBootstrapDto {
  /** 组织管理员登录名（3-20 位字母/数字/下划线，全局唯一） */
  @Matches(/^[a-zA-Z0-9_]{3,20}$/, {
    message: '用户名需为 3-20 位字母/数字/下划线',
  })
  adminUsername!: string;
  /** 组织管理员初始密码（≥8 位） */
  @IsString()
  @MinLength(8, { message: '密码至少 8 位' })
  adminPassword!: string;
  /** 组织管理员昵称（缺省用登录名） */
  @IsOptional() @IsString() @MaxLength(30) adminNickname?: string;
  /** 首个校区全称 */
  @IsString() @MinLength(2) @MaxLength(30) campusName!: string;
  /** 首个校区简称 */
  @IsString() @MinLength(2) @MaxLength(15) campusShortName!: string;
  /** 首个校区仓库名 */
  @IsString() @MinLength(2) @MaxLength(30) campusWarehouseName!: string;
}

/** 校区打印机绑定（IKBW0Q）：SN 在机身底部标签/自检页。
 *  IKC3FF：芯烨云无按台密钥，绑定只凭 SN（归属校验在云端）。
 *  copies（IKCZOX）：小票联数 1=单联无联名；2=商家联+骑手联；3=再加用户联。 */
export class BindPrinterDto {
  @IsString() @MaxLength(40) name!: string;
  @IsString()
  @Matches(/^[A-Za-z0-9-]{5,40}$/, { message: 'SN 格式不正确' })
  sn!: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([1, 2, 3])
  copies?: number;
  /** 联间发送间隔秒数（IKFFHO）：0=连续（单次 POST 拼联）；1-10 逐联推送。
   *  发送侧延迟——云打印无出纸回执，出纸间隔 ≈ N + 打印耗时。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10)
  copiesGapSeconds?: number;
}

/** 转盘奖位（IKD6FC）：8 项，类型与字段约束在 service 校验。 */
export class WheelPrizeDto {
  @IsIn(['coupon', 'partner', 'none']) type!: 'coupon' | 'partner' | 'none';
  @IsString() @MaxLength(12) label!: string;
  @IsOptional() @IsString() couponId?: string;
  @IsOptional() @IsString() @MaxLength(40) bizTitle?: string;
  @IsOptional() @IsString() @MaxLength(500) bizImage?: string;
  @IsOptional() @IsString() @MaxLength(120) bizNote?: string;
  @Type(() => Number) @IsInt() @Min(0) @Max(1000) weight!: number;
}

/** 转盘配置保存（IKD6FC）：upsert 单校区单配置。 */
export class UpsertWheelDto {
  @IsBoolean() active!: boolean;
  @IsArray()
  @ArrayMinSize(8)
  @ArrayMaxSize(8)
  @ValidateNested({ each: true })
  @Type(() => WheelPrizeDto)
  prizes!: WheelPrizeDto[];
}

/** 楼长招募资料补录（IKEAGE）：身份证等运营线下收集后代录（C 端不采集）。 */
export class UpdateRecruitApplicationDto {
  @IsOptional() @IsString() @MaxLength(30) idCardNo?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) idCardImages?: string[];
  /** 运营备注（面试评价等，admin 独立字段；候选人自我介绍在 note 不经此处） */
  @IsOptional() @IsString() @MaxLength(200) staffRemark?: string;
  /** @deprecated 兼容旧调用（实为运营备注误用），保存接口已切换 staffRemark */
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}
/** 拒绝报名（IKEAGE）：原因 C 端进度页可见。 */
export class RejectRecruitApplicationDto {
  @IsString() @MaxLength(100) reason!: string;
}

/** IKFOQ1 采购汇总：生成采购单行（应收以后端聚合为准，只传单价；分）。 */
export class PurchaseOrderLineDto {
  @IsString() productId!: string;
  /** 实际成交单价（分），默认预填商品 costPrice */
  @IsInt() @Min(0) unitCost!: number;
}
/** 一键聚合生成采购单：供应商名称必填字符串（一期不建供应商档案）。 */
export class CreatePurchaseOrderDto {
  @IsString() @MinLength(1) @MaxLength(60) supplierName!: string;
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderLineDto)
  lines!: PurchaseOrderLineDto[];
}
/** 验收行：本次到货件数（≤欠收禁超收）+ 坏品数（≤本次到货）+ 备注。 */
export class PurchaseReceiveLineDto {
  @IsString() productId!: string;
  @IsInt() @Min(0) receiveCases!: number;
  @IsInt() @Min(0) badCases!: number;
  @IsOptional() @IsString() @MaxLength(100) note?: string;
}
export class ReceivePurchaseOrderDto {
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseReceiveLineDto)
  lines!: PurchaseReceiveLineDto[];
}
/** 关闭采购单（欠收作废禁验收，可重开）。 */
export class ClosePurchaseOrderDto {
  @IsOptional() @IsString() @MaxLength(100) note?: string;
}
/** 分拨发货（IKFOQ2）：整单发货无数量入参，仅备注。 */
export class ShipRestockOrderDto {
  @IsOptional() @IsString() @MaxLength(100) note?: string;
}

/* ---------- IKHM1O/IKHM1P 校区配置聚合页：送达时段 + 公告 ---------- */

/** 送达时段管理（IKHM1O 补窟窿：原无后台入口，只能改库）。 */
export class CreateSlotDto {
  @IsString() campusId!: string;
  @IsString() @MinLength(2) @MaxLength(20) label!: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) capacity?: number;
}
export class UpdateSlotDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(20) label?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) capacity?: number;
  @IsOptional() @IsBoolean() available?: boolean;
}
/** 小程序公告（IKHM1P）：校区多条 + 生效窗 + 启停。 */
export class CreateNoticeDto {
  @IsOptional() @IsIn(['day', 'night']) businessType?: 'day' | 'night';
  @IsString() campusId!: string;
  @IsString() @MinLength(2) @MaxLength(200) content!: string;
  @IsString() startsAt!: string;
  @IsString() endsAt!: string;
}
export class UpdateNoticeDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) content?: string;
  @IsOptional() @IsString() startsAt?: string;
  @IsOptional() @IsString() endsAt?: string;
  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
}

/** 退款审核（IKHZKA）：approve=批准并发起微信原路退回；reject=拒绝（备注建议填写）。
 *  v2：amounts=审核核定的部分退款各行金额（客服可改）。
 *  IKRSIY #110/#91：refundDeliveryFee=审核弹窗「退配送费」开关（可选）——
 *  true 放宽可退上限到实付全额，false 收紧回「实付−配送费」；不传按到店
 *  分界/校区 refundDeliveryFeeBeforeArrive 开关取默认。 */
export class RefundAuditAmountDto {
  @IsString() itemId!: string;
  @Type(() => Number) @IsInt() @Min(0) amount!: number;
}
export class RefundAuditDto {
  @IsIn(['approve', 'reject']) action!: 'approve' | 'reject';
  @IsOptional() @IsString() @MaxLength(200) remark?: string;
  @IsOptional() @IsBoolean() refundDeliveryFee?: boolean;
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RefundAuditAmountDto)
  amounts?: RefundAuditAmountDto[];
  /** IKUISI：整单退款（无商品行）的核定金额（分）——存量锁超额死锁单
   * （券后锁定商品额 > 实付上限）在审核处下调救活，上限内可改 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) totalAmount?: number;
}

/** 客服按商品发起部分退款（IKHZKA v2）：勾选商品行，金额可核定（分）。 */
export class RefundItemAmountDto {
  @IsString() productId!: string;
  @Type(() => Number) @IsInt() @Min(0) amount!: number;
}
export class AdminCreateRefundDto {
  // 道哥 2026-10-31 方案 A：已出库未送达单走整单退款（不带 productIds），
  // 送达后按商品退款必填——分支校验在 service 内各自把关
  @IsOptional()
  @IsArray() @ArrayMinSize(1) @IsString({ each: true })
  productIds?: string[];
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RefundItemAmountDto)
  amounts?: RefundItemAmountDto[];
  @IsOptional() @IsString() @MaxLength(200) remark?: string;
  /** IKUISI：整单退款金额（分）——弹窗填写的金额此前被静默丢弃（后端锁
   * 定商品额未扣券，券后单必超实付上限死锁）；现在显式上送并按状态口径
   * 上限校验，缺省=券后商品净实收（实付−配送费，任何审核口径都安全） */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) amount?: number;
}
