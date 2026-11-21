import prisma from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { parseMinorUnits } from '../wallet/service.js';
import { DepositLimitExceededError } from '../../services/eligibilityService.js';

const MILLIS_PER_HOUR = 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class TimeoutShrinkError extends Error {
  constructor(message = 'A break can only be extended') {
    super(message);
    this.name = 'TimeoutShrinkError';
  }
}

export class SelfExclusionShrinkError extends Error {
  constructor(message = 'Self-exclusion can only be extended') {
    super(message);
    this.name = 'SelfExclusionShrinkError';
  }
}

export class AdminRestrictionLockedError extends Error {
  constructor(message = 'This limit was applied by compliance and cannot be raised or cleared by the player') {
    super(message);
    this.name = 'AdminRestrictionLockedError';
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Given a current (possibly null) base limit and a pending RAISE (or pending
 * CLEAR represented by sentinel pending <= 0n), resolve the effective limit the
 * player is actually under right now.
 */
export const effectiveValue = (
  base,
  pending,
  raisedAt,
  now,
  coolingHours
) => {
  if (pending != null && raisedAt != null) {
    const allowedAt = new Date(
      new Date(raisedAt).getTime() + coolingHours * MILLIS_PER_HOUR
    );
    if (now.getTime() >= allowedAt.getTime()) {
      return pending <= 0n ? null : pending;
    }
  }
  return base ?? null;
};

export const SAFER_PLAY_DEFAULT_COOLING_HOURS = 24;

const readCoolingHours = async (dbp = prisma) => {
  try {
    const settings = await dbp.platformSettings.findUnique({
      where: { id: 'singleton' }
    });
    return Number(settings?.limitRaiseCoolingHours ?? SAFER_PLAY_DEFAULT_COOLING_HOURS);
  } catch {
    return SAFER_PLAY_DEFAULT_COOLING_HOURS;
  }
};

const resolveEffectiveDepositLimit = (profile, now, coolingHours) =>
  effectiveValue(
    profile.depositLimitMinorUnits ?? null,
    profile.pendingDepositLimitMinorUnits ?? null,
    profile.pendingDepositLimitRaisedAt,
    now,
    coolingHours
  );

const resolveEffectiveStakeLimit = (profile, now, coolingHours) =>
  effectiveValue(
    profile.stakeLimitMinorUnits ?? null,
    profile.pendingStakeLimitMinorUnits ?? null,
    profile.pendingStakeLimitRaisedAt,
    now,
    coolingHours
  );

const profilePayload = (profile, now, coolingHours) => ({
  depositLimitMinorUnits: profile.depositLimitMinorUnits?.toString() ?? null,
  pendingDepositLimitMinorUnits:
    profile.pendingDepositLimitMinorUnits?.toString() ?? null,
  pendingDepositLimitRaisedAt: profile.pendingDepositLimitRaisedAt ?? null,
  effectiveDepositLimitMinorUnits:
    resolveEffectiveDepositLimit(profile, now, coolingHours)?.toString() ?? null,
  stakeLimitMinorUnits: profile.stakeLimitMinorUnits?.toString() ?? null,
  pendingStakeLimitMinorUnits:
    profile.pendingStakeLimitMinorUnits?.toString() ?? null,
  pendingStakeLimitRaisedAt: profile.pendingStakeLimitRaisedAt ?? null,
  effectiveStakeLimitMinorUnits:
    resolveEffectiveStakeLimit(profile, now, coolingHours)?.toString() ?? null,
  timeoutUntil: profile.timeoutUntil ?? null,
  selfExcludedUntil: profile.selfExcludedUntil ?? null
});

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export const getProfile = async (userId, { now = new Date(), dbp = prisma } = {}) => {
  const profile = await dbp.saferPlayProfile.findUnique({
    where: { userId }
  });
  if (!profile) return null;
  const coolingHours = await readCoolingHours(dbp);
  return profilePayload(profile, now, coolingHours);
};

// ---------------------------------------------------------------------------
// Limits — deposit / stake
// ---------------------------------------------------------------------------

const isAdminImposedLimitActive = async (dbp, userId, adminField) => {
  if (typeof dbp?.saferPlayEvent?.findFirst !== 'function') return false;
  try {
    const latestAdminEvent = await dbp.saferPlayEvent.findFirst({
      where: { userId, field: adminField },
      orderBy: { createdAt: 'desc' }
    });
    return Boolean(latestAdminEvent && latestAdminEvent.action === 'SET');
  } catch {
    return false;
  }
};

export const setDepositLimit = async (
  userId,
  rawAmount,
  { now = new Date(), dbp = prisma, isAdminActor = false } = {}
) => {
  const clear = rawAmount === null || rawAmount === undefined || rawAmount === '';
  const parsed = clear ? null : parseMinorUnits(rawAmount);
  if (!clear && parsed === null) {
    const err = new Error('Invalid amount');
    err.name = 'InvalidAmountError';
    throw err;
  }

  const coolingHours = await readCoolingHours(dbp);
  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  const currentBase = profile?.depositLimitMinorUnits ?? null;
  const currentPending = profile?.pendingDepositLimitMinorUnits ?? null;
  const currentEffective = profile
    ? resolveEffectiveDepositLimit(profile, now, coolingHours)
    : null;

  const isRaise = !clear && currentEffective !== null && parsed > currentEffective;

  // Players cannot clear or raise an admin-imposed deposit limit
  if (!isAdminActor && (clear || isRaise) && currentEffective !== null) {
    const adminLocked = await isAdminImposedLimitActive(dbp, userId, 'admin:deposit_limit');
    if (adminLocked) {
      throw new AdminRestrictionLockedError();
    }
  }

  // Clear the limit: if an effective limit is currently active and the actor is a
  // player, stage the clear (pending = 0n sentinel) through the cooling-off window.
  if (clear) {
    if (!isAdminActor && currentEffective !== null) {
      const updated = await dbp.saferPlayProfile.upsert({
        where: { userId },
        create: {
          userId,
          depositLimitMinorUnits: currentEffective,
          pendingDepositLimitMinorUnits: 0n,
          pendingDepositLimitRaisedAt: now
        },
        update: {
          depositLimitMinorUnits: currentEffective,
          pendingDepositLimitMinorUnits: 0n,
          pendingDepositLimitRaisedAt: now
        }
      });

      await dbp.saferPlayEvent.create({
        data: {
          userId,
          action: 'UPDATED',
          field: 'pendingDepositLimitMinorUnits',
          oldValue: currentEffective.toString(),
          newValue: null
        }
      });

      return profilePayload(updated, now, coolingHours);
    }

    const updated = await dbp.saferPlayProfile.upsert({
      where: { userId },
      create: {
        userId,
        depositLimitMinorUnits: null,
        pendingDepositLimitMinorUnits: null,
        pendingDepositLimitRaisedAt: null
      },
      update: {
        depositLimitMinorUnits: null,
        pendingDepositLimitMinorUnits: null,
        pendingDepositLimitRaisedAt: null
      }
    });

    if (currentBase !== null || currentPending !== null) {
      await dbp.saferPlayEvent.create({
        data: {
          userId,
          action: 'LIFTED',
          field: isAdminActor ? 'admin:deposit_limit' : 'depositLimitMinorUnits',
          oldValue: currentBase?.toString() ?? null,
          newValue: null
        }
      });
    }

    return profilePayload(updated, now, coolingHours);
  }

  // Lowering (or first-time set, or admin override) — applies immediately.
  if (!isRaise || isAdminActor) {
    const updated = await dbp.saferPlayProfile.upsert({
      where: { userId },
      create: {
        userId,
        depositLimitMinorUnits: parsed,
        pendingDepositLimitMinorUnits: null,
        pendingDepositLimitRaisedAt: null
      },
      update: {
        depositLimitMinorUnits: parsed,
        pendingDepositLimitMinorUnits: null,
        pendingDepositLimitRaisedAt: null
      }
    });

    const action = currentBase === null ? 'SET' : 'UPDATED';
    await dbp.saferPlayEvent.create({
      data: {
        userId,
        action,
        field: 'depositLimitMinorUnits',
        oldValue: currentBase?.toString() ?? null,
        newValue: parsed.toString()
      }
    });

    return profilePayload(updated, now, coolingHours);
  }

  // Raise — staged pending; only effective after cooling window.
  const updated = await dbp.saferPlayProfile.upsert({
    where: { userId },
    create: {
      userId,
      depositLimitMinorUnits: currentEffective,
      pendingDepositLimitMinorUnits: parsed,
      pendingDepositLimitRaisedAt: now
    },
    update: {
      pendingDepositLimitMinorUnits: parsed,
      pendingDepositLimitRaisedAt: now
    }
  });

  await dbp.saferPlayEvent.create({
    data: {
      userId,
      action: 'UPDATED',
      field: 'pendingDepositLimitMinorUnits',
      oldValue: currentBase?.toString() ?? null,
      newValue: parsed.toString()
    }
  });

  return profilePayload(updated, now, coolingHours);
};

export const setStakeLimit = async (
  userId,
  rawAmount,
  { now = new Date(), dbp = prisma, isAdminActor = false } = {}
) => {
  const clear = rawAmount === null || rawAmount === undefined || rawAmount === '';
  const parsed = clear ? null : parseMinorUnits(rawAmount);
  if (!clear && parsed === null) {
    const err = new Error('Invalid amount');
    err.name = 'InvalidAmountError';
    throw err;
  }

  const coolingHours = await readCoolingHours(dbp);
  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  const currentBase = profile?.stakeLimitMinorUnits ?? null;
  const currentPending = profile?.pendingStakeLimitMinorUnits ?? null;
  const currentEffective = profile
    ? resolveEffectiveStakeLimit(profile, now, coolingHours)
    : null;

  const isRaise = !clear && currentEffective !== null && parsed > currentEffective;

  if (!isAdminActor && (clear || isRaise) && currentEffective !== null) {
    const adminLocked = await isAdminImposedLimitActive(dbp, userId, 'admin:stake_limit');
    if (adminLocked) {
      throw new AdminRestrictionLockedError();
    }
  }

  if (clear) {
    if (!isAdminActor && currentEffective !== null) {
      const updated = await dbp.saferPlayProfile.upsert({
        where: { userId },
        create: {
          userId,
          stakeLimitMinorUnits: currentEffective,
          pendingStakeLimitMinorUnits: 0n,
          pendingStakeLimitRaisedAt: now
        },
        update: {
          stakeLimitMinorUnits: currentEffective,
          pendingStakeLimitMinorUnits: 0n,
          pendingStakeLimitRaisedAt: now
        }
      });

      await dbp.saferPlayEvent.create({
        data: {
          userId,
          action: 'UPDATED',
          field: 'pendingStakeLimitMinorUnits',
          oldValue: currentEffective.toString(),
          newValue: null
        }
      });

      return profilePayload(updated, now, coolingHours);
    }

    const updated = await dbp.saferPlayProfile.upsert({
      where: { userId },
      create: {
        userId,
        stakeLimitMinorUnits: null,
        pendingStakeLimitMinorUnits: null,
        pendingStakeLimitRaisedAt: null
      },
      update: {
        stakeLimitMinorUnits: null,
        pendingStakeLimitMinorUnits: null,
        pendingStakeLimitRaisedAt: null
      }
    });

    if (currentBase !== null || currentPending !== null) {
      await dbp.saferPlayEvent.create({
        data: {
          userId,
          action: 'LIFTED',
          field: isAdminActor ? 'admin:stake_limit' : 'stakeLimitMinorUnits',
          oldValue: currentBase?.toString() ?? null,
          newValue: null
        }
      });
    }

    return profilePayload(updated, now, coolingHours);
  }

  if (!isRaise || isAdminActor) {
    const updated = await dbp.saferPlayProfile.upsert({
      where: { userId },
      create: {
        userId,
        stakeLimitMinorUnits: parsed,
        pendingStakeLimitMinorUnits: null,
        pendingStakeLimitRaisedAt: null
      },
      update: {
        stakeLimitMinorUnits: parsed,
        pendingStakeLimitMinorUnits: null,
        pendingStakeLimitRaisedAt: null
      }
    });

    const action = currentBase === null ? 'SET' : 'UPDATED';
    await dbp.saferPlayEvent.create({
      data: {
        userId,
        action,
        field: 'stakeLimitMinorUnits',
        oldValue: currentBase?.toString() ?? null,
        newValue: parsed.toString()
      }
    });

    return profilePayload(updated, now, coolingHours);
  }

  const updated = await dbp.saferPlayProfile.upsert({
    where: { userId },
    create: {
      userId,
      stakeLimitMinorUnits: currentEffective,
      pendingStakeLimitMinorUnits: parsed,
      pendingStakeLimitRaisedAt: now
    },
    update: {
      pendingStakeLimitMinorUnits: parsed,
      pendingStakeLimitRaisedAt: now
    }
  });

  await dbp.saferPlayEvent.create({
    data: {
      userId,
      action: 'UPDATED',
      field: 'pendingStakeLimitMinorUnits',
      oldValue: currentBase?.toString() ?? null,
      newValue: parsed.toString()
    }
  });

  return profilePayload(updated, now, coolingHours);
};

// ---------------------------------------------------------------------------
// Timeout / self-exclusion (extend-only)
// ---------------------------------------------------------------------------

export const startTimeout = async (
  userId,
  rawMinutes,
  { now = new Date(), dbp = prisma } = {}
) => {
  const minutes = Number(rawMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isInteger(minutes)) {
    const err = new Error('Invalid timeout duration');
    err.name = 'InvalidTimeoutError';
    throw err;
  }
  const until = new Date(now.getTime() + minutes * 60_000);
  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  const existing = profile?.timeoutUntil ? new Date(profile.timeoutUntil) : null;
  if (existing && existing.getTime() >= until.getTime()) {
    throw new TimeoutShrinkError('An active break can only be extended');
  }
  const updated = await dbp.saferPlayProfile.upsert({
    where: { userId },
    create: { userId, timeoutUntil: until },
    update: { timeoutUntil: until }
  });

  await dbp.saferPlayEvent.create({
    data: {
      userId,
      action: 'UPDATED',
      field: 'timeoutUntil',
      oldValue: existing?.toISOString() ?? null,
      newValue: until.toISOString()
    }
  });

  const coolingHours = await readCoolingHours(dbp);
  return profilePayload(updated, now, coolingHours);
};

export const extendSelfExclusion = async (
  userId,
  rawUntil,
  { now = new Date(), dbp = prisma } = {}
) => {
  let until;
  if (rawUntil && typeof rawUntil === 'string' && rawUntil.includes('d')) {
    const days = Number(rawUntil.replace(/d$/i, ''));
    if (!Number.isFinite(days) || days <= 0) {
      const err = new Error('Invalid self-exclusion duration');
      err.name = 'InvalidSelfExclusionError';
      throw err;
    }
    until = new Date(now.getTime() + days * 86_400_000);
  } else if (rawUntil instanceof Date) {
    until = rawUntil;
  } else if (typeof rawUntil === 'string') {
    until = new Date(rawUntil);
  } else if (typeof rawUntil === 'number') {
    until = new Date(rawUntil);
  } else {
    const err = new Error('self-exclusion until is required');
    err.name = 'InvalidSelfExclusionError';
    throw err;
  }

  if (!until || !(until instanceof Date) || Number.isNaN(until.getTime()) || until.getTime() <= now.getTime()) {
    const err = new Error('Self-exclusion end must be in the future');
    err.name = 'InvalidSelfExclusionError';
    throw err;
  }

  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  const existing = profile?.selfExcludedUntil
    ? new Date(profile.selfExcludedUntil)
    : null;
  if (existing && existing.getTime() >= until.getTime()) {
    throw new SelfExclusionShrinkError(
      'An active self-exclusion can only be extended'
    );
  }

  const updated = await dbp.saferPlayProfile.upsert({
    where: { userId },
    create: { userId, selfExcludedUntil: until },
    update: { selfExcludedUntil: until }
  });

  await dbp.saferPlayEvent.create({
    data: {
      userId,
      action: existing ? 'UPDATED' : 'SET',
      field: 'selfExcludedUntil',
      oldValue: existing?.toISOString() ?? null,
      newValue: until.toISOString()
    }
  });

  const coolingHours = await readCoolingHours(dbp);
  return profilePayload(updated, now, coolingHours);
};

// ---------------------------------------------------------------------------
// Admin lifts (the player-visible side is extend-only; ending is admin-only)
// ---------------------------------------------------------------------------

export const clearTimeoutByAdmin = async (userId, { actorId = null, now = new Date(), dbp = prisma } = {}) => {
  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  const existing = profile?.timeoutUntil ? new Date(profile.timeoutUntil) : null;
  if (!existing) return null;

  const updated = await dbp.saferPlayProfile.update({
    where: { userId },
    data: { timeoutUntil: null }
  });
  await dbp.saferPlayEvent.create({
    data: {
      userId,
      action: 'LIFTED',
      field: 'timeoutUntil',
      oldValue: existing.toISOString(),
      newValue: null
    }
  });
  const coolingHours = await readCoolingHours(dbp);
  return profilePayload(updated, now, coolingHours);
};

export const endSelfExclusionByAdmin = async (userId, { actorId = null, now = new Date(), dbp = prisma } = {}) => {
  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  const existing = profile?.selfExcludedUntil ? new Date(profile.selfExcludedUntil) : null;
  if (!existing) return null;

  const updated = await dbp.saferPlayProfile.update({
    where: { userId },
    data: { selfExcludedUntil: null }
  });
  await dbp.saferPlayEvent.create({
    data: {
      userId,
      action: 'LIFTED',
      field: 'selfExcludedUntil',
      oldValue: existing.toISOString(),
      newValue: null
    }
  });
  const coolingHours = await readCoolingHours(dbp);
  return profilePayload(updated, now, coolingHours);
};

/**
 * Admin-applied safer-play restriction (timeout, self-exclusion, deposit limit, or stake limit).
 * Enforces extend-only rules on active timeouts and self-exclusions and records
 * the compliance operator's reason and timestamps.
 */
export const applyAdminSaferPlayRestriction = async (
  userId,
  {
    type: explicitType,
    timeoutMinutes,
    timeoutUntil,
    selfExclusionDays,
    selfExcludedUntil,
    depositLimitMinorUnits,
    stakeLimitMinorUnits,
    reason = null,
    actorId = null,
    now = new Date(),
    dbp = prisma
  } = {}
) => {
  let type = explicitType;
  if (!type) {
    if (timeoutMinutes || timeoutUntil) type = 'TIMEOUT';
    else if (selfExcludedUntil || selfExclusionDays) type = 'SELF_EXCLUSION';
    else if (depositLimitMinorUnits) type = 'DEPOSIT_LIMIT';
    else if (stakeLimitMinorUnits) type = 'STAKE_LIMIT';
  }

  let updatedProfile;
  if (type === 'TIMEOUT') {
    const mins = timeoutMinutes ?? (timeoutUntil ? Math.max(1, Math.round((new Date(timeoutUntil) - now) / 60000)) : null);
    updatedProfile = await startTimeout(userId, mins, { now, dbp });
  } else if (type === 'SELF_EXCLUSION') {
    const rawUntil = selfExcludedUntil ?? (selfExclusionDays ? `${selfExclusionDays}d` : null);
    updatedProfile = await extendSelfExclusion(userId, rawUntil, { now, dbp });
  } else if (type === 'DEPOSIT_LIMIT') {
    updatedProfile = await setDepositLimit(userId, depositLimitMinorUnits, {
      now,
      dbp,
      isAdminActor: true
    });
  } else if (type === 'STAKE_LIMIT') {
    updatedProfile = await setStakeLimit(userId, stakeLimitMinorUnits, {
      now,
      dbp,
      isAdminActor: true
    });
  } else {
    const err = new Error('Invalid restriction type');
    err.name = 'InvalidRestrictionTypeError';
    throw err;
  }

  const isLiftedLimit =
    (type === 'DEPOSIT_LIMIT' && (depositLimitMinorUnits === null || depositLimitMinorUnits === undefined || depositLimitMinorUnits === '')) ||
    (type === 'STAKE_LIMIT' && (stakeLimitMinorUnits === null || stakeLimitMinorUnits === undefined || stakeLimitMinorUnits === ''));

  if (!isLiftedLimit && typeof dbp.saferPlayEvent?.create === 'function') {
    await dbp.saferPlayEvent.create({
      data: {
        userId,
        action: 'SET',
        field: `admin:${type.toLowerCase()}`,
        oldValue: { actorId },
        newValue: {
          type,
          reason: reason || 'Admin compliance restriction',
          appliedAt: now.toISOString(),
          timeoutUntil: updatedProfile.timeoutUntil,
          selfExcludedUntil: updatedProfile.selfExcludedUntil,
          depositLimitMinorUnits: updatedProfile.depositLimitMinorUnits,
          stakeLimitMinorUnits: updatedProfile.stakeLimitMinorUnits
        }
      }
    });
  }

  return updatedProfile;
};

/**
 * Lists safer-play profiles and recent restriction events for compliance review.
 */
export const listSaferPlayRestrictions = async ({
  page = 1,
  limit = 20,
  filter = 'all',
  search = null,
  now = new Date(),
  dbp = prisma
} = {}) => {
  const where = {};
  if (filter === 'timeout') {
    where.timeoutUntil = { gt: now };
  } else if (filter === 'self_excluded') {
    where.selfExcludedUntil = { gt: now };
  } else if (filter === 'limits') {
    where.OR = [
      { depositLimitMinorUnits: { not: null } },
      { stakeLimitMinorUnits: { not: null } }
    ];
  }

  if (search && typeof search === 'string' && search.trim() !== '') {
    const term = search.trim();
    where.user = {
      OR: [
        { id: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
        { username: { contains: term, mode: 'insensitive' } },
        { fullName: { contains: term, mode: 'insensitive' } }
      ]
    };
  }

  const skip = (page - 1) * limit;
  const coolingHours = await readCoolingHours(dbp);

  const [rows, total, recentEvents] = await Promise.all([
    dbp.saferPlayProfile.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      skip,
      take: limit,
      include: {
        user: {
          select: {
            id: true,
            email: true,
            username: true,
            fullName: true,
            kycStatus: true,
            isBanned: true
          }
        }
      }
    }),
    dbp.saferPlayProfile.count({ where }),
    dbp.saferPlayEvent.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: {
        user: {
          select: { id: true, email: true, username: true }
        }
      }
    })
  ]);

  const profiles = rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    user: r.user,
    ...profilePayload(r, now, coolingHours),
    updatedAt: r.updatedAt,
    createdAt: r.createdAt
  }));

  return {
    profiles,
    recentEvents,
    total,
    page,
    totalPages: Math.ceil(total / limit)
  };
};

// ---------------------------------------------------------------------------
// Deposit limit enforcement
// ---------------------------------------------------------------------------

export const enforceDepositLimit = async (
  dbp,
  userId,
  amountMinorUnits,
  { now = new Date() } = {}
) => {
  const profile = await dbp.saferPlayProfile.findUnique({ where: { userId } });
  if (!profile) return;
  const coolingHours = await readCoolingHours(dbp);
  const limit = resolveEffectiveDepositLimit(profile, now, coolingHours);
  if (limit === null) return;

  // Expire abandoned PENDING deposit intents older than PENDING_DEPOSIT_EXPIRY_MINUTES (default 30m)
  // before aggregating, so active PENDING intents count toward the 24h limit without locking out
  // players whose earlier checkout tab was abandoned hours ago.
  const expiryMinutesRaw = Number(process.env.PENDING_DEPOSIT_EXPIRY_MINUTES ?? 30);
  const expiryMinutes =
    Number.isFinite(expiryMinutesRaw) && expiryMinutesRaw > 0 ? expiryMinutesRaw : 30;
  const staleCutoff = new Date(now.getTime() - expiryMinutes * 60_000);
  if (typeof dbp.depositIntent?.updateMany === 'function') {
    await dbp.depositIntent.updateMany({
      where: {
        userId,
        status: 'PENDING',
        createdAt: { lt: staleCutoff }
      },
      data: { status: 'FAILED' }
    });
  }

  const since = new Date(now.getTime() - 24 * 3600e3);
  const agg = await dbp.depositIntent.aggregate({
    where: {
      userId,
      status: { in: ['COMPLETED', 'PENDING'] },
      createdAt: { gte: since }
    },
    _sum: { amountMinorUnits: true }
  });
  const spent = agg._sum.amountMinorUnits ?? 0n;
  if (spent + BigInt(amountMinorUnits) > limit) {
    throw new DepositLimitExceededError();
  }
};