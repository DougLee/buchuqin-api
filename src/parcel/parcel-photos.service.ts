import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  StreamableFile,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import COS from 'cos-nodejs-sdk-v5';
import sharp from 'sharp';
import { PrismaService } from '../database/prisma.service';
import { activeStatuses, requireThat } from './parcel-rules';
import { lockedOrder } from './parcel-orders.service';

let cosClient: COS | null = null;
function cosConfig() {
  const secretId = process.env.COS_SECRET_ID ?? '';
  const secretKey = process.env.COS_SECRET_KEY ?? '';
  const bucket = process.env.COS_BUCKET ?? '';
  const region = process.env.COS_REGION ?? '';
  if (!secretId || !secretKey || !bucket || !region) return null;
  cosClient ??= new COS({ SecretId: secretId, SecretKey: secretKey });
  return { client: cosClient, bucket, region };
}

function parcelPhotoKey() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `parcel/${now.getFullYear()}/${month}/${randomUUID()}.webp`;
}

function putCosObject(
  cfg: NonNullable<ReturnType<typeof cosConfig>>,
  key: string,
  body: Buffer,
) {
  return new Promise<void>((resolve, reject) => {
    cfg.client.putObject(
      {
        Bucket: cfg.bucket,
        Region: cfg.region,
        Key: key,
        Body: body,
        ContentType: 'image/webp',
        ACL: 'private',
      },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

function getCosObject(
  cfg: NonNullable<ReturnType<typeof cosConfig>>,
  key: string,
) {
  return new Promise<Buffer>((resolve, reject) => {
    cfg.client.getObject(
      {
        Bucket: cfg.bucket,
        Region: cfg.region,
        Key: key,
      },
      (err, data) => {
        if (err) reject(err);
        else resolve(Buffer.isBuffer(data.Body) ? data.Body : Buffer.from(data.Body));
      },
    );
  });
}

function deleteCosObject(
  cfg: NonNullable<ReturnType<typeof cosConfig>>,
  key: string,
) {
  return new Promise<void>((resolve) => {
    cfg.client.deleteObject(
      { Bucket: cfg.bucket, Region: cfg.region, Key: key },
      () => resolve(),
    );
  });
}

@Injectable()
export class ParcelPhotosService {
  private readonly log = new Logger(ParcelPhotosService.name);
  constructor(readonly db: PrismaService) {}

  private assertStageAccess(
    o: {
      campusId: string;
      buyerId: string;
      runnerId: string | null;
      custodianId: string | null;
      handoffTo: string | null;
      pickedAt: Date | null;
      status: string;
    },
    actorId: string,
    stage: string,
    adminCampus?: string,
  ) {
    if (adminCampus)
      requireThat(
        o.campusId === adminCampus &&
          stage === 'admin-handoff' &&
          o.pickedAt &&
          activeStatuses.includes(o.status),
        '此单没有可留证的交接',
      );
    if (stage === 'screenshot')
      requireThat(
        o.buyerId === actorId &&
          ['pending_payment', 'waiting', 'accepted'].includes(o.status),
        '不能补正取件截图',
      );
    if (stage === 'pickup')
      requireThat(
        o.runnerId === actorId && o.status === 'accepted',
        '请先接单',
      );
    if (stage === 'delivery')
      requireThat(
        o.runnerId === actorId && o.status === 'delivering',
        '请先确认取件',
      );
    if (stage === 'handoff')
      requireThat(
        o.custodianId === actorId && !!o.handoffTo,
        '当前无待交接包裹',
      );
    if (stage === 'exception')
      requireThat(
        (o.buyerId === actorId || o.runnerId === actorId) &&
          o.status !== 'closed',
        '无权限补充此单凭证',
      );
  }

  async upload(
    actorId: string,
    orderId: string | null,
    stage: string,
    file?: Express.Multer.File,
    adminCampus?: string,
  ) {
    requireThat(
      file?.buffer && file.size > 0 && file.size <= 8 * 1024 * 1024,
      '请选择 8MB 内的图片',
    );
    requireThat(
      [
        'pickup',
        'delivery',
        'exception',
        'screenshot',
        'handoff',
        ...(adminCampus ? ['admin-handoff'] : []),
      ].includes(stage),
      '照片环节无效',
    );
    if (orderId) {
      const existing = await this.db.parcelOrder.findUnique({
        where: { id: orderId },
        select: {
          campusId: true,
          buyerId: true,
          runnerId: true,
          custodianId: true,
          handoffTo: true,
          pickedAt: true,
          status: true,
        },
      });
      if (!existing) throw new NotFoundException('订单不存在');
      this.assertStageAccess(existing, actorId, stage, adminCampus);
    } else {
      requireThat(stage === 'screenshot', '只能预上传取件截图');
    }

    // 统一先压缩为 WebP（最大边 1440px，quality 80）再落 COS，大幅节省带宽与存储
    const webpBuffer = await sharp(file.buffer, { limitInputPixels: 40000000 })
      .rotate()
      .resize({
        width: 1440,
        height: 1440,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer()
      .catch(() => null);
    requireThat(webpBuffer, '不能识别这张照片');

    const cfg = cosConfig();
    let storageKey: string | null = null;
    if (cfg) {
      storageKey = parcelPhotoKey();
      try {
        await putCosObject(cfg, storageKey, webpBuffer);
      } catch (err) {
        throw new BadRequestException(
          `凭证上传失败：${(err as Error).message}`,
        );
      }
    }

    try {
      return await this.db.$transaction(async (tx) => {
        if (orderId) {
          const o = await lockedOrder(tx, orderId);
          this.assertStageAccess(o, actorId, stage, adminCampus);
        } else {
          requireThat(stage === 'screenshot', '只能预上传取件截图');
        }
        const count = await tx.parcelPhoto.count({
          where: { actorId, orderId, stage },
        });
        requireThat(count < 16, '已达到此环节照片上限');
        return tx.parcelPhoto.create({
          data: {
            actorId,
            orderId,
            stage,
            storageKey,
            mime: 'image/webp',
            content: storageKey ? null : new Uint8Array(webpBuffer),
          },
          select: { id: true },
        });
      });
    } catch (err) {
      if (cfg && storageKey) void deleteCosObject(cfg, storageKey);
      throw err;
    }
  }

  async read(
    id: string,
    access: { actorId?: string; orderId?: string; campusId?: string },
  ) {
    const where = access.campusId
      ? { id, order: { campusId: access.campusId } }
      : {
          id,
          orderId: access.orderId,
          order: {
            OR: [
              { buyerId: access.actorId },
              { runnerId: access.actorId, status: { in: activeStatuses } },
            ],
          },
        };
    const row = await this.db.parcelPhoto.findFirst({
      where,
      select: { storageKey: true, mime: true, content: true },
    });
    if (!row) throw new NotFoundException('无可查看的凭证');

    if (row.storageKey) {
      const cfg = cosConfig();
      if (!cfg) {
        this.log.warn('COS 未配置，无法读取远端凭证 ' + id);
        throw new NotFoundException('凭证存储暂不可用');
      }
      try {
        const body = await getCosObject(cfg, row.storageKey);
        return new StreamableFile(body, { type: row.mime || 'image/webp' });
      } catch (err) {
        this.log.warn('读取 COS 凭证失败 ' + id + ': ' + (err as Error).message);
        throw new NotFoundException('凭证读取失败');
      }
    }

    if (!row.content) throw new NotFoundException('无可查看的凭证');
    return new StreamableFile(Buffer.from(row.content), {
      type: row.mime || 'image/jpeg',
    });
  }
}
