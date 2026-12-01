require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  console.log('\n========== ACL JOBS NEON DATABASE AUDIT ==========\n');

  // 1. Confirm database connection and identity
  const identity = await prisma.$queryRaw`
    SELECT current_database() AS database,
           current_user AS db_user,
           version() AS version
  `;

  console.log('DATABASE CONNECTION:');
  console.table(identity);

  // 2. List all public tables
  const tables = await prisma.$queryRaw`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `;

  console.log('\nDATABASE TABLES:');
  console.table(tables);

  // 3. Inspect all table columns
  const columns = await prisma.$queryRaw`
    SELECT table_name, column_name, data_type,
           is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `;

  console.log('\nTABLE COLUMNS:');
  console.table(columns);

  // 4. Inspect foreign-key relationships
  const foreignKeys = await prisma.$queryRaw`
    SELECT tc.table_name, kcu.column_name,
           ccu.table_name AS referenced_table,
           ccu.column_name AS referenced_column,
           rc.delete_rule
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
      AND tc.constraint_schema = kcu.constraint_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name
      AND ccu.constraint_schema = tc.constraint_schema
    JOIN information_schema.referential_constraints rc
      ON tc.constraint_name = rc.constraint_name
      AND tc.constraint_schema = rc.constraint_schema
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND tc.table_schema = 'public'
    ORDER BY tc.table_name, kcu.column_name
  `;

  console.log('\nFOREIGN KEY RELATIONSHIPS:');
  console.table(foreignKeys);

  // 5. Check Prisma migration history
  const migrations = await prisma.$queryRaw`
    SELECT to_regclass('public._prisma_migrations') AS migration_table
  `;

  console.log('\nPRISMA MIGRATION TABLE:');
  console.table(migrations);

  console.log('\n========== AUDIT COMPLETED ==========\n');
}

main()
  .catch((error) => {
    console.error('\nAUDIT FAILED:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
