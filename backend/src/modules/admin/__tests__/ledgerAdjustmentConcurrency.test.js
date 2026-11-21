import { jest, describe, it, expect, beforeEach } from '@jest/globals';

let availableEntries = [];
let walletLockChain = Promise.resolve();
let txCounter = 0;

const createTxClient = () => {
  let releaseWalletLock = null;

  const tx = {
    _releaseLock: () => {
      if (releaseWalletLock) {
        const fn = releaseWalletLock;
        releaseWalletLock = null;
        fn();
      }
    },
    $queryRaw: jest.fn(async (strings, ...values) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
      if (sql.includes('FROM "Wallet"') && sql.includes('FOR UPDATE')) {
        // Real PostgreSQL row lock behavior: only callers executing SELECT ... FROM "Wallet" FOR UPDATE
        // serialize against each other on the wallet row.
        const prev = walletLockChain;
        walletLockChain = new Promise((resolve) => {
          releaseWalletLock = resolve;
        });
        await prev;
        return [{ id: 'wallet-1', userId: values[0] || 'user-1', currency: 'NGN' }];
      }
      if (values.length === 4) {
        const [, userId, type, currency] = values;
        return [{ id: `acc-${type}`, userId, type, currency }];
      }
      if (values.length === 3) {
        const [, type, currency] = values;
        return [{ id: `system:${type}:${currency}`, userId: null, type, currency }];
      }
      return [{ id: 'wallet-1', userId: 'user-1', currency: 'NGN' }];
    }),
    user: {
      findUnique: jest.fn(async () => ({
        id: 'user-1',
        countryCode: 'NG',
        kycStatus: 'VERIFIED',
        isBanned: false,
        eligibility: { id: 'elig-1', countryAllowed: true, ageVerified: true },
        saferPlayProfile: null
      }))
    },
    wallet: {
      upsert: jest.fn(async () => ({ id: 'wallet-1', userId: 'user-1', currency: 'NGN' })),
      findUnique: jest.fn(async () => ({ id: 'wallet-1', userId: 'user-1', currency: 'NGN' }))
    },
    bankAccount: {
      findFirst: jest.fn(async () => ({
        id: 'ba-1',
        userId: 'user-1',
        gateway: 'PAYSTACK',
        bankCode: '057',
        bankName: 'Zenith',
        accountNumber: '0123456789',
        accountName: 'John Doe',
        recipientRef: 'RCP_123',
        verifiedAt: new Date(),
        isDefault: true
      }))
    },
    withdrawal: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }) => ({ id: `wd-${++txCounter}`, ...data }))
    },
    ledgerAccount: {
      findMany: jest.fn(async () => [{ id: 'acc-PLAYER_AVAILABLE', userId: 'user-1', type: 'PLAYER_AVAILABLE', currency: 'NGN' }])
    },
    ledgerTransaction: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }) => ({ id: `ltx-${++txCounter}`, ...data, entries: [] }))
    },
    ledgerEntry: {
      aggregate: jest.fn(async () => {
        // Snapshot the current sum at query start (before async DB round-trip completes)
        const sum = availableEntries.reduce((acc, v) => acc + v, 0n);
        await new Promise((r) => setTimeout(r, 10));
        return { _sum: { amountMinorUnits: sum } };
      }),
      create: jest.fn(async ({ data }) => {
        if (data.accountId === 'acc-PLAYER_AVAILABLE') {
          availableEntries.push(BigInt(data.amountMinorUnits));
        }
        return { id: `le-${++txCounter}`, ...data };
      })
    },
    outboxEvent: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }) => ({ id: `ob-${++txCounter}`, ...data }))
    }
  };

  return tx;
};

const mockPrisma = {
  $transaction: jest.fn(async (cb) => {
    const tx = createTxClient();
    try {
      return await cb(tx);
    } finally {
      tx._releaseLock();
    }
  }),
  user: {
    findUnique: jest.fn(async () => ({
      id: 'user-1',
      countryCode: 'NG',
      kycStatus: 'VERIFIED',
      isBanned: false,
      eligibility: { id: 'elig-1', countryAllowed: true, ageVerified: true },
      saferPlayProfile: null
    }))
  }
};

jest.unstable_mockModule('../../../utils/db.js', () => ({ default: mockPrisma }));
jest.unstable_mockModule('../../../utils/logger.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}));

const { AdminService } = await import('../service.js');
const { WithdrawalService } = await import('../../withdrawal/service.js');

describe('FIN-03: Admin postAdjustment wallet row lock serialization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    availableEntries = [100000n]; // Opening balance: ₦1,000 (100,000 kobo)
    walletLockChain = Promise.resolve();
    txCounter = 0;
  });

  it('two concurrent admin DEBIT adjustments for the full balance allow at most one to succeed and never drive balance < 0', async () => {
    const [d1, d2] = await Promise.allSettled([
      AdminService.postAdjustment({
        userId: 'user-1',
        amountMinorUnits: 100000n,
        direction: 'DEBIT',
        reason: 'Concurrent debit adjustment 1',
        reference: 'adj-race-1',
        actorId: 'admin-1'
      }),
      AdminService.postAdjustment({
        userId: 'user-1',
        amountMinorUnits: 100000n,
        direction: 'DEBIT',
        reason: 'Concurrent debit adjustment 2',
        reference: 'adj-race-2',
        actorId: 'admin-2'
      })
    ]);

    const fulfilled = [d1, d2].filter((r) => r.status === 'fulfilled');
    const rejected = [d1, d2].filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.name).toBe('InsufficientFundsError');

    const finalBalance = availableEntries.reduce((acc, v) => acc + v, 0n);
    expect(finalBalance).toBe(0n);
    expect(finalBalance >= 0n).toBe(true);
  });

  it('concurrent admin DEBIT adjustment vs player withdrawal request serializes on wallet lock and never drives balance < 0', async () => {
    const withdrawalService = new WithdrawalService({ providers: {} });

    const [debitRes, withdrawalRes] = await Promise.allSettled([
      AdminService.postAdjustment({
        userId: 'user-1',
        amountMinorUnits: 100000n,
        direction: 'DEBIT',
        reason: 'Concurrent admin debit vs withdrawal',
        reference: 'adj-vs-wd-1',
        actorId: 'admin-1'
      }),
      withdrawalService.requestWithdrawal('user-1', 100000n, 'wd-race-key-001')
    ]);

    const fulfilled = [debitRes, withdrawalRes].filter((r) => r.status === 'fulfilled');
    const rejected = [debitRes, withdrawalRes].filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.name).toBe('InsufficientFundsError');

    const finalBalance = availableEntries.reduce((acc, v) => acc + v, 0n);
    expect(finalBalance).toBe(0n);
    expect(finalBalance >= 0n).toBe(true);
  });
});
