'use strict';
const sql = require('mssql');
let poolPromise;
function databaseConfig() {
  return {
    user: process.env.ERP_DB_USER, password: process.env.ERP_DB_PASSWORD,
    server: process.env.ERP_DB_SERVER, database: process.env.ERP_DB_DATABASE,
    options: { encrypt: process.env.ERP_DB_ENCRYPT === 'true', trustServerCertificate: true },
    connectionTimeout: 30000, requestTimeout: 300000,
    pool: { max: 5, min: 0, idleTimeoutMillis: 30000 }
  };
}
async function getPool() {
  if (!poolPromise) {
    const pool = new sql.ConnectionPool(databaseConfig());
    poolPromise = pool.connect().catch(async error => {
      poolPromise = undefined;
      await pool.close().catch(() => {});
      throw error;
    });
  }
  return poolPromise;
}
async function closePool() {
  const pending = poolPromise;
  poolPromise = undefined;
  if (pending) await (await pending).close();
}
const dateOnly = value => value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null;
async function queryOrders() {
  const pool = await getPool();
  // SQL Server 2008 R2 compatible. All created objects are connection-local temp tables.
  const result = await pool.request().query(`
    SET NOCOUNT ON;
    SELECT co_num, MAX(cust_num) AS cust_num, MAX(CAST(inv_date AS date)) AS shipped_date
    INTO #sales FROM dbo.BI_IXS_Sales_Analysis
    WHERE cust_num LIKE 'E%' OR cust_num LIKE 'L%'
    GROUP BY co_num;
    CREATE UNIQUE CLUSTERED INDEX IX_sales ON #sales(co_num);

    SELECT c.co_num, c.cust_num, CAST(c.order_date AS date) AS order_date, s.shipped_date
    INTO #eligible FROM dbo.co c 
    LEFT JOIN #sales s ON s.co_num = c.co_num
    WHERE c.cust_num LIKE 'E%' OR c.cust_num LIKE 'L%'
    UNION ALL
    SELECT s.co_num, s.cust_num, NULL, s.shipped_date FROM #sales s
    WHERE NOT EXISTS (SELECT 1 FROM dbo.co c WHERE c.co_num = s.co_num);
    CREATE UNIQUE CLUSTERED INDEX IX_eligible ON #eligible(co_num);

    SELECT ci.co_num, ci.co_line,
      MIN(CAST(ci.CreateDate AS date)) AS item_order_date,
      MAX(ci.item) AS item,
      MAX(ci.description) AS description
    INTO #coitems FROM dbo.coitem ci
    INNER JOIN #eligible e ON e.co_num = ci.co_num
    GROUP BY ci.co_num, ci.co_line;
    CREATE UNIQUE CLUSTERED INDEX IX_coitems ON #coitems(co_num, co_line);

    SELECT jp.job, jp.suffix, jp.item, jp.lot,
      CASE 
        WHEN jp.lot LIKE 'PO%' AND CHARINDEX('-', jp.lot) > 0 
          THEN SUBSTRING(jp.lot, 1, CHARINDEX('-', jp.lot) - 1)
        WHEN jp.lot LIKE 'PO%' 
          THEN jp.lot
        ELSE NULL
      END AS po_num,
      MAX(CAST(jp.CreateDate AS date)) AS picklist_date
    INTO #materials FROM dbo.k105_job_picklist jp
    INNER JOIN #eligible e ON e.co_num = jp.job
    GROUP BY jp.job, jp.suffix, jp.item, jp.lot;
    CREATE CLUSTERED INDEX IX_materials ON #materials(job, suffix);

    SELECT m.job, m.suffix,
      MAX(CAST(p.order_date AS date)) AS po_order_date,
      MAX(CAST(l.create_date AS date)) AS received_date,
      MAX(m.picklist_date) AS picklist_date, MAX(m.lot) AS lot_number,
      COUNT(DISTINCT m.item) AS material_count
    INTO #summaries FROM #materials m
    LEFT JOIN dbo.lot l ON l.item = m.item AND l.lot = m.lot
    LEFT JOIN dbo.po p ON p.po_num = m.po_num
    GROUP BY m.job, m.suffix;
    CREATE UNIQUE CLUSTERED INDEX IX_summaries ON #summaries(job, suffix);

    SELECT j.job, j.suffix INTO #order_keys FROM dbo.job j
    INNER JOIN #eligible e ON e.co_num = j.job
    WHERE j.type = 'J'
    UNION SELECT job, suffix FROM #summaries;
    CREATE UNIQUE CLUSTERED INDEX IX_order_keys ON #order_keys(job, suffix);

    -- Find only keys lacking active job records to lookup finished goods receipt
    SELECT k.job, k.suffix
    INTO #missing_keys
    FROM #order_keys k
    LEFT JOIN dbo.job j ON j.job = k.job AND j.suffix = k.suffix AND j.type = 'J'
    WHERE j.item IS NULL;
    CREATE UNIQUE CLUSTERED INDEX IX_missing_keys ON #missing_keys(job, suffix);

    -- Fast indexed seek in matltran for completed/closed job finished good receipts
    SELECT m.ref_num AS job, m.ref_line_suf AS suffix, MAX(m.item) AS item
    INTO #mt_fg
    FROM dbo.matltran m WITH (INDEX(IX_matltran_ref))
    INNER JOIN #missing_keys mk ON mk.job = m.ref_num AND mk.suffix = m.ref_line_suf
    WHERE m.ref_type = 'J' AND m.trans_type = 'F'
    GROUP BY m.ref_num, m.ref_line_suf;
    CREATE UNIQUE CLUSTERED INDEX IX_mt_fg ON #mt_fg(job, suffix);

    SELECT k.job AS order_number, k.suffix, e.cust_num,
      s.po_order_date,
      COALESCE(ci.item_order_date, e.order_date) AS order_date,
      s.received_date, s.picklist_date, e.shipped_date,
      s.lot_number, s.material_count,
      COALESCE(j2.item, mt.item, ci.item) AS fg_item,
      COALESCE(i.description, ci.description) AS fg_description
    FROM #order_keys k INNER JOIN #eligible e ON e.co_num = k.job
    LEFT JOIN #summaries s ON s.job = k.job AND s.suffix = k.suffix
    LEFT JOIN dbo.job j2 ON j2.job = k.job AND j2.suffix = k.suffix AND j2.type = 'J'
    LEFT JOIN #mt_fg mt ON mt.job = k.job AND mt.suffix = k.suffix
    LEFT JOIN #coitems ci ON ci.co_num = k.job AND ci.co_line = k.suffix
    LEFT JOIN dbo.item i ON i.item = COALESCE(j2.item, mt.item, ci.item)
    ORDER BY e.order_date DESC, k.job, k.suffix;
  `);
  const orders = result.recordsets[0].map(row => ({
    orderNumber: String(row.order_number).trim(), suffix: String(row.suffix ?? 0),
    customerNumber: row.cust_num?.trim(), poAddDate: dateOnly(row.po_order_date),
    orderDate: dateOnly(row.order_date),
    receivedDate: dateOnly(row.received_date), mrnPrintedDate: dateOnly(row.picklist_date),
    shippedDate: dateOnly(row.shipped_date), lotNumber: row.lot_number?.trim() || null,
    materialCount: row.material_count || 0,
    fgItem: row.fg_item?.trim() || null,
    fgDescription: row.fg_description?.trim() || null,
    searchText: [
      row.order_number.trim(),
      String(row.suffix ?? 0),
      String(row.suffix ?? 0).padStart(2, '0'),
      row.cust_num?.trim(),
      row.fg_item?.trim(),
      row.fg_description?.trim(),
      row.lot_number?.trim()
    ].filter(Boolean).join(' ').toLowerCase()
  }));
  return orders;
}
async function queryMaterials(orderNumber, suffix) {
  const pool = await getPool();
  const result = await pool.request()
    .input('orderNumber', sql.NVarChar(20), orderNumber)
    .input('suffix', sql.SmallInt, Number(suffix))
    .query(`
      SELECT DISTINCT
        jp.item AS material,
        COALESCE(i.description, '') AS description,
        jp.lot AS lot_number,
        CAST(p.order_date AS date) AS po_added_date,
        CAST(l.create_date AS date) AS received_date,
        CAST(jp.CreateDate AS date) AS mrn_printed_date
      FROM dbo.k105_job_picklist jp
      LEFT JOIN dbo.item i ON i.item = jp.item
      LEFT JOIN dbo.lot l ON l.item = jp.item AND l.lot = jp.lot
      LEFT JOIN dbo.po p ON p.po_num = (
        CASE 
          WHEN jp.lot LIKE 'PO%' AND CHARINDEX('-', jp.lot) > 0 
            THEN SUBSTRING(jp.lot, 1, CHARINDEX('-', jp.lot) - 1)
          WHEN jp.lot LIKE 'PO%' 
            THEN jp.lot
          ELSE NULL
        END
      )
      WHERE jp.job = @orderNumber AND jp.suffix = @suffix
      ORDER BY jp.item, jp.lot;
    `);

  return result.recordset.map(row => ({
    material: String(row.material || '').trim(),
    description: String(row.description || '').trim(),
    lotNumber: row.lot_number ? String(row.lot_number).trim() : null,
    poAddDate: dateOnly(row.po_added_date),
    receivedDate: dateOnly(row.received_date),
    mrnPrintedDate: dateOnly(row.mrn_printed_date)
  }));
}

async function queryBatchMaterials(orderKeys) {
  if (!orderKeys || orderKeys.length === 0) return [];
  const pool = await getPool();
  const chunkSize = 1000;
  const allRows = [];

  for (let i = 0; i < orderKeys.length; i += chunkSize) {
    const chunk = orderKeys.slice(i, i + chunkSize);
    const valuesList = chunk.map(k => `('${String(k.orderNumber).replace(/'/g, "''")}', ${Number(k.suffix) || 0})`).join(',');
    
    const result = await pool.request().query(`
      SET NOCOUNT ON;
      CREATE TABLE #targets (job nvarchar(20), suffix smallint);
      INSERT INTO #targets VALUES ${valuesList};
      CREATE CLUSTERED INDEX IX_targets ON #targets(job, suffix);

      SELECT DISTINCT
        jp.job AS order_number,
        jp.suffix,
        jp.item AS material,
        COALESCE(i.description, '') AS description,
        jp.lot AS lot_number,
        CAST(p.order_date AS date) AS po_added_date,
        CAST(l.create_date AS date) AS received_date,
        CAST(jp.CreateDate AS date) AS mrn_printed_date
      FROM dbo.k105_job_picklist jp
      INNER JOIN #targets t ON t.job = jp.job AND t.suffix = jp.suffix
      LEFT JOIN dbo.item i ON i.item = jp.item
      LEFT JOIN dbo.lot l ON l.item = jp.item AND l.lot = jp.lot
      LEFT JOIN dbo.po p ON p.po_num = (
        CASE 
          WHEN jp.lot LIKE 'PO%' AND CHARINDEX('-', jp.lot) > 0 
            THEN SUBSTRING(jp.lot, 1, CHARINDEX('-', jp.lot) - 1)
          WHEN jp.lot LIKE 'PO%' 
            THEN jp.lot
          ELSE NULL
        END
      )
      ORDER BY jp.job, jp.suffix, jp.item, jp.lot;

      DROP TABLE #targets;
    `);

    for (const row of result.recordset || []) {
      allRows.push({
        orderNumber: String(row.order_number).trim(),
        suffix: String(row.suffix ?? 0),
        material: String(row.material || '').trim(),
        description: String(row.description || '').trim(),
        lotNumber: row.lot_number ? String(row.lot_number).trim() : null,
        poAddDate: dateOnly(row.po_added_date),
        receivedDate: dateOnly(row.received_date),
        mrnPrintedDate: dateOnly(row.mrn_printed_date)
      });
    }
  }

  return allRows;
}
module.exports = { getPool, closePool, queryOrders, queryMaterials, queryBatchMaterials };

