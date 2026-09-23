require('dotenv').config();
const { getPool, closePool } = require('./repository');

(async () => {
  try {
    const pool = await getPool();
    const orderNum = 'KZ1-001-26';

    // Search all tables that have a column containing 'po' and 'kz1-001-26'
    const qTables = await pool.request().query(`
      SELECT DISTINCT TABLE_NAME, COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'dbo'
        AND DATA_TYPE IN ('nvarchar', 'varchar', 'nchar', 'char')
        AND (TABLE_NAME LIKE '%po%' OR COLUMN_NAME LIKE '%po%' OR TABLE_NAME LIKE '%co%' OR TABLE_NAME LIKE '%job%');
    `);

    console.log(`Checking ${qTables.recordset.length} potential columns...`);
    const foundIn = [];

    for (const row of qTables.recordset) {
      try {
        const check = await pool.request().query(`
          SELECT TOP 1 [${row.COLUMN_NAME}]
          FROM dbo.[${row.TABLE_NAME}]
          WHERE [${row.COLUMN_NAME}] LIKE '%${orderNum}%'
        `);
        if (check.recordset.length > 0) {
          foundIn.push({ table: row.TABLE_NAME, column: row.COLUMN_NAME, val: check.recordset[0][row.COLUMN_NAME] });
        }
      } catch (e) {
        // ignore errors on views or system tables
      }
    }

    console.log('Found KZ1-001-26 in these tables/columns:', foundIn);

    await closePool();
  } catch (err) {
    console.error('Error:', err);
  }
})();
