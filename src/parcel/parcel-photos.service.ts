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

let cosClient: COS | null = null;
function cosConfig() {
  const {
    COS_SECRET_ID: secretId = '',
    COS_SECRET_KEY: secretKey = '',
    COS_BUCKET: bucket = '',
    COS_REGION: region = '',
  } = process.env;
  if (!secretId || !secretKey || !bucket || !region) return null;
  cosClient ??= new COS({ SecretId: secretId, SecretKey: secretKey });
  return { client: cosClient, bucket, region };
}

function parcelPhotoKey() {
  const now = new Date();
  return `parcel/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${randomUUID()}.webp`;
}

@Injectable()
export class ParcelPhotosService {
  private readonly log = new Logger(ParcelPhotosService.name);
  constructor(readonly db: PrismaService) {}

  private assertStageAccess(
    o: { buyerId: string; runnerId: string | null; status: string },
    actorId: string,
    stage: string,
  ) {
    if (stage === 'screenshot')
      requireThat(
        o.buyerId === actorId &&
          ['pending_payment', 'waiting', 'accepted'].includes(o.status),
        '不能补正取件截图',
      );
    if (stage === 'pickup' || stage === 'surcharge')
      requireThat(
        o.runnerId === actorId && o.status === 'accepted',
        '请先接单',
      );
    if (stage === 'delivery')
      requireThat(
        o.runnerId === actorId && o.status === 'delivering',
        '请先确认取件',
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
  ) {
    requireThat(
      file?.buffer && file.size > 0 && file.size <= 15 * 1024 * 1024,
      '请选择 15MB 内的图片',
    );
    requireThat(
      ['pickup', 'delivery', 'exception', 'screenshot', 'surcharge'].includes(
        stage,
      ),
      '照片环节无效',
    );
    if (orderId) {
      const existing = await this.db.parcelOrder.findUnique({
        where: { id: orderId },
        select: { buyerId: true, runnerId: true, status: true },
      });
      if (!existing) throw new NotFoundException('订单不存在');
      this.assertStageAccess(existing, actorId, stage);
    } else {
      requireThat(stage === 'screenshot', '只能预上传取件截图');
    }

    const webpBuffer = await sharp(file.buffer, { limitInputPixels: 120000000 })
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
      await new Promise<void>((resolve, reject) =>
        cfg.client.putObject(
          {
            Bucket: cfg.bucket,
            Region: cfg.region,
            Key: storageKey!,
            Body: webpBuffer,
            ContentType: 'image/webp',
            ACL: 'private',
          },
          (err) =>
            err
              ? reject(new BadRequestException(`凭证上传失败：${err.message}`))
              : resolve(),
        ),
      );
    }

    try {
      return await this.db.$transaction(async (tx) => {
        if (orderId) {
          const latest = await tx.parcelOrder.findUnique({
            where: { id: orderId },
            select: { buyerId: true, runnerId: true, status: true },
          });
          if (!latest) throw new NotFoundException('订单不存在');
          this.assertStageAccess(latest, actorId, stage);
        }
        const count = await tx.parcelPhoto.count({
          where: { actorId, orderId, stage },
        });
        const maxPerStage = stage === 'pickup' ? 40 : 16;
        requireThat(count < maxPerStage, '已达到此环节照片上限');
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
      if (cfg && storageKey)
        cfg.client.deleteObject(
          { Bucket: cfg.bucket, Region: cfg.region, Key: storageKey },
          () => undefined,
        );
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
      if (!cfg) throw new NotFoundException('凭证存储暂不可用');
      try {
        const body = await new Promise<Buffer>((resolve, reject) =>
          cfg.client.getObject(
            { Bucket: cfg.bucket, Region: cfg.region, Key: row.storageKey! },
            (err, data) =>
              err
                ? reject(
                    err instanceof Error
                      ? err
                      : new Error(err.message || JSON.stringify(err)),
                  )
                : resolve(
                    Buffer.isBuffer(data.Body)
                      ? data.Body
                      : Buffer.from(data.Body),
                  ),
          ),
        );
        return new StreamableFile(body, { type: row.mime || 'image/webp' });
      } catch (err) {
        this.log.warn(
          '读取 COS 凭证失败 ' + id + ': ' + (err as Error).message,
        );
        throw new NotFoundException('凭证读取失败');
      }
    }
    if (!row.content) throw new NotFoundException('无可查看的凭证');
    return new StreamableFile(Buffer.from(row.content), {
      type: row.mime || 'image/jpeg',
    });
  }
}
