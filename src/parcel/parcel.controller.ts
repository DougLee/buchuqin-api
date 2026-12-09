import {
  Body,
  Controller,
  Get,
  Header,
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
import { UserRoleGuard, USER_ROLES_KEY } from '../auth/user-role.guard';
import { ok } from '../common/api-response';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelOrdersService, type Input } from './parcel-orders.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { ParcelPhotosService } from './parcel-photos.service';
import { ParcelOcrService } from './parcel-ocr.service';
import { integer, stringValue } from './parcel-rules';

const imageUpload = FileInterceptor('file', {
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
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
  ) {}
  @Get('entry') async entry(@Req() r: AuthRequest) {
    return ok(await this.config.entry(r.user.id, r.user.campusId));
  }
  @Post('quote') async quote(@Req() r: AuthRequest, @Body() b: Input) {
    return ok(await this.orders.quote(r.user.campusId, r.user.id, b));
  }
  @Post('orders') async create(@Req() r: AuthRequest, @Body() b: Input) {
    return ok(await this.orders.create(r.user.campusId, r.user.id, b));
  }
  @Get('orders') async list(
    @Req() r: AuthRequest,
    @Query() q: Record<string, string>,
  ) {
    return ok(await this.orders.list(r.user.id, r.user.campusId, q));
  }
  @Get('hall') async hall(
    @Req() r: AuthRequest,
    @Query() q: Record<string, string>,
  ) {
    return ok(await this.orders.hall(r.user.campusId, r.user.id, q));
  }
  @Get('orders/:id') async detail(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return ok(await this.orders.detail(r.user.campusId, r.user.id, id));
  }
  @Post('runner/agree') async agree(@Req() r: AuthRequest) {
    return ok(
      await this.orders.db.parcelRunner.upsert({
        where: { userId: r.user.id },
        create: { userId: r.user.id, agreedAt: new Date() },
        update: { agreedAt: new Date() },
      }),
    );
  }
  @Post('runner/bind') async bind(@Req() r: AuthRequest, @Body() b: Input) {
    return ok(
      await this.orders.bind(
        r.user.campusId,
        r.user.id,
        stringValue(b.buildingId, '绑定楼栋'),
      ),
    );
  }
  @Get('coupons') async coupons(@Req() r: AuthRequest) {
    return ok(await this.finance.publicCoupons(r.user.id, r.user.campusId));
  }
  @Post('coupons/:id/claim') async claim(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return ok(await this.finance.claim(r.user.id, r.user.campusId, id));
  }
  @Get('earnings') async earnings(
    @Req() r: AuthRequest,
    @Query('page') page?: string,
    @Query('view') view?: string,
  ) {
    return ok(await this.finance.earnings(r.user.id, Number(page), view));
  }
  @Post('photos')
  @UseInterceptors(imageUpload)
  async screenshot(
    @Req() r: AuthRequest,
    @UploadedFile() f: Express.Multer.File,
  ) {
    return ok(await this.photos.upload(r.user.id, null, 'screenshot', f));
  }
  @Post('ocr-pickup')
  @UseInterceptors(imageUpload)
  async ocrPickup(@UploadedFile() f: Express.Multer.File) {
    return ok(await this.ocr.recognizePickup(f));
  }
  @Post('orders/:id/photos')
  @UseInterceptors(imageUpload)
  async photo(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body('stage') stage: string,
    @UploadedFile() f: Express.Multer.File,
  ) {
    return ok(await this.photos.upload(r.user.id, id, stage, f));
  }
  @Get('orders/:id/photos/:photo')
  @Header('Cache-Control', 'private, no-store')
  async image(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Param('photo') photo: string,
  ) {
    return this.photos.read(photo, { actorId: r.user.id, orderId: id });
  }
  @Post('orders/:id/pay') async pay(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return ok(await this.finance.pay(r.user.id, id));
  }
  @Post('orders/:id/tip') async tip(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: Input,
  ) {
    return ok(
      await this.finance.pay(
        r.user.id,
        id,
        integer(b.amount, 1, 1000000, '加价金额'),
      ),
    );
  }
  @Post('orders/:id/:action') async action(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body() b: Input,
  ) {
    return ok(
      await this.orders.mutate(r.user.campusId, r.user.id, id, action, b || {}),
    );
  }
}
