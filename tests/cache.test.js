const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createSnapshotCache, createDiskStore, createMaterialCache, closeRedis } = require('../cache');
const tick = () => new Promise(resolve => setImmediate(resolve));
const orders = [{ orderNumber: 'KZ-1', suffix: '0', searchText: 'kz-1 0 lot-1' }];

test('cold reads return immediately and concurrent callers share a single rebuild', async () => {
  let calls = 0, release;
  const cache = createSnapshotCache(() => { calls++; return new Promise(resolve => { release = resolve; }); });
  assert.equal(await cache.get(), null);
  assert.equal(await cache.get(), null);
  await tick();
  assert.equal(calls, 1);
  assert.equal(cache.status().refreshing, true);
  release(orders);
  await cache.refresh();
  assert.equal((await cache.get()).orders, orders);
});
test('expired data and manual refresh return saved rows without waiting', async () => {
  let time = 0, calls = 0, release;
  const cache = createSnapshotCache(() => ++calls === 1 ? orders : new Promise(resolve => { release = resolve; }), { ttl: 60, now: () => time });
  await cache.refresh();
  time = 61;
  const old = await cache.get();
  assert.equal(old.orders, orders); assert.equal(old.stale, true); assert.equal(old.refreshing, true);
  assert.equal((await cache.get(true)).orders, orders);
  await tick();
  assert.equal(calls, 2);
  release([]);
  await cache.refresh();
  assert.deepEqual((await cache.get()).orders, []);
});
test('ERP outages preserve data and use a retry delay instead of repeated queries', async () => {
  let calls = 0, time = 0;
  const cache = createSnapshotCache(() => { if (++calls > 1) throw new Error('offline'); return orders; }, { ttl: 60, retryDelay: 100, now: () => time });
  await cache.refresh();
  time = 61;
  await cache.get();
  await tick();
  assert.match(cache.status().refreshError, /failed/);
  for (let i = 0; i < 5; i++) assert.equal((await cache.get()).orders, orders);
  assert.equal(calls, 2);
  time = 162;
  await cache.get(); await tick();
  assert.equal(calls, 3);
});
test('a failed first load can recover on a later refresh', async () => {
  let calls = 0;
  const cache = createSnapshotCache(() => { if (++calls === 1) throw new Error('offline'); return orders; });
  await assert.rejects(cache.refresh());
  assert.equal(await cache.get(), null);
  await cache.refresh();
  assert.equal((await cache.get()).orders, orders);
});
test('disk snapshots survive restart and isolate different databases', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'order-cache-test-'));
  const filename = path.join(folder, 'orders.json.gz');
  try {
    const store = createDiskStore(filename, 'source-a');
    const first = createSnapshotCache(() => orders, { store });
    await first.refresh();
    let loads = 0;
    const restarted = createSnapshotCache(() => { loads++; throw new Error('ERP offline'); }, { store });
    assert.deepEqual((await restarted.get()).orders, orders);
    assert.equal(loads, 0);
    assert.equal(await createDiskStore(filename, 'source-b').read(), null);
    await store.write({ orders: [], updatedAt: new Date().toISOString() });
    assert.deepEqual((await store.read()).orders, []);
    await fs.writeFile(filename, 'partial/corrupt cache');
    assert.equal(await store.read(), null);
  } finally { await fs.unlink(filename).catch(() => {}); await fs.rmdir(folder); }
});
test('expired disk snapshot remains available during the first background rebuild', async () => {
  const cache = createSnapshotCache(() => new Promise(() => {}), {
    store: { read: async () => ({ orders, updatedAt: '2000-01-01T00:00:00Z' }), write: async () => {} }
  });
  const result = await cache.get();
  assert.equal(result.orders, orders); assert.equal(result.stale, true); assert.equal(result.refreshing, true);
});
test('failed persistence does not discard a successful ERP update', async () => {
  let errors = 0;
  const cache = createSnapshotCache(() => orders, {
    store: { read: async () => null, write: async () => { throw new Error('disk full'); } }, onError: () => errors++
  });
  await cache.refresh();
  assert.equal((await cache.get()).orders, orders); assert.equal(errors, 1);
});
test('material requests share calls, normalize suffixes, expire, and respect the size bound', async () => {
  let calls = 0, time = 0;
  const cache = createMaterialCache(async (job, suffix) => { calls++; return [job, Number(suffix)]; }, { ttl: 10, maxEntries: 2, now: () => time });
  assert.deepEqual(await Promise.all([cache.get('A', '00'), cache.get('A', '0')]), [['A', 0], ['A', 0]]);
  assert.equal(calls, 1);
  await cache.get('B', '0'); await cache.get('C', '0'); await cache.get('A', '0');
  assert.equal(calls, 4);
  time = 11;
  await cache.get('A', '0');
  assert.equal(calls, 5);
  cache.clear(); await cache.get('A', '0');
  assert.equal(calls, 6);
});
test('a material request from an old snapshot cannot refill an invalidated cache', async () => {
  const releases = [];
  const cache = createMaterialCache(() => new Promise(resolve => releases.push(resolve)));
  const first = cache.get('A', '0'); await tick();
  cache.clear();
  const second = cache.get('A', '0'); await tick();
  releases[1](['new']); await second;
  releases[0](['old']); await first;
  assert.deepEqual(await cache.get('A', '0'), ['new']);
});
test('failed material reports are not cached', async () => {
  let calls = 0;
  const cache = createMaterialCache(() => { if (++calls === 1) throw new Error('offline'); return []; });
  await assert.rejects(cache.get('A', '0'));
  assert.deepEqual(await cache.get('A', '0'), []);
  assert.equal(calls, 2);
});

test.after(async () => {
  await closeRedis();
});

