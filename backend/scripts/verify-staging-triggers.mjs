import prisma from '../src/utils/db.js';

async function main() {
  console.log('Verifying append-only triggers on staging database...');

  // 1. Test AdminAuditLog trigger with an inserted row
  const auditId = 'test-audit-immutable-' + Date.now();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "AdminAuditLog" ("id", "adminId", "action", "ip") 
     VALUES ('${auditId}', 'sys-admin', 'TEST_IMMUTABILITY', '127.0.0.1')`
  );

  // Attempt UPDATE on AdminAuditLog
  try {
    await prisma.$executeRawUnsafe(`UPDATE "AdminAuditLog" SET "action" = 'MUTATED' WHERE "id" = '${auditId}'`);
    console.error('FAIL: Trigger failed to prevent UPDATE on AdminAuditLog');
    process.exit(1);
  } catch (err) {
    if (err.message.includes('55000') || err.message.includes('append-only')) {
      console.log('PASS: AdminAuditLog trigger correctly rejected UPDATE with error 55000');
    } else {
      throw err;
    }
  }

  // Attempt DELETE on AdminAuditLog
  try {
    await prisma.$executeRawUnsafe(`DELETE FROM "AdminAuditLog" WHERE "id" = '${auditId}'`);
    console.error('FAIL: Trigger failed to prevent DELETE on AdminAuditLog');
    process.exit(1);
  } catch (err) {
    if (err.message.includes('55000') || err.message.includes('append-only')) {
      console.log('PASS: AdminAuditLog trigger correctly rejected DELETE with error 55000');
    } else {
      throw err;
    }
  }

  // 2. Test LedgerTransaction & LedgerEntry trigger
  const txId = 'test-tx-immutable-' + Date.now();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "LedgerTransaction" ("id", "type", "description", "idempotencyKey") 
     VALUES ('${txId}', 'DEPOSIT_CONFIRMED', 'Test immutable tx', 'idemp-${txId}')`
  );

  const entryId = 'test-entry-immutable-' + Date.now();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "LedgerEntry" ("id", "transactionId", "accountId", "amountMinorUnits") 
     VALUES ('${entryId}', '${txId}', 'system:CUSTOMER_LIABILITY:NGN', 50000)`
  );

  const entryIdBal = 'test-entry-immutable-bal-' + Date.now();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "LedgerEntry" ("id", "transactionId", "accountId", "amountMinorUnits") 
     VALUES ('${entryIdBal}', '${txId}', 'system:CUSTOMER_LIABILITY:NGN', -50000)`
  );

  // Attempt UPDATE on LedgerEntry
  try {
    await prisma.$executeRawUnsafe(`UPDATE "LedgerEntry" SET "amountMinorUnits" = 99999 WHERE "id" = '${entryId}'`);
    console.error('FAIL: Trigger failed to prevent UPDATE on LedgerEntry');
    process.exit(1);
  } catch (err) {
    if (err.message.includes('55000') || err.message.includes('append-only')) {
      console.log('PASS: LedgerEntry trigger correctly rejected UPDATE with error 55000');
    } else {
      throw err;
    }
  }

  // Attempt DELETE on LedgerEntry
  try {
    await prisma.$executeRawUnsafe(`DELETE FROM "LedgerEntry" WHERE "id" = '${entryId}'`);
    console.error('FAIL: Trigger failed to prevent DELETE on LedgerEntry');
    process.exit(1);
  } catch (err) {
    if (err.message.includes('55000') || err.message.includes('append-only')) {
      console.log('PASS: LedgerEntry trigger correctly rejected DELETE with error 55000');
    } else {
      throw err;
    }
  }

  // Attempt UPDATE on LedgerTransaction
  try {
    await prisma.$executeRawUnsafe(`UPDATE "LedgerTransaction" SET "description" = 'Mutated' WHERE "id" = '${txId}'`);
    console.error('FAIL: Trigger failed to prevent UPDATE on LedgerTransaction');
    process.exit(1);
  } catch (err) {
    if (err.message.includes('55000') || err.message.includes('append-only')) {
      console.log('PASS: LedgerTransaction trigger correctly rejected UPDATE with error 55000');
    } else {
      throw err;
    }
  }

  // Attempt DELETE on LedgerTransaction
  try {
    await prisma.$executeRawUnsafe(`DELETE FROM "LedgerTransaction" WHERE "id" = '${txId}'`);
    console.error('FAIL: Trigger failed to prevent DELETE on LedgerTransaction');
    process.exit(1);
  } catch (err) {
    if (err.message.includes('55000') || err.message.includes('append-only')) {
      console.log('PASS: LedgerTransaction trigger correctly rejected DELETE with error 55000');
    } else {
      throw err;
    }
  }

  console.log('ALL APPEND-ONLY IMMUTABILITY TRIGGERS SUCCESSFULLY VERIFIED!');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
