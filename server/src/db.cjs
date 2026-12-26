const fs = require('node:fs')
const path = require('node:path')
const { Pool } = require('pg')
const { ensureTenantSchema } = require('./tenant-schema.cjs')

async function openDatabase(databaseUrl) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required.')
  const pool = new Pool({ connectionString: databaseUrl })
  await pool.query('SELECT 1')
  for (const migrationName of [
    '001_initial.sql',
    '002_cloud_sync.sql',
    '003_business_requests.sql',
    '004_owner_activation.sql',
    '005_tenant_schema.sql',
  ]) {
    const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', migrationName), 'utf8')
    await pool.query(migration)
  }
  await ensureTenantSchema(pool)
  if (process.env.OWNER_DASHBOARD_PASSWORD_HASH) {
    await pool.query(
      `INSERT INTO owner_credentials (id,password_hash)
       VALUES (TRUE,$1) ON CONFLICT (id) DO NOTHING`,
      [process.env.OWNER_DASHBOARD_PASSWORD_HASH],
    )
  }
  return pool
}

module.exports = { openDatabase }
