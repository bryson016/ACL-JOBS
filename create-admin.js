/**
 * One-time bootstrap: create the FIRST administrator account.
 *
 * The portal's "+ Add Admin" flow requires an already-signed-in admin, so
 * this script exists to create that initial admin directly against the
 * SAME database the API uses (via the shared Prisma client).
 *
 * Usage (from the backend/ directory):
 *
 *   node create-admin.js "Full Name" "username" "admin@example.com" "strongPassword"
 *
 * Or set the values via environment variables and run with no args:
 *
 *   ADMIN_NAME / ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD
 *
 * The account is created with role "admin" and is_active = 1. If the email
 * or username already exists the script exits with a clear message instead
 * of overwriting anything.
 */

require('dotenv').config();

const bcrypt = require('bcrypt');
const { prisma } = require('./config/database');

async function main() {
  const args = process.argv.slice(2);
  const fullName = args[0] || process.env.ADMIN_NAME;
  const username = args[1] || process.env.ADMIN_USERNAME;
  const email = (args[2] || process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  const password = args[3] || process.env.ADMIN_PASSWORD;

  const missing = [];
  if (!fullName) missing.push('ADMIN_NAME (full name)');
  if (!username) missing.push('ADMIN_USERNAME');
  if (!email) missing.push('ADMIN_EMAIL');
  if (!password) missing.push('ADMIN_PASSWORD');
  if (missing.length > 0) {
    console.error('\nMissing required values:');
    for (const m of missing) console.error('  - ' + m);
    console.error(
      '\nUsage: node create-admin.js "Full Name" "username" "admin@example.com" "strongPassword"'
    );
    process.exit(1);
  }

  if (!/^[a-zA-Z0-9_]{3,50}$/.test(String(username))) {
    console.error('Username must be 3-50 characters (letters, numbers, underscores).');
    process.exit(1);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error('Email is not valid.');
    process.exit(1);
  }
  if (String(password).length < 6) {
    console.error('Password must be at least 6 characters.');
    process.exit(1);
  }

  try {
    const dupeEmail = await prisma.users.findFirst({ where: { email }, select: { id: true } });
    if (dupeEmail) {
      console.error(`\nAn account with email ${email} already exists. Nothing was changed.`);
      process.exit(1);
    }
    const dupeUsername = await prisma.users.findFirst({
      where: { username: String(username) },
      select: { id: true },
    });
    if (dupeUsername) {
      console.error(`\nUsername "${username}" is already taken. Nothing was changed.`);
      process.exit(1);
    }

    const passwordHash = await bcrypt.hash(String(password), 10);

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.users.create({
        data: {
          username: String(username),
          email,
          password: passwordHash,
          role: 'admin',
          is_active: 1,
        },
      });
      await tx.profiles.create({
        data: {
          user_id: created.id,
          full_name: fullName,
          username: String(username),
          email,
        },
      });
      return created;
    });

    console.log('\n✅ Administrator created successfully.');
    console.log('   ID:       ' + user.id);
    console.log('   Name:     ' + fullName);
    console.log('   Username: ' + username);
    console.log('   Email:    ' + email);
    console.log('\nYou can now sign in to the Advenware Admin portal with these credentials.\n');
  } catch (err) {
    console.error('\nFailed to create administrator:', err.message);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();