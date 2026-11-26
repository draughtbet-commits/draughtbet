import prisma from '../src/utils/db.js';
import crypto from 'crypto';

async function main() {
  const active = await prisma.platformConfigVersion.findFirst({
    where: { status: 'ACTIVE' },
    orderBy: { version: 'desc' }
  });
  if (active) {
    const payload = active.payload;
    payload.financial.commissionPercent = 10;
    const checksum = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    await prisma.platformConfigVersion.update({
      where: { id: active.id },
      data: { payload, checksum }
    });
    console.log('Updated active config v' + active.version + ' commissionPercent to 10');
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
