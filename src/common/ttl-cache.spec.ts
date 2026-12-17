import { TtlCache } from './ttl-cache';

describe('TtlCache', () => {
  it('returns cached values within TTL and expires after TTL', async () => {
    const cache = new TtlCache<number>(10);
    cache.set('k', 42, 30);
    expect(cache.get('k')).toBe(42);
    await new Promise((r) => setTimeout(r, 45));
    expect(cache.get('k')).toBeUndefined();
  });

  it('evicts least-recently-used entry when maxEntries is exceeded', () => {
    const cache = new TtlCache<string>(2);
    cache.set('a', '1', 10_000);
    cache.set('b', '2', 10_000);
    expect(cache.get('a')).toBe('1'); // touch 'a' so 'b' becomes oldest
    cache.set('c', '3', 10_000);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    expect(cache.get('c')).toBe('3');
  });

  it('deduplicates concurrent in-flight loads for the same key', async () => {
    const cache = new TtlCache<string>(10);
    let calls = 0;
    const loader = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return 'ok';
    };
    const [r1, r2, r3] = await Promise.all([
      cache.getOrLoad('hot', 10_000, loader),
      cache.getOrLoad('hot', 10_000, loader),
      cache.getOrLoad('hot', 10_000, loader),
    ]);
    expect([r1, r2, r3]).toEqual(['ok', 'ok', 'ok']);
    expect(calls).toBe(1);
    expect(await cache.getOrLoad('hot', 10_000, loader)).toBe('ok');
    expect(calls).toBe(1);
  });

  it('supports predicate invalidation via deleteWhere', () => {
    const cache = new TtlCache<{ orgId: string }>(10);
    cache.set('c1', { orgId: 'org-a' }, 10_000);
    cache.set('c2', { orgId: 'org-a' }, 10_000);
    cache.set('c3', { orgId: 'org-b' }, 10_000);
    cache.deleteWhere((_k, v) => v.orgId === 'org-a');
    expect(cache.get('c1')).toBeUndefined();
    expect(cache.get('c2')).toBeUndefined();
    expect(cache.get('c3')).toEqual({ orgId: 'org-b' });
  });
});
