import { FileInterceptor } from '@nestjs/platform-express';
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import {
  AdminAuthGuard,
  type RbacRequest,
} from '../admin/rbac/admin-auth.guard';
import { RbacService, matchUrl } from '../admin/rbac/rbac.service';
import { ok } from '../common/api-response';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelAdminService } from './parcel-admin.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { ParcelPhotosService } from './parcel-photos.service';
import { requireThat, stringValue } from './parcel-rules';
import type { Input } from './parcel-orders.service';
@Controller('admin/parcel')
@UseGuards(AdminAuthGuard)
export class ParcelAdminController {
  constructor(
    readonly config: ParcelConfigService,
    readonly admin: ParcelAdminService,
    readonly finance: ParcelFinanceService,
    readonly photos: ParcelPhotosService,
    readonly rbac: RbacService,
  ) {}
  private async scope(r: RbacRequest) {
    const ctx = r.rbac;
    if (!ctx) throw new ForbiddenException();
    const selected = stringValue(r.query.campus || ctx.campusId, '请选择校区');
    if (ctx.orgLevel === 'org') {
      await this.rbac.assertCampusInScope(ctx, selected);
    }
    if (!ctx.platform && !ctx.super && selected !== ctx.campusId)
      throw new ForbiddenException('无该校区权限');
    const c = await this.config.db.campus.findFirst({
      where: { id: selected, type: 'campus' },
    });
    requireThat(c, '校区不存在');
    return selected;
  }
  @Get('config') async get(@Req() r: RbacRequest) {
    return ok(
      await this.config.admin(
        await this.scope(r),
        !!(
          r.rbac?.super ||
          (r.rbac?.orgLevel === 'platform' &&
            matchUrl(
              r.rbac?.platformPatterns ?? [],
              'PUT',
              '/admin/parcel/platform',
            ))
        ),
      ),
    );
  }
  @Put('config') async save(@Req() r: RbacRequest, @Body() b: Input) {
    return ok(
      await this.admin.save(
        await this.scope(r),
        'settings',
        b.settings,
        r.user.id,
      ),
    );
  }
  @Put('platform') async platform(@Req() r: RbacRequest, @Body() b: Input) {
    if (!r.rbac?.super && (!r.rbac?.platform || r.rbac.orgLevel !== 'platform'))
      throw new ForbiddenException('只有平台权限可配置分成和业务开关');
    return ok(
      await this.admin.save(
        await this.scope(r),
        'platform',
        b.platform,
        r.user.id,
      ),
    );
  }
  @Get('orders') async list(
    @Req() r: RbacRequest,
    @Query() q: Record<string, string>,
  ) {
    return ok(await this.admin.list(await this.scope(r), q));
  }
  @Get('orders/:id') async detail(
    @Req() r: RbacRequest,
    @Param('id') id: string,
  ) {
    return ok(await this.admin.detail(await this.scope(r), id, !!r.rbac?.super));
  }
  @Post('orders/:id/action') async action(
    @Req() r: RbacRequest,
    @Param('id') id: string,
    @Body() b: Input,
  ) {
    return ok(
      await this.admin.action(
        await this.scope(r),
        id,
        r.user.id,
        b,
        !!r.rbac?.super,
      ),
    );
  }
  @Post('orders/:id/photos')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    }),
  )
  async upload(
    @Req() r: RbacRequest,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return ok(
      await this.photos.upload(
        r.user.id,
        id,
        'admin-handoff',
        file,
        await this.scope(r),
      ),
    );
  }
  @Get('photos/:id') @Header('Cache-Control', 'private, no-store') async photo(
    @Req() r: RbacRequest,
    @Param('id') id: string,
  ) {
    return this.photos.read(id, { campusId: await this.scope(r) });
  }
  @Get('runners') async runners(
    @Req() r: RbacRequest,
    @Query('orderId') id: string,
    @Query('q') q?: string,
  ) {
    return ok(
      await this.admin.runners(await this.scope(r), stringValue(id, '订单'), q),
    );
  }
  @Get('coupons') async coupons(@Req() r: RbacRequest) {
    const list = await this.finance.adminCoupons(await this.scope(r));
    return ok({ list, total: list.length });
  }
  @Post('coupons') async createCoupon(@Req() r: RbacRequest, @Body() b: Input) {
    return ok(
      await this.finance.createCoupon(await this.scope(r), b, r.user.id),
    );
  }
  @Post('coupons/:id/issue') async issue(
    @Req() r: RbacRequest,
    @Param('id') id: string,
    @Body() b: Input,
  ) {
    return ok(
      await this.finance.issueCoupon(
        await this.scope(r),
        id,
        stringValue(b.userId, '领取人'),
        r.user.id,
      ),
    );
  }
  @Post('coupons/:id/stock') async stock(
    @Req() r: RbacRequest,
    @Param('id') id: string,
    @Body() b: Input,
  ) {
    return ok(
      await this.finance.changeStock(
        await this.scope(r),
        id,
        b.stock,
        r.user.id,
      ),
    );
  }
  @Post('coupons/:id/stop') async stop(
    @Req() r: RbacRequest,
    @Param('id') id: string,
  ) {
    return ok(
      await this.finance.stopCoupon(await this.scope(r), id, r.user.id),
    );
  }
  @Get('bills') async bills(
    @Req() r: RbacRequest,
    @Query('page') page?: string,
  ) {
    return ok(
      await this.finance.bills(
        await this.scope(r),
        Math.max(1, Number(page) || 1),
      ),
    );
  }
  @Post('bills/:id/pay') async mark(
    @Req() r: RbacRequest,
    @Param('id') id: string,
    @Body() b: Input,
  ) {
    requireThat(
      b.status === undefined ||
        b.status === 'paid' ||
        b.status === 'processing' ||
        b.status === 'failed',
      '付款状态无效',
    );
    return ok(
      await this.finance.recordPayment(
        await this.scope(r),
        id,
        r.user.id,
        stringValue(b.reference, '付款凭证'),
        b.status,
        {
          attemptId: b.attemptId,
          actualAmount: b.actualAmount,
          expectedPayable: b.expectedPayable,
          reconciled: b.reconciled,
        },
      ),
    );
  }
  @Get('stats') async stats(
    @Req() r: RbacRequest,
    @Query() q: Record<string, string>,
  ) {
    return ok(await this.admin.stats(await this.scope(r), q));
  }
}
