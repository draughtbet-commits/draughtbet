import prisma from '../src/utils/db.js';
import { ensureSystemAccount } from '../src/services/ledgerService.js';
import { ensureRoles, assignRole } from '../src/modules/rbac/service.js';
import { ADMIN_ROLES } from '../src/modules/rbac/permissions.js';
import bcrypt from 'bcrypt';
import crypto from 'crypto';

async function main() {
  console.log('Seeding staging environment...');

  // 1. Ensure system liability account
  const liability = await ensureSystemAccount(prisma, 'CUSTOMER_LIABILITY', 'NGN');
  console.log('Liability account initialized:', liability.id);

  // 2. Ensure initial active platform config version
  const existingConfig = await prisma.platformConfigVersion.findFirst({
    where: { status: 'ACTIVE' }
  });
  if (!existingConfig) {
    const author = await prisma.user.upsert({
      where: { email: 'system-bot@draughtbet.com' },
      update: {},
      create: {
        id: 'user-system-config-author',
        email: 'system-bot@draughtbet.com',
        username: 'system_bot',
        passwordHash: 'dummy'
      }
    });

    const payload = {
      financial: {
        commissionPercent: 10,
        minWithdrawalMinorUnits: '100000',
        maxWithdrawalMinorUnits: '50000000',
        dailyWithdrawalCeilingMinorUnits: '100000000',
        depositMinMinorUnits: '100000',
        depositMaxMinorUnits: '50000000'
      },
      game: {
        timeControlSeconds: 60,
        defaultStakeMinorUnits: '100000',
        allowedStakesMinorUnits: ['50000', '100000', '200000', '500000'],
        minStakeMinorUnits: '50000',
        maxStakeMinorUnits: '10000000',
        turnTimeLimitSeconds: 30,
        disconnectGraceSeconds: 60
      },
      saferPlay: {
        maxDailyLossMinorUnits: '50000000',
        maxDailyDepositMinorUnits: '100000000',
        coolingOffOptionsHours: [24, 48, 168],
        selfExclusionOptionsDays: [30, 90, 180, 365]
      },
      maintenance: {
        enabled: false,
        readOnly: false,
        message: 'Platform operating normally'
      },
      featureFlags: {
        freePlay: true,
        directChallenges: true,
        cryptoDeposits: false,
        instantWithdrawals: true
      }
    };

    const checksum = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');

    const config = await prisma.platformConfigVersion.create({
      data: {
        version: 1,
        status: 'ACTIVE',
        checksum,
        payload,
        changeReason: 'Staging baseline configuration',
        authorId: author.id,
        activatedById: author.id,
        activatedAt: new Date()
      }
    });
    console.log('Active configuration version created: v' + config.version);
  } else {
    console.log('Active configuration version already present: v' + existingConfig.version);
  }

  // 3. Ensure PlatformSettings singleton
  await prisma.platformSettings.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      id: 'singleton',
      commissionPercent: 10,
      timeControlSeconds: 60
    }
  });
  console.log('PlatformSettings singleton initialized');

  // 4. Ensure the six admin roles and seed users for each
  await ensureRoles({ dbp: prisma });
  const passwordHash = await bcrypt.hash('StagingAdmin2026!Secure', 10);

  for (const roleName of ADMIN_ROLES) {
    const slug = roleName.toLowerCase().replace(/_/g, '-');
    const email = `${slug}.staging@draughtbet.com`;
    const user = await prisma.user.upsert({
      where: { email },
      update: { passwordHash },
      create: {
        email,
        username: `admin_${slug}`,
        passwordHash,
        tier: 'AMATEUR',
        emailVerified: true
      }
    });

    await assignRole(user.id, roleName, { dbp: prisma });
    console.log('Seeded admin user:', email, 'Assigned Role:', roleName);
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
    console.log('Staging seed completed successfully.');
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Seed error:', err);
    await prisma.$disconnect();
    process.exit(1);
  });
