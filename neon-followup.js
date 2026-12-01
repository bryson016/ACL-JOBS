require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  console.log('\n=== DATABASE SCHEMAS ===');

  const schemas = await prisma.$queryRaw`
    SELECT schema_name
    FROM information_schema.schemata
    ORDER BY schema_name
  `;
  console.table(schemas);

  console.log('\n=== TABLES IN ALL NON-SYSTEM SCHEMAS ===');

  const tables = await prisma.$queryRaw`
    SELECT table_schema, table_name
    FROM information_schema.tables
    WHERE table_schema NOT IN
      ('information_schema', 'pg_catalog')
      AND table_type = 'BASE TABLE'
    ORDER BY table_schema, table_name
  `;
  console.table(tables);

  console.log('\n=== PRISMA MIGRATION HISTORY ===');

  const migrationTable = await prisma.$queryRaw`
    SELECT to_regclass('public._prisma_migrations')::text
      AS migration_table
  `;
  console.table(migrationTable);

  const migrations = await prisma.$queryRaw`
    SELECT migration_name, started_at, finished_at,
           rolled_back_at, applied_steps_count
    FROM public."_prisma_migrations"
    ORDER BY started_at
  `;
  console.table(migrations);

  console.log('\n=== CURRENT DATABASE SEARCH PATH ===');

  const path = await prisma.$queryRaw`
    SELECT current_database() AS database,
           current_schema() AS current_schema,
           current_setting('search_path') AS search_path
  `;
  console.table(path);
}

main()
  .catch(error => {
    console.error('Inspection failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
