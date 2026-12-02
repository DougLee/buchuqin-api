import {
  createCipheriv,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { PaymentsService } from '../payments/payments.service';
import { PaymentsController } from '../payments/payments.controller';
import { PrismaService } from '../database/prisma.service';
import { BusinessService } from '../business/business.service';
import { AdminService } from '../admin/admin.service';

describe('代拿微信支付/退款业务分流', () => {
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  const encryptionKey = randomBytes(16).toString('hex');
  const org = {
    id: 'local',
    name: '模拟商户',
    wxPayPublicKey: keys.publicKey,
    mchApiV3Key: encryptionKey,
  };
  const db = {
    organization: { findMany: jest.fn().mockResolvedValue([org]) },
    order: { findUnique: jest.fn() },
  };
  const service = new PaymentsService(
    db as unknown as PrismaService,
    {} as BusinessService,
  );
  const paid = jest.fn(),
    refund = jest.fn(),
    shopRefund = jest.fn();
  const controller = new PaymentsController(service, {
    reconcileWechatRefundStatus: shopRefund,
  } as unknown as AdminService);
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(service, 'configured').mockReturnValue(true);
    service.registerParcelHandler({ paid, refund });
  });
  afterEach(() => jest.restoreAllMocks());
  function notice(event: Record<string, unknown>) {
    const nonce = randomBytes(6).toString('hex');
    const cipher = createCipheriv(
      'aes-256-gcm',
      Buffer.from(encryptionKey),
      Buffer.from(nonce),
    );
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(event)),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64');
    const body = { resource: { nonce, ciphertext, associated_data: '' } },
      raw = JSON.stringify(body),
      time = String(Math.floor(Date.now() / 1000));
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(time + '\n' + nonce + '\n' + raw + '\n'),
      keys.privateKey,
    ).toString('base64');
    return {
      body,
      raw,
      headers: {
        'wechatpay-serial': 'PUB_KEY_ID_TEST',
        'wechatpay-timestamp': time,
        'wechatpay-nonce': nonce,
        'wechatpay-signature': signature,
      },
    };
  }
  it('关单查原商户仅将明确的 ORDER_NOT_EXIST 视作未创建', async () => {
    const localMerchant = {
      campus: { findUnique: () => ({ organizationId: org.id }) },
      organization: {
        findUnique: () => ({
          ...org,
          wxAppId: 'mock-app',
          wxSecret: 'mock-secret',
          mchId: 'mock-merchant',
          serialNo: 'mock-serial',
          privateKey: keys.privateKey,
          notifyDomain: 'https://example.invalid',
        }),
      },
    };
    const payments = new PaymentsService(
      localMerchant as unknown as PrismaService,
      {} as BusinessService,
    );
    const trade = {
      id: 'PFTtest',
      merchantId: 'mock-merchant',
      appId: 'mock-app',
    };
    const request = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ code: 'ROUTE_NOT_FOUND' }, { status: 404 }),
      )
      .mockResolvedValueOnce(
        Response.json({ code: 'ORDER_NOT_EXIST' }, { status: 404 }),
      );
    await expect(payments.parcelTradeState('campus', trade)).rejects.toThrow(
      '未能确认',
    );
    await expect(payments.parcelTradeState('campus', trade)).resolves.toEqual({
      trade_state: 'NOTFOUND',
    });
    await payments.closeWechatOrder({
      campusId: 'campus',
      orderNo: trade.id,
      expectedMerchantId: 'another-merchant',
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('签名验过且成功的代拿交易只交由代拿资金服务', async () => {
    const event = {
      trade_state: 'SUCCESS',
      out_trade_no: 'PFTtest',
      transaction_id: 'wx-test',
      amount: { currency: 'CNY', total: 100 },
    };
    const n = notice(event);
    await expect(
      service.notify(n.headers, n.raw, n.body),
    ).resolves.toMatchObject({ code: 'SUCCESS' });
    expect(paid).toHaveBeenCalledWith(event);
    expect(db.order.findUnique).not.toHaveBeenCalled();
  });
  it('代拿退款通知触发原路查退款，商城回调不消费代拿交易', async () => {
    const n = notice({
      out_refund_no: 'PFRtest',
      refund_id: 'test',
      refund_status: 'SUCCESS',
    });
    await controller.refundNotify(
      { rawBody: Buffer.from(n.raw) } as RawBodyRequest<Request>,
      n.headers,
      n.body,
    );
    expect(refund).toHaveBeenCalledWith('PFRtest');
    expect(shopRefund).not.toHaveBeenCalled();
  });
});
