const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseOptions, selectOrders } = require('../orders');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const fixture = Array.from({ length: 205 }, (_, i) => ({
  orderNumber: i === 204 ? 'KZ-204' : `ORDER-${i}`,
  suffix: String(i % 3), customerNumber: i === 203 ? 'EKZ001' : 'ERU001',
  lotNumbers: i === 202 ? ['LOT-HIDDEN', 'ZZZ'] : [],
  shippedDate: i < 100 ? '2026-09-01' : null,
  receivedDate: i >= 100 && i < 150 ? '2026-08-30' : null
}));
test('counts cover all pages and every status', () => {
  const result = selectOrders(fixture, parseOptions({}));
  assert.equal(result.orders.length, 100);
  assert.deepEqual(result.stats, { total: 205, shipped: 100, awaiting: 50, progress: 55 });
});
test('search finds orders, customers and non-maximum lots beyond page one', () => {
  assert.equal(selectOrders(fixture, parseOptions({ search: ' Kz ' })).total, 2);
  assert.equal(selectOrders(fixture, parseOptions({ search: 'lot-hidden' })).orders[0].orderNumber, 'ORDER-202');
  const result = selectOrders(fixture, parseOptions({ status: 'progress', search: 'kz', page: '999' }));
  assert.equal(result.page, 1);
  assert.deepEqual(result.stats, { total: 2, shipped: 0, awaiting: 0, progress: 2 });
  assert.equal(result.orders[0].lotNumbers, undefined);
});
test('empty results keep zero counts and clamp paging', () => {
  const result = selectOrders(fixture, parseOptions({ search: 'missing', page: '99' }));
  assert.equal(result.total, 0);
  assert.equal(result.stats.total, 0);
  assert.equal(result.page, 1);
  assert.deepEqual(result.orders, []);
});
test('invalid API options cannot reach SQL or break pagination', () => {
  for (const query of [{ page: '1.5' }, { page: '-1' }, { page: 'Infinity' }, { page: '0' }, { pageSize: '101' }, { status: 'bad' }, { search: ['x'] }, { search: 'x'.repeat(201) }, { job: 'x'.repeat(51) }]) {
    assert.throws(() => parseOptions(query));
  }
});
test('filtering by job isolates specific suffix and parses job option', () => {
  const opts = parseOptions({ job: '1' });
  assert.equal(opts.job, '1');
  const res = selectOrders(fixture, opts);
  assert.ok(res.orders.every(o => o.suffix === '1'));
});


function browserHarness() {
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      value: selector === '#status-filter' ? 'all' : '', textContent: '', innerHTML: '',
      disabled: false, open: false, listeners: {},
      classList: { toggle() {} }, setAttribute() {},
      addEventListener(name, fn) { this.listeners[name] = fn; },
      showModal() { this.open = true; }, close() { this.open = false; }
    });
    return elements.get(selector);
  }
  const requests = [];
  const timers = new Map();
  let timerId = 0;
  const context = vm.createContext({
    document: { querySelector: element, querySelectorAll: () => [] },
    AbortController, URLSearchParams, Intl, Date,
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    fetch(url, options) {
      return new Promise(resolve => { requests.push({ url, options, resolve }); });
    }
  });
  vm.runInContext(readFileSync(require.resolve('../public/app.js'), 'utf8'), context);
  const payload = (overrides = {}) => ({
    orders: [], total: 0, totalOrders: 205, page: 1, pageSize: 100,
    stats: { total: 0, awaiting: 0, progress: 0, shipped: 0 },
    demo: false, updatedAt: '2026-09-22T08:00:00Z', ...overrides
  });
  async function reply(index, data = payload(), ok = true) {
    requests[index].resolve({ ok, json: async () => data });
    await new Promise(resolve => setImmediate(resolve));
  }
  return { element, requests, context, payload, reply, flushTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(fn => fn()); } };
}
test('typing sends a global search, resets pages, and ignores stale responses', async () => {
  const h = browserHarness();
  h.element('#search-input').value = 'kz';
  h.element('#search-input').listeners.input();
  assert.equal(h.requests[0].options.signal.aborted, true);
  h.flushTimers();
  assert.match(h.requests[1].url, /page=1.*search=kz/);
  await h.reply(1);
  await h.reply(0, h.payload({ total: 100, stats: { total: 100, awaiting: 0, progress: 0, shipped: 100 } }));
  assert.equal(h.element('#total-orders').textContent, '0');
  assert.equal(h.element('#next-page').disabled, true);
  assert.match(h.element('#orders-body').innerHTML, /No orders match/);
});
test('pagination and refresh retain filters; clearing removes them', async () => {
  const h = browserHarness();
  h.element('#search-input').value = 'kz';
  h.element('#status-filter').value = 'progress';
  await h.reply(0, h.payload({ total: 150, stats: { total: 150, awaiting: 0, progress: 150, shipped: 0 } }));
  h.element('#next-page').listeners.click();
  assert.match(h.requests[1].url, /page=2.*search=kz.*status=progress/);
  await h.reply(1, h.payload({ page: 2, total: 150, stats: { total: 150, awaiting: 0, progress: 150, shipped: 0 } }));
  h.element('#refresh-button').listeners.click();
  assert.match(h.requests[2].url, /page=2.*search=kz.*status=progress.*refresh=1/);
  await h.reply(2);
  h.element('#clear-filters').listeners.click();
  assert.match(h.requests[3].url, /page=1.*search=&status=all/);
});
test('failed loads clear misleading cards, live badge and active paging', async () => {
  const h = browserHarness();
  await h.reply(0, {}, false);
  assert.equal(h.element('#total-orders').textContent, '--');
  assert.equal(h.element('#data-badge').textContent, 'UNAVAILABLE');
  assert.equal(h.element('#next-page').disabled, true);
  assert.equal(h.element('#refresh-button').disabled, false);
});
test('ERP strings are escaped and invalid dates do not crash rendering', async () => {
  const h = browserHarness();
  await h.reply(0, h.payload({ orders: [{ orderNumber: '<img src=x onerror=alert(1)>', suffix: '0', orderDate: 'bad', customerNumber: 'A&B' }], total: 1 }));
  assert.match(h.element('#orders-body').innerHTML, /&lt;img/);
  assert.doesNotMatch(h.element('#orders-body').innerHTML, /<img/);
  assert.match(h.element('#orders-body').innerHTML, /A&amp;B/);
});
test('closing or switching details cannot display stale material responses', async () => {
  const h = browserHarness();
  await h.reply(0, h.payload({ orders: [{ orderNumber: 'A', suffix: '0' }, { orderNumber: 'B', suffix: '1' }], total: 2 }));
  vm.runInContext("openDetails('A', '0')", h.context);
  vm.runInContext("openDetails('B', '1')", h.context);
  await h.reply(2, { materials: [{ material: 'B-material' }] });
  await h.reply(1, { materials: [{ material: 'A-material' }] });
  assert.match(h.element('#materials-body').innerHTML, /B-material/);
  assert.doesNotMatch(h.element('#materials-body').innerHTML, /A-material/);
  vm.runInContext("openDetails('A', '0')", h.context);
  h.element('#close-dialog').listeners.click();
  await h.reply(3, { materials: [{ material: 'Closed-material' }] });
  assert.doesNotMatch(h.element('#materials-body').innerHTML, /Closed-material/);
});
process.env.DEMO_MODE = 'true';
test('HTTP API applies the same search, status and pagination contract in demo mode', async () => {
  const { app } = require('../server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const all = await (await fetch(base + '/api/orders?pageSize=2')).json();
    assert.equal(all.total, 5); assert.equal(all.orders.length, 2); assert.equal(all.stats.shipped, 2);
    const searched = await (await fetch(base + '/api/orders?search=10461')).json();
    assert.equal(searched.total, 1); assert.equal(searched.orders[0].orderNumber, 'SO-10461');
    const progress = await (await fetch(base + '/api/orders?status=progress')).json();
    assert.equal(progress.total, 1);
    assert.equal((await fetch(base + '/api/orders?page=1.2')).status, 400);
    assert.equal((await fetch(base + '/api/orders/A/not-a-suffix/materials')).status, 400);
    assert.equal((await fetch(base + '/api/unknown')).status, 404);
    assert.deepEqual(await (await fetch(base + '/api/health')).json(), { demo: true, connected: false });
  } finally { await new Promise(resolve => server.close(resolve)); }
});



test('refresh keeps cards and rows visible and paging works during ERP updates', async () => {
  const h = browserHarness();
  const data = h.payload({ orders: [{ orderNumber: 'KZ-1', suffix: '0' }], total: 150, stats: { total: 150, awaiting: 0, progress: 150, shipped: 0 } });
  await h.reply(0, data);
  h.element('#refresh-button').listeners.click();
  assert.equal(h.element('#total-orders').textContent, '150');
  assert.match(h.element('#orders-body').innerHTML, /KZ-1/);
  await h.reply(1, { ...data, refreshing: true, stale: true });
  assert.match(h.element('#sync-status').textContent, /background/);
  assert.equal(h.element('#next-page').disabled, false);
  assert.equal(h.element('#refresh-button').disabled, true);
});
test('a failed refresh preserves the last view and explains its freshness', async () => {
  const h = browserHarness();
  await h.reply(0, h.payload({ orders: [{ orderNumber: 'KZ-1', suffix: '0' }], total: 1, stats: { total: 1, awaiting: 0, progress: 1, shipped: 0 } }));
  h.element('#refresh-button').listeners.click();
  await h.reply(1, {}, false);
  assert.equal(h.element('#total-orders').textContent, '1');
  assert.match(h.element('#orders-body').innerHTML, /KZ-1/);
  assert.match(h.element('#sync-status').textContent, /last loaded/);
  assert.equal(h.element('#refresh-button').disabled, false);
});
test('first-build responses poll status and replace the loading state when data arrives', async () => {
  const h = browserHarness();
  await h.reply(0, { loading: true, refreshing: true, available: false });
  assert.match(h.element('#sync-status').textContent, /first order snapshot/);
  h.flushTimers();
  assert.equal(h.requests[1].url, '/api/orders/status');
  await h.reply(1, { available: true, refreshing: false, updatedAt: '2026-09-22T09:00:00Z' });
  assert.match(h.requests[2].url, /api\/orders\?/);
  await h.reply(2, h.payload({ updatedAt: '2026-09-22T09:00:00Z' }));
  assert.equal(h.element('#total-orders').textContent, '0');
  assert.equal(h.element('#sync-status').textContent, '');
});
