import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { StaffIdentityGuard } from '../auth/staff-identity.guard';
import type { AuthRequest } from '../auth/jwt-auth.guard';
import { isAnyManagerRole } from '../auth/staff-roles';
import { ok } from '../common/api-response';
import { paginate } from '../common/pagination';
import { FulfillmentService } from './fulfillment.service';
import { NightRiderService } from '../night/night-rider.service';
import {
  LeaveRequestDto,
  RejectDto,
  ScanArriveDto,
  StaffStatusDto,
  TaskActionDto,
  UpdateProfileDto,
  WechatPhoneCodeDto,
} from './dto';

@ApiTags('履约端 MVP')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, StaffIdentityGuard)
@Controller('fulfillment')
export class FulfillmentController {
  constructor(
    private readonly service: FulfillmentService,
    private readonly night: NightRiderService,
  ) {}
  @Get('business-context') async businessContext(@Req() r: AuthRequest) {
    return ok(await this.night.businessContext(this.auth(r)));
  }
  private auth(req: AuthRequest) {
    // IKEAGE：实习楼长与正式楼长同权（招募审批产出，履约动作全放行）
    if (
      ![
        'building-manager',
        'intern-building-manager',
        'fulltime-rider',
        'parttime-rider',
      ].includes(req.user.role)
    )
      throw new ForbiddenException('无履约端权限');
    return req.user.id;
  }
  @Get('profile') async profile(@Req() r: AuthRequest) {
    return ok(await this.service.profile(this.auth(r)));
  }
  /** 自助改号（IKP0AP）：骑手/楼长更新本人联系电话（只动 phone，返回最新档案） */
  @Patch('profile') async updateProfile(
    @Req() r: AuthRequest,
    @Body() d: UpdateProfileDto,
  ) {
    return ok(await this.service.updateProfile(this.auth(r), d), '已更新');
  }
  /** 一键获取本机手机号（道哥 2026-10-20）：wx getPhoneNumber code 换号
   *  并直写本人 phone——失败抛业务错，前端引导手输兜底 */
  @Post('profile/wechat-phone')
  async wechatPhone(@Req() r: AuthRequest, @Body() d: WechatPhoneCodeDto) {
    return ok(
      await this.service.updateProfilePhoneByWechat(this.auth(r), d.code),
      '手机号已更新',
    );
  }
  @Patch('profile/status') async status(
    @Req() r: AuthRequest,
    @Body() d: StaffStatusDto,
  ) {
    return ok(await this.service.updateStatus(this.auth(r), d.status));
  }
  @Get('shifts/current') async shift(@Req() r: AuthRequest) {
    return ok(await this.service.currentShift(this.auth(r)));
  }
  @Post('shifts/check-in') async checkIn(@Req() r: AuthRequest) {
    return ok(await this.service.checkIn(this.auth(r)), '签到成功');
  }
  @Post('shifts/check-out') async checkOut(@Req() r: AuthRequest) {
    return ok(await this.service.checkOut(this.auth(r)), '签退成功');
  }
  @Get('dashboard') async dashboard(@Req() r: AuthRequest) {
    return ok(await this.service.dashboard(this.auth(r)));
  }
  @Get('tasks')
  @ApiOperation({
    summary: '任务列表（?status 过滤保留；?page&pageSize 统一分页包裹）',
  })
  async tasks(
    @Req() r: AuthRequest,
    @Query('status') s?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('buildingId') buildingId?: string,
  ) {
    return ok(
      paginate(
        await this.service.tasks(this.auth(r), s, buildingId),
        page,
        pageSize,
      ),
    );
  }
  @Get('tasks/available') async available(
    @Req() r: AuthRequest,
    @Query('buildingId') buildingId?: string,
  ) {
    const id = this.auth(r);
    // 抢单池仅配送员角色（IK8W5U）；正式楼长与实习楼长统一走 GET /fulfillment/tasks。
    if (isAnyManagerRole(r.user.role))
      throw new ForbiddenException('抢单池仅配送员可用');
    return ok(await this.service.availableTasks(id, buildingId));
  }
  /** IKRMQF（道哥 2026-10-30）：任务看板楼栋筛选——骑手所在校区楼栋列表 */
  @Get('buildings') async buildings(@Req() r: AuthRequest) {
    return ok(
      await this.service.campusBuildings(
        (await this.service.profile(this.auth(r))).campusId,
      ),
    );
  }
  /** IKKTTP 楼长作战地图：整栋三色格（绑定楼栋） */
  @Get('battle-map') async battleMap(@Req() r: AuthRequest) {
    return ok(await this.service.battleMap(r.user.id));
  }
  /** IKKTTP 楼长作战地图：寝室详情 */
  @Get('battle-map/rooms/:roomId') async battleMapRoom(
    @Req() r: AuthRequest,
    @Param('roomId') roomId: string,
  ) {
    return ok(await this.service.battleMapRoom(r.user.id, roomId));
  }
  @Get('tasks/:id') async task(@Req() r: AuthRequest, @Param('id') id: string) {
    return ok(await this.service.task(this.auth(r), id));
  }
  /** 订阅消息额度上报（IKDQP9）：前端授权 accept N 次后上报，返回最新水位。 */
  @Post('notify/grant')
  async notifyGrant(@Req() r: AuthRequest, @Body() b: { count?: number }) {
    return ok(
      await this.service.grantNotifyQuota(this.auth(r), Number(b?.count) || 0),
    );
  }
  /** 订阅消息水位查询（IKDQP9）：额度/低水位/当日推送失败标记。 */
  @Get('notify/quota')
  async notifyQuota(@Req() r: AuthRequest) {
    return ok(await this.service.grantNotifyQuota(this.auth(r), 0));
  }
  @Post('tasks/:id/actions/:action') async action(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Param('action') a: string,
    @Body() b: TaskActionDto,
  ) {
    return ok(
      await this.service.updateTask(this.auth(r), id, a, b),
      '履约状态已更新',
    );
  }
  @Post('tasks/:id/accept') accept(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'accept', b);
  }
  // 抢单池动作（IK8W5U）：grab 与 accept 同语义同互斥。
  @Post('tasks/:id/grab') grab(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'grab', b);
  }
  /** IKRSIY（#109/#111 已到店）：骑手扫小票二维码（内容=orderNo）确认到店
   *  ——waiting-first-mile → arrived「已到店」。手动按钮走
   *  POST tasks/:id/actions/arrive，本端点供扫码页直调（免任务 id）。 */
  @Post('scan-arrive')
  async scanArrive(@Req() r: AuthRequest, @Body() d: ScanArriveDto) {
    return ok(
      await this.service.scanArrive(this.auth(r), d.orderNo),
      '已确认到店',
    );
  }
  // IKA0UM：pickup 扫码取货快捷端点已随「去扫码」简化移除，走 actions/:action。
  @Post('tasks/:id/depart') depart(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'depart', b);
  }
  @Post('tasks/:id/arrive') arrive(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'arrive', b);
  }
  @Post('tasks/:id/handover') handover(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'handover', b);
  }
  @Post('tasks/:id/receive') receive(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'receive', b);
  }
  @Post('tasks/:id/start-delivery') start(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'start-delivery', b);
  }
  @Post('tasks/:id/delivered') delivered(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'delivered', b);
  }
  @Post('tasks/:id/report-exception') exception(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: TaskActionDto,
  ) {
    return this.action(r, id, 'absent', b);
  }
  @Get('leave-dispatch') async leaveDispatch(@Req() r: AuthRequest) {
    const id = this.auth(r);
    return ok([
      ...(await this.service.leave(id)),
      ...(await this.service.dispatchInvites(id)),
    ]);
  }
  @Get('leave-requests') async leaves(@Req() r: AuthRequest) {
    return ok(await this.service.leave(this.auth(r)));
  }
  /** 代班楼长候选（IKA57Y）：请假「自己调配」时的选择列表。 */
  @Get('managers') async managers(@Req() r: AuthRequest) {
    return ok(await this.service.managers(this.auth(r)));
  }
  @Post('leave-requests') async createLeave(
    @Req() r: AuthRequest,
    @Body() d: LeaveRequestDto,
  ) {
    return ok(
      await this.service.createLeave(this.auth(r), d),
      '请假申请已提交',
    );
  }
  @Post('leave-requests/:id/cancel') async cancelLeave(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return ok(await this.service.cancelLeave(this.auth(r), id));
  }
  @Get('dispatch-invitations') async invites(
    @Req() r: AuthRequest,
    @Query('status') s?: string,
  ) {
    return ok(await this.service.dispatchInvites(this.auth(r), s));
  }
  @Post('dispatch-invitations/:id/accept') async acceptInvite(
    @Req() r: AuthRequest,
    @Param('id') id: string,
  ) {
    return ok(await this.service.respondDispatch(this.auth(r), id, true));
  }
  @Post('dispatch-invitations/:id/reject') async rejectInvite(
    @Req() r: AuthRequest,
    @Param('id') id: string,
    @Body() b: RejectDto,
  ) {
    void b;
    return ok(await this.service.respondDispatch(this.auth(r), id, false));
  }
  @Get('commissions')
  @ApiOperation({
    summary:
      '我的提成（?month 过滤保留；records 改为 items + ?page&pageSize 统一分页包裹，汇总字段平铺不变）',
  })
  async commissions(
    @Req() r: AuthRequest,
    @Query('month') month?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const { records, ...summary } = await this.service.commissions(
      this.auth(r),
      month,
    );
    return ok({ ...summary, ...paginate(records, page, pageSize) });
  }
  @Get('performance') async performance(@Req() r: AuthRequest) {
    return ok(await this.service.performance(this.auth(r)));
  }
}
