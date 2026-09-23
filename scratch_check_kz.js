require('dotenv').config();
const { getPool, closePool } = require('./repository');

(async () => {
  try {
    const pool = await getPool();
    const orderNum = 'KZ1-001-26';

    console.log(`=== CHECKING ORDER ${orderNum} ===\n`);

    // 1. Check dbo.co
    const co = await pool.request().query(`
      SELECT co_num, cust_num, order_date, cust_po, demanding_site_po_num, stat, type
      FROM dbo.co
      WHERE co_num = '${orderNum}'
    `);
    console.log('1. dbo.co record:', co.recordset);

    // 2. Check dbo.coitem
    const coitem = await pool.request().query(`
      SELECT co_num, co_line, item, stat, ref_type, ref_num, ref_line_suf
      FROM dbo.coitem
      WHERE co_num = '${orderNum}'
    `);
    console.log('2. dbo.coitem records:', coitem.recordset);

    // 3. Check dbo.job for this order
    const jobs = await pool.request().query(`
      SELECT job, suffix, item, stat, ord_type, ord_num, ord_line, job_date
      FROM dbo.job
      WHERE job = '${orderNum}' OR ord_num = '${orderNum}'
    `);
    console.log('3. dbo.job records:', jobs.recordset);

    // 4. Check dbo.po_all for any direct reference
    const poDirect = await pool.request().query(`
      SELECT po_num, order_date, vend_num, stat, source_site_co_num
      FROM dbo.po_all
      WHERE source_site_co_num = '${orderNum}' OR po_num = '${orderNum}'
    `);
    console.log('4. dbo.po_all direct matches:', poDirect.recordset);

    // 5. Check if cust_po in co matches any po_all
    if (co.recordset.length && co.recordset[0].cust_po) {
      const custPo = co.recordset[0].cust_po;
      const poCust = await pool.request().query(`
        SELECT po_num, order_date, vend_num, stat
        FROM dbo.po_all
        WHERE po_num = '${custPo}'
      `);
      console.log(`5. dbo.po_all matching cust_po (${custPo}):`, poCust.recordset);
    }

    // 6. Check if demanding_site_po_num matches
    if (co.recordset.length && co.recordset[0].demanding_site_po_num) {
      const demPo = co.recordset[0].demanding_site_po_num;
      const poDem = await pool.request().query(`
        SELECT po_num, order_date, vend_num, stat
        FROM dbo.po_all
        WHERE po_num = '${demPo}'
      `);
      console.log(`6. dbo.po_all matching demanding_site_po_num (${demPo}):`, poDem.recordset);
    }

    // 7. Check dbo.poitem_all
    const poitem = await pool.request().query(`
      SELECT pi.po_num, pi.po_line, pi.item, pi.ref_type, pi.ref_num, pi.ref_line_suf, p.order_date
      FROM dbo.poitem_all pi
      LEFT JOIN dbo.po_all p ON p.po_num = pi.po_num
      WHERE pi.ref_num = '${orderNum}'
    `);
    console.log('7. dbo.poitem_all matching ref_num:', poitem.recordset);

    // 8. Check k105_job_picklist items for this order and whether they link to any PO
    const picklist = await pool.request().query(`
      SELECT jp.job, jp.suffix, jp.item, jp.lot, jp.CreateDate
      FROM dbo.k105_job_picklist jp
      WHERE jp.job = '${orderNum}'
    `);
    console.log('8. k105_job_picklist records count:', picklist.recordset.length);
    if (picklist.recordset.length) {
      console.log('Sample picklist:', picklist.recordset.slice(0, 5));
    }

    // 9. Search ALL tables for the string 'KZ1-001-26' where po_num might be related
    const anyRef = await pool.request().query(`
      SELECT TOP 10 * FROM dbo.poitem_all WHERE ref_num LIKE '%KZ1-001-26%' OR item IN (SELECT item FROM dbo.job WHERE job = '${orderNum}');
    `);
    console.log('9. Other poitem links by item:', anyRef.recordset.length);

    await closePool();
  } catch (err) {
    console.error('Error:', err);
  }
})();
