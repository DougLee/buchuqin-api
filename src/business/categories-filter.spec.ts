import { PrismaService } from '../database/prisma.service';
import { BusinessService } from './business.service';

/**
 * C 端分类列表（GET /categories）与 listProducts 同口径校验：
 * - 隐藏分类、0 商品分类、仅下架/售罄/夜宵商品的分类一律不返回；
 * - 同 sort 权重按 id 升序稳定排序。
 */
describe('BusinessService.categories filtering & deterministic ordering', () => {
  const db = new PrismaService();
  const business = new BusinessService(db);
  const seed = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const CAMPUS = `campus-cat-filter-${seed}`;

  const catA = `cat-${seed}-a`;
  const catB = `cat-${seed}-b`;
  const catEmpty = `cat-${seed}-empty`;
  const catSoldOut = `cat-${seed}-soldout`;
  const catOffSale = `cat-${seed}-offsale`;
  const catNightOnly = `cat-${seed}-night`;
  const catHidden = `cat-${seed}-hidden`;

  beforeAll(async () => {
    await db.campus.create({
      data: {
        id: CAMPUS,
        name: `分类过滤测试${seed}`,
        shortName: `分类测试`,
        warehouseName: '测试仓',
      },
    });
    await db.category.createMany({
      data: [
        { id: catB, campusId: CAMPUS, name: '同权重B', sort: 0 },
        { id: catA, campusId: CAMPUS, name: '同权重A', sort: 0 },
        { id: catEmpty, campusId: CAMPUS, name: '空分类', sort: 1 },
        { id: catSoldOut, campusId: CAMPUS, name: '售罄分类', sort: 2 },
        { id: catOffSale, campusId: CAMPUS, name: '下架分类', sort: 3 },
        { id: catNightOnly, campusId: CAMPUS, name: '仅夜宵分类', sort: 4 },
        {
          id: catHidden,
          campusId: CAMPUS,
          name: '隐藏分类',
          sort: 5,
          hidden: true,
        },
      ],
    });
    const base = {
      campusId: CAMPUS,
      subtitle: '',
      price: 300,
      originalPrice: 300,
      tag: '',
      image: '',
      weight: 0.2,
    };
    await db.product.createMany({
      data: [
        { ...base, categoryId: catA, name: '在售有货A', status: 'on-sale', stock: 5 },
        { ...base, categoryId: catB, name: '在售有货B', status: 'on-sale', stock: 1 },
        { ...base, categoryId: catSoldOut, name: '售罄品', status: 'on-sale', stock: 0 },
        { ...base, categoryId: catOffSale, name: '下架品', status: 'off-sale', stock: 10 },
        {
          ...base,
          categoryId: catNightOnly,
          name: '夜宵主档品',
          status: 'on-sale',
          stock: 10,
          nightCatalog: true,
        },
        { ...base, categoryId: catHidden, name: '隐藏类商品', status: 'on-sale', stock: 10 },
      ],
    });
  });

  afterAll(async () => {
    await db.product.deleteMany({ where: { campusId: CAMPUS } });
    await db.category.deleteMany({ where: { campusId: CAMPUS } });
    await db.campus.delete({ where: { id: CAMPUS } });
    await db.$disconnect();
  });

  it('只返回有在售有库存白天商品的可见分类，且同 sort 按 id 升序稳定排列', async () => {
    const list = await business.categories(CAMPUS);
    expect(list.map((c) => c.id)).toEqual([catA, catB]);
  });
});
