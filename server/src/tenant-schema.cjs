async function ensureTenantSchema(client) {
  const result = await client.query('SELECT EXISTS (SELECT 1 FROM migration_state WHERE version=5) AS ready')
  if (result.rows[0]?.ready) return

  const error = new Error('The online licensing database migration is missing. Apply migrations/005_tenant_schema.sql using the database owner account.')
  error.status = 503
  error.expose = true
  throw error
}

module.exports = { ensureTenantSchema }
