import { Injectable, NotFoundException, StreamableFile } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import sharp from 'sharp';
import { activeStatuses, requireThat } from './parcel-rules';
import { lockedOrder } from './parcel-orders.service';
@Injectable()
export class ParcelPhotosService {
  constructor(readonly db: PrismaService) {}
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
    const content = await sharp(file.buffer, { limitInputPixels: 40000000 })
      .rotate()
      .resize({
        width: 1440,
        height: 1440,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 78 })
      .toBuffer()
      .catch(() => null);
    requireThat(content, '不能识别这张照片');
    return this.db.$transaction(async (tx) => {
      if (orderId) {
        const o = await lockedOrder(tx, orderId);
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
      } else requireThat(stage === 'screenshot', '只能预上传取件截图');
      const count = await tx.parcelPhoto.count({
        where: { actorId, orderId, stage },
      });
      requireThat(count < 16, '已达到此环节照片上限');
      return tx.parcelPhoto.create({
        data: { actorId, orderId, stage, content: new Uint8Array(content) },
        select: { id: true },
      });
    });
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
      select: { content: true },
    });
    if (!row) throw new NotFoundException('无可查看的凭证');
    return new StreamableFile(Buffer.from(row.content), { type: 'image/jpeg' });
  }
}
