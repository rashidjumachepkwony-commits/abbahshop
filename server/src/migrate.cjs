const { openDatabase } = require('./db.cjs')

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('Set DATABASE_URL to the dedicated Abbah PostgreSQL connection before migrating.')
  }
  const pool = await openDatabase(process.env.DATABASE_URL)
  try {
    console.log('Abbah database migrations completed.')
  } finally {
    await pool.end()
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Abbah database migration failed: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { main }
