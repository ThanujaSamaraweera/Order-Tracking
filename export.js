'use strict';
const XLSX = require('xlsx');

function buildExportWorkbook(orders, materialRows = []) {
  // 1. Job Details Sheet (Primary tab — opens first when opening Excel)
  const jobRows = orders.map(o => ({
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

  // 2. Order Summary Sheet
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

  const wsJobs = XLSX.utils.json_to_sheet(jobRows);
  const wsContracts = XLSX.utils.json_to_sheet(contractRows);

  wsJobs['!cols'] = [
    { wch: 22 }, { wch: 10 }, { wch: 16 }, { wch: 32 }, { wch: 42 },
    { wch: 18 }, { wch: 15 }, { wch: 15 }, { wch: 24 }, { wch: 22 }, { wch: 16 },
    { wch: 20 }, { wch: 16 }
  ];
  wsContracts['!cols'] = [
    { wch: 22 }, { wch: 16 }, { wch: 15 }, { wch: 15 }, { wch: 16 },
    { wch: 24 }, { wch: 22 }, { wch: 16 }, { wch: 24 }, { wch: 22 }
  ];

  // Primary Sheet 1: Job Details
  XLSX.utils.book_append_sheet(wb, wsJobs, 'Job Details');

  // Sheet 2: Material Receipts (included when materials are provided, e.g. for searched jobs)
  if (materialRows && materialRows.length > 0) {
    const wsMaterials = XLSX.utils.json_to_sheet(materialRows.map(m => ({
      'Order Number': m.orderNumber || '—',
      'Job': m.suffix || '—',
      'Material Item Code': m.material || '—',
      'Material Description': m.description || '—',
      'Lot Number': m.lotNumber || '—',
      'Received Date': m.receivedDate || '—',
      'MRN Date': m.mrnPrintedDate || '—'
    })));
    wsMaterials['!cols'] = [
      { wch: 22 }, { wch: 10 }, { wch: 28 }, { wch: 42 }, { wch: 22 }, { wch: 16 }, { wch: 16 }
    ];
    XLSX.utils.book_append_sheet(wb, wsMaterials, 'Material Receipts');
  }

  // Sheet 3 (or 2): Order Summary
  XLSX.utils.book_append_sheet(wb, wsContracts, 'Order Summary');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { buildExportWorkbook };
