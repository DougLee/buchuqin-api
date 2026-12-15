import { extractPickupFields } from './parcel-ocr.service';

describe('跑腿取件截图 OCR 字段提取', () => {
  it('提取菜鸟驿站短信中的取件码与手机尾号', () => {
    const res = extractPickupFields([
      '【菜鸟驿站】您的包裹已到达湖北工业大学南门菜鸟驿站',
      '请凭取件码 14-3-2085 尽快领取，手机尾号3728',
    ]);
    expect(res).toEqual({
      pickupCode: '14-3-2085',
      pickupCodes: ['14-3-2085'],
      phoneTail: '3728',
      phone: '',
    });
  });

  it('提取丰巢快递柜换行取件码与脱敏手机号尾号', () => {
    const res = extractPickupFields([
      '丰巢快递柜取件通知',
      '取件码',
      '882941',
      '收件人手机：185****3728',
    ]);
    expect(res).toEqual({
      pickupCode: '882941',
      pickupCodes: ['882941'],
      phoneTail: '3728',
      phone: '',
    });
  });

  it('无关键字时识别独立货架号与完整 11 位手机号', () => {
    const res = extractPickupFields([
      '2026-12-09 10:20',
      'A12-3-408',
      '联系电话 13800138999',
    ]);
    expect(res).toEqual({
      pickupCode: 'A12-3-408',
      pickupCodes: ['A12-3-408'],
      phoneTail: '8999',
      phone: '13800138999',
    });
  });

  it('单张菜鸟多包裹截图一次提取全部去重取件码', () => {
    const res = extractPickupFields([
      '菜鸟南门驿站 待取件(3)',
      '14-2-109 韵达快递',
      '14-5-612 中通快递',
      'A03-1-88 圆通快递',
      '14-2-109',
    ]);
    expect(res.pickupCode).toBe('14-2-109');
    expect(res.pickupCodes).toEqual(['14-2-109', '14-5-612', 'A03-1-88']);
  });
});
