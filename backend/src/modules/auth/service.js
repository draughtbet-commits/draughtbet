import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import _prisma from '../../utils/db.js';
import _redis, { isRedisReady } from '../../utils/redis.js';
import { GeoService } from '../../services/geoService.js';
import { getLedgerAvailable, ensureUserAccounts } from '../../services/ledgerService.js';

let prisma = _prisma;
let redis = _redis;
import logger from '../../utils/logger.js';
import { getJwtSecret } from '../../utils/jwtEnv.js';
import { AdminMfaService } from '../mfa/service.js';

// Precomputed valid bcrypt cost-12 hash used for constant-time dummy
// verification when a login identifier does not match any account.
const DUMMY_PASSWORD_HASH =
  '$2b$12$C6UzMDM.H6dfI/f/IKxGhu6pZ8P9R9wR1J6h.T4s9W7eG6W8Q5iHe';

// Prisma initialized in utils/db.js

const jwtSecret = getJwtSecret();

const ACCESS_TOKEN_EXPIRY = '15m';
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SECONDS * 1000;
const SESSION_FAMILY_CACHE_TTL_SECONDS = 30;
const SESSION_FAMILY_CACHE_TTL_MS = SESSION_FAMILY_CACHE_TTL_SECONDS * 1000;
const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const GEO_BINDING_TTL_SECONDS = 10 * 60; // geo evidence lasts 10 minutes
const MAX_DEV_GEO_BINDINGS = 5000;
const devGeoBindings = new Map(); // Strictly development/test fallback when Redis is unreachable

// Short-TTL in-process cache of session family validity (`${userId}:${family}` -> { active, expiresAt })
const sessionFamilyCache = new Map();
// Active session families per userId so revokeAllRefreshTokens can invalidate them immediately
const userFamiliesMap = new Map();
// Maps `${userId}:${refreshTokenId}` -> sessionFamily
const tokenFamilyMap = new Map();

// Per-identifier failed login attempt tracker for brute-force / credential-stuffing protection (AUTH-02)
const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const loginFailuresMap = new Map();

const getMaxFailedLoginAttempts = () => {
  const raw = Number(process.env.LOGIN_MAX_FAILED_ATTEMPTS ?? 5);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 5;
};

const isLoginIdentifierLocked = (normId, now = Date.now()) => {
  if (!normId) return false;
  const entry = loginFailuresMap.get(normId);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    loginFailuresMap.delete(normId);
    return false;
  }
  return entry.count >= getMaxFailedLoginAttempts();
};

const recordLoginFailure = (normId, now = Date.now()) => {
  if (!normId) return 0;
  const existing = loginFailuresMap.get(normId);
  if (!existing || existing.expiresAt <= now) {
    const next = { count: 1, expiresAt: now + LOGIN_LOCKOUT_WINDOW_MS };
    loginFailuresMap.set(normId, next);
    return 1;
  }
  existing.count += 1;
  return existing.count;
};

const clearLoginFailures = (normId) => {
  if (!normId) return;
  loginFailuresMap.delete(normId);
};

const markSessionFamilyActive = (userId, sessionFamily, refreshTokenId = null) => {
  if (!userId || !sessionFamily) return;
  sessionFamilyCache.set(`${userId}:${sessionFamily}`, {
    active: true,
    expiresAt: Date.now() + SESSION_FAMILY_CACHE_TTL_MS
  });
  let set = userFamiliesMap.get(userId);
  if (!set) {
    set = new Set();
    userFamiliesMap.set(userId, set);
  }
  set.add(sessionFamily);
  if (refreshTokenId) {
    tokenFamilyMap.set(`${userId}:${refreshTokenId}`, sessionFamily);
  }
};

const markSessionFamilyRevoked = (userId, sessionFamily) => {
  if (!userId || !sessionFamily) return;
  sessionFamilyCache.set(`${userId}:${sessionFamily}`, {
    active: false,
    expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS
  });
  userFamiliesMap.get(userId)?.delete(sessionFamily);
};

const isDevOrTestEnv = () =>
  process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';

const pruneDevGeoBindings = (now = Date.now()) => {
  for (const [key, entry] of devGeoBindings) {
    if (entry.expiresAt < now) devGeoBindings.delete(key);
  }
  while (devGeoBindings.size >= MAX_DEV_GEO_BINDINGS) {
    const oldestKey = devGeoBindings.keys().next().value;
    if (!oldestKey) break;
    devGeoBindings.delete(oldestKey);
  }
};

// UserSession stores only the SHA-256 of the opaque refresh token, never the
// token itself, so a DB leak cannot replay a captured row.
const hashRefreshToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

function computeAge(dateOfBirth) {
  const dob = new Date(dateOfBirth);
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const m = now.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
  return age;
}

// Atomic refresh-token rotation: curl GET and DEL in one step so exactly one
// concurrent caller wins per token.
const ROTATE_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`;

function normalizePhone(phone) {
  if (!phone) return phone;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return phone; // not a plausible phone, keep as-is
  return `+${digits}`;
}

export class AuthService {
  static __setPrisma(mockPrisma) {
    prisma = mockPrisma;
    loginFailuresMap.clear();
  }

  static __setRedis(mockRedis) {
    redis = mockRedis;
    loginFailuresMap.clear();
  }

  static __resetLoginLockouts() {
    loginFailuresMap.clear();
  }

  static async register({ email, phone, username, fullName, address, password, dateOfBirth, fingerprintHash, countryCode, geoBinding }) {
    // Geo evidence gate: a registration must carry the country the server
    // resolved (POST /auth/geo-locate) plus the opaque binding that proves it.
    if (!countryCode) {
      throw new Error('Geo evidence required');
    }
    const boundCountry = await this.consumeGeoBinding(geoBinding);
    if (!boundCountry) {
      throw new Error('Geo evidence expired or invalid');
    }
    if (boundCountry.toUpperCase() !== countryCode.toUpperCase()) {
      throw new Error('Country not allowed');
    }
    if (!GeoService.isCountryAllowed(countryCode)) {
      throw new Error('Country not allowed');
    }
    const dob = new Date(dateOfBirth);
    const ageVerified = computeAge(dob) >= 18;

    try {
      const passwordHash = await bcrypt.hash(password, 12);
      const normalizedEmail = email ? email.trim().toLowerCase() : undefined;
      const normalizedPhone = normalizePhone(phone);
      const fallbackEmail =
        normalizedEmail ||
        (normalizedPhone ? `${normalizedPhone.replace(/\D/g, '')}@phone.draughtbet.local` : undefined);

const user = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          email: fallbackEmail,
          phone: normalizedPhone,
          username: username ? username.trim() : undefined,
          fullName: fullName ? fullName.trim() : undefined,
          address: address ? address.trim() : undefined,
          passwordHash,
          dateOfBirth: dob,
          isBanned: false, // Explicit requirement
          ageVerified,
          countryCode: countryCode.toUpperCase(),
          eligibility: {
            create: {
              countryCode: countryCode.toUpperCase(),
              countryAllowed: true,
              dateOfBirth: dob,
              ageVerified
            }
          },
          wallet: {
            create: {
              currency: 'NGN' // Phase 1 default
            }
          },
          devices: fingerprintHash
            ? {
                create: {
                  fingerprintHash
                }
              }
            : undefined
        },
        include: {
          wallet: true
        }
      });
      // V2 read flip: a new wallet starts with zero value in the ledger (the
      // PLAYER_AVAILABLE / PLAYER_LOCKED / PLAYER_WITHDRAWAL_PENDING accounts),
      // not as an opening-balance mirror. No ADJUSTMENT posting needed for 0.
      await ensureUserAccounts(tx, newUser.id, 'NGN');
      return newUser;
    });

      return user;
    } catch (err) {
      if (err && err.code === 'P2002') {
        // A unique constraint (email/phone/username) was violated.
        throw new Error('Account already exists');
      }
      // CRITICAL: Log securely without exposing passwords or raw bodies
      logger.error({
        err: err.message,
        email,
        fingerprintHash,
        event: 'register_failed'
      }, 'Atomic registration transaction failed');
      throw new Error('Registration failed');
    }
  }

  static async login(identifier, password, fingerprintHash, fcmToken = null, { ip = null, userAgent = null, deviceInfo = null } = {}) {
    const trimmed = typeof identifier === 'string' ? identifier.trim() : '';
    const normIdentifier = trimmed.includes('@')
      ? trimmed.toLowerCase()
      : normalizePhone(trimmed);
    const where = trimmed.includes('@')
      ? { email: normIdentifier }
      : { phone: normIdentifier };

    if (isLoginIdentifierLocked(normIdentifier)) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
      const lockErr = new Error('Too many failed login attempts. Try again later.');
      lockErr.name = 'LoginLockedError';
      lockErr.statusCode = 429;
      throw lockErr;
    }

    const user = await prisma.user.findUnique({ where });
    if (!user) {
      // Constant-cost comparison prevents timing-based account enumeration.
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
      recordLoginFailure(normIdentifier);
      throw new Error('Invalid credentials');
    }

    // Verify password BEFORE inspecting suspension status so unauthenticated
    // callers cannot enumerate banned accounts without knowing credentials.
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      const failCount = recordLoginFailure(normIdentifier);
      if (failCount >= getMaxFailedLoginAttempts()) {
        await this.recordSecurityEvent(
          user.id,
          'LOGIN_LOCKOUT_TRIGGERED',
          { identifier: normIdentifier, failedAttempts: failCount },
          ip,
          userAgent
        );
      }
      throw new Error('Invalid credentials');
    }

    clearLoginFailures(normIdentifier);

    if (user.isBanned) {
      throw new Error('Account suspended');
    }

    if (fingerprintHash) {
      const existingDevice = await prisma.deviceFingerprint.findFirst({
        where: { userId: user.id, fingerprintHash }
      });
      if (existingDevice) {
        await prisma.deviceFingerprint.update({
          where: { id: existingDevice.id },
          data: { lastSeen: new Date() }
        });
      } else {
        await prisma.deviceFingerprint.create({
          data: { userId: user.id, fingerprintHash }
        });
      }
    }
    if (fcmToken) {
      await prisma.user.update({
        where: { id: user.id },
        data: { fcmToken }
      });
    }

    return this.issueTokens(user.id, { ip, userAgent, deviceInfo });
  }

  static async checkAvailability(type, value) {
    let where;
    if (type === 'email') {
      where = { email: value.trim().toLowerCase() };
    } else if (type === 'phone') {
      where = { phone: normalizePhone(value) };
    } else if (type === 'username') {
      where = { username: value.trim() };
    } else {
      throw new Error('Invalid field type');
    }
    const existing = await prisma.user.findUnique({
      where,
      select: { id: true }
    });
    return { available: existing === null };
  }

  /**
   * Issues the opaque token that binds a geo-locate result to a later
   * registration. The server stores the resolved country under the token so
   * registration can prove the country came from the server, not the client.
   * Returns null when no token could be minted (Redis unavailable).
   */
  static async createGeoBinding(countryCode) {
    const binding = uuidv4();
    if (isRedisReady(redis)) {
      await redis.set(`geo:binding:${binding}`, countryCode, 'EX', GEO_BINDING_TTL_SECONDS);
      return binding;
    }
    if (isDevOrTestEnv() && redis) {
      const now = Date.now();
      pruneDevGeoBindings(now);
      devGeoBindings.set(binding, {
        countryCode,
        expiresAt: now + GEO_BINDING_TTL_SECONDS * 1000
      });
      return binding;
    }
    return null;
  }

  /**
   * Returns the country bound to a geo token and consumes it (one-time use).
   * Null when the token is unknown, already used, or Redis is unavailable.
   */
  static async consumeGeoBinding(binding) {
    if (!binding) return null;
    if (isRedisReady(redis)) {
      const key = `geo:binding:${binding}`;
      const code = await redis.get(key);
      if (code) {
        await redis.del(key);
      }
      return code;
    }
    if (isDevOrTestEnv()) {
      const entry = devGeoBindings.get(binding);
      devGeoBindings.delete(binding);
      if (!entry || entry.expiresAt < Date.now()) return null;
      return entry.countryCode;
    }
    return null;
  }

  static async issueTokens(
    userId,
    {
      family = null,
      ip = null,
      userAgent = null,
      deviceInfo = null,
      mfaVerified = false,
      mfaVerifiedAt = null
    } = {}
  ) {
    const sessionFamily = family ?? uuidv4();
    const verifiedAt = mfaVerified ? (mfaVerifiedAt ?? Date.now()) : null;
    const jwtPayload = {
      userId,
      sessionFamily,
      mfaVerified: Boolean(mfaVerified),
      ...(verifiedAt ? { mfaVerifiedAt: verifiedAt } : {})
    };
    const accessToken = jwt.sign(jwtPayload, jwtSecret, {
      algorithm: 'HS256',
      expiresIn: ACCESS_TOKEN_EXPIRY
    });
    const refreshTokenId = uuidv4();
    markSessionFamilyActive(userId, sessionFamily, refreshTokenId);

    // Key: refresh:{userId}:{tokenId} -> value doesn't matter much, TTL is the focus
    const redisKey = `refresh:${userId}:${refreshTokenId}`;

    if (isRedisReady(redis)) {
      await redis.set(redisKey, 'valid', 'EX', REFRESH_TOKEN_TTL_SECONDS);
    } else if (redis && !isDevOrTestEnv()) {
      throw new Error('Authentication session store unavailable');
    }

    // Persist MFA verification state inside session metadata so refresh rotation
    // can never elevate an unverified pre-MFA session.
    const cleanDeviceInfo =
      deviceInfo && typeof deviceInfo === 'object' ? { ...deviceInfo } : undefined;
    const storedDeviceInfo = mfaVerified
      ? { ...(cleanDeviceInfo || {}), _security: { mfaVerified: true, mfaVerifiedAt: verifiedAt } }
      : cleanDeviceInfo;

    // Durable session row (reuse-detection spine): only the token hash is
    // stored. Each rotation moves the family forward and revokes the old row.
    if (prisma) {
      await prisma.userSession.create({
        data: {
          userId,
          refreshTokenHash: hashRefreshToken(refreshTokenId),
          family: sessionFamily,
          lastRotatedAt: new Date(),
          deviceInfo: storedDeviceInfo,
          ipAddress: ip ?? undefined,
          userAgent: userAgent ?? undefined,
          status: 'ACTIVE',
          expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000)
        }
      });
    }

    return {
      accessToken,
      refreshToken: refreshTokenId
    };
  }

  /**
   * Elevates an authenticated admin session to MFA-verified after a valid TOTP
   * or single-use recovery code check. Revokes any prior unverified ACTIVE
   * sessions in the same family and issues a fresh rotated MFA-verified pair.
   */
  static async upgradeSessionMfa(
    userId,
    { sessionFamily = null, ip = null, userAgent = null, deviceInfo = null } = {}
  ) {
    const family = sessionFamily ?? uuidv4();
    if (prisma && sessionFamily) {
      await prisma.userSession.updateMany({
        where: { userId, family: sessionFamily, status: 'ACTIVE' },
        data: { status: 'REVOKED' }
      }).catch(() => {});
    }
    const mfaVerifiedAt = Date.now();
    const tokens = await this.issueTokens(userId, {
      family,
      ip,
      userAgent,
      deviceInfo,
      mfaVerified: true,
      mfaVerifiedAt
    });
    return { ...tokens, sessionFamily: family, mfaVerified: true, mfaVerifiedAt };
  }

  static async recordSecurityEvent(userId, type, metadata = {}, ip = null, userAgent = null) {
    if (!prisma) return null;
    return prisma.securityEvent.create({
      data: { userId, type, metadata, ipAddress: ip, userAgent }
    }).catch((err) => {
      logger.warn({ err, userId, type }, 'Failed to write security event');
      return null;
    });
  }

  /**
   * Rotates a refresh token. Reuse detection is database-backed: a presented
   * token whose UserSession row is no longer ACTIVE was already rotated (or
   * revoked/expired), which means a leaked token is being replayed — every
   * outstanding session for the account is then revoked and the event is
   * recorded. Redis remains the atomicity gate for the rotation itself.
   */
  static async refresh(userId, oldRefreshTokenId, { ip = null, userAgent = null, deviceInfo = null } = {}) {
    const hash = hashRefreshToken(oldRefreshTokenId);
    const session = prisma
      ? await prisma.userSession.findUnique({ where: { refreshTokenHash: hash } })
      : null;

    // Reuse: the token maps to a row that was already superseded/revoked.
    if (session && session.userId !== userId) {
      throw new Error('Invalid or expired refresh token');
    }
    if (session && session.status !== 'ACTIVE') {
      const revoked = await this.revokeAllRefreshTokens(userId);
      await this.recordSecurityEvent(
        userId,
        'REFRESH_REUSE_DETECTED',
        { family: session.family, sessionId: session.id, revokedSessions: revoked },
        ip,
        userAgent
      );
      logger.warn({ userId, family: session.family }, 'Refresh token reuse detected; all sessions revoked');
      throw new Error('Invalid or expired refresh token');
    }

    const redisKey = `refresh:${userId}:${oldRefreshTokenId}`;
    let usedDbAtomicFallback = false;
    if (isRedisReady(redis)) {
      const consumed = await redis.eval(ROTATE_SCRIPT, 1, redisKey);
      if (!consumed) {
        // Simply expired (Redis TTL) or minted while Redis was down while the row is still ACTIVE.
        if (session && session.status === 'ACTIVE' && prisma) {
          await prisma.userSession
            .update({ where: { refreshTokenHash: hash }, data: { status: 'EXPIRED' } })
            .catch(() => {});
        }
        throw new Error('Invalid or expired refresh token');
      }
    } else if (redis) {
      if (!isDevOrTestEnv()) {
        throw new Error('Authentication session store unavailable');
      }
      if (!session || session.status !== 'ACTIVE') {
        throw new Error('Invalid or expired refresh token');
      }
      if (session.expiresAt <= new Date()) {
        await prisma.userSession
          .updateMany({ where: { refreshTokenHash: hash, status: 'ACTIVE' }, data: { status: 'EXPIRED' } })
          .catch(() => {});
        throw new Error('Invalid or expired refresh token');
      }
      usedDbAtomicFallback = true;
    }

    // A banned or deleted account must never mint a fresh access token from a
    // refresh token, even though the refresh endpoint is not authenticated.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isBanned: true }
    });
    if (!user) {
      throw new Error('Invalid or expired refresh token');
    }
    if (user.isBanned) {
      throw new Error('Account suspended');
    }

    // Legit rotation: supersede the old row; the next token keeps the family.
    if (session && prisma) {
      if (usedDbAtomicFallback) {
        // Enforce single-winner rotation in PostgreSQL when Redis is offline in dev/test.
        const rotated = await prisma.userSession.updateMany({
          where: {
            refreshTokenHash: hash,
            userId,
            status: 'ACTIVE',
            expiresAt: { gt: new Date() }
          },
          data: { status: 'REVOKED' }
        });
        if (rotated.count !== 1) {
          throw new Error('Invalid or expired refresh token');
        }
      } else {
        await prisma.userSession.update({
          where: { refreshTokenHash: hash },
          data: { status: 'REVOKED' }
        });
      }
    }

    // Preserve MFA verification state across refresh rotation — NEVER elevate
    // an unverified session, and downgrade if MFA was disabled, re-enrolled, or
    // locked since the session was verified.
    let mfaVerified = session?.deviceInfo?._security?.mfaVerified === true;
    let mfaVerifiedAt =
      typeof session?.deviceInfo?._security?.mfaVerifiedAt === 'number'
        ? session.deviceInfo._security.mfaVerifiedAt
        : null;

    if (mfaVerified && AdminMfaService.isEnforced()) {
      const mfaRow = prisma?.adminMfa?.findUnique
        ? await prisma.adminMfa.findUnique({ where: { userId } })
        : null;
      const enabledAtMs =
        mfaRow?.enabledAt && mfaRow.enabledAt.getTime() > 0 ? mfaRow.enabledAt.getTime() : 0;
      const locked = await AdminMfaService.isLocked(userId);
      if (!mfaRow || enabledAtMs <= 0 || !mfaVerifiedAt || mfaVerifiedAt < enabledAtMs || locked) {
        mfaVerified = false;
        mfaVerifiedAt = null;
      }
    }

    // Issue new tokens
    return this.issueTokens(userId, {
      family: session?.family ?? null,
      ip,
      userAgent,
      deviceInfo,
      mfaVerified,
      mfaVerifiedAt
    });
  }

  /**
   * Checks whether a JWT session family is still active.
   * Uses a short-TTL (30s) in-memory and Redis cache (`sess:family:{userId}:{family}`)
   * to avoid querying Postgres on every authenticated request, while immediately
   * reflecting revocations from logout, refresh-reuse detection, or account suspension.
   */
  static async isSessionFamilyActive(userId, sessionFamily) {
    if (!userId || !sessionFamily) return true;
    const cacheId = `${userId}:${sessionFamily}`;
    const redisKey = `sess:family:${cacheId}`;
    const now = Date.now();

    const localEntry = sessionFamilyCache.get(cacheId);
    if (localEntry && localEntry.expiresAt > now) {
      return localEntry.active;
    }
    if (localEntry) {
      sessionFamilyCache.delete(cacheId);
    }

    if (isRedisReady(redis) && typeof redis.get === 'function') {
      try {
        const cached = await redis.get(redisKey);
        if (cached === 'revoked') {
          markSessionFamilyRevoked(userId, sessionFamily);
          return false;
        }
        if (cached === 'active') {
          sessionFamilyCache.set(cacheId, {
            active: true,
            expiresAt: now + SESSION_FAMILY_CACHE_TTL_MS
          });
          return true;
        }
      } catch (_) {
        // Fall through to DB lookup if Redis cache check errors
      }
    }

    if (prisma?.userSession?.findFirst) {
      const row = await prisma.userSession.findFirst({
        where: {
          userId,
          family: sessionFamily,
          status: 'ACTIVE',
          expiresAt: { gt: new Date() }
        },
        select: { id: true }
      });
      if (row === null) {
        markSessionFamilyRevoked(userId, sessionFamily);
        if (isRedisReady(redis) && typeof redis.set === 'function') {
          await redis.set(redisKey, 'revoked', 'EX', SESSION_FAMILY_CACHE_TTL_SECONDS).catch(() => {});
        }
        return false;
      }
      if (row) {
        sessionFamilyCache.set(cacheId, {
          active: true,
          expiresAt: now + SESSION_FAMILY_CACHE_TTL_MS
        });
        if (isRedisReady(redis) && typeof redis.set === 'function') {
          await redis.set(redisKey, 'active', 'EX', SESSION_FAMILY_CACHE_TTL_SECONDS).catch(() => {});
        }
        return true;
      }
    }

    return true;
  }

  static async revokeSessionFamily(userId, sessionFamily) {
    if (!userId || !sessionFamily) return;
    markSessionFamilyRevoked(userId, sessionFamily);
    if (isRedisReady(redis) && redis.status === 'ready' && typeof redis.set === 'function') {
      await redis
        .set(`sess:family:${userId}:${sessionFamily}`, 'revoked', 'EX', ACCESS_TOKEN_TTL_SECONDS)
        .catch(() => {});
    }
    if (prisma?.userSession?.updateMany) {
      await prisma.userSession
        .updateMany({
          where: { userId, family: sessionFamily, status: 'ACTIVE' },
          data: { status: 'REVOKED' }
        })
        .catch(() => {});
    }
  }

  /**
   * Revokes every refresh token and session a user holds. Called on ban (and
   * internally on refresh-token reuse) so a suspended/compromised account
   * cannot rotate any outstanding token.
   */
  static async revokeAllRefreshTokens(userId) {
    const knownFamilies = Array.from(userFamiliesMap.get(userId) || []);
    for (const family of knownFamilies) {
      markSessionFamilyRevoked(userId, family);
      if (isRedisReady(redis) && redis.status === 'ready' && typeof redis.set === 'function') {
        await redis
          .set(`sess:family:${userId}:${family}`, 'revoked', 'EX', ACCESS_TOKEN_TTL_SECONDS)
          .catch(() => {});
      }
    }
    userFamiliesMap.delete(userId);

    let redisCount = 0;
    if (isRedisReady(redis)) {
      const pattern = `refresh:${userId}:*`;
      const keys = [];
      const stream = redis.scanStream({ match: pattern, count: 100 });
      for await (const batch of stream) keys.push(...batch);
      if (keys.length > 0) {
        await redis.del(keys);
      }
      redisCount = keys.length;
    }
    if (prisma) {
      await prisma.userSession.updateMany({
        where: { userId, status: { in: ['ACTIVE', 'EXPIRED'] } },
        data: { status: 'REVOKED' }
      });
    }
    return redisCount;
  }

  /**
   * Bans or un-bans a user and, when banning, revokes their sessions. The
   * controller is responsible for disconnecting live sockets.
   */
  static async setAccountStatus(userId, banned) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { isBanned: banned },
      select: { id: true, email: true, isBanned: true }
    });
    if (banned) {
      await this.revokeAllRefreshTokens(userId);
    }
    return user;
  }

  static async logout(userId, refreshTokenId, { sessionFamily = null } = {}) {
    const resolvedFamily =
      sessionFamily ||
      (refreshTokenId ? tokenFamilyMap.get(`${userId}:${refreshTokenId}`) : null) ||
      null;
    if (refreshTokenId) {
      tokenFamilyMap.delete(`${userId}:${refreshTokenId}`);
    }
    if (resolvedFamily) {
      markSessionFamilyRevoked(userId, resolvedFamily);
      if (isRedisReady(redis) && redis.status === 'ready' && typeof redis.set === 'function') {
        await redis
          .set(`sess:family:${userId}:${resolvedFamily}`, 'revoked', 'EX', ACCESS_TOKEN_TTL_SECONDS)
          .catch(() => {});
      }
    }
    if (refreshTokenId) {
      const redisKey = `refresh:${userId}:${refreshTokenId}`;
      if (isRedisReady(redis)) {
        await redis.del(redisKey);
      }
    }
    if (prisma) {
      if (refreshTokenId) {
        await prisma.userSession.updateMany({
          where: { userId, refreshTokenHash: hashRefreshToken(refreshTokenId) },
          data: { status: 'REVOKED' }
        });
      } else if (resolvedFamily) {
        await prisma.userSession.updateMany({
          where: { userId, family: resolvedFamily, status: 'ACTIVE' },
          data: { status: 'REVOKED' }
        });
      }
    }
    return true;
  }

  static async getProfile(userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        wallet: true,
        _count: {
          select: { notifications: { where: { isRead: false } } }
        }
      }
    });

    if (!user) throw new Error('User not found');

    // V2 read flip: the profile's balance is the ledger PLAYER_AVAILABLE net,
    // not the legacy Wallet balance column.
    const available = await getLedgerAvailable(
      prisma,
      userId,
      user.wallet?.currency ?? 'NGN'
    );

    return {
      id: user.id,
      email: user.email,
      username: user.username,
      fullName: user.fullName,
      avatar: user.avatar,
      tier: user.tier,
      walletBalanceMinorUnits: available.toString(),
      unreadNotifications: user._count.notifications
    };
  }

  static async updateProfile(userId, { avatar }) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { ...(avatar !== undefined ? { avatar } : {}) }
    });
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      fullName: user.fullName,
      avatar: user.avatar,
      tier: user.tier
    };
  }
}
