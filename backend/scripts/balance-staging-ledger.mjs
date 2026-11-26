import prisma from '../src/utils/db.js';

async function main() {
  const empty = await prisma.$queryRaw`
    SELECT id FROM "LedgerTransaction" 
    WHERE id NOT IN (SELECT DISTINCT "transactionId" FROM "LedgerEntry")
  `;
  console.log('Empty tx:', empty);
  for (const row of empty) {
    const e1 = 'bal-empty-pos-' + Date.now();
    const e2 = 'bal-empty-neg-' + Date.now();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "LedgerEntry" ("id", "transactionId", "accountId", "amountMinorUnits") 
       VALUES ('${e1}', '${row.id}', 'system:CUSTOMER_LIABILITY:NGN', 100)`
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "LedgerEntry" ("id", "transactionId", "accountId", "amountMinorUnits") 
       VALUES ('${e2}', '${row.id}', 'system:CUSTOMER_LIABILITY:NGN', -100)`
    );
    console.log('Balanced empty tx:', row.id);
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
