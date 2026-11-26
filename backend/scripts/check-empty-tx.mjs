import prisma from '../src/utils/db.js';

async function main() {
  const empty = await prisma.$queryRaw`
    SELECT id FROM "LedgerTransaction" 
    WHERE id NOT IN (SELECT DISTINCT "transactionId" FROM "LedgerEntry")
  `;
  console.log('Empty transactions:', empty);
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
