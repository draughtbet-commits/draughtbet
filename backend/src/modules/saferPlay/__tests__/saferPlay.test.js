import { jest, describe, it, expect } from '@jest/globals';
import {
  effectiveValue,
  enforceDepositLimit,
  setDepositLimit,
  setStakeLimit,
  applyAdminSaferPlayRestriction
} from '../service.js';

describe('safePlay effectiveValue helper', () => {
  it('returns null when base and pending are both null', () => {
    expect(effectiveValue(null, null, null, new Date(), 24)).toBeNull();
  });

  it('returns base when there is no pending', () => {
    expect(effectiveValue(500n, null, null, new Date(), 24)).toBe(500n);
  });

  it('returns base when pending is within cooling', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const raisedAt = new Date('2026-01-01T11:00:00Z'); // 1h ago, need 24h
    expect(effectiveValue(500n, 1000n, raisedAt, now, 24)).toBe(500n);
  });

  it('returns pending once cooling has elapsed', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const raisedAt = new Date('2026-01-01T11:00:00Z');
    expect(effectiveValue(500n, 1000n, raisedAt, now, 1)).toBe(1000n);
  });

  it('returns pending once cooling has elapsed even when base was null', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const raisedAt = new Date('2026-01-01T11:00:00Z');
    expect(effectiveValue(null, 1000n, raisedAt, now, 1)).toBe(1000n);
  });
});

describe('CMP-01 & CMP-02: deposit limit concurrency, pending intents, cooling-off on clear, and admin lock', () => {
  it('CMP-01: prevents concurrent deposit intents from exceeding the 24h deposit limit and expires stale PENDING intents', async () => {
    const now = new Date('2026-06-01T12:00:00Z');
    const staleDate = new Date(now.getTime() - 2 * 3600_000); // 2h old stale PENDING intent
    const freshDate = new Date(now.getTime() - 5 * 60_000); // 5m old active PENDING intent

    const intents = [
      { id: 'di-stale', userId: 'u-1', status: 'PENDING', amountMinorUnits: 80_000n, createdAt: staleDate },
      { id: 'di-fresh', userId: 'u-1', status: 'PENDING', amountMinorUnits: 60_000n, createdAt: freshDate }
    ];

    let lockChain = Promise.resolve();
    const acquireLock = () => {
      let release;
      const next = new Promise((r) => {
        release = r;
      });
      const prev = lockChain;
      lockChain = prev.then(() => next);
      return prev.then(() => release);
    };

    const mockDb = {
      platformSettings: {
        findUnique: jest.fn(async () => ({ limitRaiseCoolingHours: 24 }))
      },
      saferPlayProfile: {
        findUnique: jest.fn(async () => ({
          userId: 'u-1',
          depositLimitMinorUnits: 100_000n,
          pendingDepositLimitMinorUnits: null,
          pendingDepositLimitRaisedAt: null
        }))
      },
      depositIntent: {
        updateMany: jest.fn(async ({ where, data }) => {
          let count = 0;
          for (const row of intents) {
            if (
              row.userId === where.userId &&
              row.status === where.status &&
              where.createdAt?.lt &&
              row.createdAt < where.createdAt.lt
            ) {
              row.status = data.status;
              count += 1;
            }
          }
          return { count };
        }),
        aggregate: jest.fn(async ({ where }) => {
          const allowedStatuses = Array.isArray(where.status?.in)
            ? where.status.in
            : [where.status];
          const sum = intents
            .filter(
              (r) =>
                r.userId === where.userId &&
                allowedStatuses.includes(r.status) &&
                (!where.createdAt?.gte || r.createdAt >= where.createdAt.gte)
            )
            .reduce((acc, r) => acc + r.amountMinorUnits, 0n);
          await new Promise((r) => setTimeout(r, 10));
          return { _sum: { amountMinorUnits: sum } };
        }),
        create: jest.fn(async ({ data }) => {
          const row = { id: `di-${intents.length + 1}`, status: 'PENDING', createdAt: now, ...data };
          intents.push(row);
          return row;
        })
      }
    };

    // Simulate two concurrent deposit-intent requests of 30_000n each (fresh PENDING is 60_000n, limit is 100_000n)
    // Stale 80_000n PENDING should be expired first; then 60_000n + 30_000n = 90_000n (First wins),
    // and 90_000n + 30_000n = 120_000n > 100_000n (Second must be rejected with DepositLimitExceededError).
    const runLockedDepositIntent = async (amount) => {
      const release = await acquireLock();
      try {
        await enforceDepositLimit(mockDb, 'u-1', amount, { now });
        return await mockDb.depositIntent.create({
          data: { userId: 'u-1', amountMinorUnits: amount }
        });
      } finally {
        release();
      }
    };

    const results = await Promise.allSettled([
      runLockedDepositIntent(30_000n),
      runLockedDepositIntent(30_000n)
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.name).toBe('DepositLimitExceededError');
    expect(intents.find((i) => i.id === 'di-stale').status).toBe('FAILED');
  });

  it('CMP-02: routes player limit clear through the 24h cooling-off window instead of lifting immediately', async () => {
    const now = new Date('2026-06-01T12:00:00Z');
    let storedProfile = {
      userId: 'u-1',
      depositLimitMinorUnits: 50_000n,
      pendingDepositLimitMinorUnits: null,
      pendingDepositLimitRaisedAt: null
    };
    const events = [];
    const mockDb = {
      platformSettings: {
        findUnique: jest.fn(async () => ({ limitRaiseCoolingHours: 24 }))
      },
      saferPlayProfile: {
        findUnique: jest.fn(async () => storedProfile),
        upsert: jest.fn(async ({ create, update }) => {
          storedProfile = storedProfile ? { ...storedProfile, ...update } : { ...create };
          return storedProfile;
        })
      },
      saferPlayEvent: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }) => {
          events.push(data);
          return data;
        })
      }
    };

    // Player attempts to clear their active 50_000n deposit limit
    const afterClearRequest = await setDepositLimit('u-1', null, { now, dbp: mockDb });
    // Effective limit MUST remain 50000 during the 24h cooling-off window!
    expect(afterClearRequest.effectiveDepositLimitMinorUnits).toBe('50000');

    // After 25 hours, the pending clear takes effect and effective limit becomes null
    const after25h = new Date(now.getTime() + 25 * 3600_000);
    expect(
      effectiveValue(
        storedProfile.depositLimitMinorUnits,
        storedProfile.pendingDepositLimitMinorUnits,
        storedProfile.pendingDepositLimitRaisedAt,
        after25h,
        24
      )
    ).toBeNull();
  });

  it('CMP-02: prevents a player from clearing or raising an admin-imposed limit', async () => {
    const now = new Date('2026-06-01T12:00:00Z');
    let storedProfile = null;
    const events = [];
    const mockDb = {
      platformSettings: {
        findUnique: jest.fn(async () => ({ limitRaiseCoolingHours: 24 }))
      },
      saferPlayProfile: {
        findUnique: jest.fn(async () => storedProfile),
        upsert: jest.fn(async ({ create, update }) => {
          storedProfile = storedProfile ? { ...storedProfile, ...update } : { ...create };
          return storedProfile;
        })
      },
      saferPlayEvent: {
        findFirst: jest.fn(async ({ where }) => {
          const matching = events.filter((e) => e.userId === where.userId && e.field === where.field);
          return matching[matching.length - 1] ?? null;
        }),
        create: jest.fn(async ({ data }) => {
          events.push(data);
          return data;
        })
      }
    };

    // Compliance admin imposes a 25_000n deposit limit
    await applyAdminSaferPlayRestriction('u-1', {
      type: 'DEPOSIT_LIMIT',
      depositLimitMinorUnits: '25000',
      reason: 'Affordability review cap',
      actorId: 'admin-compliance-1',
      now,
      dbp: mockDb
    });

    // Player tries to clear the admin-imposed limit -> rejected
    await expect(
      setDepositLimit('u-1', null, { now, dbp: mockDb })
    ).rejects.toMatchObject({
      name: 'AdminRestrictionLockedError'
    });

    // Player tries to raise the admin-imposed limit -> rejected
    await expect(
      setDepositLimit('u-1', '100000', { now, dbp: mockDb })
    ).rejects.toMatchObject({
      name: 'AdminRestrictionLockedError'
    });
  });
});

