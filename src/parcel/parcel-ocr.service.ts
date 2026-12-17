import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import sharp from 'sharp';

export interface PickupOcrResult {
  available: boolean;
  pickupCode: string;
  pickupCodes: string[];
  phoneTail: string;
  phone: string;
  message?: string;
}

function sha256Hex(data: string) {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmacSha256(key: string | Buffer, data: string) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function signTc3(
  secretId: string,
  secretKey: string,
  service: string,
  host: string,
  payload: string,
  timestamp: number,
) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    sha256Hex(payload),
  ].join('\n');
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const secretDate = hmacSha256('TC3' + secretKey, date);
  const secretService = hmacSha256(secretDate, service);
  const secretSigning = hmacSha256(secretService, 'tc3_request');
  const signature = createHmac('sha256', secretSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function isLikelyDateOrYear(token: string) {
  return /^20[2-3]\d(0[1-9]|1[0-2])([0-2]\d|3[01])?$/.test(token);
}

/**
 * Extract express pickup code and phone / 4-digit phone tail from OCR text lines.
 * Pure function for deterministic testing and resilient parsing across Cainiao,
 * HiveBox (丰巢), SF, JD, and SMS pickup notices.
 */
export function extractPickupFields(lines: string[]): {
  pickupCode: string;
  pickupCodes: string[];
  phoneTail: string;
  phone: string;
} {
  const cleaned = lines.map((l) => l.trim()).filter(Boolean);
  const joined = cleaned.join('\n');

  let phone = '';
  let phoneTail = '';

  const fullPhoneMatch = joined.match(/(?<!\d)(1[3-9]\d{9})(?!\d)/);
  if (fullPhoneMatch) {
    phone = fullPhoneMatch[1];
    phoneTail = phone.slice(-4);
  }
  if (!phoneTail) {
    const tailMatch = joined.match(
      /(?:手机(?:号)?|电话|尾号为?|后四位)[为是：:\s]*(\d{4})(?!\d)/,
    );
    if (tailMatch) phoneTail = tailMatch[1];
  }
  if (!phoneTail) {
    const maskedMatch = joined.match(/1\d{2}\*{2,4}(\d{4})(?!\d)/);
    if (maskedMatch) phoneTail = maskedMatch[1];
  }

  const codes: string[] = [];
  const pushCode = (candidate: string) => {
    const c = candidate.trim();
    if (
      !c ||
      isLikelyDateOrYear(c) ||
      c === phone ||
      codes.includes(c) ||
      codes.length >= 10
    )
      return;
    codes.push(c);
  };

  // 1. Explicit label near pickup code (same line or immediate next line)
  for (let i = 0; i < cleaned.length; i++) {
    const line = cleaned[i];
    const inline = line.match(
      /(?:取件码|取货码|提货码|取件号|货架号|开箱码|取件密码|凭码)[为是：:\s【[]*([A-Za-z0-9][A-Za-z0-9-]{2,19})/,
    );
    if (inline) {
      pushCode(inline[1]);
      continue;
    }
    if (
      /(?:取件码|取货码|提货码|开箱码|取件号)$/.test(line) &&
      cleaned[i + 1]
    ) {
      const next = cleaned[i + 1].match(/^([A-Za-z0-9][A-Za-z0-9-]{2,19})$/);
      if (next) pushCode(next[1]);
    }
  }

  // 2. All hyphenated Cainiao / station shelf codes (e.g. 14-3-2085, A1-2-304, 12-408)
  for (const shelf of joined.matchAll(
    /(?<![A-Za-z0-9-])([A-Za-z]?\d{1,3}-\d{1,3}-\d{1,6}|[A-Za-z]?\d{1,3}-\d{3,6})(?![A-Za-z0-9-])/g,
  )) {
    pushCode(shelf[1]);
  }

  // 3. Standalone 6-8 digit locker codes (excluding full phone numbers & dates)
  if (!codes.length) {
    for (const line of cleaned) {
      const m = line.match(/(?<!\d)(\d{6,8})(?!\d)/);
      if (m) pushCode(m[1]);
    }
  }

  return { pickupCode: codes[0] || '', pickupCodes: codes, phoneTail, phone };
}

@Injectable()
export class ParcelOcrService {
  private readonly log = new Logger(ParcelOcrService.name);

  async recognizePickup(file?: Express.Multer.File): Promise<PickupOcrResult> {
    if (!file?.buffer?.length) {
      throw new BadRequestException('请上传取件截图');
    }
    if (file.size > 8 * 1024 * 1024) {
      throw new BadRequestException('截图大小不能超过 8MB');
    }

    const secretId =
      process.env.OCR_SECRET_ID || process.env.COS_SECRET_ID || '';
    const secretKey =
      process.env.OCR_SECRET_KEY || process.env.COS_SECRET_KEY || '';
    const region =
      process.env.OCR_REGION || process.env.COS_REGION || 'ap-guangzhou';

    if (!secretId || !secretKey) {
      return {
        available: false,
        pickupCode: '',
        pickupCodes: [],
        phoneTail: '',
        phone: '',
        message: '未配置识别服务，请手动核对填写',
      };
    }

    try {
      const compressed = await sharp(file.buffer)
        .rotate()
        .resize({
          width: 1600,
          height: 1600,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality: 82 })
        .toBuffer();

      const host = 'ocr.tencentcloudapi.com';
      const payload = JSON.stringify({
        ImageBase64: compressed.toString('base64'),
      });
      const timestamp = Math.floor(Date.now() / 1000);
      const authorization = signTc3(
        secretId,
        secretKey,
        'ocr',
        host,
        payload,
        timestamp,
      );

      const response = await fetch(`https://${host}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Host: host,
          Authorization: authorization,
          'X-TC-Action': 'GeneralBasicOCR',
          'X-TC-Version': '2018-11-19',
          'X-TC-Timestamp': String(timestamp),
          'X-TC-Region': region,
        },
        body: payload,
        signal: AbortSignal.timeout(10_000),
      });

      const data = (await response.json()) as {
        Response?: {
          TextDetections?: Array<{ DetectedText?: string }>;
          Error?: { Code?: string; Message?: string };
        };
      };

      if (!response.ok || data.Response?.Error) {
        this.log.warn(
          `OCR skipped: ${data.Response?.Error?.Code || response.status} ${data.Response?.Error?.Message || ''}`,
        );
        return {
          available: false,
          pickupCode: '',
          pickupCodes: [],
          phoneTail: '',
          phone: '',
          message: '暂未识别出取件信息，请手动核对填写',
        };
      }

      const lines = (data.Response?.TextDetections || [])
        .map((d) => String(d.DetectedText || ''))
        .filter(Boolean);
      const parsed = extractPickupFields(lines);
      return {
        available: true,
        ...parsed,
        ...(parsed.pickupCode || parsed.phoneTail
          ? {}
          : { message: '未在截图中识别到取件码，请手动核对填写' }),
      };
    } catch (err) {
      this.log.warn(`OCR failed: ${(err as Error).message}`);
      return {
        available: false,
        pickupCode: '',
        pickupCodes: [],
        phoneTail: '',
        phone: '',
        message: '图片识别超时，请手动核对填写',
      };
    }
  }
}
