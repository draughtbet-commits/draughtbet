import pg from 'pg';
import { execSync } from 'child_process';
import prisma from '../src/utils/db.js';

async function main() {
  console.log('=== REPRODUCING CLEAN STAGING BASELINE ON DISPOSABLE DATABASE ===\n');

  // 1. Recreate draughtbet_disposable_clean from scratch with strict safety guards
  const TARGET_DISPOSABLE_DB = 'draughtbet_disposable_clean';
  if (!TARGET_DISPOSABLE_DB.endsWith('_disposable_clean')) {
    throw new Error('FATAL SAFETY GUARD: Script can only operate on databases ending with _disposable_clean.');
  }

  const connectionString = process.env.DISPOSABLE_ADMIN_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/postgres';
  if (connectionString.includes('neon.tech') || connectionString.includes('aws') || connectionString.includes('render.com')) {
    throw new Error('FATAL SAFETY GUARD: Destructive scripts must NEVER connect to remote cloud hosts.');
  }

  console.log(`1. Dropping and recreating ${TARGET_DISPOSABLE_DB} on local PostgreSQL...`);
  const pool = new pg.Pool({ connectionString });
  const client = await pool.connect();
  await client.query(`DROP DATABASE IF EXISTS ${TARGET_DISPOSABLE_DB};`);
  await client.query(`CREATE DATABASE ${TARGET_DISPOSABLE_DB};`);
  client.release();
  await pool.end();
  console.log(`   Done: ${TARGET_DISPOSABLE_DB} created.\n`);

  // 2. Deploy 27 migrations from scratch
  console.log('2. Applying 27 migrations via prisma migrate deploy...');
  const env = {
    ...process.env,
    DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/draughtbet_disposable_clean?schema=public',
    REDIS_URL: 'redis://127.0.0.1:6379'
  };
  execSync('cmd /c "npx prisma migrate deploy"', { cwd: './backend', env, stdio: 'inherit' });
  console.log('   Done: 27 migrations applied.\n');

  // 3. Run deterministic seed script
  console.log('3. Running deterministic staging seed...');
  execSync('node scripts/seed-staging-environment.mjs', { cwd: './backend', env, stdio: 'inherit' });
  console.log('   Done: Staging environment seeded.\n');

  // 4. Verify append-only triggers with balanced test transaction
  console.log('4. Verifying append-only immutability triggers...');
  execSync('node scripts/verify-staging-triggers.mjs', { cwd: './backend', env, stdio: 'inherit' });
  console.log('   Done: Triggers verified.\n');

  console.log('=== REPRODUCIBLE BASELINE READY FOR AUDIT & TEST EXECUTION ===');
}

main().then(() => process.exit(0)).catch(e => { console.error('Failed:', e); process.exit(1); });
