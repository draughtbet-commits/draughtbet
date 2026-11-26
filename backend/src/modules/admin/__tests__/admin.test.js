import { jest } from '@jest/globals';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';
// auth/service.js loads dotenv at import time; pin the JWT secret up front so
// middleware and token signing agree regardless of import ordering.
process.env.JWT_SECRET = 'unittest-admin-secret';

const mockPrisma = {
  $transaction: jest.fn(),
  $queryRaw: jest.fn().mockResolvedValue([{ id: 'la-1' }]),
  user: {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    count: jest.fn()
  },
  adminRoleAssignment: {
    findMany: jest.fn(),
    groupBy: jest.fn()
  },
  adminRole: {
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn()
  },
  disputeCase: {
    findMany: jest.fn(),
    count: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn()
  },
  disputeEvidence: {
    create: jest.fn()
  },
  match: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn()
  },
  matchMove: {
    findMany: jest.fn()
  },
  matchParticipant: {
    findUnique: jest.fn()
  },
  matchResultCorrection: {
    create: jest.fn(),
    findMany: jest.fn()
  },
  idempotencyRecord: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    deleteMany: jest.fn()
  },
  riskEvent: {
    findMany: jest.fn(),
    count: jest.fn()
  },
  riskCase: {
    findMany: jest.fn(),
    count: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn()
  },
  ledgerAccount: {
    findMany: jest.fn(),
    upsert: jest.fn()
  },
  ledgerEntry: {
    aggregate: jest.fn()
  },
  userSession: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn()
  },
  securityEvent: {
    create: jest.fn()
  },
  adminAuditLog: {
    findMany: jest.fn(),
    count: jest.fn()
  },
  verificationCase: {
    count: jest.fn(),
    findMany: jest.fn()
  },
  withdrawal: {
    count: jest.fn(),
    aggregate: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn()
  },
  supportCase: {
    findMany: jest.fn(),
    count: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn()
  },
  supportCaseNote: {
    create: jest.fn()
  }
};

jest.unstable_mockModule('../../../utils/db.js', () => ({ default: mockPrisma }));
jest.unstable_mockModule('../../../utils/logger.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.unstable_mockModule('../../withdrawal/service.js', () => ({
  WithdrawalService: jest.fn().mockImplementation(() => ({
    listAllWithdrawals: jest.fn(),
    getWithdrawal: jest.fn(),
    approveWithdrawal: jest.fn(),
    beginPayout: jest.fn(),
    reportPayoutResult: jest.fn(),
    rejectWithdrawal: jest.fn()
  })),
  WithdrawalNotFoundError: class WithdrawalNotFoundError extends Error {
    constructor(message) {
      super(message);
      this.name = 'WithdrawalNotFoundError';
    }
  },
  WithdrawalStateError: class WithdrawalStateError extends Error {
    constructor(message) {
      super(message);
      this.name = 'WithdrawalStateError';
    }
  },
  BankAccountRequiredError: class BankAccountRequiredError extends Error {
    constructor(message) {
      super(message);
      this.name = 'BankAccountRequiredError';
    }
  },
  PaymentGatewayError: class PaymentGatewayError extends Error {
    constructor(message) {
      super(message);
      this.name = 'PaymentGatewayError';
    }
  }
}));
jest.unstable_mockModule('../../verification/service.js', () => ({
  listVerificationCases: jest.fn(),
  getVerificationCaseDetail: jest.fn(),
  generateVerificationDocumentAccess: jest.fn(),
  requestAdditionalKycInfo: jest.fn(),
  approveVerificationCase: jest.fn(),
  rejectVerificationCase: jest.fn(),
  listCaseDocuments: jest.fn(),
  KYC_STATUSES: ['STARTED', 'PENDING', 'UNDER_REVIEW', 'REJECTED', 'EXPIRED', 'VERIFIED'],
  VerificationCaseNotFoundError: class VerificationCaseNotFoundError extends Error {
    constructor(message) {
      super(message);
      this.name = 'VerificationCaseNotFoundError';
    }
  },
  VerificationCaseNotReviewableError: class VerificationCaseNotReviewableError extends Error {
    constructor(message) {
      super(message);
      this.name = 'VerificationCaseNotReviewableError';
    }
  }
}));
jest.unstable_mockModule('../../saferPlay/service.js', () => ({
  clearTimeoutByAdmin: jest.fn(),
  endSelfExclusionByAdmin: jest.fn(),
  applyAdminSaferPlayRestriction: jest.fn(),
  listSaferPlayRestrictions: jest.fn()
}));
const mockRecordAdminAction = jest.fn().mockResolvedValue({ id: 'log-1' });
// auditFromRequest forwards into recordAdminAction (matching the real module),
// so assertions on recordAdminAction cover both the legacy admin `audit` helper
// and the new module-level auditFromRequest call sites.
const mockAuditFromRequest = jest.fn(async (req, action, opts = {}) => {
  await mockRecordAdminAction({
    adminId: req.user.id,
    action,
    outcome: opts.outcome ?? 'SUCCESS',
    targetType: opts.targetType ?? null,
    targetId: opts.targetId ?? null,
    metadata: opts.metadata ?? null,
    ip: req.ip,
    userAgent: req.get?.('user-agent') ?? null,
    requestId: req.id
  });
  return { id: 'log-1' };
});
jest.unstable_mockModule('../../audit/service.js', () => ({
  recordAdminAction: mockRecordAdminAction,
  auditFromRequest: mockAuditFromRequest,
  listAdminActions: jest.fn().mockResolvedValue({ logs: [], total: 0, page: 1, totalPages: 0 }),
  getAdminActionDetail: jest.fn().mockResolvedValue({ id: 'log-1', action: 'test' }),
  auditPagination: jest.fn(() => ({ page: 1, limit: 20 })),
  AUDIT_OUTCOMES: ['SUCCESS', 'FAILURE', 'DENIED']
}));
jest.unstable_mockModule('../../notification/service.js', () => ({
  NotificationService: { create: jest.fn().mockResolvedValue({ id: 'n1' }) }
}));

const { default: express } = await import('express');
const { default: request } = await import('supertest');
const { adminRouter } = await import('../controller.js');
const { AuthService } = await import('../../auth/service.js');
const { NotificationService } = await import('../../notification/service.js');

const app = express();
app.use(express.json());
app.use('/api/v1/admin', adminRouter);
app.use((err, _req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

const mockRedis = { set: jest.fn(), get: jest.fn(), del: jest.fn(), scanStream: jest.fn() };
mockRedis.get.mockResolvedValue('ng');

const auditModule = await import('../../audit/service.js');
const verificationModule = await import('../../verification/service.js');
const saferPlayModule = await import('../../saferPlay/service.js');
const { WithdrawalService } = await import('../../withdrawal/service.js');
// The controller builds its own singleton during module load; hold a stable
// reference because per-test mocks are cleared in beforeEach.
const controllerWithdrawal = WithdrawalService.mock.results[0].value;

AuthService.__setPrisma(mockPrisma);
AuthService.__setRedis(mockRedis);

const adminUser = { id: 'caller', email: 'admin@x', tier: 'unverified', isBanned: false, isAdmin: true };

// Every admin POST now requires an Idempotency-Key header (contract §9).
const OP_KEY = 'op-key-0001';

const asRole = async (name) => {
  mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([{ role: { name } }]);
  return (await AuthService.issueTokens('caller')).accessToken;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.user.findUnique.mockResolvedValue(adminUser);
  mockPrisma.user.findMany.mockResolvedValue([]);
  mockPrisma.user.count.mockResolvedValue(0);
  mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([]);
  mockPrisma.adminRoleAssignment.groupBy.mockResolvedValue([]);
  mockPrisma.disputeCase.findMany.mockResolvedValue([]);
  mockPrisma.disputeCase.count.mockResolvedValue(0);
  mockPrisma.riskEvent.findMany.mockResolvedValue([]);
  mockPrisma.riskEvent.count.mockResolvedValue(0);
  mockPrisma.riskCase.findMany.mockResolvedValue([]);
  mockPrisma.riskCase.count.mockResolvedValue(0);
  mockPrisma.user.count.mockResolvedValue(0);
  mockPrisma.match.count.mockResolvedValue(0);
  mockPrisma.match.findMany.mockResolvedValue([]);
  mockPrisma.match.findUnique.mockResolvedValue(null);
  mockPrisma.matchMove.findMany.mockResolvedValue([]);
  mockPrisma.matchResultCorrection.findMany.mockResolvedValue([]);
  mockPrisma.matchParticipant.findUnique.mockResolvedValue(null);
  mockPrisma.verificationCase.count.mockResolvedValue(0);
  mockPrisma.verificationCase.findMany.mockResolvedValue([]);
  mockPrisma.withdrawal.count.mockResolvedValue(0);
  mockPrisma.withdrawal.aggregate.mockResolvedValue({ _sum: { amountMinorUnits: 0n } });
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  mockPrisma.withdrawal.findFirst.mockResolvedValue(null);
  mockPrisma.supportCase.findMany.mockResolvedValue([]);
  mockPrisma.supportCase.count.mockResolvedValue(0);
  mockPrisma.supportCase.findFirst.mockResolvedValue(null);
  mockPrisma.adminAuditLog.findMany.mockResolvedValue([]);
  mockPrisma.idempotencyRecord.findUnique.mockResolvedValue(null);
  mockPrisma.idempotencyRecord.create.mockResolvedValue({ id: 'ir-1', result: null });
  mockPrisma.idempotencyRecord.update.mockResolvedValue({ id: 'ir-1' });
  mockPrisma.idempotencyRecord.delete.mockResolvedValue({ id: 'ir-1' });
  mockPrisma.idempotencyRecord.deleteMany.mockResolvedValue({ count: 1 });
  mockPrisma.$transaction.mockImplementation(async (fn) => (typeof fn === 'function' ? fn(mockPrisma) : undefined));
  verificationModule.approveVerificationCase.mockResolvedValue(null);
  verificationModule.rejectVerificationCase.mockResolvedValue(null);
  saferPlayModule.clearTimeoutByAdmin.mockResolvedValue(null);
  saferPlayModule.endSelfExclusionByAdmin.mockResolvedValue(null);
});

describe('admin RBAC gating', () => {
  it('denies a caller with no roles and audits the denial', async () => {
    const token = (await AuthService.issueTokens('caller')).accessToken;

    const res = await request(app)
      .get('/api/v1/admin/withdrawals')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Insufficient admin permission');
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'permission.denied:withdrawals.read', outcome: 'DENIED' })
    );
  });

  it('lets a READ_ONLY_AUDITOR list but not process withdrawals', async () => {
    const token = await asRole('READ_ONLY_AUDITOR');
    controllerWithdrawal.listAllWithdrawals.mockResolvedValue({ withdrawals: [], total: 0, page: 1, totalPages: 0 });

    const list = await request(app).get('/api/v1/admin/withdrawals').set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);

    const approve = await request(app)
      .post('/api/v1/admin/withdrawals/wd-1/approve')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY);
    expect(approve.status).toBe(403);
  });

  it('lets FINANCE approve a withdrawal and writes a SUCCESS audit row', async () => {
    const token = await asRole('FINANCE');
    controllerWithdrawal.approveWithdrawal.mockResolvedValue({ id: 'wd-1', status: 'APPROVED' });

    const res = await request(app)
      .post('/api/v1/admin/withdrawals/wd-1/approve')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY);

    expect(res.status).toBe(200);
    expect(res.body.withdrawal.status).toBe('APPROVED');
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'withdrawal.approve', targetType: 'withdrawal', targetId: 'wd-1' })
    );
  });

  it('keeps role grants exclusive to SUPER_ADMIN', async () => {
    const token = await asRole('FINANCE');
    const res = await request(app)
      .post('/api/v1/admin/roles/assign')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ userId: 'u9', roleName: 'SUPPORT' });
    expect(res.status).toBe(403);
  });
});

describe('admin roles routes', () => {
  it('lists the six roles with their permission lenses', async () => {
    const token = await asRole('SUPER_ADMIN');
    const res = await request(app).get('/api/v1/admin/roles').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.roles.map((r) => r.name)).toEqual([
      'SUPER_ADMIN',
      'FINANCE',
      'RISK_COMPLIANCE',
      'SUPPORT',
      'GAME_OPERATIONS',
      'READ_ONLY_AUDITOR'
    ]);
    expect(res.body.roles.find((r) => r.name === 'FINANCE').permissions).toContain('withdrawals.process');
    expect(res.body.roles.find((r) => r.name === 'SUPPORT').permissions).not.toContain('roles.admin');
  });

  it('assigns a role to an existing user with an audit row', async () => {
    const token = await asRole('SUPER_ADMIN');
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(adminUser)
      .mockResolvedValueOnce({ id: 'u9' });
    mockPrisma.adminRole.upsert = jest.fn().mockResolvedValue({ id: 'r2', name: 'SUPPORT' });
    mockPrisma.adminRole.findUniqueOrThrow.mockResolvedValue({ id: 'r2', name: 'SUPPORT' });
    mockPrisma.adminRoleAssignment.upsert = jest.fn().mockResolvedValue({ id: 'asn-1' });

    const res = await request(app)
      .post('/api/v1/admin/roles/assign')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ userId: 'u9', roleName: 'SUPPORT' });

    expect(res.status).toBe(201);
    expect(res.body.roleName).toBe('SUPPORT');
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'role.assign', targetId: 'u9' })
    );
  });

  it('rejects assigning an unknown role', async () => {
    const token = await asRole('SUPER_ADMIN');
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(adminUser)
      .mockResolvedValueOnce({ id: 'u9' });

    const res = await request(app)
      .post('/api/v1/admin/roles/assign')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ userId: 'u9', roleName: 'OVERLORD' });

    expect(res.status).toBe(400);
  });
});

describe('admin ledger adjustments', () => {
  it('rejects a missing reference, missing reason, and a bad direction', async () => {
    const token = await asRole('FINANCE');
    const missing = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ userId: 'u1', amountMinorUnits: '1000', direction: 'CREDIT', reason: 'test reason' });
    expect(missing.status).toBe(400);

    const missingReason = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${token}`)
      .send({ userId: 'u1', amountMinorUnits: '1000', direction: 'CREDIT', reference: 'r-no-reason' });
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.error).toMatch(/reason is required/i);

    const badDir = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ userId: 'u1', amountMinorUnits: '1000', direction: 'SIDEWAYS', reference: 'r-1', reason: 'test reason' });
    expect(badDir.status).toBe(400);
  });

  it('FIN-02: blocks self-adjustment (admin adjusting their own userId) with 403 and DENIED audit log', async () => {
    const token = await asRole('FINANCE');
    const res = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${token}`)
      .send({
        userId: 'caller',
        amountMinorUnits: '10000',
        direction: 'CREDIT',
        reference: 'r-self-1',
        reason: 'Self credit attempt'
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/own account/i);
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ledger.adjustment',
        outcome: 'DENIED',
        targetId: 'caller'
      })
    );
  });

  it('FIN-02: enforces configurable per-adjustment cap (default 100,000,000 kobo / ₦1,000,000)', async () => {
    const token = await asRole('FINANCE');
    const overDefaultCap = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${token}`)
      .send({
        userId: 'u1',
        amountMinorUnits: '100000001',
        direction: 'CREDIT',
        reference: 'r-cap-1',
        reason: 'Over 1M Naira cap'
      });
    expect(overDefaultCap.status).toBe(400);
    expect(overDefaultCap.body.error).toMatch(/maximum single-adjustment cap/i);
  });

  it('FIN-02: enforces Maker-Checker approval above threshold (default 5,000,000 kobo / ₦50,000)', async () => {
    const { AdminService } = await import('../service.js');
    AdminService.clearPendingAdjustments();

    const proposerToken = await asRole('FINANCE');
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(adminUser)
      .mockResolvedValueOnce({ id: 'u1' });

    // 1. Propose ₦60,000 (6,000,000 kobo > 5,000,000 threshold) -> 202 PENDING_APPROVAL
    const proposed = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${proposerToken}`)
      .send({
        userId: 'u1',
        amountMinorUnits: '6000000',
        direction: 'CREDIT',
        reference: 'r-mc-60k',
        reason: 'High-value dispute compensation'
      });
    expect(proposed.status).toBe(202);
    expect(proposed.body.status).toBe('PENDING_APPROVAL');
    expect(proposed.body.adjustment.proposedBy).toBe('caller');

    // 2. Proposer attempting to self-approve -> 403 Maker-Checker violation
    const selfApprove = await request(app)
      .post('/api/v1/admin/ledger/adjustments/r-mc-60k/approve')
      .set('Authorization', `Bearer ${proposerToken}`)
      .send({ note: 'Self-approve attempt' });
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.body.error).toMatch(/Maker-Checker violation/i);

    // 3. Independent second admin approves -> executes ledger posting and returns 201
    const spy = jest.spyOn(AdminService, 'postAdjustment').mockResolvedValueOnce({
      status: 'COMPLETED',
      transactionId: 'ltx-approved-1',
      reference: 'r-mc-60k',
      direction: 'CREDIT',
      proposedBy: 'caller',
      approvedBy: 'checker-2',
      available: '6000000'
    });

    const checkerUser = { id: 'checker-2', email: 'checker2@draughtbet.com', isBanned: false };
    const { AuthService } = await import('../../auth/service.js');
    const { accessToken: checkerToken } = await AuthService.issueTokens('checker-2');
    mockPrisma.user.findUnique.mockResolvedValueOnce(checkerUser);
    mockPrisma.adminRoleAssignment.findMany.mockResolvedValueOnce([
      { role: { name: 'SUPER_ADMIN' } }
    ]);

    const approved = await request(app)
      .post('/api/v1/admin/ledger/adjustments/r-mc-60k/approve')
      .set('Authorization', `Bearer ${checkerToken}`)
      .send({ note: 'Verified supporting dispute evidence' });
    expect(approved.status).toBe(201);
    expect(approved.body.adjustment.transactionId).toBe('ltx-approved-1');
    spy.mockRestore();
  });

  it('maps an overdraft to 422 while leaving the books untouched', async () => {
    const token = await asRole('FINANCE');
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(adminUser)
      .mockResolvedValueOnce({ id: 'u1' });

    const { AdminService } = await import('../service.js');
    jest
      .spyOn(AdminService, 'postAdjustment')
      .mockRejectedValueOnce({ name: 'InsufficientFundsError', message: 'Insufficient funds' });

    const res = await request(app)
      .post('/api/v1/admin/ledger/adjustments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ userId: 'u1', amountMinorUnits: '1000', direction: 'DEBIT', reference: 'r-9', reason: 'overdraft test' });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Insufficient funds');
  });
});

describe('admin KYC review', () => {
  it('lists verification cases at the renamed /kyc/cases surface', async () => {
    const token = await asRole('RISK_COMPLIANCE');
    verificationModule.listVerificationCases.mockResolvedValue({
      cases: [{ id: 'vc-1', status: 'PENDING' }],
      total: 1,
      page: 1,
      totalPages: 1
    });

    const res = await request(app).get('/api/v1/admin/kyc/cases').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(verificationModule.listVerificationCases).toHaveBeenCalled();
  });

  it('approves a case via the decision endpoint, audits and reports the result', async () => {
    const token = await asRole('RISK_COMPLIANCE');
    verificationModule.approveVerificationCase.mockResolvedValue({
      case: { id: 'vc-1', status: 'VERIFIED' },
      replayed: false
    });

    const res = await request(app)
      .post('/api/v1/admin/kyc/cases/vc-1/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ decision: 'APPROVE', note: 'documents match' });

    expect(res.status).toBe(200);
    expect(res.body.verificationCase.status).toBe('VERIFIED');
    expect(verificationModule.approveVerificationCase).toHaveBeenCalledWith(
      'vc-1',
      expect.objectContaining({ adminId: 'caller' })
    );
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'verification.approve', targetId: 'vc-1' })
    );
  });

  it('maps not-found and non-reviewable errors to 404 and 409', async () => {
    const token = await asRole('RISK_COMPLIANCE');
    verificationModule.approveVerificationCase
      .mockRejectedValueOnce({ name: 'VerificationCaseNotFoundError', message: 'Verification case not found' });

    const notFound = await request(app)
      .post('/api/v1/admin/kyc/cases/nope/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ decision: 'APPROVE' });
    expect(notFound.status).toBe(404);

    verificationModule.approveVerificationCase
      .mockRejectedValueOnce({ name: 'VerificationCaseNotReviewableError', message: 'Locked' });
    const locked = await request(app)
      .post('/api/v1/admin/kyc/cases/x/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ decision: 'APPROVE' });
    expect(locked.status).toBe(409);
  });

  it('rejects a case with a default reason when none is supplied', async () => {
    const token = await asRole('RISK_COMPLIANCE');
    verificationModule.rejectVerificationCase.mockResolvedValue({
      case: { id: 'vc-2', status: 'REJECTED' },
      replayed: false
    });

    const res = await request(app)
      .post('/api/v1/admin/kyc/cases/vc-2/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ decision: 'REJECT' });

    expect(res.status).toBe(200);
    expect(verificationModule.rejectVerificationCase).toHaveBeenCalledWith(
      'vc-2',
      expect.objectContaining({ reason: 'Rejected by operator' })
    );
  });

  it('rejects an invalid decision value and a missing Idempotency-Key', async () => {
    const token = await asRole('RISK_COMPLIANCE');
    const bad = await request(app)
      .post('/api/v1/admin/kyc/cases/vc-1/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ decision: 'MAYBE' });
    expect(bad.status).toBe(400);

    const noKey = await request(app)
      .post('/api/v1/admin/kyc/cases/vc-1/decision')
      .set('Authorization', `Bearer ${token}`)
      .send({ decision: 'APPROVE' });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('admin disputes', () => {
  it('lists disputes resolving raiser emails', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.disputeCase.findMany.mockResolvedValue([
      { id: 'd1', raisedBy: 'u-raiser', evidence: [], match: null }
    ]);
    mockPrisma.disputeCase.count.mockResolvedValue(1);
    mockPrisma.user.findMany.mockResolvedValue([{ id: 'u-raiser', email: 'raiser@x' }]);

    const res = await request(app).get('/api/v1/admin/disputes').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.disputes[0].raisedByEmail).toBe('raiser@x');
  });

  it('decides an open dispute with an audit row', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.disputeCase.findUnique.mockResolvedValue({ id: 'd1', status: 'OPEN' });
    mockPrisma.disputeCase.update.mockResolvedValue({
      id: 'd1',
      matchId: 'm1',
      raisedBy: 'u-raiser',
      status: 'RESOLVED',
      decidedBy: 'caller'
    });

    const res = await request(app)
      .post('/api/v1/admin/disputes/d1/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ status: 'RESOLVED', resolution: 'Refund issued' });

    expect(res.status).toBe(200);
    expect(mockPrisma.disputeCase.update).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: expect.objectContaining({ status: 'RESOLVED', decidedBy: 'caller', decidedAt: expect.any(Date) })
    });
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'dispute.decide' })
    );
    expect(NotificationService.create).toHaveBeenCalledWith(
      'u-raiser',
      'DISPUTE_RESOLVED',
      'Dispute Resolved',
      expect.stringContaining('Refund issued'),
      expect.stringMatching(/^\/profile\/dispute-status\?id=d1&match=m1$/),
      'm1'
    );
  });

  it('writes an append-only result correction and posts the money adjustment as a separate transaction', async () => {
    const token = await asRole('SUPER_ADMIN');
    mockPrisma.disputeCase.findUnique.mockResolvedValue({
      id: 'd1',
      status: 'OPEN',
      matchId: 'm1',
      match: { winnerId: 'p1', endReason: 'capture_win' }
    });
    mockPrisma.disputeCase.update.mockResolvedValue({ id: 'd1', status: 'RESOLVED' });
    mockPrisma.matchResultCorrection.create.mockResolvedValue({ id: 'c1' });

    const { AdminService } = await import('../service.js');
    const adjSpy = jest
      .spyOn(AdminService, 'postAdjustment')
      .mockResolvedValue({ transactionId: 'tx-1', reference: 'dispute:d1', direction: 'CREDIT', available: '50000' });

    const res = await request(app)
      .post('/api/v1/admin/disputes/d1/decide')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({
        status: 'RESOLVED',
        resolution: 'Wrong winner adjudicated',
        resultCorrection: { winnerId: 'p2', endReason: 'admin_decision' },
        moneyAdjustment: { userId: 'p2', amountMinorUnits: '50000', direction: 'CREDIT' }
      });

    expect(res.status).toBe(200);
    expect(mockPrisma.matchResultCorrection.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        matchId: 'm1',
        disputeCaseId: 'd1',
        priorWinnerId: 'p1',
        correctedWinnerId: 'p2',
        priorEndReason: 'capture_win',
        correctedEndReason: 'admin_decision',
        decidedBy: 'caller'
      })
    });
    expect(adjSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'p2', reference: 'dispute:d1', actorId: 'caller' })
    );
  });

  it('denies SUPPORT a disputed payout money adjustment (needs ledger.adjust)', async () => {
    const token = await asRole('SUPPORT');
    const res = await request(app)
      .post('/api/v1/admin/disputes/d1/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({
        status: 'RESOLVED',
        resolution: 'Refund',
        moneyAdjustment: { userId: 'p2', amountMinorUnits: '1000', direction: 'CREDIT' }
      });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('fails the money adjustment to 422 but records that the decision is already saved', async () => {
    const token = await asRole('SUPER_ADMIN');
    mockPrisma.disputeCase.findUnique.mockResolvedValue({
      id: 'd1',
      status: 'OPEN',
      matchId: 'm1',
      match: { winnerId: 'p1', endReason: 'capture_win' }
    });
    mockPrisma.disputeCase.update.mockResolvedValue({ id: 'd1', status: 'RESOLVED' });

    const { AdminService } = await import('../service.js');
    jest
      .spyOn(AdminService, 'postAdjustment')
      .mockRejectedValueOnce({ name: 'InsufficientFundsError', message: 'Insufficient funds' });

    const res = await request(app)
      .post('/api/v1/admin/disputes/d1/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({
        status: 'RESOLVED',
        resolution: 'Refund',
        moneyAdjustment: { userId: 'p2', amountMinorUnits: '1000', direction: 'DEBIT' }
      });

    expect(res.status).toBe(422);
    expect(res.body.error.decisionRecorded).toBe(true);
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ledger.adjustment', outcome: 'FAILURE' })
    );
  });

  it('refuses to re-decide a closed dispute', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.disputeCase.findUnique.mockResolvedValue({ id: 'd1', status: 'RESOLVED' });

    const res = await request(app)
      .post('/api/v1/admin/disputes/d1/decision')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ status: 'RESOLVED', resolution: 'Again' });

    expect(res.status).toBe(409);
    expect(mockPrisma.disputeCase.update).not.toHaveBeenCalled();
  });

  it('requires a legal evidence type before attaching', async () => {
    const token = await asRole('SUPPORT');
    const res = await request(app)
      .post('/api/v1/admin/disputes/d1/evidence')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ type: 'MOVIE', url: 'https://example.com/x.png' });
    expect(res.status).toBe(400);
  });
});

describe('admin safer-play lifts', () => {
  it('clears a timeout but 404s a missing user first', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.user.findUnique.mockResolvedValueOnce(adminUser).mockResolvedValueOnce({ id: 'u1' });
    saferPlayModule.clearTimeoutByAdmin.mockResolvedValue({ userId: 'u1', timeoutUntil: null });

    const res = await request(app)
      .post('/api/v1/admin/safer-play/u1/clear-timeout')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY);

    expect(res.status).toBe(200);
    expect(res.body.lifted).toBe(true);

    mockPrisma.user.findUnique.mockResolvedValueOnce(adminUser).mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/admin/safer-play/ghost/clear-timeout')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY);
    expect(missing.status).toBe(404);
  });
});

describe('admin risk review', () => {
  it('lets RISK_COMPLIANCE read risk events but keeps SUPPORT out', async () => {
    const riskToken = await asRole('RISK_COMPLIANCE');
    const ok = await request(app).get('/api/v1/admin/risk-events').set('Authorization', `Bearer ${riskToken}`);
    expect(ok.status).toBe(200);

    const supportToken = await asRole('SUPPORT');
    const denied = await request(app).get('/api/v1/admin/risk-events').set('Authorization', `Bearer ${supportToken}`);
    expect(denied.status).toBe(403);
  });

  it('rejects an unknown risk case status', async () => {
    const token = await asRole('RISK_COMPLIANCE');
    const res = await request(app)
      .post('/api/v1/admin/risk-cases/rc-1/status')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', OP_KEY)
      .send({ status: 'EXPLODED' });
    expect(res.status).toBe(400);
  });
});

describe('admin dashboard summary (Module A)', () => {
  it('returns operational counts and masks financials for SUPPORT', async () => {
    mockPrisma.user.count.mockResolvedValueOnce(50).mockResolvedValueOnce(45).mockResolvedValueOnce(5);
    mockPrisma.match.count.mockResolvedValueOnce(100).mockResolvedValueOnce(10).mockResolvedValueOnce(90);
    mockPrisma.disputeCase.count.mockResolvedValueOnce(2);
    mockPrisma.verificationCase.count.mockResolvedValueOnce(4);
    mockPrisma.riskCase.count.mockResolvedValueOnce(1);
    mockPrisma.adminAuditLog.findMany.mockResolvedValueOnce([]);

    const token = await asRole('SUPPORT');
    const res = await request(app)
      .get('/api/v1/admin/dashboard/summary')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.summary.players.total).toBe(50);
    expect(res.body.summary.matches.total).toBe(100);
    expect(res.body.summary.compliance.pendingKyc).toBe(4);
    expect(res.body.summary.financials).toBeNull();
  });

  it('includes financial totals when accessed by FINANCE', async () => {
    mockPrisma.user.count.mockResolvedValueOnce(50).mockResolvedValueOnce(45).mockResolvedValueOnce(5);
    mockPrisma.match.count.mockResolvedValueOnce(100).mockResolvedValueOnce(10).mockResolvedValueOnce(90);
    mockPrisma.disputeCase.count.mockResolvedValueOnce(2);
    mockPrisma.verificationCase.count.mockResolvedValueOnce(4);
    mockPrisma.riskCase.count.mockResolvedValueOnce(1);
    mockPrisma.adminAuditLog.findMany.mockResolvedValueOnce([]);
    mockPrisma.withdrawal.count.mockResolvedValueOnce(3).mockResolvedValueOnce(15);
    mockPrisma.withdrawal.aggregate
      .mockResolvedValueOnce({ _sum: { amountMinorUnits: 300000n } })
      .mockResolvedValueOnce({ _sum: { amountMinorUnits: 1500000n } });

    const token = await asRole('FINANCE');
    const res = await request(app)
      .get('/api/v1/admin/dashboard/summary')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.summary.financials).not.toBeNull();
    expect(res.body.summary.financials.pendingWithdrawalsCount).toBe(3);
    expect(res.body.summary.financials.pendingWithdrawalsAmountMinorUnits).toBe('300000');
    expect(res.body.summary.financials.currency).toBe('NGN');
  });

  it('denies dashboard summary to a non-admin account', async () => {
    mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([]);
    const { accessToken } = await AuthService.issueTokens('regular-player-1');
    const res = await request(app)
      .get('/api/v1/admin/dashboard/summary')
      .set('Authorization', `Bearer ${accessToken}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Account does not have admin privileges');
  });
});

describe('admin player management (Module B)', () => {
  it('lists players with search and pagination for any admin role', async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([
      { id: 'u1', email: 'p1@test.com', username: 'player1', tier: 'AMATEUR', kycStatus: 'VERIFIED', isBanned: false, createdAt: new Date() }
    ]);
    mockPrisma.user.count.mockResolvedValueOnce(1);

    const token = await asRole('SUPPORT');
    const res = await request(app)
      .get('/api/v1/admin/users?page=1&limit=10&search=player1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.users).toHaveLength(1);
    expect(res.body.total).toBe(1);
    expect(res.body.page).toBe(1);
  });

  it('returns player details with safe fields', async () => {
    mockPrisma.user.findUnique.mockImplementation(async ({ where }) => {
      if (where.id === 'caller') return adminUser;
      if (where.id === 'target-1') {
        return {
          id: 'target-1',
          email: 'target@test.com',
          username: 'targetPlayer',
          phone: '+2348011111111',
          kycStatus: 'VERIFIED',
          isBanned: false,
          isAdmin: false,
          createdAt: new Date(),
          saferPlayProfile: null,
          saferPlayEvents: [],
          verificationCases: [],
          sessions: [],
          devices: []
        };
      }
      return null;
    });

    const token = await asRole('SUPPORT');
    const res = await request(app)
      .get('/api/v1/admin/users/target-1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('target@test.com');
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(res.body.user.financials).toBeNull();
  });

  it('returns 404 when player does not exist', async () => {
    mockPrisma.user.findUnique.mockImplementation(async ({ where }) => {
      if (where.id === 'caller') return adminUser;
      return null;
    });

    const token = await asRole('SUPPORT');
    const res = await request(app)
      .get('/api/v1/admin/users/non-existent-user')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  });

  it('stores a newly registered player and retrieves them immediately in the admin directory without excluding KYC NONE accounts', async () => {
    const store = [];
    mockPrisma.$transaction.mockImplementation(async (cb) => cb(mockPrisma));
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'la-1' }]);
    mockPrisma.user.create.mockImplementation(async ({ data }) => {
      const created = {
        id: 'new-player-1',
        email: data.email,
        phone: data.phone,
        username: data.username,
        fullName: data.fullName,
        tier: 'AMATEUR',
        kycStatus: 'NONE',
        ageVerified: data.ageVerified,
        countryCode: data.countryCode,
        isBanned: data.isBanned,
        isAdmin: false,
        createdAt: new Date(),
        wallet: { id: 'wal-1', currency: 'NGN' }
      };
      store.unshift(created);
      return created;
    });

    mockRedis.get.mockResolvedValueOnce('NG');
    const registered = await AuthService.register({
      email: 'NewPlayer@Example.com',
      phone: '08012345678',
      username: 'newbie_draught',
      fullName: 'New Draught Player',
      address: '12 Marina Road, Lagos',
      password: 'Password123',
      dateOfBirth: '1998-05-15',
      fingerprintHash: 'fp-1',
      countryCode: 'NG',
      geoBinding: 'geo-bind-123456'
    });

    // 1. Newly registered player stored with normalized email and unverified KYC status (NONE)
    expect(registered.id).toBe('new-player-1');
    expect(registered.email).toBe('newplayer@example.com');
    expect(registered.kycStatus).toBe('NONE');
    expect(registered.isBanned).toBe(false);

    // 2 & 3 & 4. Admin directory retrieves the unverified newly registered player on page 1 sorted newest-first
    mockPrisma.user.findMany.mockImplementation(async ({ where, orderBy }) => {
      expect(where).toEqual({});
      expect(orderBy).toEqual({ createdAt: 'desc' });
      return store;
    });
    mockPrisma.user.count.mockImplementation(async () => store.length);

    const token = await asRole('SUPER_ADMIN');
    const dirRes = await request(app)
      .get('/api/v1/admin/users?page=1&limit=15')
      .set('Authorization', `Bearer ${token}`);

    expect(dirRes.status).toBe(200);
    expect(dirRes.body.users).toHaveLength(1);
    expect(dirRes.body.users[0].id).toBe('new-player-1');
    expect(dirRes.body.users[0].email).toBe('newplayer@example.com');
    expect(dirRes.body.users[0].kycStatus).toBe('NONE');
    expect(dirRes.body.total).toBe(1);
    expect(dirRes.body.totalPages).toBe(1);
  });

  it('locates newly registered players via search across email, username, fullName, phone, displayName, and id', async () => {
    const newPlayer = {
      id: 'new-player-2',
      email: 'chukwu@draughtbet.com',
      username: 'chukwu_king',
      fullName: 'Chukwuemeka Obi',
      phone: '+2348099887766',
      tier: 'AMATEUR',
      kycStatus: 'NONE',
      ageVerified: true,
      countryCode: 'NG',
      isBanned: false,
      isAdmin: false,
      createdAt: new Date()
    };
    mockPrisma.user.findMany.mockResolvedValueOnce([newPlayer]);
    mockPrisma.user.count.mockResolvedValueOnce(1);

    const token = await asRole('GAME_OPERATIONS');
    const res = await request(app)
      .get('/api/v1/admin/users?page=1&limit=15&search=chukwu_king')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.users).toHaveLength(1);
    expect(res.body.users[0].username).toBe('chukwu_king');
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { id: { contains: 'chukwu_king', mode: 'insensitive' } },
            { email: { contains: 'chukwu_king', mode: 'insensitive' } },
            { username: { contains: 'chukwu_king', mode: 'insensitive' } },
            { fullName: { contains: 'chukwu_king', mode: 'insensitive' } },
            { displayName: { contains: 'chukwu_king', mode: 'insensitive' } },
            { phone: { contains: 'chukwu_king', mode: 'insensitive' } }
          ]
        }
      })
    );
  });

  it('enforces suspension, KYC, and unauthorized access boundaries on the player directory', async () => {
    // 6. Unauthorized non-admin player is denied (403)
    mockPrisma.adminRoleAssignment.findMany.mockResolvedValueOnce([]);
    const { accessToken: playerToken } = await AuthService.issueTokens('regular-player-99');
    const deniedRes = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${playerToken}`);
    expect(deniedRes.status).toBe(403);

    // 7. Existing suspension (isBanned) and KYC (kycStatus) filters pass accurate predicates
    const adminToken = await asRole('RISK_COMPLIANCE');
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    mockPrisma.user.count.mockResolvedValueOnce(0);

    const filteredRes = await request(app)
      .get('/api/v1/admin/users?page=1&limit=15&isBanned=false&kycStatus=NONE')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(filteredRes.status).toBe(200);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isBanned: false, kycStatus: 'NONE' }
      })
    );
  });
});

describe('admin withdrawal details (Module C)', () => {
  it('returns withdrawal detail with audit history for FINANCE', async () => {
    controllerWithdrawal.getWithdrawal.mockResolvedValueOnce({
      id: 'wd-detail-1',
      userId: 'u-1',
      amountMinorUnits: '50000',
      currency: 'NGN',
      reference: 'REF-WD-1',
      gateway: 'PAYSTACK',
      status: 'PENDING_REVIEW',
      user: { id: 'u-1', email: 'u1@test.com' },
      bankAccount: { bankName: 'Access Bank', accountNumber: '0123456789' }
    });
    mockPrisma.adminAuditLog.findMany.mockResolvedValueOnce([
      { id: 'audit-1', action: 'withdrawal.approve', outcome: 'SUCCESS', createdAt: new Date() }
    ]);

    const token = await asRole('FINANCE');
    const res = await request(app)
      .get('/api/v1/admin/withdrawals/wd-detail-1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.withdrawal.id).toBe('wd-detail-1');
    expect(res.body.withdrawal.bankAccount.bankName).toBe('Access Bank');
    expect(res.body.withdrawal.auditHistory).toHaveLength(1);
  });

  it('rejects withdrawal detail request if role lacks withdrawals.read (e.g. SUPPORT)', async () => {
    const token = await asRole('SUPPORT');
    const res = await request(app)
      .get('/api/v1/admin/withdrawals/wd-detail-1')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Insufficient admin permission');
  });
});

describe('admin support cases (Module D)', () => {
  it('returns a valid 200 empty response when there are no support cases', async () => {
    mockPrisma.supportCase.findMany.mockResolvedValueOnce([]);
    mockPrisma.supportCase.count.mockResolvedValueOnce(0);

    const token = await asRole('SUPPORT');
    const res = await request(app)
      .get('/api/v1/admin/support/cases?page=1&limit=10')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.cases).toEqual([]);
    expect(res.body.total).toBe(0);
    expect(res.body.page).toBe(1);
    expect(res.body.totalPages).toBe(1);
  });

  it('lists existing support cases and handles pagination, empty search, and null optional relations', async () => {
    const token = await asRole('SUPPORT');

    // 1. Existing cases including one with null optional user/notes relations
    mockPrisma.supportCase.findMany.mockResolvedValueOnce([
      {
        id: 'sc-1',
        reference: 'SUP-1001',
        userId: 'u-1',
        subject: 'Deposit delay',
        description: 'Transfer pending',
        category: 'DEPOSIT',
        priority: 'HIGH',
        status: 'OPEN',
        user: null,
        notes: null,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    ]);
    mockPrisma.supportCase.count.mockResolvedValueOnce(11);

    const listRes = await request(app)
      .get('/api/v1/admin/support/cases?page=1&limit=10')
      .set('Authorization', `Bearer ${token}`);

    expect(listRes.status).toBe(200);
    expect(listRes.body.cases).toHaveLength(1);
    expect(listRes.body.cases[0].user).toBeNull();
    expect(listRes.body.cases[0].notes).toEqual([]);
    expect(listRes.body.total).toBe(11);
    expect(listRes.body.totalPages).toBe(2);

    // 2. Last page and empty page beyond results
    mockPrisma.supportCase.findMany.mockResolvedValueOnce([]);
    mockPrisma.supportCase.count.mockResolvedValueOnce(11);

    const emptyPageRes = await request(app)
      .get('/api/v1/admin/support/cases?page=3&limit=10')
      .set('Authorization', `Bearer ${token}`);

    expect(emptyPageRes.status).toBe(200);
    expect(emptyPageRes.body.cases).toEqual([]);
    expect(emptyPageRes.body.page).toBe(3);
    expect(emptyPageRes.body.totalPages).toBe(2);

    // 3. Search returning no matches
    mockPrisma.supportCase.findMany.mockResolvedValueOnce([]);
    mockPrisma.supportCase.count.mockResolvedValueOnce(0);

    const noMatchRes = await request(app)
      .get('/api/v1/admin/support/cases?page=1&limit=10&search=nonexistent_ref')
      .set('Authorization', `Bearer ${token}`);

    expect(noMatchRes.status).toBe(200);
    expect(noMatchRes.body.cases).toEqual([]);
    expect(noMatchRes.body.total).toBe(0);
    expect(noMatchRes.body.totalPages).toBe(1);
  });

  it('retrieves support case detail when optional relations are null', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.supportCase.findFirst.mockResolvedValueOnce({
      id: 'sc-1',
      reference: 'SUP-1001',
      userId: 'u-1',
      subject: 'Account inquiry',
      description: 'Need help',
      category: 'ACCOUNT',
      priority: 'MEDIUM',
      status: 'OPEN',
      relatedMatchId: null,
      relatedTransactionRef: null,
      user: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    mockPrisma.adminAuditLog.findMany.mockResolvedValueOnce([]);

    const detailRes = await request(app)
      .get('/api/v1/admin/support/cases/sc-1')
      .set('Authorization', `Bearer ${token}`);

    expect(detailRes.status).toBe(200);
    expect(detailRes.body.supportCase.id).toBe('sc-1');
    expect(detailRes.body.supportCase.user).toBeNull();
    expect(detailRes.body.supportCase.notes).toEqual([]);
    expect(detailRes.body.supportCase.relatedMatch).toBeNull();
    expect(detailRes.body.supportCase.relatedWithdrawal).toBeNull();
  });
});

describe('AUTHZ-01: ban/unban privilege escalation & self-ban guards', () => {
  it('blocks an administrator from banning or unbanning their own account (403)', async () => {
    const token = await asRole('SUPER_ADMIN');

    const res = await request(app)
      .patch('/api/v1/admin/users/caller/ban')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/cannot ban or unban their own account/i);
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.ban.self_blocked',
        outcome: 'DENIED',
        targetId: 'caller'
      })
    );
  });

  it('blocks SUPPORT from banning a SUPER_ADMIN or any other admin account (403)', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(adminUser)
      .mockResolvedValueOnce({ id: 'super-admin-1', isBanned: false, isAdmin: true });
    mockPrisma.adminRoleAssignment.findMany
      .mockResolvedValueOnce([{ role: { name: 'SUPPORT' } }])
      .mockResolvedValueOnce([{ role: { name: 'SUPER_ADMIN' } }]);

    const res = await request(app)
      .patch('/api/v1/admin/users/super-admin-1/ban')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Only SUPER_ADMIN may ban or unban an administrator account/i);
    expect(auditModule.recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.ban.admin_target_blocked',
        outcome: 'DENIED',
        targetId: 'super-admin-1'
      })
    );
  });

  it('allows SUPPORT to ban a regular non-admin player (200)', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(adminUser)
      .mockResolvedValueOnce({ id: 'player-1', isBanned: false, isAdmin: false });
    mockPrisma.adminRoleAssignment.findMany
      .mockResolvedValueOnce([{ role: { name: 'SUPPORT' } }])
      .mockResolvedValueOnce([]);
    const spy = jest.spyOn(AuthService, 'setAccountStatus').mockResolvedValueOnce({
      id: 'player-1',
      email: 'p1@example.com',
      isBanned: true
    });

    const res = await request(app)
      .patch('/api/v1/admin/users/player-1/ban')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.isBanned).toBe(true);
    spy.mockRestore();
  });
});

describe('AUTHZ-03: self-review guards on dispute adjudication and safer-play lifts', () => {
  it('blocks an admin from deciding a dispute they raised or participated in (403)', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.disputeCase.findUnique.mockResolvedValueOnce({
      id: 'd-self',
      status: 'OPEN',
      raisedBy: 'caller',
      match: { playerLightId: 'caller', playerDarkId: 'u-2' }
    });

    const res = await request(app)
      .post('/api/v1/admin/disputes/d-self/decide')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'RESOLVED', resolution: 'Self refund' });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/cannot adjudicate a dispute they raised or participated in/i);
    expect(mockPrisma.disputeCase.update).not.toHaveBeenCalled();
  });

  it('blocks an admin from clearing timeout or ending self-exclusion on their own account (403)', async () => {
    const token = await asRole('RISK_COMPLIANCE');

    const clearTimeoutRes = await request(app)
      .post('/api/v1/admin/safer-play/caller/clear-timeout')
      .set('Authorization', `Bearer ${token}`);
    expect(clearTimeoutRes.status).toBe(403);

    const endSelfExclRes = await request(app)
      .post('/api/v1/admin/safer-play/caller/end-self-exclusion')
      .set('Authorization', `Bearer ${token}`);
    expect(endSelfExclRes.status).toBe(403);
  });
});

describe('CMP-04 & INJ-02: PII masking for read-only/game-ops roles and bounded pagination', () => {
  it('masks player email, phone, and address when queried by GAME_OPERATIONS or READ_ONLY_AUDITOR', async () => {
    mockPrisma.user.findUnique.mockImplementation(async ({ where }) => {
      if (where.id === 'caller') return adminUser;
      if (where.id === 'target-pii') {
        return {
          id: 'target-pii',
          email: 'targetplayer@example.com',
          username: 'targetPlayer',
          phone: '+2348011112222',
          address: '42 Broad Street, Lagos',
          kycStatus: 'VERIFIED',
          isBanned: false,
          isAdmin: false,
          createdAt: new Date(),
          saferPlayProfile: null,
          saferPlayEvents: [],
          verificationCases: [],
          sessions: [],
          devices: []
        };
      }
      return null;
    });

    const token = await asRole('GAME_OPERATIONS');
    const res = await request(app)
      .get('/api/v1/admin/users/target-pii')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('t***r@example.com');
    expect(res.body.user.phone).toBe('+234****2222');
    expect(res.body.user.address).toBe('[REDACTED]');
  });

  it('rejects unbounded limit (>100) on /api/v1/admin/config/versions (400)', async () => {
    const token = await asRole('SUPER_ADMIN');
    const res = await request(app)
      .get('/api/v1/admin/config/versions?page=1&limit=100000')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid pagination params');
  });
});

describe('admin POST idempotency (Idempotency-Key)', () => {
  it('replays a cached response and does not re-run the handler', async () => {
    const token = await asRole('FINANCE');
    controllerWithdrawal.rejectWithdrawal.mockResolvedValue({ id: 'wd-1' });

    mockPrisma.idempotencyRecord.findUnique.mockResolvedValueOnce(null);
    mockPrisma.idempotencyRecord.create.mockResolvedValueOnce({ id: 'ir-1', result: null });

    const first = await request(app)
      .post('/api/v1/admin/withdrawals/wd-1/reject')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'op-retry-0001')
      .send({ reason: 'fraud' });

    expect(first.status).toBe(200);

    mockPrisma.idempotencyRecord.findUnique.mockResolvedValueOnce({
      key: 'ir-1',
      result: { status: 200, body: { withdrawal: { id: 'wd-1' } } }
    });

    const second = await request(app)
      .post('/api/v1/admin/withdrawals/wd-1/reject')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'op-retry-0001')
      .send({ reason: 'fraud' });

    expect(second.status).toBe(200);
    expect(second.body.withdrawal.id).toBe('wd-1');
    expect(controllerWithdrawal.rejectWithdrawal).toHaveBeenCalledTimes(1);
  });

  it('rejects concurrent in-flight claims with DUPLICATE_OPERATION', async () => {
    const token = await asRole('FINANCE');
    mockPrisma.idempotencyRecord.findUnique.mockResolvedValueOnce({
      key: 'ir-1',
      result: null,
      createdAt: new Date()
    });

    const res = await request(app)
      .post('/api/v1/admin/withdrawals/wd-1/approve')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'op-retry-0001');

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DUPLICATE_OPERATION');
    expect(controllerWithdrawal.approveWithdrawal).not.toHaveBeenCalled();
  });
});

describe('admin user directory', () => {
  it('searches users for SUPPORT and returns operational fields', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.user.findMany.mockResolvedValue([
      { id: 'u1', email: 'u1@x', username: 'kingslayer', kycStatus: 'VERIFIED', isBanned: false, createdAt: new Date().toISOString() }
    ]);
    mockPrisma.user.count.mockResolvedValue(1);

    const res = await request(app).get('/api/v1/admin/users?q=king').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.users).toHaveLength(1);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ OR: expect.any(Array) })
      })
    );
  });

  it('returns a user detail with roles and latest verification case', async () => {
    const token = await asRole('SUPPORT');
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      email: 'u1@x',
      username: 'kingslayer',
      kycStatus: 'VERIFIED',
      isBanned: false,
      createdAt: new Date().toISOString(),
      verificationCases: [{ status: 'VERIFIED' }],
      adminRoleAssignments: [{ role: { name: 'SUPER_ADMIN' } }]
    });

    const res = await request(app).get('/api/v1/admin/users/u1').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['SUPER_ADMIN']);
    expect(res.body.verificationStatus).toBe('VERIFIED');

    // requireAuth also consumes user.findUnique, so the target-vs-caller split
    // needs an explicit queue: caller first, then null for the missing target.
    mockPrisma.user.findUnique.mockResolvedValueOnce(adminUser).mockResolvedValue(null);
    const missing = await request(app).get('/api/v1/admin/users/nope').set('Authorization', `Bearer ${token}`);
    expect(missing.status).toBe(404);
  });
});

describe('admin match evidence', () => {
  const matchFixture = {
    id: 'm1',
    status: 'COMPLETED',
    winnerId: 'p1',
    participants: [],
    stakeReservations: [],
    settlements: [],
    receipts: [],
    gameEvents: [],
    connectionEvents: [],
    snapshots: [],
    gameState: null
  };

  it('exposes read-only match evidence to GAME_OPERATIONS', async () => {
    const token = await asRole('GAME_OPERATIONS');
    mockPrisma.match.findUnique.mockResolvedValue(matchFixture);
    mockPrisma.matchMove.findMany.mockResolvedValue([{ moveNumber: 1, playerId: 'p1', fromSquare: 1, toSquare: 2, createdAt: new Date().toISOString() }]);

    const res = await request(app).get('/api/v1/admin/matches/m1/evidence').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.match.id).toBe('m1');
    expect(res.body.moves).toHaveLength(1);
    expect(res.body.resultCorrections).toEqual([]);
  });

  it('keeps READ_ONLY_AUDITOR and unidentified callers out', async () => {
    const auditor = await asRole('READ_ONLY_AUDITOR');
    const denied = await request(app).get('/api/v1/admin/matches/m1/evidence').set('Authorization', `Bearer ${auditor}`);
    expect(denied.status).toBe(403);

    mockPrisma.match.findUnique.mockResolvedValue(matchFixture);
    const auditorCopy = await asRole('GAME_OPERATIONS');
    mockPrisma.match.findUnique.mockResolvedValue(null);
    const missing = await request(app)
      .get('/api/v1/admin/matches/ghost/evidence')
      .set('Authorization', `Bearer ${auditorCopy}`);
    expect(missing.status).toBe(404);
  });
});
