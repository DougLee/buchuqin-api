import {
  Body,
  Controller,
  Get,
  Header,
  Optional,
  Param,
  Post,
  Query,
  Req,
  SetMetadata,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { type AuthRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { USER_ROLES_KEY, UserRoleGuard } from '../auth/user-role.guard';
import { ok } from '../common/api-response';
import { NotificationsService } from '../notifications/notifications.service';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { ParcelOcrService } from './parcel-ocr.service';
import { type Input, ParcelOrdersService } from './parcel-orders.service';
import { ParcelPhotosService } from './parcel-photos.service';

const imageUpload = FileInterceptor('file', {
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
});

@Controller('parcel')
@UseGuards(JwtAuthGuard, UserRoleGuard)
@SetMetadata(USER_ROLES_KEY, ['user'])
export class ParcelController {
  constructor(
    readonly orders: ParcelOrdersService,
    readonly config: ParcelConfigService,
    readonly finance: ParcelFinanceService,
    readonly photos: ParcelPhotosService,
    readonly ocr: ParcelOcrService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  @Get('entry') entry(@Req() r: AuthRequest) {
    return this.config.entry(r.user.id, r.user.campusId).then(ok);
  }
  @Post('gzh/sync') syncGzh(@Req() r: AuthRequest, @Body() b: Input) {
    const code = typeof b?.code === 'string' ? b.code.trim() : undefined;
    const force = b?.force === true;
    return (
      this.notifications
        ? this.notifications.syncUserGzhForCampus(
            r.user.id,
            r.user.campusId,
            code,
            force,
          )
        : Promise.resolve({
            gzhBound: false,
            gzhQrcodeUrl: '',
            hasUnionId: false,
          })
    ).then(ok);
  }
  @Post('quote') quote(@Req() r: AuthRequest, @Body() b: Input) {
    return this.orders.quote(r.user.campusId, r.user.id, b).then(ok);
  }
  @Post('orders') create(@Req() r: AuthRequest, @Body() b: Input) {
    return this.orders.create(r.user.campusId, r.user.id, b).then(ok);
  }
  @Get('orders') list(
    @Req() r: AuthRequest,
    @Query() q: Record<string, string>,
  ) {
    return this.orders.list(r.user.id, r.user.campusId, q).then(ok);
  }
  @Get('hall') hall(@Req() r: AuthRequest, @Query() q: Record<string, string>) {
    return this.orders.hall(r.user.campusId, r.user.id, q).then(ok);
  }
  @Get('orders/:id') detail(@Req() r: AuthRequest, @Param('id') id: string) {
    return this.orders.detail(r.user.campusId, r.user.id, id).then(ok);
  }
  @Post('runner/agree') agree(@Req() r: AuthRequest) {
    return this.orders.db.parcelRunner
      .upsert({
        where: { userId: r.user.id },
        create: { userId: r.user.id, agreedAt: new Date() },
        update: { agreedAt: new Date() },
      })
      .then(ok);
  }
  @Get('coupons') coupons(@Req() r: AuthRequest) {
    return this.finance.publicCoupons(r.user.id, r.user.campusId).then(ok);
  }
  @Post('coupons/:id/claim') claim(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return this.finance.claim(r.user.id, r.user.campusId, id).then(ok);
  }
  @Get('earnings') earnings(
    @Req() r: AuthRequest,
    @Query('page') page?: string,
    @Query('view') view?: string,
  ) {
    return this.finance.earnings(r.user.id, Number(page), view).then(ok);
  }
  @Post('photos')
  @UseInterceptors(imageUpload)
  screenshot(@Req() r: AuthRequest, @UploadedFile() f: Express.Multer.File) {
    return this.photos.upload(r.user.id, null, 'screenshot', f).then(ok);
  }
  @Post('ocr-pickup')
  @UseInterceptors(imageUpload)
  ocrPickup(@UploadedFile() f: Express.Multer.File) {
    return this.ocr.recognizePickup(f).then(ok);
  }
  @Post('orders/:id/photos')
  @UseInterceptors(imageUpload)
  photo(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body('stage') stage: string,
    @UploadedFile() f: Express.Multer.File,
  ) {
    return this.photos.upload(r.user.id, id, stage, f).then(ok);
  }
  @Get('orders/:id/photos/:photo')
  @Header('Cache-Control', 'private, no-store')
  image(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Param('photo') photo: string,
  ) {
    return this.photos.read(photo, { actorId: r.user.id, orderId: id });
  }
  @Post('orders/:id/pay') pay(@Req() r: AuthRequest, @Param('id') id: string) {
    return this.finance.pay(r.user.id, id).then(ok);
  }
  @Post('orders/:id/pay-surcharge') paySurcharge(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return this.finance.paySurcharge(r.user.id, id).then(ok);
  }
  @Post('orders/:id/:action') action(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body() b: Input,
  ) {
    return this.orders
      .mutate(r.user.campusId, r.user.id, id, action, b || {})
      .then(ok);
  }
}
