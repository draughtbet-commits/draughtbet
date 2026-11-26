import express from 'express';
import prisma from '../../utils/db.js';
import { requireAuth } from '../../middleware/auth.js';
import { AuthService } from '../auth/service.js';
import { getIO } from '../../sockets/index.js';
import logger from '../../utils/logger.js';
import { PaystackGateway } from '../payment/PaystackGateway.js';
import { FlutterwaveGateway } from '../payment/FlutterwaveGateway.js';
import {
  WithdrawalService,
  WithdrawalNotFoundError,
  WithdrawalStateError
} from '../withdrawal/service.js';
import { parsePagination } from '../../utils/pagination.js';
import { parseMinorUnits } from '../wallet/service.js';
import {
  PERMISSIONS,
  ADMIN_ROLES,
  ROLE_DESCRIPTIONS,
  roleHasPermission
} from '../rbac/permissions.js';
import {
  requirePermission,
  requireAnyAdminRole,
  requireAdminMfa,
  hasPermission,
  assignRole,
  revokeRole,
  getUserRoles
} from '../rbac/service.js';
import { recordAdminAction } from '../audit/service.js';
import { NotificationService } from '../notification/service.js';
import {
  resolveOpenAccountCases,
  assignSupportCase,
  transitionSupportCase
} from '../support/service.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.js';
import {
  AdminMfaService,
  AdminMfaCodeError,
  AdminMfaStateError,
  AdminMfaNotFoundError,
  AdminMfaLockedError
} from '../mfa/service.js';
import { adminMfaRateLimiter } from '../../middleware/rateLimit.js';
import {
  ACCESS_COOKIE_MAX_AGE_MS,
  setAuthCookies,
  clearAuthCookies,
  isCookieAuthRequest
} from '../../utils/authCookies.js';
import { auditRouter } from '../audit/controller.js';
import { configRouter } from '../config/controller.js';
import { featureFlagRouter } from '../featureFlags/controller.js';
import { notificationTemplateRouter } from '../notificationTemplates/controller.js';
import { maintenanceRouter } from '../maintenance/controller.js';
import {
  listVerificationCases,
  getVerificationCaseDetail,
  generateVerificationDocumentAccess,
  requestAdditionalKycInfo,
  approveVerificationCase,
  rejectVerificationCase,
  listCaseDocuments,
  VerificationCaseNotFoundError,
  VerificationCaseNotReviewableError,
  KYC_STATUSES
} from '../verification/service.js';
import {
  clearTimeoutByAdmin,
  endSelfExclusionByAdmin,
  applyAdminSaferPlayRestriction,
  listSaferPlayRestrictions
} from '../saferPlay/service.js';
import { AdminService, UserNotFoundError, ResourceNotFoundError } from './service.js';
import { InsufficientFundsError, InvalidAmountError } from '../../services/ledgerService.js';
import { simulationRouter } from '../../simulation/simulationController.js';
import { updatePlatformConfig, settingsPayload } from '../../services/configVersionsService.js';
import redis from '../../utils/redis.js';

export const adminRouter = express.Router();

const withdrawalService = new WithdrawalService({
  providers: { PAYSTACK: new PaystackGateway(), FLUTTERWAVE: new FlutterwaveGateway() }
});

adminRouter.use(requireAuth);

// Helper to write the audit row for a completed admin action (supports passing a transaction client `dbp`).
const audit = (
  req,
  action,
  { targetType = null, targetId = null, metadata = null, outcome = 'SUCCESS', dbp = prisma } = {}
) =>
  recordAdminAction({
    adminId: req.user.id,
    action,
    outcome,
    targetType,
    targetId,
    metadata,
    ip: req.ip,
    userAgent: req.get('user-agent'),
    requestId: req.id,
    dbp
  });

// Runs a controller mutation + its audit write inside an atomic Prisma transaction
// when prisma.$transaction is active, falling back to prisma directly in unit test
// mocks where $transaction is an unconfigured jest.fn().
const runWithAuditTx = async (fn) => {
  if (typeof prisma.$transaction === 'function') {
    let executed = false;
    let txResult;
    const raw = await prisma.$transaction(async (tx) => {
      executed = true;
      txResult = await fn(tx || prisma);
      return txResult;
    });
    if (executed) return raw !== undefined ? raw : txResult;
  }
  return fn(prisma);
};

// ---------------------------------------------------------------------------
// Admin Identity & Context — loaded by the admin shell upon login.
// Registered BEFORE requireAdminMfa so an admin can inspect their MFA posture
// and complete enrollment/challenge before accessing protected admin routes.
// ---------------------------------------------------------------------------
adminRouter.get('/me', async (req, res, next) => {
  try {
    const assignments = await getUserRoles(req.user.id);
    if (!assignments || assignments.length === 0) {
      return res.status(403).json({ error: 'Account does not have admin privileges' });
    }
    const roles = assignments.map((a) => a.role.name);
    const permissions = Array.from(
      new Set(
        roles.flatMap((roleName) =>
          Object.values(PERMISSIONS).filter((p) => roleHasPermission(roleName, p))
        )
      )
    );
    const mfaStatus = await AdminMfaService.getDetailedStatus(req.user.id).catch(() => ({
      enforced: AdminMfaService.isEnforced(),
      provisioned: false,
      enabled: false,
      enabledAt: null,
      recoveryCodesRemaining: 0
    }));
    const enabledAtMs = mfaStatus.enabledAt ? mfaStatus.enabledAt.getTime() : 0;
    const sessionMfaVerified =
      req.auth?.mfaVerified === true &&
      typeof req.auth?.mfaVerifiedAt === 'number' &&
      req.auth.mfaVerifiedAt >= enabledAtMs;

    res.json({
      id: req.user.id,
      email: req.user.email,
      username: req.user.username ?? null,
      fullName: req.user.fullName ?? null,
      roles,
      permissions,
      mfa: {
        enforced: mfaStatus.enforced,
        provisioned: mfaStatus.provisioned,
        enabled: mfaStatus.enabled,
        verified: mfaStatus.enabled ? sessionMfaVerified : false,
        recoveryCodesRemaining: mfaStatus.recoveryCodesRemaining ?? 0
      }
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Admin MFA Bootstrap, Session Challenge & Recovery — registered BEFORE the
// MFA gate so every admin role can enroll, verify, or recover their TOTP.
// ---------------------------------------------------------------------------
const mfaBootstrap = express.Router();

const respondWithUpgradedMfaSession = (req, res, upgraded, extra = {}) => {
  const useCookies = req.authTransport === 'cookie' || isCookieAuthRequest(req);
  if (useCookies) {
    const csrfToken = setAuthCookies(res, {
      accessToken: upgraded.accessToken,
      refreshToken: upgraded.refreshToken,
      userId: req.user.id
    });
    return res.json({
      ...extra,
      authenticated: true,
      mfaVerified: true,
      expiresIn: Math.floor(ACCESS_COOKIE_MAX_AGE_MS / 1000),
      expiresAt: new Date(Date.now() + ACCESS_COOKIE_MAX_AGE_MS).toISOString(),
      csrfToken
    });
  }
  return res.json({
    ...extra,
    mfaVerified: true,
    accessToken: upgraded.accessToken,
    refreshToken: upgraded.refreshToken
  });
};

mfaBootstrap.get('/status', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const status = await AdminMfaService.getDetailedStatus(req.user.id);
    const enabledAtMs = status.enabledAt ? status.enabledAt.getTime() : 0;
    const verified =
      status.enabled &&
      req.auth?.mfaVerified === true &&
      typeof req.auth?.mfaVerifiedAt === 'number' &&
      req.auth.mfaVerifiedAt >= enabledAtMs;
    res.json({
      userId: req.user.id,
      provisioned: status.provisioned,
      enabled: status.enabled,
      enforced: status.enforced,
      verified,
      recoveryCodesRemaining: status.recoveryCodesRemaining
    });
  } catch (error) {
    next(error);
  }
});

mfaBootstrap.post('/setup', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const { currentCode } = req.body ?? {};
    const statusBefore = await AdminMfaService.getStatus(req.user.id);
    const result = await AdminMfaService.provision(req.user.id, {
      currentCode: typeof currentCode === 'string' ? currentCode : null
    });
    if (statusBefore.enabled) {
      // Re-enrollment invalidates prior MFA-verified refresh tokens immediately.
      await AuthService.revokeAllRefreshTokens(req.user.id);
    }
    await audit(req, 'admin.mfa.setup', {
      targetType: 'user',
      targetId: req.user.id,
      metadata: { reenrolled: statusBefore.enabled }
    });
    // Secret + otpauth + recoveryCodes returned ONCE. Never logged.
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof AdminMfaLockedError || error?.name === 'AdminMfaLockedError') {
      return res.status(403).json({ error: error.message, code: 'MFA_LOCKED' });
    }
    if (error instanceof AdminMfaCodeError || error?.name === 'AdminMfaCodeError') {
      return res.status(403).json({ error: error.message, code: 'MFA_INVALID_CODE' });
    }
    if (error instanceof AdminMfaNotFoundError || error?.name === 'AdminMfaNotFoundError') {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

mfaBootstrap.post('/verify', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const { code } = req.body ?? {};
    await AdminMfaService.enable(req.user.id, code);
    const upgraded = await AuthService.upgradeSessionMfa(req.user.id, {
      sessionFamily: req.auth?.sessionFamily ?? null,
      ip: req.ip,
      userAgent: req.get('user-agent')
    });
    await audit(req, 'admin.mfa.enable', {
      targetType: 'user',
      targetId: req.user.id
    });
    return respondWithUpgradedMfaSession(req, res, upgraded, { enabled: true });
  } catch (error) {
    if (error instanceof AdminMfaLockedError || error?.name === 'AdminMfaLockedError') {
      return res.status(403).json({ error: error.message, code: 'MFA_LOCKED' });
    }
    if (error instanceof AdminMfaCodeError || error?.name === 'AdminMfaCodeError') {
      return res.status(403).json({ error: error.message, code: 'MFA_INVALID_CODE' });
    }
    if (error instanceof AdminMfaStateError || error?.name === 'AdminMfaStateError') {
      return res.status(409).json({ error: error.message });
    }
    if (error instanceof AdminMfaNotFoundError || error?.name === 'AdminMfaNotFoundError') {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

mfaBootstrap.post('/verify-session', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const { code } = req.body ?? {};
    if (await AdminMfaService.isLocked(req.user.id)) {
      await audit(req, 'admin.mfa.verify', {
        targetType: 'user',
        targetId: req.user.id,
        outcome: 'DENIED',
        metadata: { reason: 'locked' }
      });
      return res.status(403).json({
        error: 'Too many failed admin MFA attempts. Try again later.',
        code: 'MFA_LOCKED'
      });
    }
    const ok = await AdminMfaService.verify(req.user.id, code);
    if (!ok) {
      await AdminMfaService.recordFailure(req.user.id);
      await audit(req, 'admin.mfa.verify', {
        targetType: 'user',
        targetId: req.user.id,
        outcome: 'DENIED',
        metadata: { reason: 'bad_code' }
      });
      return res.status(403).json({ error: 'Invalid admin MFA code.', code: 'MFA_INVALID_CODE' });
    }
    const upgraded = await AuthService.upgradeSessionMfa(req.user.id, {
      sessionFamily: req.auth?.sessionFamily ?? null,
      ip: req.ip,
      userAgent: req.get('user-agent')
    });
    await audit(req, 'admin.mfa.verify', {
      targetType: 'user',
      targetId: req.user.id,
      metadata: { method: 'totp' }
    });
    return respondWithUpgradedMfaSession(req, res, upgraded, { verified: true });
  } catch (error) {
    next(error);
  }
});

mfaBootstrap.post('/recover', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const { recoveryCode } = req.body ?? {};
    const result = await AdminMfaService.verifyRecoveryCode(req.user.id, recoveryCode);
    const upgraded = await AuthService.upgradeSessionMfa(req.user.id, {
      sessionFamily: req.auth?.sessionFamily ?? null,
      ip: req.ip,
      userAgent: req.get('user-agent')
    });
    await audit(req, 'admin.mfa.recover', {
      targetType: 'user',
      targetId: req.user.id,
      metadata: { recoveryCodesRemaining: result.recoveryCodesRemaining }
    });
    return respondWithUpgradedMfaSession(req, res, upgraded, {
      verified: true,
      recoveryCodesRemaining: result.recoveryCodesRemaining
    });
  } catch (error) {
    if (error instanceof AdminMfaLockedError || error?.name === 'AdminMfaLockedError') {
      await audit(req, 'admin.mfa.recover', {
        targetType: 'user',
        targetId: req.user.id,
        outcome: 'DENIED',
        metadata: { reason: 'locked' }
      });
      return res.status(403).json({ error: error.message, code: 'MFA_LOCKED' });
    }
    if (error instanceof AdminMfaCodeError || error?.name === 'AdminMfaCodeError') {
      await audit(req, 'admin.mfa.recover', {
        targetType: 'user',
        targetId: req.user.id,
        outcome: 'DENIED',
        metadata: { reason: 'bad_recovery_code' }
      });
      return res.status(403).json({ error: error.message, code: 'MFA_INVALID_RECOVERY_CODE' });
    }
    if (error instanceof AdminMfaNotFoundError || error?.name === 'AdminMfaNotFoundError') {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

mfaBootstrap.post('/recovery-codes/regenerate', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const { code } = req.body ?? {};
    const result = await AdminMfaService.regenerateRecoveryCodes(req.user.id, code);
    await audit(req, 'admin.mfa.recovery_regenerated', {
      targetType: 'user',
      targetId: req.user.id,
      metadata: { count: result.recoveryCodesRemaining }
    });
    res.json(result);
  } catch (error) {
    if (error instanceof AdminMfaLockedError || error?.name === 'AdminMfaLockedError') {
      return res.status(403).json({ error: error.message, code: 'MFA_LOCKED' });
    }
    if (error instanceof AdminMfaCodeError || error?.name === 'AdminMfaCodeError') {
      return res.status(403).json({ error: error.message, code: 'MFA_INVALID_CODE' });
    }
    if (error instanceof AdminMfaNotFoundError || error?.name === 'AdminMfaNotFoundError') {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

mfaBootstrap.post('/disable', adminMfaRateLimiter, requireAnyAdminRole, async (req, res, next) => {
  try {
    const { code } = req.body ?? {};
    await AdminMfaService.disable(req.user.id, code);
    // Revoke all active refresh sessions so disabling MFA can never leave a
    // stale MFA-verified session behind.
    await AuthService.revokeAllRefreshTokens(req.user.id);
    if (req.authTransport === 'cookie' || isCookieAuthRequest(req)) {
      clearAuthCookies(res);
    }
    await audit(req, 'admin.mfa.disable', {
      targetType: 'user',
      targetId: req.user.id
    });
    res.json({ disabled: true });
  } catch (error) {
    if (error instanceof AdminMfaLockedError || error?.name === 'AdminMfaLockedError') {
      return res.status(403).json({ error: error.message, code: 'MFA_LOCKED' });
    }
    if (error instanceof AdminMfaCodeError || error?.name === 'AdminMfaCodeError') {
      return res.status(403).json({ error: error.message, code: 'MFA_INVALID_CODE' });
    }
    if (error instanceof AdminMfaNotFoundError || error?.name === 'AdminMfaNotFoundError') {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

adminRouter.use('/mfa', mfaBootstrap);

// Enforce Admin MFA gate across ALL protected operational, financial,
// compliance, governance, audit, and RBAC sub-routers and endpoints below.
adminRouter.use(requireAdminMfa);
adminRouter.use(requireIdempotencyKey({ scope: 'admin', optional: true }));

adminRouter.use('/audit', auditRouter);
adminRouter.use('/config', configRouter);
adminRouter.use('/feature-flags', featureFlagRouter);
adminRouter.use('/flags', featureFlagRouter);
adminRouter.use('/notification-templates', notificationTemplateRouter);
adminRouter.use('/templates', notificationTemplateRouter);
adminRouter.use('/maintenance', maintenanceRouter);
adminRouter.use('/simulation', simulationRouter);

adminRouter.post('/platform/settings', requirePermission(PERMISSIONS.ROLES_ADMIN), async (req, res, next) => {
  try {
    const updates = req.body ?? {};
    const updated = await updatePlatformConfig({ userId: req.user.id, updates });
    await audit(req, 'admin.platform.settings', {
      targetType: 'platform',
      metadata: { fields: Object.keys(updates) }
    });
    res.json(settingsPayload(updated));
  } catch (error) {
    if (error?.message === 'No supported settings supplied') {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Dashboard Summary — aggregated operational and financial statistics
// ---------------------------------------------------------------------------
adminRouter.get('/dashboard/summary', requireAnyAdminRole, async (req, res, next) => {
  try {
    const summary = await AdminService.getDashboardSummary({
      adminRoles: req.adminRoles
    });
    res.json({ summary });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Account status (SUPPORT / SUPER_ADMIN)
// ---------------------------------------------------------------------------

const REVOCATION_MESSAGES = {
  ban: 'Account suspended',
  unban: 'Account reinstated'
};

async function setStatus(req, res, next, banned) {
  try {
    const targetId = req.params.userId;
    if (targetId === req.user.id) {
      await audit(req, banned ? 'user.ban.self_blocked' : 'user.unban.self_blocked', {
        outcome: 'DENIED',
        targetType: 'user',
        targetId
      });
      return res.status(403).json({
        error: 'Administrators cannot ban or unban their own account'
      });
    }

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, isBanned: true, isAdmin: true }
    });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    const callerIsSuperAdmin = (req.adminRoles || []).includes('SUPER_ADMIN');
    if (!callerIsSuperAdmin) {
      const targetRoles = (await getUserRoles(targetId)) || [];
      if (target.isAdmin || targetRoles.length > 0) {
        await audit(req, banned ? 'user.ban.admin_target_blocked' : 'user.unban.admin_target_blocked', {
          outcome: 'DENIED',
          targetType: 'user',
          targetId,
          metadata: {
            callerRoles: req.adminRoles || [],
            targetRoles: targetRoles.map((a) => a.role?.name || a.name).filter(Boolean)
          }
        });
        return res.status(403).json({
          error: 'Only SUPER_ADMIN may ban or unban an administrator account'
        });
      }
    }

    const user = await AuthService.setAccountStatus(targetId, banned);

    const auditRow = await audit(req, banned ? 'user.ban' : 'user.unban', {
      targetType: 'user',
      targetId,
      metadata: { action: banned ? 'ban' : 'unban' }
    });

    if (target.isBanned !== banned) {
      const type = banned ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_REINSTATED';
      try {
        await NotificationService.create(
          targetId,
          type,
          banned ? 'Account suspended' : 'Account reinstated',
          banned
            ? 'Your account is restricted. Deposits, withdrawals and play are paused while we review it. You can still sign in and open a support case to appeal.'
            : 'Your account is active again. Deposits, withdrawals and play are available to you once more.',
          banned ? '/profile/settings/account-restricted' : '/profile',
          null,
          `notify:${targetId}:${type}:${auditRow?.id ?? req.id}`
        );
      } catch (err) {
        logger.warn({ err, targetId, type }, 'Account status notification failed (non-blocking)');
      }

      if (!banned) {
        try {
          await resolveOpenAccountCases(targetId, { note: 'Account reinstated' });
        } catch (err) {
          logger.error({ err, targetId }, 'Failed to resolve account appeals on reinstatement');
        }
      }

      try {
        getIO().to(`user:${targetId}`).emit('account_status', {
          isBanned: banned,
          type
        });
      } catch (_) {
        // Socket layer not running; the next status poll still converges.
      }
    }

    // Disconnect any live sockets so a banned session stops emitting and
    // stops receiving the account's events. Socket.IO may not be
    // initialized in HTTP-only/test environments; that must not fail the ban.
    if (banned) {
      try {
        getIO().in(`user:${targetId}`).disconnectSockets(true);
      } catch (_) {
        // Socket layer not running; the DB flag + refresh revocation still hold.
      }
    }

    res.json({ user, message: REVOCATION_MESSAGES[banned ? 'ban' : 'unban'] });
  } catch (err) {
    next(err);
  }
}

adminRouter.patch(
  '/users/:userId/ban',
  requirePermission(PERMISSIONS.USERS_MANAGE),
  async (req, res, next) => {
    await setStatus(req, res, next, true);
  }
);

adminRouter.patch(
  '/users/:userId/unban',
  requirePermission(PERMISSIONS.USERS_MANAGE),
  async (req, res, next) => {
    await setStatus(req, res, next, false);
  }
);

// ---------------------------------------------------------------------------
// Player Directory & Profiles (Read access across all 6 roles)
// ---------------------------------------------------------------------------
adminRouter.get('/users', requireAnyAdminRole, async (req, res, next) => {
  try {
    const parsed = parsePagination(req.query);
    if (!parsed.ok) {
      return res.status(400).json({ error: 'Invalid pagination params' });
    }
    const { page, limit } = parsed.data;
    const { search, q, isBanned, kycStatus, dateFrom, dateTo, sortBy, order } = req.query;
    const searchTerm =
      typeof search === 'string' ? search : typeof q === 'string' ? q : undefined;

    let parsedIsBanned = undefined;
    if (isBanned === 'true') parsedIsBanned = true;
    if (isBanned === 'false') parsedIsBanned = false;

    const data = await AdminService.listUsers({
      page,
      limit,
      search: searchTerm,
      isBanned: parsedIsBanned,
      kycStatus: typeof kycStatus === 'string' ? kycStatus : undefined,
      dateFrom: typeof dateFrom === 'string' ? dateFrom : undefined,
      dateTo: typeof dateTo === 'string' ? dateTo : undefined,
      sortBy: typeof sortBy === 'string' ? sortBy : undefined,
      order: typeof order === 'string' ? order : undefined,
      adminRoles: req.adminRoles
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

adminRouter.get('/users/:userId', requireAnyAdminRole, async (req, res, next) => {
  try {
    const data = await AdminService.getUserDetail({
      userId: req.params.userId,
      adminRoles: req.adminRoles
    });
    res.json(data);
  } catch (error) {
    if (error instanceof UserNotFoundError || error.name === 'UserNotFoundError') {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Withdrawal V2 review + payout actions (FINANCE / SUPER_ADMIN)
// ---------------------------------------------------------------------------

const WITHDRAWAL_STATUS_LIST = ['PENDING_REVIEW', 'APPROVED', 'PROCESSING', 'COMPLETED', 'FAILED', 'RELEASED'];

adminRouter.get(
  '/withdrawals',
  requirePermission(PERMISSIONS.WITHDRAWALS_READ),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) {
        return res.status(400).json({ error: 'Invalid pagination params' });
      }
      const { page, limit } = parsed.data;
      const { status } = req.query;
      const data = await withdrawalService.listAllWithdrawals({
        page,
        limit,
        ...(typeof status === 'string' && WITHDRAWAL_STATUS_LIST.includes(status) ? { status } : {})
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/withdrawals/:id',
  requirePermission(PERMISSIONS.WITHDRAWALS_READ),
  async (req, res, next) => {
    try {
      const withdrawal = await withdrawalService.getWithdrawal(req.params.id);
      const auditHistory = await prisma.adminAuditLog.findMany({
        where: { targetType: 'withdrawal', targetId: req.params.id },
        orderBy: { createdAt: 'desc' }
      });
      res.json({ withdrawal: { ...withdrawal, auditHistory } });
    } catch (error) {
      if (error.name === 'WithdrawalNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/withdrawals/:id/approve',
  requirePermission(PERMISSIONS.WITHDRAWALS_PROCESS),
  async (req, res, next) => {
    try {
      const row = await withdrawalService.approveWithdrawal(req.params.id, req.user.id);
      await audit(req, 'withdrawal.approve', { targetType: 'withdrawal', targetId: row.id });
      res.json({ withdrawal: row });
    } catch (error) {
      if (error.name === 'WithdrawalSelfReviewError' || error.name === 'WithdrawalMakerCheckerError') {
        await audit(req, 'withdrawal.approve', {
          targetType: 'withdrawal',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.message }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'WithdrawalNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'WithdrawalStateError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/withdrawals/:id/begin-payout',
  requirePermission(PERMISSIONS.WITHDRAWALS_PROCESS),
  async (req, res, next) => {
    try {
      const row = await withdrawalService.beginPayout(req.params.id, { actorId: req.user.id });
      await audit(req, 'withdrawal.begin-payout', { targetType: 'withdrawal', targetId: row.id });
      res.json({ withdrawal: row });
    } catch (error) {
      if (error.name === 'WithdrawalSelfReviewError' || error.name === 'WithdrawalMakerCheckerError') {
        await audit(req, 'withdrawal.begin-payout', {
          targetType: 'withdrawal',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.message }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'WithdrawalNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'WithdrawalStateError') return res.status(409).json({ error: error.message });
      if (error.name === 'BankAccountRequiredError' || error.name === 'PaymentGatewayError') {
        return res.status(422).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/withdrawals/:id/report-result',
  requirePermission(PERMISSIONS.WITHDRAWALS_PROCESS),
  async (req, res, next) => {
    try {
      const { success, failureReason } = req.body;
      if (typeof success !== 'boolean') {
        return res.status(400).json({ error: 'success must be a boolean' });
      }
      const row = await withdrawalService.reportPayoutResult(req.params.id, { success, failureReason });
      await audit(req, success ? 'withdrawal.report-success' : 'withdrawal.report-failure', {
        targetType: 'withdrawal',
        targetId: row.id,
        metadata: { success, failureReason: failureReason ?? null }
      });
      res.json({ withdrawal: row });
    } catch (error) {
      if (error.name === 'WithdrawalNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'WithdrawalStateError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/withdrawals/:id/reject',
  requirePermission(PERMISSIONS.WITHDRAWALS_PROCESS),
  async (req, res, next) => {
    try {
      const row = await withdrawalService.rejectWithdrawal(req.params.id, req.user.id, req.body?.reason);
      await audit(req, 'withdrawal.reject', {
        targetType: 'withdrawal',
        targetId: row.id,
        metadata: { reason: req.body?.reason ?? null }
      });
      res.json({ withdrawal: row });
    } catch (error) {
      if (error.name === 'WithdrawalSelfReviewError' || error.name === 'WithdrawalMakerCheckerError') {
        await audit(req, 'withdrawal.reject', {
          targetType: 'withdrawal',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.message }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'WithdrawalNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'WithdrawalStateError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Roles (SUPER_ADMIN only)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/roles',
  requirePermission(PERMISSIONS.ROLES_ADMIN),
  async (_req, res, next) => {
    try {
      const [assignments, roleRows] = await Promise.all([
        prisma.adminRoleAssignment.groupBy({
          by: ['roleId'],
          _count: { _all: true }
        }),
        typeof prisma.adminRole?.findMany === 'function'
          ? prisma.adminRole.findMany({ select: { id: true, name: true } })
          : Promise.resolve([])
      ]);
      const roleIdByName = Object.fromEntries((roleRows || []).map((r) => [r.name, r.id]));
      const counts = Object.fromEntries(assignments.map((a) => [a.roleId, a._count._all]));
      const roles = ADMIN_ROLES.map((name) => ({
        name,
        description: ROLE_DESCRIPTIONS[name],
        permissions: Object.values(PERMISSIONS).filter((p) => roleHasPermission(name, p)),
        assignedCount: counts[roleIdByName[name]] ?? counts[name] ?? 0
      }));
      res.json({ roles });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/users/:userId/roles',
  requirePermission(PERMISSIONS.ROLES_ADMIN),
  async (req, res, next) => {
    try {
      const target = await prisma.user.findUnique({ where: { id: req.params.userId } });
      if (!target) return res.status(404).json({ error: 'User not found' });
      const assignments = await getUserRoles(req.params.userId);
      res.json({
        userId: req.params.userId,
        roles: assignments.map((a) => ({ name: a.role.name, assignedAt: a.assignedAt }))
      });
    } catch (error) {
      next(error);
    }
  }
);

const requireTargetUser = async (req, res, next) => {
  try {
    const target = await prisma.user.findUnique({ where: { id: req.body?.userId } });
    if (!target) return res.status(404).json({ error: 'User not found' });
    next();
  } catch (error) {
    next(error);
  }
};

adminRouter.post(
  '/roles/assign',
  requirePermission(PERMISSIONS.ROLES_ADMIN),
  requireTargetUser,
  async (req, res, next) => {
    try {
      const { userId, roleName } = req.body;
      const assignment = await assignRole(userId, roleName, { assignedBy: req.user.id });
      await audit(req, 'role.assign', {
        targetType: 'user',
        targetId: userId,
        metadata: { roleName }
      });
      res.status(201).json({ roleName, assignment });
    } catch (error) {
      if (error.name === 'RoleAssignmentError') return res.status(400).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/roles/revoke',
  requirePermission(PERMISSIONS.ROLES_ADMIN),
  requireTargetUser,
  async (req, res, next) => {
    try {
      const { userId, roleName } = req.body;
      const result = await revokeRole(userId, roleName, { assignedBy: req.user.id });
      await audit(req, 'role.revoke', {
        targetType: 'user',
        targetId: userId,
        metadata: { roleName }
      });
      res.json({ roleName, revoked: result?.count ?? 0 });
    } catch (error) {
      if (error.name === 'RoleAssignmentError') return res.status(400).json({ error: error.message });
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// KYC review (RISK_COMPLIANCE / SUPER_ADMIN)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/verification-cases',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status, search, sortBy, order } = req.query;
      const filtered = typeof status === 'string' && KYC_STATUSES.includes(status) ? status : null;
      const data = await listVerificationCases({
        page,
        limit,
        status: filtered,
        search: typeof search === 'string' ? search : null,
        sortBy: typeof sortBy === 'string' ? sortBy : 'updatedAt',
        order: typeof order === 'string' ? order : 'desc'
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/verification-cases/:id',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const data = await getVerificationCaseDetail(req.params.id);
      res.json(data);
    } catch (error) {
      if (error.name === 'VerificationCaseNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/verification-cases/:id/documents/signed-access',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const { checkId } = req.body ?? {};
      const data = await generateVerificationDocumentAccess(req.params.id, {
        checkId: typeof checkId === 'string' ? checkId : null,
        adminId: req.user.id
      });
      await audit(req, 'verification.document_access', {
        targetType: 'verification-case',
        targetId: req.params.id,
        metadata: { checkId: data.access.checkId, expiresAt: data.access.expiresAt }
      });
      res.json(data);
    } catch (error) {
      if (error.name === 'VerificationCaseNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/verification-cases/:id/request-info',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const { reason } = req.body ?? {};
      const { case: verificationCase } = await requestAdditionalKycInfo(req.params.id, {
        adminId: req.user.id,
        reason: typeof reason === 'string' ? reason : null
      });
      await audit(req, 'verification.request_info', {
        targetType: 'verification-case',
        targetId: verificationCase.id,
        metadata: { reason }
      });
      res.json({ verificationCase });
    } catch (error) {
      if (error.name === 'VerificationSelfReviewError' || error.name === 'VerificationAuthorizationError') {
        await audit(req, 'verification.request_info', {
          targetType: 'verification-case',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.name }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'VerificationCaseNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'VerificationCaseNotReviewableError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/verification-cases/:id/approve',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const { case: verificationCase, replayed } = await approveVerificationCase(req.params.id, {
        adminId: req.user.id,
        note: req.body?.note ?? null
      });
      await audit(req, 'verification.approve', {
        targetType: 'verification-case',
        targetId: verificationCase.id,
        metadata: { replayed, verifiedById: req.user.id }
      });
      res.json({ verificationCase, replayed });
    } catch (error) {
      if (error.name === 'VerificationSelfReviewError' || error.name === 'VerificationAuthorizationError') {
        await audit(req, 'verification.approve', {
          targetType: 'verification-case',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.name }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'VerificationCaseNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'VerificationCaseNotReviewableError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/verification-cases/:id/reject',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Rejected by operator';
      const { case: verificationCase, replayed } = await rejectVerificationCase(req.params.id, {
        adminId: req.user.id,
        reason
      });
      await audit(req, 'verification.reject', {
        targetType: 'verification-case',
        targetId: verificationCase.id,
        metadata: { replayed, reason }
      });
      res.json({ verificationCase, replayed });
    } catch (error) {
      if (error.name === 'VerificationSelfReviewError' || error.name === 'VerificationAuthorizationError') {
        await audit(req, 'verification.reject', {
          targetType: 'verification-case',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.name }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'VerificationCaseNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'VerificationCaseNotReviewableError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

// Contract §9 aliases: GET /admin/kyc/cases, POST /admin/kyc/cases/:id/decision, GET /admin/kyc/cases/:id/documents
adminRouter.get(
  '/kyc/cases',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status } = req.query;
      const filtered = typeof status === 'string' && KYC_STATUSES.includes(status) ? status : null;
      const data = await listVerificationCases({ page, limit, status: filtered });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.post(
  '/kyc/cases/:id/decision',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  requireIdempotencyKey({ scope: 'admin' }),
  async (req, res, next) => {
    try {
      const { decision, note, reason } = req.body ?? {};
      if (!['APPROVE', 'REJECT'].includes(decision)) {
        return res.status(400).json({ error: 'decision must be APPROVE or REJECT' });
      }
      if (decision === 'APPROVE') {
        const { case: verificationCase, replayed } = await approveVerificationCase(req.params.id, {
          adminId: req.user.id,
          note: typeof note === 'string' ? note : null
        });
        await audit(req, 'verification.approve', {
          targetType: 'verification-case',
          targetId: verificationCase.id,
          metadata: { replayed, verifiedById: req.user.id }
        });
        return res.json({ verificationCase, replayed });
      }
      const rejectionReason = typeof reason === 'string' ? reason : 'Rejected by operator';
      const { case: verificationCase, replayed } = await rejectVerificationCase(req.params.id, {
        adminId: req.user.id,
        reason: rejectionReason
      });
      await audit(req, 'verification.reject', {
        targetType: 'verification-case',
        targetId: verificationCase.id,
        metadata: { replayed, reason: rejectionReason }
      });
      res.json({ verificationCase, replayed });
    } catch (error) {
      if (error.name === 'VerificationSelfReviewError' || error.name === 'VerificationAuthorizationError') {
        await audit(req, 'verification.decision', {
          targetType: 'verification-case',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: error.name }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'VerificationCaseNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'VerificationCaseNotReviewableError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.get(
  '/kyc/cases/:id/documents',
  requirePermission(PERMISSIONS.VERIFICATION_REVIEW),
  async (req, res, next) => {
    try {
      const { case: evidence, documents } = await listCaseDocuments(req.params.id);
      res.json({ case: evidence, documents });
    } catch (error) {
      if (error.name === 'VerificationCaseNotFoundError') return res.status(404).json({ error: error.message });
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Disputes (SUPPORT / SUPER_ADMIN)
// ---------------------------------------------------------------------------

const DISPUTE_STATUS_LIST = ['OPEN', 'UNDER_REVIEW', 'RESOLVED', 'DISMISSED'];
const DISPUTE_EVIDENCE_TYPES = ['SCREENSHOT', 'CHAT_LOG', 'GAME_LOG', 'SYSTEM_LOG', 'OTHER'];

adminRouter.get(
  '/disputes',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status } = req.query;
      const where =
        typeof status === 'string' && DISPUTE_STATUS_LIST.includes(status) ? { status } : {};
      const skip = (page - 1) * limit;
      const [rows, total] = await Promise.all([
        prisma.disputeCase.findMany({
          where,
          orderBy: { updatedAt: 'desc' },
          skip,
          take: limit,
          include: {
            evidence: { orderBy: { uploadedAt: 'asc' } },
            match: {
              select: {
                id: true,
                status: true,
                tier: true,
                stakeMinorUnits: true,
                winnerId: true,
                endReason: true,
                playerLightId: true,
                playerDarkId: true,
                createdAt: true
              }
            }
          }
        }),
        prisma.disputeCase.count({ where })
      ]);
      const raisedBy = [...new Set(rows.map((r) => r.raisedBy))];
      const raisers = raisedBy.length
        ? await prisma.user.findMany({
            where: { id: { in: raisedBy } },
            select: { id: true, email: true, username: true }
          })
        : [];
      const userById = Object.fromEntries(raisers.map((u) => [u.id, u]));
      const disputes = rows.map((r) => ({
        ...r,
        raisedByEmail: userById[r.raisedBy]?.email ?? null,
        raisedByUser: userById[r.raisedBy] ?? null,
        match: r.match ? {
          ...r.match,
          stakeMinorUnits: r.match.stakeMinorUnits.toString()
        } : null
      }));
      res.json({ disputes, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/disputes/:id',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  async (req, res, next) => {
    try {
      const data = await AdminService.getDisputeDetail({ disputeId: req.params.id });
      res.json(data);
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/disputes/:id/evidence',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  async (req, res, next) => {
    try {
      const { type, url, description } = req.body ?? {};
      if (!DISPUTE_EVIDENCE_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Invalid evidence type' });
      }
      if (typeof url !== 'string' || url.trim() === '') {
        return res.status(400).json({ error: 'Evidence url is required' });
      }
      const existing = await prisma.disputeCase.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'Dispute case not found' });
      const evidence = await prisma.disputeEvidence.create({
        data: {
          caseId: req.params.id,
          type,
          url: url.trim(),
          ...(typeof description === 'string' ? { description } : {})
        }
      });
      await audit(req, 'dispute.evidence', {
        targetType: 'dispute',
        targetId: req.params.id,
        metadata: { evidenceId: evidence.id, type }
      });
      res.status(201).json({ evidence });
    } catch (error) {
      next(error);
    }
  }
);

const handleDisputeDecision = async (req, res, next) => {
  try {
    const { status, resolution, resultCorrection, moneyAdjustment } = req.body ?? {};
    if (!['RESOLVED', 'DISMISSED'].includes(status)) {
      return res.status(400).json({ error: 'status must be RESOLVED or DISMISSED' });
    }
    if (typeof resolution !== 'string' || resolution.trim() === '') {
      return res.status(400).json({ error: 'resolution is required' });
    }

    let parsedMoneyAdjustment = null;
    if (moneyAdjustment) {
      if (!(await hasPermission(req.user.id, PERMISSIONS.LEDGER_ADJUST))) {
        await audit(req, 'dispute.decide', {
          targetType: 'dispute',
          targetId: req.params.id,
          outcome: 'DENIED',
          metadata: { reason: 'money_adjustment_requires_ledger.adjust' }
        });
        return res.status(403).json({
          error: { code: 'FORBIDDEN', message: 'Money adjustment on a dispute requires the ledger.adjust permission' }
        });
      }
      if (!moneyAdjustment.userId || !['CREDIT', 'DEBIT'].includes(moneyAdjustment.direction)) {
        return res.status(400).json({ error: 'moneyAdjustment requires userId and direction (CREDIT or DEBIT)' });
      }
      const amount = parseMinorUnits(moneyAdjustment.amountMinorUnits);
      if (amount === null || amount === 0n) {
        return res.status(400).json({ error: 'amountMinorUnits must be a positive minor-unit string' });
      }
      parsedMoneyAdjustment = { ...moneyAdjustment, amountMinorUnits: amount };
    }

    let parsedCorrection = null;
    if (resultCorrection) {
      const winnerId =
        typeof resultCorrection.winnerId === 'string' && resultCorrection.winnerId.trim() !== ''
          ? resultCorrection.winnerId
          : null;
      const endReason =
        typeof resultCorrection.endReason === 'string' && resultCorrection.endReason.trim() !== ''
          ? resultCorrection.endReason
          : null;
      if (!winnerId) {
        return res.status(400).json({ error: 'resultCorrection requires a winnerId' });
      }
      parsedCorrection = { winnerId, endReason };
    }

    const existing = await prisma.disputeCase.findUnique({
      where: { id: req.params.id },
      include: {
        match: {
          select: {
            playerLightId: true,
            playerDarkId: true,
            winnerId: true,
            endReason: true
          }
        }
      }
    });
    if (!existing) return res.status(404).json({ error: 'Dispute case not found' });
    if (
      existing.raisedBy === req.user.id ||
      existing.match?.playerLightId === req.user.id ||
      existing.match?.playerDarkId === req.user.id
    ) {
      await audit(req, 'dispute.decide.self_review_blocked', {
        outcome: 'DENIED',
        targetType: 'dispute',
        targetId: req.params.id
      });
      return res.status(403).json({
        error: 'Administrators cannot adjudicate a dispute they raised or participated in'
      });
    }
    if (!['OPEN', 'UNDER_REVIEW'].includes(existing.status)) {
      return res.status(409).json({ error: 'Dispute is already decided' });
    }

    let correction = null;
    const decided = await runWithAuditTx(async (tx) => {
      const updated = await tx.disputeCase.update({
        where: { id: req.params.id },
        data: {
          status,
          resolution: resolution.trim(),
          decidedBy: req.user.id,
          decidedAt: new Date()
        }
      });
      if (parsedCorrection && typeof tx.matchResultCorrection?.create === 'function') {
        correction = await tx.matchResultCorrection.create({
          data: {
            matchId: existing.matchId ?? updated.matchId,
            disputeCaseId: req.params.id,
            priorWinnerId: existing.match?.winnerId ?? null,
            correctedWinnerId: parsedCorrection.winnerId,
            priorEndReason: existing.match?.endReason ?? null,
            correctedEndReason: parsedCorrection.endReason,
            reason: resolution.trim(),
            decidedBy: req.user.id
          }
        });
      }
      await audit(req, 'dispute.decide', {
        targetType: 'dispute',
        targetId: req.params.id,
        metadata: {
          status,
          resolution: resolution.trim(),
          resultCorrection: Boolean(parsedCorrection),
          moneyAdjustment: Boolean(parsedMoneyAdjustment)
        },
        dbp: tx
      });
      return updated;
    });

    const raisedBy = decided?.raisedBy ?? existing.raisedBy;
    const matchId = decided?.matchId ?? existing.matchId;
    if (raisedBy) {
      try {
        await NotificationService.create(
          raisedBy,
          'DISPUTE_RESOLVED',
          status === 'RESOLVED' ? 'Dispute Resolved' : 'Dispute Dismissed',
          `Your dispute was ${status.toLowerCase()}: ${resolution.trim()}`,
          `/profile/dispute-status?id=${req.params.id}&match=${matchId ?? ''}`,
          matchId ?? null
        );
      } catch (_) {}
    }

    let adjustment = null;
    if (parsedMoneyAdjustment) {
      try {
        adjustment = await AdminService.postAdjustment({
          userId: parsedMoneyAdjustment.userId,
          amountMinorUnits: parsedMoneyAdjustment.amountMinorUnits,
          direction: parsedMoneyAdjustment.direction,
          reason: resolution.trim(),
          reference: `dispute:${req.params.id}`,
          actorId: req.user.id
        });
        await audit(req, 'ledger.adjustment', {
          targetType: 'user',
          targetId: parsedMoneyAdjustment.userId,
          metadata: {
            direction: parsedMoneyAdjustment.direction,
            amountMinorUnits: parsedMoneyAdjustment.amountMinorUnits.toString(),
            reference: `dispute:${req.params.id}`,
            transactionId: adjustment?.transactionId ?? null
          }
        });
      } catch (adjError) {
        await audit(req, 'ledger.adjustment', {
          targetType: 'dispute',
          targetId: req.params.id,
          outcome: 'FAILURE',
          metadata: { reference: `dispute:${req.params.id}`, reason: adjError.message }
        });
        return res.status(422).json({
          error: {
            code: 'ADJUSTMENT_FAILED',
            message: adjError.message,
            decisionRecorded: true,
            retryVia: { path: '/admin/ledger/adjustments', reference: `dispute:${req.params.id}` }
          }
        });
      }
    }

    res.json({
      disputeCase: decided,
      ...(correction ? { correction } : {}),
      ...(adjustment ? { adjustment } : {})
    });
  } catch (error) {
    next(error);
  }
};

adminRouter.post(
  '/disputes/:id/decide',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  handleDisputeDecision
);

adminRouter.post(
  '/disputes/:id/decision',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  handleDisputeDecision
);

// ---------------------------------------------------------------------------
// Match evidence (GAME_OPERATIONS / SUPER_ADMIN) — contract §9:
// GET /admin/matches/{matchId}/evidence. Read-only replay/evidence view.
// ---------------------------------------------------------------------------
const MATCH_EVIDENCE_EVENT_CAP = 1000;

adminRouter.get(
  '/matches/:matchId/evidence',
  requirePermission(PERMISSIONS.MATCH_EVIDENCE_READ),
  async (req, res, next) => {
    try {
      const match = await prisma.match.findUnique({
        where: { id: req.params.matchId },
        include: {
          participants: {
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  username: true,
                  displayName: true,
                  avatar: true,
                  tier: true,
                  kycStatus: true,
                  isBanned: true
                }
              }
            }
          },
          stakeReservations: { orderBy: { createdAt: 'asc' } },
          settlements: { orderBy: { createdAt: 'asc' } },
          receipts: { orderBy: { createdAt: 'asc' } },
          gameEvents: { orderBy: { createdAt: 'asc' }, take: MATCH_EVIDENCE_EVENT_CAP },
          connectionEvents: { orderBy: { createdAt: 'asc' }, take: MATCH_EVIDENCE_EVENT_CAP },
          gameState: true,
          snapshots: { orderBy: { createdAt: 'asc' }, take: MATCH_EVIDENCE_EVENT_CAP }
        }
      });
      if (!match) return res.status(404).json({ error: 'Match not found' });

      const moves = await prisma.matchMove.findMany({
        where: { matchId: req.params.matchId },
        orderBy: { moveNumber: 'asc' },
        take: MATCH_EVIDENCE_EVENT_CAP,
        select: {
          moveNumber: true,
          playerId: true,
          fromSquare: true,
          toSquare: true,
          capturedSquares: true,
          isKingMove: true,
          path: true,
          clientMoveId: true,
          stateVersion: true,
          createdAt: true
        }
      });

      const disputes = await prisma.disputeCase.findMany({
        where: { matchId: req.params.matchId },
        orderBy: { createdAt: 'asc' },
        include: { evidence: { orderBy: { uploadedAt: 'asc' } } }
      });

      const corrections =
        typeof prisma.matchResultCorrection?.findMany === 'function'
          ? await prisma.matchResultCorrection.findMany({
              where: { matchId: req.params.matchId },
              orderBy: { createdAt: 'asc' }
            })
          : [];

      res.json({
        match,
        moves,
        disputes,
        resultCorrections: corrections,
        evidenceCaps: {
          moves: moves.length,
          gameEvents: match.gameEvents?.length ?? 0,
          connectionEvents: match.connectionEvents?.length ?? 0,
          snapshots: match.snapshots?.length ?? 0
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Risk & Safer Play (RISK_COMPLIANCE / SUPER_ADMIN)
// ---------------------------------------------------------------------------

const RISK_CASE_STATUS_LIST = ['OPEN', 'INVESTIGATING', 'ESCALATED', 'RESOLVED', 'DISMISSED'];

adminRouter.get(
  '/risk-events',
  requirePermission(PERMISSIONS.RISK_REVIEW),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { type, severity, userId } = req.query;
      const where = {
        ...(typeof userId === 'string' ? { userId } : {}),
        ...(typeof type === 'string' ? { type } : {}),
        ...(typeof severity === 'string' ? { severity } : {})
      };
      const skip = (page - 1) * limit;
      const [rows, total] = await Promise.all([
        prisma.riskEvent.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
          include: {
            user: { select: { id: true, email: true, username: true } }
          }
        }),
        prisma.riskEvent.count({ where })
      ]);
      res.json({ events: rows, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/risk-cases',
  requirePermission(PERMISSIONS.RISK_REVIEW),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status, search } = req.query;
      const data = await AdminService.listRiskCases({
        page,
        limit,
        status: typeof status === 'string' ? status : undefined,
        search: typeof search === 'string' ? search : undefined
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/risk-cases/:id',
  requirePermission(PERMISSIONS.RISK_REVIEW),
  async (req, res, next) => {
    try {
      const data = await AdminService.getRiskCaseDetail({ caseId: req.params.id });
      res.json(data);
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/risk-cases/:id/status',
  requirePermission(PERMISSIONS.RISK_REVIEW),
  async (req, res, next) => {
    try {
      const { status, assignedTo, resolutionNote } = req.body ?? {};
      if (!RISK_CASE_STATUS_LIST.includes(status)) {
        return res.status(400).json({ error: 'Invalid risk case status' });
      }
      const existing = await prisma.riskCase.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'Risk case not found' });

      let currentNotes = [];
      if (Array.isArray(existing.notes)) currentNotes = existing.notes;
      else if (existing.notes && typeof existing.notes === 'object') currentNotes = [existing.notes];

      const noteEntry = resolutionNote ? {
        id: `status-note-${Date.now()}`,
        authorId: req.user.id,
        actionType: status,
        note: resolutionNote.trim(),
        createdAt: new Date().toISOString()
      } : null;

      const updated = await prisma.riskCase.update({
        where: { id: req.params.id },
        data: {
          status,
          ...(typeof assignedTo === 'string' ? { assignedTo } : {}),
          ...(noteEntry ? { notes: [...currentNotes, noteEntry] } : {})
        }
      });
      await audit(req, 'risk-case.status', {
        targetType: 'risk-case',
        targetId: req.params.id,
        metadata: {
          status,
          assignedTo: typeof assignedTo === 'string' ? assignedTo : null,
          resolutionNote: resolutionNote ?? null
        }
      });
      res.json({ riskCase: updated });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.post(
  '/risk-cases/:id/notes',
  requirePermission(PERMISSIONS.RISK_REVIEW),
  async (req, res, next) => {
    try {
      const { note, actionType } = req.body ?? {};
      if (!note || typeof note !== 'string' || note.trim() === '') {
        return res.status(400).json({ error: 'note is required' });
      }
      const data = await AdminService.addRiskCaseNote({
        caseId: req.params.id,
        note,
        actionType: actionType || 'NOTE',
        authorId: req.user.id
      });
      await audit(req, 'risk-case.note', {
        targetType: 'risk-case',
        targetId: req.params.id,
        metadata: { actionType: actionType || 'NOTE' }
      });
      res.status(201).json(data);
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.get(
  '/safer-play/restrictions',
  requirePermission(PERMISSIONS.RISK_REVIEW),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { filter, search } = req.query;
      const data = await listSaferPlayRestrictions({
        page,
        limit,
        filter: typeof filter === 'string' ? filter : 'all',
        search: typeof search === 'string' ? search : null
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.post(
  '/users/:userId/restrictions',
  requirePermission(PERMISSIONS.SAFER_PLAY_LIFT),
  async (req, res, next) => {
    try {
      if (req.params.userId === req.user.id) {
        await audit(req, 'safer-play.self_action_blocked', {
          outcome: 'DENIED',
          targetType: 'user',
          targetId: req.params.userId
        });
        return res.status(403).json({
          error: 'Administrators cannot modify safer-play restrictions on their own account'
        });
      }
      const target = await prisma.user.findUnique({ where: { id: req.params.userId } });
      if (!target) return res.status(404).json({ error: 'User not found' });
      const {
        type,
        timeoutMinutes,
        timeoutUntil,
        selfExclusionDays,
        selfExcludedUntil,
        depositLimitMinorUnits,
        stakeLimitMinorUnits,
        reason
      } = req.body ?? {};

      const profile = await applyAdminSaferPlayRestriction(req.params.userId, {
        type,
        timeoutMinutes,
        timeoutUntil,
        selfExclusionDays,
        selfExcludedUntil,
        depositLimitMinorUnits,
        stakeLimitMinorUnits,
        reason,
        actorId: req.user.id
      });

      await audit(req, `safer-play.apply_${type?.toLowerCase() || 'restriction'}`, {
        targetType: 'user',
        targetId: req.params.userId,
        metadata: { type, reason, timeoutMinutes, selfExclusionDays, depositLimitMinorUnits, stakeLimitMinorUnits }
      });

      res.status(201).json({ profile, message: 'Safer play restriction applied successfully' });
    } catch (error) {
      if (
        error.name === 'InvalidRestrictionTypeError' ||
        error.name === 'InvalidTimeoutError' ||
        error.name === 'InvalidSelfExclusionError' ||
        error.name === 'InvalidAmountError'
      ) {
        return res.status(400).json({ error: error.message });
      }
      if (error.name === 'TimeoutShrinkError' || error.name === 'SelfExclusionShrinkError') {
        return res.status(409).json({ error: error.message });
      }
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Deposits / Top-Ups & Ledger Explorer (FINANCE / SUPER_ADMIN / AUDITOR)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/deposits',
  requirePermission(PERMISSIONS.WITHDRAWALS_READ),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status, gateway, userId, search } = req.query;
      const data = await AdminService.listDeposits({
        page,
        limit,
        status: typeof status === 'string' ? status : undefined,
        gateway: typeof gateway === 'string' ? gateway : undefined,
        userId: typeof userId === 'string' ? userId : undefined,
        search: typeof search === 'string' ? search : undefined
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/ledger/transactions',
  requirePermission(PERMISSIONS.WITHDRAWALS_READ),
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { type, excludeWithdrawals, userId, matchId, search } = req.query;
      const data = await AdminService.listLedgerTransactions({
        page,
        limit,
        type: typeof type === 'string' ? type : undefined,
        excludeWithdrawals: excludeWithdrawals !== 'false',
        userId: typeof userId === 'string' ? userId : undefined,
        matchId: typeof matchId === 'string' ? matchId : undefined,
        search: typeof search === 'string' ? search : undefined
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Ledger adjustments (FINANCE / SUPER_ADMIN)
// ---------------------------------------------------------------------------

adminRouter.post(
  '/ledger/adjustments',
  requirePermission(PERMISSIONS.LEDGER_ADJUST),
  async (req, res, next) => {
    try {
      const { userId, amountMinorUnits, direction, reason, reference } = req.body ?? {};
      if (!userId || !reference || typeof reference !== 'string' || reference.trim() === '') {
        return res.status(400).json({ error: 'userId and reference are required' });
      }
      if (typeof reason !== 'string' || reason.trim() === '') {
        return res.status(400).json({ error: 'reason is required for ledger adjustments' });
      }
      if (!['CREDIT', 'DEBIT'].includes(direction)) {
        return res.status(400).json({ error: 'direction must be CREDIT or DEBIT' });
      }
      const amount = parseMinorUnits(amountMinorUnits);
      if (amount === null || amount === 0n) {
        return res.status(400).json({ error: 'amountMinorUnits must be a positive minor-unit string' });
      }
      const maxCap = AdminService.getAdjustmentMaxMinorUnits();
      if (amount > maxCap) {
        return res.status(400).json({
          error: `amountMinorUnits exceeds the maximum single-adjustment cap (${maxCap.toString()})`
        });
      }
      if (userId === req.user.id) {
        await audit(req, 'ledger.adjustment', {
          targetType: 'user',
          targetId: userId,
          outcome: 'DENIED',
          metadata: { reason: 'self_adjustment_blocked', reference: reference.trim() }
        }).catch(() => {});
        return res.status(403).json({
          error: 'Administrators cannot post ledger adjustments to their own account'
        });
      }

      const target = await prisma.user.findUnique({ where: { id: userId } });
      if (!target) return res.status(404).json({ error: 'User not found' });

      const result = await AdminService.postAdjustment({
        userId,
        amountMinorUnits: amount,
        direction,
        reason: reason.trim(),
        reference: reference.trim(),
        actorId: req.user.id
      });

      if (result.status === 'PENDING_APPROVAL') {
        await audit(req, 'ledger.adjustment.proposed', {
          targetType: 'user',
          targetId: userId,
          metadata: {
            direction,
            amountMinorUnits: amount.toString(),
            reference: reference.trim(),
            reason: reason.trim(),
            status: 'PENDING_APPROVAL'
          }
        });
        return res.status(202).json({ status: 'PENDING_APPROVAL', adjustment: result });
      }

      await audit(req, 'ledger.adjustment', {
        targetType: 'user',
        targetId: userId,
        metadata: {
          direction,
          amountMinorUnits: amount.toString(),
          reference: reference.trim(),
          reason: reason.trim(),
          transactionId: result.transactionId
        }
      });
      res.status(201).json({ adjustment: result });
    } catch (error) {
      if (
        error.name === 'InvalidAmountError' ||
        error.name === 'LedgerAdjustmentReasonRequiredError' ||
        error.name === 'LedgerAdjustmentCapExceededError'
      ) {
        return res.status(400).json({ error: error.message });
      }
      if (error.name === 'LedgerSelfAdjustmentError') {
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'LedgerAdjustmentApprovalError') {
        return res.status(error.statusCode || 409).json({ error: error.message });
      }
      if (error.name === 'InsufficientFundsError') return res.status(422).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/ledger/adjustments/:reference/approve',
  requirePermission(PERMISSIONS.LEDGER_ADJUST),
  async (req, res, next) => {
    try {
      const reference = req.params.reference?.trim();
      const { note } = req.body ?? {};
      const result = await AdminService.approveAdjustment({
        reference,
        approverId: req.user.id,
        note: typeof note === 'string' ? note.trim() : null
      });
      await audit(req, 'ledger.adjustment.approve', {
        targetType: 'ledger-adjustment',
        targetId: reference,
        metadata: {
          reference,
          transactionId: result.transactionId,
          proposedBy: result.proposedBy,
          approvedBy: req.user.id,
          note: note ?? null
        }
      });
      res.status(201).json({ adjustment: result });
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'LedgerSelfAdjustmentError' || (error.name === 'LedgerAdjustmentApprovalError' && error.statusCode === 403)) {
        await audit(req, 'ledger.adjustment.approve', {
          targetType: 'ledger-adjustment',
          targetId: req.params.reference,
          outcome: 'DENIED',
          metadata: { reason: error.message }
        }).catch(() => {});
        return res.status(403).json({ error: error.message });
      }
      if (error.name === 'LedgerAdjustmentApprovalError') {
        return res.status(error.statusCode || 409).json({ error: error.message });
      }
      if (error.name === 'InsufficientFundsError') return res.status(422).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/ledger/adjustments/:reference/reject',
  requirePermission(PERMISSIONS.LEDGER_ADJUST),
  async (req, res, next) => {
    try {
      const reference = req.params.reference?.trim();
      const { reason } = req.body ?? {};
      const result = await AdminService.rejectAdjustment({
        reference,
        reviewerId: req.user.id,
        reason
      });
      await audit(req, 'ledger.adjustment.reject', {
        targetType: 'ledger-adjustment',
        targetId: reference,
        metadata: {
          reference,
          rejectedBy: req.user.id,
          reason
        }
      });
      res.json({ adjustment: result });
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'LedgerAdjustmentReasonRequiredError') return res.status(400).json({ error: error.message });
      if (error.name === 'LedgerAdjustmentApprovalError') {
        return res.status(error.statusCode || 409).json({ error: error.message });
      }
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Safer-play lifts (RISK_COMPLIANCE / SUPPORT / SUPER_ADMIN)
// ---------------------------------------------------------------------------

adminRouter.post(
  '/safer-play/:userId/clear-timeout',
  requirePermission(PERMISSIONS.SAFER_PLAY_LIFT),
  async (req, res, next) => {
    try {
      if (req.params.userId === req.user.id) {
        await audit(req, 'safer-play.clear-timeout.self_blocked', {
          outcome: 'DENIED',
          targetType: 'user',
          targetId: req.params.userId
        });
        return res.status(403).json({
          error: 'Administrators cannot lift safer-play restrictions on their own account'
        });
      }
      const target = await prisma.user.findUnique({ where: { id: req.params.userId } });
      if (!target) return res.status(404).json({ error: 'User not found' });
      const profile = await clearTimeoutByAdmin(req.params.userId, { actorId: req.user.id });
      await audit(req, 'safer-play.clear-timeout', {
        targetType: 'user',
        targetId: req.params.userId,
        metadata: { lifted: Boolean(profile) }
      });
      res.json({ lifted: Boolean(profile), profile });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.post(
  '/safer-play/:userId/end-self-exclusion',
  requirePermission(PERMISSIONS.SAFER_PLAY_LIFT),
  async (req, res, next) => {
    try {
      if (req.params.userId === req.user.id) {
        await audit(req, 'safer-play.end-self-exclusion.self_blocked', {
          outcome: 'DENIED',
          targetType: 'user',
          targetId: req.params.userId
        });
        return res.status(403).json({
          error: 'Administrators cannot lift safer-play restrictions on their own account'
        });
      }
      const target = await prisma.user.findUnique({ where: { id: req.params.userId } });
      if (!target) return res.status(404).json({ error: 'User not found' });
      const profile = await endSelfExclusionByAdmin(req.params.userId, { actorId: req.user.id });
      await audit(req, 'safer-play.end-self-exclusion', {
        targetType: 'user',
        targetId: req.params.userId,
        metadata: { lifted: Boolean(profile) }
      });
      res.json({ lifted: Boolean(profile), profile });
    } catch (error) {
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Match Operations (GAME_OPERATIONS / SUPER_ADMIN)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/matches',
  requireAnyAdminRole,
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status, search } = req.query;
      const data = await AdminService.listMatches({
        page,
        limit,
        status: typeof status === 'string' ? status : undefined,
        search: typeof search === 'string' ? search : undefined
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/matches/:id',
  requireAnyAdminRole,
  async (req, res, next) => {
    try {
      const data = await AdminService.getMatchDetail({ matchId: req.params.id });
      res.json(data);
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Support Case Management (SUPPORT / SUPER_ADMIN)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/support/cases',
  requireAnyAdminRole,
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { status, priority, category, search } = req.query;
      const data = await AdminService.listSupportCases({
        page,
        limit,
        status: typeof status === 'string' ? status : undefined,
        priority: typeof priority === 'string' ? priority : undefined,
        category: typeof category === 'string' ? category : undefined,
        search: typeof search === 'string' ? search : undefined
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/support/cases/:id',
  requireAnyAdminRole,
  async (req, res, next) => {
    try {
      const data = await AdminService.getSupportCaseDetail({ caseId: req.params.id });
      res.json(data);
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') {
        return res.status(404).json({ error: error.message });
      }
      next(error);
    }
  }
);

adminRouter.post(
  '/support/cases',
  requirePermission(PERMISSIONS.USERS_MANAGE),
  async (req, res, next) => {
    try {
      const { userId, subject, description, category, priority, relatedMatchId, relatedTransactionRef } = req.body ?? {};
      if (!userId || !subject || !description) {
        return res.status(400).json({ error: 'userId, subject, and description are required' });
      }
      const supportCase = await AdminService.createSupportCase({
        userId,
        subject,
        description,
        category,
        priority,
        relatedMatchId,
        relatedTransactionRef,
        createdBy: req.user.id
      });
      await audit(req, 'support.create_case', {
        targetType: 'support-case',
        targetId: supportCase.id,
        metadata: { reference: supportCase.reference, userId, category, priority }
      });
      res.status(201).json({ supportCase });
    } catch (error) {
      if (error.name === 'UserNotFoundError') return res.status(404).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.patch(
  '/support/cases/:id',
  requirePermission(PERMISSIONS.USERS_MANAGE),
  async (req, res, next) => {
    try {
      const { status, priority, assignedTo, resolutionNote, noteBody, note } = req.body ?? {};
      const resolvedNote = noteBody ?? note;
      const supportCase = await AdminService.updateSupportCase({
        caseId: req.params.id,
        status,
        priority,
        assignedTo,
        resolutionNote,
        noteBody: resolvedNote,
        adminId: req.user.id,
        adminEmail: req.user.email
      });
      await audit(req, 'support.update_case', {
        targetType: 'support-case',
        targetId: req.params.id,
        metadata: { status, priority, assignedTo, resolutionNote: resolutionNote ?? null }
      });
      res.json({ supportCase });
    } catch (error) {
      if (error.name === 'ResourceNotFoundError') return res.status(404).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/support/cases/:caseId/assign',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  async (req, res, next) => {
    try {
      const { assignedAdminUserId = null } = req.body ?? {};
      const updated = await assignSupportCase(req.params.caseId, assignedAdminUserId);
      await audit(req, 'support.assign', {
        targetType: 'support-case',
        targetId: req.params.caseId,
        metadata: { assignedAdminUserId }
      });
      res.json(updated);
    } catch (error) {
      if (error.name === 'SupportCaseNotFoundError') return res.status(404).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.post(
  '/support/cases/:caseId/transition',
  requirePermission(PERMISSIONS.DISPUTES_MANAGE),
  async (req, res, next) => {
    try {
      const { status, note = null } = req.body ?? {};
      const updated = await transitionSupportCase(req.params.caseId, { status, note });
      await audit(req, 'support.transition', {
        targetType: 'support-case',
        targetId: req.params.caseId,
        metadata: { status }
      });
      res.json(updated);
    } catch (error) {
      if (error.name === 'SupportCaseError') return res.status(400).json({ error: error.message });
      if (error.name === 'SupportCaseNotFoundError') return res.status(404).json({ error: error.message });
      if (error.name === 'SupportCaseClosedError') return res.status(409).json({ error: error.message });
      next(error);
    }
  }
);

adminRouter.get(
  '/notifications',
  requireAnyAdminRole,
  async (req, res, next) => {
    try {
      const parsed = parsePagination(req.query);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid pagination params' });
      const { page, limit } = parsed.data;
      const { userId, type, isRead, search } = req.query;

      const where = {};
      if (typeof userId === 'string' && userId.trim()) where.userId = userId.trim();
      if (typeof type === 'string' && type.trim()) where.type = type.trim();
      if (isRead === 'true') where.isRead = true;
      if (isRead === 'false') where.isRead = false;
      if (typeof search === 'string' && search.trim()) {
        const term = search.trim();
        where.OR = [
          { title: { contains: term, mode: 'insensitive' } },
          { message: { contains: term, mode: 'insensitive' } },
          { type: { contains: term, mode: 'insensitive' } },
          { user: { email: { contains: term, mode: 'insensitive' } } }
        ];
      }

      const skip = (page - 1) * limit;
      const [notifications, total] = await Promise.all([
        prisma.notification.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
          include: {
            user: {
              select: { id: true, email: true, username: true }
            }
          }
        }),
        prisma.notification.count({ where })
      ]);

      res.json({
        notifications,
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit))
      });
    } catch (error) {
      next(error);
    }
  }
);

// ---------------------------------------------------------------------------
// System Health (Sanitized metrics across all admin roles)
// ---------------------------------------------------------------------------

adminRouter.get(
  '/system/health',
  requireAnyAdminRole,
  async (_req, res, next) => {
    try {
      const health = await AdminService.getSystemHealth({
        dbp: prisma,
        redisClient: redis
      });
      res.json({ health });
    } catch (error) {
      next(error);
    }
  }
);