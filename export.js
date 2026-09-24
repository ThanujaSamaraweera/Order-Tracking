'use strict';
const XLSX = require('xlsx');

function buildExportWorkbook(orders, materialRows = []) {
  // Map orders for fast lookup by orderNumber:suffix
  const orderMap = new Map();
  for (const o of orders) {
    const key = `${String(o.orderNumber).trim().toUpperCase()}:${Number(o.suffix) || 0}`;
    orderMap.set(key, o);
  }

  // 1. Current Showing Details Sheet (Primary tab — opens first when opening Excel)
  const showingRows = orders.map(o => ({
    'Order Number': o.orderNumber,
    'Job': o.suffix,
    'Customer Code': o.customerNumber || '—',
    'FG Item Code': o.fgItem || '—',
    'FG Description': o.fgDescription || '—',
    'Lot Number': o.lotNumber || '—',
    'Order Date': o.orderDate || '—',
    'PO Add Date': o.poAddDate || '—',
    'Materials Received Date': o.receivedDate || '—',
    'MRN Date (Estimate)': o.mrnPrintedDate || '—',
    'Shipped Date': o.shippedDate || '—',
    'Status': o.shippedDate ? 'Shipped' : o.receivedDate ? 'Awaiting shipment' : 'In progress',
    'Total Materials': o.materialCount || 0
  }));

  // 2. FG Wise Material Details Sheet (All raw material & packaging breakdown per FG)
  const fgMaterialRows = [];
  const coveredKeys = new Set();

  for (const m of materialRows) {
    const key = `${String(m.orderNumber).trim().toUpperCase()}:${Number(m.suffix) || 0}`;
    coveredKeys.add(key);
    const ord = orderMap.get(key);
    fgMaterialRows.push({
      'FG Item Code': ord?.fgItem || '—',
      'FG Description': ord?.fgDescription || '—',
      'Order Number': ord?.orderNumber || m.orderNumber,
      'Job': ord?.suffix || m.suffix,
      'FG Lot Number': ord?.lotNumber || '—',
      'Material Item Code': m.material || '—',
      'Material Description': m.description || '—',
      'Material Lot Number': m.lotNumber || '—',
      'PO Add Date': m.poAddDate || '—',
      'Material Received Date': m.receivedDate || '—',
      'MRN Date (Estimate)': m.mrnPrintedDate || '—',
      'Material Status': m.receivedDate ? 'Received' : 'Pending'
    });
  }

  // If any jobs have no picklist materials recorded yet, list the FG with a note so every FG is present
  for (const o of orders) {
    const key = `${String(o.orderNumber).trim().toUpperCase()}:${Number(o.suffix) || 0}`;
    if (!coveredKeys.has(key)) {
      fgMaterialRows.push({
        'FG Item Code': o.fgItem || '—',
        'FG Description': o.fgDescription || '—',
        'Order Number': o.orderNumber,
        'Job': o.suffix,
        'FG Lot Number': o.lotNumber || '—',
        'Material Item Code': '—',
        'Material Description': 'No materials issued yet',
        'Material Lot Number': '—',
        'PO Add Date': '—',
        'Material Received Date': '—',
        'MRN Date (Estimate)': '—',
        'Material Status': 'Pending'
      });
    }
  }

  // Sort FG Wise Material rows by FG Item Code, Order Number, Job, Material Item Code
  fgMaterialRows.sort((a, b) => 
    String(a['FG Item Code']).localeCompare(String(b['FG Item Code'])) ||
    String(a['Order Number']).localeCompare(String(b['Order Number'])) ||
    (Number(a['Job']) || 0) - (Number(b['Job']) || 0) ||
    String(a['Material Item Code']).localeCompare(String(b['Material Item Code']))
  );

  // 3. Order Summary Sheet
  const contractMap = new Map();
  for (const o of orders) {
    if (!contractMap.has(o.orderNumber)) {
      contractMap.set(o.orderNumber, []);
    }
    contractMap.get(o.orderNumber).push(o);
  }

  const contractRows = [];
  for (const [orderNumber, jobs] of contractMap.entries()) {
    const cust = jobs.find(s => s.customerNumber)?.customerNumber || '—';
    const orderDates = jobs.map(s => s.orderDate).filter(Boolean);
    const earliestOrderDate = orderDates.length ? orderDates.sort()[0] : '—';
    const poAddDates = jobs.map(s => s.poAddDate).filter(Boolean);
    const latestPoAddDate = poAddDates.length ? poAddDates.sort().reverse()[0] : '—';
    const recDates = jobs.map(s => s.receivedDate).filter(Boolean);
    const latestReceivedDate = recDates.length ? recDates.sort().reverse()[0] : '—';
    const mrnDates = jobs.map(s => s.mrnPrintedDate).filter(Boolean);
    const latestMrnDate = mrnDates.length ? mrnDates.sort().reverse()[0] : '—';
    const shipDates = jobs.map(s => s.shippedDate).filter(Boolean);
    const latestShipDate = shipDates.length ? shipDates.sort().reverse()[0] : '—';

    let gStatus = 'Shipped';
    if (jobs.some(s => !s.shippedDate && !s.receivedDate)) gStatus = 'In progress';
    else if (jobs.some(s => !s.shippedDate && s.receivedDate)) gStatus = 'Awaiting shipment';

    const totalMaterials = jobs.reduce((acc, s) => acc + (s.materialCount || 0), 0);

    contractRows.push({
      'Order Number': orderNumber,
      'Customer Code': cust,
      'Order Date': earliestOrderDate,
      'PO Add Date': latestPoAddDate,
      'Total Jobs': jobs.length,
      'Materials Received Date': latestReceivedDate,
      'MRN Date (Estimate)': latestMrnDate,
      'Shipped Date': latestShipDate,
      'Overall Status': gStatus,
      'Total Materials Count': totalMaterials
    });
  }

  const wb = XLSX.utils.book_new();

  const wsShowing = XLSX.utils.json_to_sheet(showingRows);
  const wsFgMaterials = XLSX.utils.json_to_sheet(fgMaterialRows);
  const wsContracts = XLSX.utils.json_to_sheet(contractRows);

  wsShowing['!cols'] = [
    { wch: 22 }, { wch: 10 }, { wch: 16 }, { wch: 32 }, { wch: 42 },
    { wch: 18 }, { wch: 15 }, { wch: 15 }, { wch: 24 }, { wch: 22 }, { wch: 16 },
    { wch: 20 }, { wch: 16 }
  ];

  wsFgMaterials['!cols'] = [
    { wch: 32 }, { wch: 42 }, { wch: 22 }, { wch: 10 }, { wch: 18 },
    { wch: 26 }, { wch: 42 }, { wch: 22 }, { wch: 16 }, { wch: 22 }, { wch: 22 }, { wch: 16 }
  ];

  wsContracts['!cols'] = [
    { wch: 22 }, { wch: 16 }, { wch: 15 }, { wch: 15 }, { wch: 16 },
    { wch: 24 }, { wch: 22 }, { wch: 16 }, { wch: 24 }, { wch: 22 }
  ];

  // Tab 1: Current Showing Details
  XLSX.utils.book_append_sheet(wb, wsShowing, 'Current Showing Details');

  // Tab 2: FG Wise Material Details
  XLSX.utils.book_append_sheet(wb, wsFgMaterials, 'FG Wise Material Details');

  // Tab 3: Order Summary
  XLSX.utils.book_append_sheet(wb, wsContracts, 'Order Summary');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { buildExportWorkbook };
