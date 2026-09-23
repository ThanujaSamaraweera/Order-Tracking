require('dotenv').config();
const { getPool, closePool } = require('./repository');

(async () => {
  try {
    const pool = await getPool();
    const orderNum = 'KZ1-001-26';

    const co = await pool.request().query(`
      SELECT co_num, cust_num, order_date, cust_po, demanding_site_po_num, stat, type
      FROM dbo.co
      WHERE co_num = '${orderNum}'
    `);
    console.log('CO record:', co.recordset);

    const coitem = await pool.request().query(`
      SELECT co_num, co_line, item, stat, ref_type, ref_num, ref_line_suf
      FROM dbo.coitem
      WHERE co_num = '${orderNum}'
    `);
    console.log('coitem sample:', coitem.recordset.slice(0, 3));

    // Check if there is any PO in SyteLine that mentions KZ1-001-26 in ANY column
    const poAll = await pool.request().query(`
      SELECT po_num, order_date, vend_num, stat, source_site_co_num
      FROM dbo.po_all
      WHERE source_site_co_num LIKE '%KZ1-001-26%'
         OR po_num LIKE '%KZ1%'
         OR builder_po_num LIKE '%KZ1%'
    `);
    console.log('po_all mentioning KZ1:', poAll.recordset);

    // Also check if any PO has vend_num or buyer or description matching
    // Also check the lots in k105_job_picklist:
    const picklistLots = await pool.request().query(`
      SELECT DISTINCT lot FROM dbo.k105_job_picklist WHERE job = '${orderNum}' AND lot LIKE 'PO%';
    `);
    console.log('Picklist lots starting with PO:', picklistLots.recordset.slice(0, 10));

    // For these lots, check if the PO number exists in po_all:
    if (picklistLots.recordset.length) {
      const sampleLot = picklistLots.recordset[0].lot; // e.g. PO00038188-1/01
      const poNumFromLot = sampleLot.split('-')[0]; // PO00038188
      const poFromLot = await pool.request().query(`
        SELECT po_num, order_date, vend_num, stat
        FROM dbo.po_all
        WHERE po_num = '${poNumFromLot}'
      `);
      console.log(`PO from lot (${poNumFromLot}):`, poFromLot.recordset);
    }

    // Now check how Basilur assigns POs to orders:
    // Could it be stored in another table like job, co, customer, or EDI?
    const jobSample = await pool.request().query(`
      SELECT TOP 5 job, suffix, ord_type, ord_num, ord_line
      FROM dbo.job
      WHERE job = '${orderNum}'
    `);
    console.log('job sample for KZ1-001-26:', jobSample.recordset);

    await closePool();
  } catch (err) {
    console.error('Error:', err);
  }
})();
