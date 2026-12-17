import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { parsePagination } from '../../common/pagination';
import type { CreateAddressDto, UpdateAddressDto } from '../dto';

export interface BusinessAccountDeps {
  getCampus: (campusId: string) => Promise<{ name: string }>;
}

export class BusinessAccountService {
  constructor(
    private readonly db: PrismaService,
    private readonly deps: BusinessAccountDeps,
  ) {}

  async addresses(userId: string, campusId: string) {
    return this.db.address.findMany({
      where: { userId, campusId },
      orderBy: { isDefault: 'desc' },
    });
  }

  /** IKVDHS：按名字解析楼栋——创建/编辑地址共用，id 与名字必须同源。
   *  查不到直接拒绝，不再把名字字符串当 buildingId 落库（隐形脏数据）。 */
  private async resolveBuildingByName(campusId: string, name: string) {
    const building = await this.db.building.findFirst({
      where: { campusId, name },
    });
    if (!building) throw new BadRequestException('楼栋不存在，请重新选择');
    return building;
  }

  async addAddress(userId: string, campusId: string, dto: CreateAddressDto) {
    if (dto.isDefault)
      await this.db.address.updateMany({
        where: { userId, campusId },
        data: { isDefault: false },
      });
    const campus = await this.deps.getCampus(campusId);
    const building = await this.resolveBuildingByName(
      campusId,
      dto.buildingName,
    );
    return this.db.address.create({
      data: {
        userId,
        campusId,
        campusName: campus.name,
        buildingId: building.id,
        ...dto,
        isDefault: dto.isDefault ?? false,
      },
    });
  }

  async updateAddress(
    userId: string,
    campusId: string,
    id: string,
    dto: UpdateAddressDto,
  ) {
    const found = await this.db.address.findFirst({
      where: { id, userId, campusId },
    });
    if (!found) throw new NotFoundException('地址不存在');
    // IKVDHS：编辑换楼栋必须重绑 buildingId——此前只写名字快照，id 停在
    // 原楼栋，夜宵店按 id 定楼即「显示东五、实指西5」。同名重存也重绑，
    // 历史错位行重新保存一次即自愈。
    if (dto.buildingName !== undefined) {
      const building = await this.resolveBuildingByName(
        campusId,
        dto.buildingName,
      );
      return this.db.address.update({
        where: { id },
        data: { ...dto, buildingId: building.id },
      });
    }
    return this.db.address.update({ where: { id }, data: dto });
  }

  async deleteAddress(userId: string, campusId: string, id: string) {
    const found = await this.db.address.findFirst({
      where: { id, userId, campusId },
    });
    if (!found) throw new NotFoundException('地址不存在');
    await this.db.$transaction(async (tx) => {
      await tx.address.delete({ where: { id } });
      if (found.isDefault) {
        const next = await tx.address.findFirst({
          where: { userId, campusId },
          orderBy: { id: 'asc' },
        });
        if (next)
          await tx.address.update({
            where: { id: next.id },
            data: { isDefault: true },
          });
      }
    });
    return { id, deleted: true };
  }

  async setDefaultAddress(userId: string, campusId: string, id: string) {
    const found = await this.db.address.findFirst({
      where: { id, userId, campusId },
    });
    if (!found) throw new NotFoundException('地址不存在');
    await this.db.$transaction([
      this.db.address.updateMany({
        where: { userId, campusId },
        data: { isDefault: false },
      }),
      this.db.address.update({ where: { id }, data: { isDefault: true } }),
    ]);
    return { ...found, isDefault: true };
  }

  private notificationChannel(value?: string): 'day' | 'night' | 'parcel' {
    if (value === undefined || value === '') return 'day';
    if (value !== 'day' && value !== 'night' && value !== 'parcel')
      throw new BadRequestException('业务类型不正确');
    return value;
  }

  async notifications(userId: string, businessType?: string) {
    const items = await this.db.notification.findMany({
      where: { userId, businessType: this.notificationChannel(businessType) },
      orderBy: { createdAt: 'desc' },
    });
    return items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() }));
  }

  async notificationsPage(
    userId: string,
    businessType?: string,
    page?: string,
    pageSize?: string,
  ) {
    const { page: p, pageSize: size } = parsePagination(page, pageSize);
    const where = {
      userId,
      businessType: this.notificationChannel(businessType),
    };
    const [items, total] = await Promise.all([
      this.db.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * size,
        take: size,
      }),
      this.db.notification.count({ where }),
    ]);
    return {
      items: items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() })),
      page: p,
      pageSize: size,
      total,
    };
  }

  async readNotification(userId: string, id: string) {
    const item = await this.db.notification.findFirst({
      where: { id, userId },
    });
    if (!item) throw new NotFoundException('消息不存在');
    return this.db.notification.update({ where: { id }, data: { read: true } });
  }

  async readAllNotifications(
    userId: string,
    type?: string,
    businessType?: string,
  ) {
    await this.db.notification.updateMany({
      where: {
        userId,
        businessType: this.notificationChannel(businessType),
        ...(type ? { type } : {}),
      },
      data: { read: true },
    });
    return this.unreadNotificationCount(userId, businessType);
  }

  async unreadNotificationCount(userId: string, businessType?: string) {
    const rows = await this.db.notification.groupBy({
      by: ['type'],
      where: {
        userId,
        businessType: this.notificationChannel(businessType),
        read: false,
      },
      _count: { _all: true },
    });
    return {
      total: rows.reduce((n, r) => n + r._count._all, 0),
      byType: Object.fromEntries(rows.map((r) => [r.type, r._count._all])),
    };
  }

  /* ---------- 楼长招募（IKEAGE，2026-09-09）：C 端报名，一人一条在途 ---------- */

  /** 我的报名（最新一条，任意状态）：C 端报名页即进度页；approved 附工号 */
  async recruitApplication(userId: string) {
    const app = await this.db.recruitingApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    if (!app) return null;
    let staffNo = '';
    if (app.status === 'approved' && app.staffId) {
      const staff = await this.db.staff.findUnique({
        where: { id: app.staffId },
        select: { staffNo: true },
      });
      staffNo = staff?.staffNo ?? '';
    }
    // RBAC V1（2026-09-19 goal）：后台补录的证件与运营备注不回 C 端——
    // 候选人只需进度（状态/拒绝原因/工号），身份证照片更是私有附件
    const {
      idCardNo: _idCardNo,
      idCardImages: _idCardImages,
      staffRemark: _staffRemark,
      ...safe
    } = app;
    void _idCardNo;
    void _idCardImages;
    void _staffRemark;
    return { ...safe, staffNo };
  }

  /** 报名：在途（待联系/面试中/已通过）拦截；校区开放中；楼栋属该校区 */
  async recruitApply(
    userId: string,
    body: {
      campusId: string;
      buildingId: string;
      name: string;
      phone: string;
      note?: string;
    },
  ) {
    const active = await this.db.recruitingApplication.findFirst({
      where: {
        userId,
        status: { in: ['pending', 'interviewing', 'approved'] },
      },
      select: { status: true },
    });
    if (active)
      throw new BadRequestException(
        active.status === 'approved'
          ? '你已是楼长，无需重复报名'
          : '已有报名在审核中，请耐心等待',
      );
    const campus = await this.db.campus.findFirst({
      where: { id: body.campusId, status: 'active' },
    });
    if (!campus) throw new BadRequestException('校区不存在或未开放');
    const building = await this.db.building.findFirst({
      where: { id: body.buildingId, campusId: body.campusId, status: 'active' },
    });
    if (!building) throw new BadRequestException('楼栋不存在，请重新选择');
    const name = body.name?.trim() ?? '';
    const phone = body.phone?.trim() ?? '';
    if (!name) throw new BadRequestException('请填写姓名');
    return this.db.recruitingApplication.create({
      data: {
        userId,
        campusId: body.campusId,
        buildingId: building.id,
        buildingName: building.name,
        name,
        phone,
        note: (body.note ?? '').trim().slice(0, 200),
      },
    });
  }

  /** 审核前修改报名（IKEAGE）：仅 pending/interviewing 可改；校验同新建 */
  async recruitUpdate(
    userId: string,
    body: {
      campusId: string;
      buildingId: string;
      name: string;
      phone: string;
      note?: string;
    },
  ) {
    const app = await this.db.recruitingApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    if (!app || !['pending', 'interviewing'].includes(app.status))
      throw new BadRequestException('当前状态不可修改报名信息');
    const campus = await this.db.campus.findFirst({
      where: { id: body.campusId, status: 'active' },
    });
    if (!campus) throw new BadRequestException('校区不存在或未开放');
    const building = await this.db.building.findFirst({
      where: { id: body.buildingId, campusId: body.campusId, status: 'active' },
    });
    if (!building) throw new BadRequestException('楼栋不存在，请重新选择');
    const name = body.name?.trim() ?? '';
    if (!name) throw new BadRequestException('请填写姓名');
    return this.db.recruitingApplication.update({
      where: { id: app.id },
      data: {
        campusId: body.campusId,
        buildingId: building.id,
        buildingName: building.name,
        name,
        phone: body.phone?.trim() ?? app.phone,
        note: (body.note ?? '').trim().slice(0, 200),
      },
    });
  }
}
