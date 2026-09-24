require('dotenv').config();
const path = require('path');
const express = require('express');

const app = express();
const port = Number(process.env.PORT || 5063);
const demoMode = process.env.DEMO_MODE !== 'false';

const demoOrders = [
  { orderNumber: 'SO-10482', suffix: '00', poAddDate: '2026-08-30', orderDate: '2026-09-03', receivedDate: '2026-09-08', mrnPrintedDate: '2026-09-09', shippedDate: '2026-09-16', lotNumber: 'LOT-88241', materialCount: 4, fgItem: 'FG-TEA-001', fgDescription: 'Basilur Earl Grey 100g Tin' },
  { orderNumber: 'SO-10479', suffix: '01', poAddDate: '2026-08-28', orderDate: '2026-09-02', receivedDate: '2026-09-07', mrnPrintedDate: '2026-09-08', shippedDate: null, lotNumber: 'LOT-88228', materialCount: 7, fgItem: 'FG-TEA-002', fgDescription: 'Basilur English Breakfast 250g Box' },
  { orderNumber: 'SO-10473', suffix: '00', poAddDate: '2026-08-25', orderDate: '2026-08-29', receivedDate: '2026-09-05', mrnPrintedDate: null, shippedDate: null, lotNumber: 'LOT-88194', materialCount: 3, fgItem: 'FG-TEA-003', fgDescription: 'Basilur Jasmine Green 50g Pouch' },
  { orderNumber: 'SO-10468', suffix: '02', poAddDate: '2026-08-22', orderDate: '2026-08-27', receivedDate: null, mrnPrintedDate: null, shippedDate: null, lotNumber: 'LOT-88172', materialCount: 6, fgItem: 'FG-TEA-004', fgDescription: 'Basilur Masala Chai 200g Caddy' },
  { orderNumber: 'SO-10461', suffix: '00', poAddDate: '2026-08-20', orderDate: '2026-08-25', receivedDate: '2026-08-29', mrnPrintedDate: '2026-08-30', shippedDate: '2026-09-04', lotNumber: 'LOT-88143', materialCount: 5, fgItem: 'FG-TEA-005', fgDescription: 'Basilur Ceylon Gold 100g Tin' }
];

const demoMaterials = {
  'SO-10482-00': [
    { material: 'RM-10041', description: 'BOPP film, clear 40 micron', lotNumber: 'LOT-88241-A', poAddDate: '2026-08-30', receivedDate: '2026-09-07', mrnPrintedDate: '2026-09-09' },
    { material: 'RM-10088', description: 'Assam black tea, OP grade', lotNumber: 'LOT-88241-B', poAddDate: '2026-08-30', receivedDate: '2026-09-08', mrnPrintedDate: '2026-09-09' },
    { material: 'PK-20210', description: 'Printed carton, 100g', lotNumber: 'LOT-88241-C', poAddDate: '2026-08-30', receivedDate: '2026-09-08', mrnPrintedDate: '2026-09-09' },
    { material: 'PK-20211', description: 'Gold foil inner seal', lotNumber: 'LOT-88241-D', poAddDate: '2026-08-30', receivedDate: '2026-09-08', mrnPrintedDate: '2026-09-09' }
  ],
  'SO-10479-01': [
    { material: 'RM-10012', description: 'Ceylon tea, FBOP grade', lotNumber: 'LOT-88228-A', poAddDate: '2026-08-28', receivedDate: '2026-09-07', mrnPrintedDate: '2026-09-08' },
    { material: 'RM-10019', description: 'Natural bergamot flavour', lotNumber: 'LOT-88228-B', poAddDate: '2026-08-28', receivedDate: '2026-09-06', mrnPrintedDate: '2026-09-08' }
  ]
};


// Keep demo ledgers and summary material counts consistent.
for (const order of demoOrders) {
  const key = `${order.orderNumber}-${order.suffix}`;
  if (!demoMaterials[key]) {
    demoMaterials[key] = Array.from({ length: order.materialCount }, (_, index) => ({
      material: `DEMO-${index + 1}`, description: 'Demonstration material',
      lotNumber: `${order.lotNumber}-${index + 1}`,
      poAddDate: order.poAddDate,
      receivedDate: order.receivedDate, mrnPrintedDate: order.mrnPrintedDate
    }));
  }
  order.materialCount = new Set(demoMaterials[key].map(row => row.material)).size;
}

const { getPool, queryOrders, queryMaterials, queryBatchMaterials } = require('./repository');
const { parseOptions, selectOrders, getFilteredOrders } = require('./orders');
const { buildExportWorkbook } = require('./export');
const { createHash } = require('node:crypto');
const { createRedisStore, closeRedis, createSnapshotCache, createMaterialCache } = require('./cache');
const source = createHash('sha256').update(JSON.stringify([
  process.env.ERP_DB_SERVER, process.env.ERP_DB_DATABASE, process.env.ERP_DB_USER
])).digest('hex');
const materialCache = createMaterialCache(queryMaterials);
const snapshotCache = createSnapshotCache(async () => {
  const orders = await queryOrders();
  materialCache.clear();
  return orders;
}, {
  store: demoMode ? undefined : createRedisStore(source.slice(0, 16), source),
  onError: error => console.error('Order cache update:', error.message)
});
let selectionSnapshot;
let selections = new Map();
function selectSnapshot(snapshot, options) {
  if (selectionSnapshot !== snapshot.orders) { selections = new Map(); selectionSnapshot = snapshot.orders; }
  const key = JSON.stringify(options);
  if (!selections.has(key)) {
    selections.set(key, selectOrders(snapshot.orders, options));
    if (selections.size > 100) selections.delete(selections.keys().next().value);
  }
  return selections.get(key);
}

app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.static(path.join(__dirname, 'public')));
app.get('/api/health', async (_req, res) => {
  if (demoMode) return res.json({ demo: true, connected: false });
  try {
    await (await getPool()).request().query('SELECT 1 AS connected');
    res.json({ demo: false, connected: true });
  } catch { res.status(503).json({ demo: false, connected: false }); }
});
app.get('/api/orders', async (req, res) => {
  let options;
  try { options = parseOptions(req.query); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  try {
    const snapshot = demoMode
      ? { orders: demoOrders, updatedAt: new Date().toISOString(), refreshing: false, stale: false, refreshError: null }
      : await snapshotCache.get(req.query.refresh === '1');
    if (!snapshot) {
      const status = snapshotCache.status();
      if (!status.refreshing && status.refreshError) return res.status(503).json({ error: 'ERP data is unavailable. Please retry.' });
      res.set('Retry-After', '3');
      return res.status(202).json({ loading: true, ...status });
    }
    res.json({ demo: demoMode, ...selectSnapshot(snapshot, options), updatedAt: snapshot.updatedAt,
      refreshing: snapshot.refreshing, stale: snapshot.stale, refreshError: snapshot.refreshError });
  } catch (error) {
    console.error('Order query failed:', error.message);
    res.status(503).json({ error: 'Could not load orders from ERP. Please retry.' });
  }
});
app.get('/api/orders/export', async (req, res) => {
  let options;
  try { options = parseOptions(req.query); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  try {
    const snapshot = demoMode
      ? { orders: demoOrders }
      : await snapshotCache.get(false);
    if (!snapshot) {
      return res.status(503).json({ error: 'ERP data is unavailable for export. Please retry.' });
    }
    const filtered = getFilteredOrders(snapshot.orders, options);
    let materialRows = [];
    if (demoMode) {
      for (const ord of filtered) {
        const mats = demoMaterials[`${ord.orderNumber}-${ord.suffix}`] || [];
        for (const m of mats) {
          materialRows.push({ orderNumber: ord.orderNumber, suffix: ord.suffix, ...m });
        }
      }
    } else {
      try {
        materialRows = await queryBatchMaterials(filtered.map(o => ({ orderNumber: o.orderNumber, suffix: o.suffix })));
      } catch (err) {
        console.error('Batch material query error during export:', err.message);
      }
    }
    const buffer = buildExportWorkbook(filtered, materialRows);
    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `Basilur_Orders_${dateStr}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    console.error('Export failed:', error.message);
    res.status(500).json({ error: 'Could not generate Excel export. Please retry.' });
  }
});
app.get('/api/orders/status', async (_req, res) => {
  if (demoMode) return res.json({ available: true, refreshing: false, stale: false });
  await snapshotCache.ready;
  res.json(snapshotCache.status());
});
app.get('/api/orders/fg-items', async (req, res) => {
  try {
    const snapshot = demoMode
      ? { orders: demoOrders }
      : await snapshotCache.get(false);
    if (!snapshot) return res.json({ items: [] });
    // Apply same search/job/status filtering as main orders endpoint
    let options;
    try { options = parseOptions({ search: req.query.search, job: req.query.job, status: req.query.status, page: '1', pageSize: '100' }); }
    catch { options = { search: '', job: '', fg: '', status: 'all' }; }
    // Get orders filtered by search/job/status (but not by fg, since that's what we're populating)
    const filteredOrders = getFilteredOrders(snapshot.orders, { ...options, fg: '' });
    // Collect distinct FG items from filtered orders
    const fgMap = new Map();
    for (const order of filteredOrders) {
      if (order.fgItem) {
        if (!fgMap.has(order.fgItem)) {
          fgMap.set(order.fgItem, { item: order.fgItem, description: order.fgDescription || '', count: 1 });
        } else {
          fgMap.get(order.fgItem).count++;
        }
      }
    }
    let items = Array.from(fgMap.values());
    // Further filter by type-ahead query if provided
    const q = (req.query.q || '').trim().toLowerCase();
    if (q) {
      items = items.filter(fg =>
        fg.item.toLowerCase().includes(q) ||
        fg.description.toLowerCase().includes(q)
      );
    }
    items.sort((a, b) => a.item.localeCompare(b.item));
    res.json({ items: items.slice(0, 50) });
  } catch (error) {
    console.error('FG items query failed:', error.message);
    res.status(503).json({ items: [] });
  }
});
app.get('/api/orders/:orderNumber/:suffix/materials', async (req, res) => {
  const { orderNumber, suffix } = req.params;
  if (!orderNumber.trim() || orderNumber.length > 20 || !/^\d{1,5}$/.test(suffix) || Number(suffix) > 32767) {
    return res.status(400).json({ error: 'Invalid order number or suffix.' });
  }
  if (demoMode) {
    const order = demoOrders.find(row => row.orderNumber === orderNumber && Number(row.suffix) === Number(suffix));
    return res.json({ demo: true, materials: order ? demoMaterials[`${order.orderNumber}-${order.suffix}`] || [] : [] });
  }
  try { res.json({ demo: false, materials: await materialCache.get(orderNumber.trim(), suffix) }); }
  catch (error) {
    console.error('Material query failed:', error.message);
    res.status(503).json({ error: 'Could not load material details. Please retry.' });
  }
});
app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
if (require.main === module) {
  const server = app.listen(port, () => {
    console.log(`Order Atlas listening on http://localhost:${port}`);
    if (!demoMode) snapshotCache.start();
  });
  server.on('close', () => { snapshotCache.stop(); closeRedis(); });
  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Stop the existing dashboard process or use a different PORT.` : error.message);
    process.exitCode = 1;
  });
}
module.exports = { app, snapshotCache };
