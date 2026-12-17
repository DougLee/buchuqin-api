import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { dirname, extname, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { memoryStorage } from 'multer';
import COS from 'cos-nodejs-sdk-v5';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { AuthRequest } from '../auth/jwt-auth.guard';
import { ok } from '../common/api-response';
import { PrismaService } from '../database/prisma.service';
import { RbacService } from '../admin/rbac/rbac.service';
import { compressUploadImage } from './image-compress';

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;
// MIME 白名单：位图格式收敛，拒绝 svg+xml（可携带脚本导致存储型 XSS）。
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

// 腾讯 COS 客户端（ADR-0003：替代本地磁盘存储）
// 惰性初始化：模块求值早于 ConfigModule 加载 .env，顶层创建会拿到空密钥
let cosClient: COS | null = null;
const getCos = () => {
  cosClient ??= new COS({
    SecretId: process.env.COS_SECRET_ID ?? '',
    SecretKey: process.env.COS_SECRET_KEY ?? '',
  });
  return cosClient;
};
const COS_BUCKET = process.env.COS_BUCKET ?? '';
const COS_REGION = process.env.COS_REGION ?? '';
const COS_PUBLIC_BASE =
  process.env.COS_PUBLIC_BASE_URL ??
  `https://${COS_BUCKET}.cos.${COS_REGION}.myqcloud.com`;

const monthlyFolder = () => {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `uploads/${now.getFullYear()}/${month}`;
};

// IK9VBI/IK9VBM：目录白名单——app/ 系放小程序静态素材（Banner 背景 app/、
// 商品图 app/product/、分类图 app/category/、群码 app/wechat-group/ IKC1AE），
// 缺省 uploads/（按月归档）放运营素材；其余值拒绝，防任意前缀落桶。
// RBAC V1（2026-09-19）：app/idcard=身份证照片私有目录——private ACL +
// recruit.idcard.write 门控，读取走签名 URL（cos-presign.ts），不复用公开图。
// Uploading is a prerequisite of the corresponding write action, not a new global capability.
const PUBLIC_UPLOAD_PERMISSIONS: Record<string, string[]> = {
  app: ['POST /admin/banners', 'PATCH /admin/banners/:id'],
  // app/banner：BannerPage 主图目录（道哥 2026-10-20 报不支持——白名单漏了
  // 该目录，banner 上传一直只能走 app/ 混放）
  'app/banner': ['POST /admin/banners', 'PATCH /admin/banners/:id'],
  'app/banner-detail': ['POST /admin/banners', 'PATCH /admin/banners/:id'],
  'app/product': [
    'POST /admin/products',
    'PATCH /admin/products/:id',
    'POST /admin/night/catalog',
    'PATCH /admin/night/catalog/:id',
  ],
  'app/category': ['POST /admin/categories', 'PATCH /admin/categories/:id'],
  'app/wechat-group': ['POST /admin/wechat-groups'],
  'app/wheel': ['PUT /admin/wheel'],
};
PUBLIC_UPLOAD_PERMISSIONS.uploads = [
  ...new Set(Object.values(PUBLIC_UPLOAD_PERMISSIONS).flat()),
];
const FOLDERS = new Set([
  ...Object.keys(PUBLIC_UPLOAD_PERMISSIONS),
  'app/idcard',
]);
const PRIVATE_FOLDERS = new Set(['app/idcard']);

const putToCos = (
  key: string,
  buffer: Buffer,
  mimetype: string,
  acl: 'public-read' | 'private',
) =>
  new Promise<string>((resolve, reject) => {
    getCos().putObject(
      {
        Bucket: COS_BUCKET,
        Region: COS_REGION,
        Key: key,
        Body: buffer,
        ContentType: mimetype,
        ACL: acl,
      },
      (err, data) => {
        if (err) {
          reject(
            err instanceof Error
              ? err
              : new Error(err.message || JSON.stringify(err)),
          );
        } else resolve(data.Location);
      },
    );
  });

@ApiTags('文件上传')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('files')
export class FilesController {
  constructor(
    private readonly db: PrismaService,
    private readonly rbac: RbacService,
  ) {}
  @Post('images')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_IMAGE_SIZE },
      fileFilter: (_req, file, cb) => {
        if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
          cb(
            new BadRequestException(
              '只能上传 JPG、PNG、WebP 或 GIF 格式的图片文件',
            ),
            false,
          );
          return;
        }
        cb(null, true);
      },
    }),
  )
  @ApiConsumes('multipart/form-data')
  async uploadImage(
    @Req() req: AuthRequest,
    @Query('folder') folder?: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('请上传文件');
    const target = folder ?? 'uploads';
    if (!FOLDERS.has(target))
      throw new BadRequestException(
        `不支持的目录：${target}（可选 ${[...FOLDERS].join(' / ')}）`,
      );

    // Admin session revocation applies to public uploads as well as private documents.
    const account = await this.db.adminAccount.findUnique({
      where: { id: req.user.id },
    });
    if (account) this.rbac.assertSession(account, req.user.sv);
    else if (
      ![
        'user',
        'building-manager',
        'intern-building-manager',
        'fulltime-rider',
        'parttime-rider',
      ].includes(req.user.role)
    )
      throw new ForbiddenException('该后台账号已不可用');

    if (account) {
      const ctx = await this.rbac.getEffective(account);
      const required = PRIVATE_FOLDERS.has(target)
        ? ['POST /admin/recruit-applications/:id/idcard']
        : PUBLIC_UPLOAD_PERMISSIONS[target];
      if (
        !required.some((pattern) => {
          const separator = pattern.indexOf(' ');
          return this.rbac.allow(
            ctx,
            pattern.slice(0, separator),
            pattern.slice(separator + 1),
          );
        })
      )
        throw new ForbiddenException('无该类图片的上传权限');
    } else if (target !== 'uploads') {
      // IKLE75（审查报告 P0）：非账号（小程序端）仅放行默认 uploads/（售后/
      // 交接凭证、头像按月归档——两端全部上传调用均不带 folder）；app/* 管理
      // 素材目录对非账号一律 403，防素材污染与公开存储滥用。app/idcard 的
      // 私有门控被本条件自然覆盖。
      throw new ForbiddenException('该目录仅后台账号可用');
    }
    const localPreview = process.env.NIGHT_LOCAL_UPLOADS === '1';
    if (localPreview) {
      const database = new URL(process.env.DATABASE_URL || '');
      if (
        process.env.NODE_ENV !== 'test' ||
        !database.pathname.endsWith('_spec') ||
        database.searchParams.get('schema') !==
          'night_stock_preview_20261106' ||
        PRIVATE_FOLDERS.has(target)
      )
        throw new BadRequestException(
          '本机存储适配器仅支持独立夜宵预览的公开图片',
        );
    }
    if (!localPreview && (!COS_BUCKET || !COS_REGION))
      throw new BadRequestException('文件存储未配置，请检查 COS 环境变量');

    const ext = extname(file.originalname || '').toLowerCase();
    const safeExt = /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : '.jpg';
    // app/ 系（小程序素材，IK9VBI）直接落白名单对应 COS 子目录（IKC1AE 起
    // 支持 app/wechat-group 等子目录）；uploads/ 按月归档
    const dir = target === 'uploads' ? monthlyFolder() : target;
    // 上传即压缩（道哥 2026-11-02）：转 WebP q80+长边 1600，群码/GIF/小图
    // 豁免、失败 fail-open 原样传——压缩产物扩展名/类型随结果切换
    const compressed = await compressUploadImage(
      file.buffer,
      file.mimetype,
      target,
    );
    const body = compressed?.buffer ?? file.buffer;
    const mime = compressed?.mimetype ?? file.mimetype;
    const finalExt = compressed?.ext ?? safeExt;
    const key = `${dir}/${randomUUID()}${finalExt}`;

    if (localPreview) {
      const localKey = `uploads/night-preview/${key}`;
      const output = resolve(process.cwd(), localKey);
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, body, { flag: 'wx' });
      return ok(
        {
          url: `http://localhost:3150/api/v1/${localKey}`,
          private: false,
          webp: compressed != null,
          localSimulation: true,
        },
        '本机预览上传成功',
      );
    }

    try {
      await putToCos(
        key,
        body,
        mime,
        PRIVATE_FOLDERS.has(target) ? 'private' : 'public-read',
      );
    } catch (error) {
      throw new BadRequestException(
        `上传到对象存储失败：${(error as Error).message}`,
      );
    }

    return ok(
      {
        url: `${COS_PUBLIC_BASE}/${key}`,
        private: PRIVATE_FOLDERS.has(target),
        // 压缩元信息（道哥 2026-11-02）：webp=true 表示服务端已转 WebP 压缩
        webp: compressed != null,
      },
      '上传成功',
    );
  }
}
