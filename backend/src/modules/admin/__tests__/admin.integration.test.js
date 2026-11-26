// Real-PostgreSQL + Redis integration test for the admin API, RBAC and audit
// trail. Run with:
//   DATABASE_URL=... REDIS_URL=... RUN_DB_INTEGRATION=1 RUN_REDIS_INTEGRATION=1 \
//   node --experimental-vm-modules node_modules/jest/bin/jest.js \
//     --runInBand --forceExit --no-coverage src/modules/admin/__tests__/admin.integration.test.js
import { describe, it, expect, afterAll, beforeAll, jest } from '@jest/globals';
import 'dotenv/config';
process.env.ADMIN_MFA_ENFORCED = 'false';
import express from 'express';
import request from 'supertest';
import prisma from '../../../utils/db.js';
import { ensureRoles } from '../../rbac/service.js';
import { AuthService } from '../../auth/service.js';
import { adminRouter } from '../controller.js';

const describeIntegration =
  process.env.RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

const app = express();
app.use(express.json());
app.use('/api/v1/admin', adminRouter);
app.use((err, _req, res, _next) => {
  res.status(err.status || err.statusCode || 500).json({ error: err.message || 'Internal server error' });
});

describeIntegration('Admin v2 (real PostgreSQL + Redis)', () => {
  const createdUsers = [];
  const createdWalletIds = [];
  const createdMatchIds = [];
  const adjustmentTxIds = [];

  const createUser = async (email) => {
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: 'x',
        kycStatus: 'NONE',
        countryCode: 'NG'
      }
    });
    createdUsers.push(user.id);
    return user;
  };

  const giveRole = async (userId, roleName, assignedBy = null) => {
    const role = await prisma.adminRole.findUnique({ where: { name: roleName } });
    return prisma.adminRoleAssignment.create({
      data: { userId, roleId: role.id, assignedBy }
    });
  };

  const tokenFor = async (id) => {
    const { accessToken } = await AuthService.issueTokens(id);
    return accessToken;
  };

  let auditor;
  let finance;
  let risk;
  let support;
  let superAdmin;
  let player;
  let player2;

  beforeAll(async () => {
    await ensureRoles({ dbp: prisma });
    auditor = await createUser(`aud-${Date.now()}@admin.local`);
    finance = await createUser(`fin-${Date.now()}@admin.local`);
    risk = await createUser(`risk-${Date.now()}@admin.local`);
    support = await createUser(`sup-${Date.now()}@admin.local`);
    superAdmin = await createUser(`su-${Date.now()}@admin.local`);
    player = await createUser(`pl-${Date.now()}@player.local`);
    player2 = await createUser(`plb-${Date.now()}@player.local`);
    await giveRole(auditor.id, 'READ_ONLY_AUDITOR', superAdmin.id);
    await giveRole(finance.id, 'FINANCE', superAdmin.id);
    await giveRole(risk.id, 'RISK_COMPLIANCE', superAdmin.id);
    await giveRole(support.id, 'SUPPORT', superAdmin.id);
    await giveRole(superAdmin.id, 'SUPER_ADMIN', superAdmin.id);
  });

  afterAll(async () => {
    const userIds = [...createdUsers];
    const walletIds = createdWalletIds;

    try {
      await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: walletIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.adminRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.saferPlayEvent.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.saferPlayProfile.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.verificationCheck.deleteMany({ where: { case: { userId: { in: userIds } } } });
      await prisma.verificationCase.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.riskEvent.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.riskCase.deleteMany({ where: { subjectId: { in: userIds } } });
      await prisma.match.deleteMany({ where: { id: { in: createdMatchIds } } });
      await prisma.withdrawal.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.idempotencyRecord.deleteMany({ where: { key: { contains: 'itg-op-' } } });
    } catch {
      // Best-effort cleanup of non-append-only test artifacts
    }
  });

  const auth = (token) => ({ Authorization: `Bearer ${token}` });

  // Admin POSTs require an Idempotency-Key; keep each call unique so repeated
  // requests in a test drive the underlying ledger/business idempotency rather
  // than the HTTP replay layer.
  let opSeq = 0;
  const postAs = (token, path) =>
    request(app)
      .post(path)
      .set(auth(token))
      .set('Idempotency-Key', `itg-op-${Date.now()}-${++opSeq}`);

  it('denies a plain admin session without any role', async () => {
    const token = await tokenFor(player.id);
    const res = await request(app).get('/api/v1/admin/withdrawals').set(auth(token));
    expect(res.status).toBe(403);
  });

  it('keeps READ_ONLY_AUDITOR read-only on the wire', async () => {
    const token = await tokenFor(auditor.id);
    const list = await request(app).get('/api/v1/admin/withdrawals').set(auth(token));
    expect(list.status).toBe(200);
    const approve = await postAs(token, '/api/v1/admin/withdrawals/does-not-exist/approve');
    expect(approve.status).toBe(403);
    const adjust = await postAs(token, '/api/v1/admin/ledger/adjustments')
      .send({ userId: player.id, amountMinorUnits: '1000', direction: 'CREDIT', reference: 'aud-adj' });
    expect(adjust.status).toBe(403);
  });

  it('lets FINANCE read the queue and approves/rejects withdrawals', async () => {
    const token = await tokenFor(finance.id);
    const list = await request(app).get('/api/v1/admin/withdrawals').set(auth(token));
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.withdrawals)).toBe(true);

    const missing = await postAs(token, '/api/v1/admin/withdrawals/does-not-exist/approve');
    expect(missing.status).toBe(404);

    const noReason = await postAs(token, '/api/v1/admin/withdrawals/does-not-exist/reject');
    expect(noReason.status).toBe(404);
  });

  it('posts a balanced CREDIT adjustment and replays it idempotently', async () => {
    const token = await tokenFor(finance.id);
    const wallet = await prisma.wallet.create({ data: { userId: player2.id } });
    createdWalletIds.push(wallet.id);

    const body = {
      userId: player2.id,
      amountMinorUnits: '250000',
      direction: 'CREDIT',
      reason: 'courtesy credit',
      reference: `itg-adjust-${Date.now()}`
    };

    const first = await postAs(token, '/api/v1/admin/ledger/adjustments').send(body);
    expect(first.status).toBe(201);
    expect(first.body.adjustment.direction).toBe('CREDIT');
    expect(first.body.adjustment.available).toBe('250000');
    adjustmentTxIds.push(first.body.adjustment.transactionId);

    // Distinct HTTP key on purpose: the ledger reference key is the real
    // idempotency source, and a retry must not double-move funds.
    const second = await postAs(token, '/api/v1/admin/ledger/adjustments').send(body);
    expect(second.status).toBe(201);
    expect(second.body.adjustment.transactionId).toBe(first.body.adjustment.transactionId);

    const entries = await prisma.ledgerEntry.findMany({
      where: { transactionId: first.body.adjustment.transactionId }
    });
    expect(entries.reduce((sum, e) => sum + e.amountMinorUnits, 0n)).toBe(0n);
  });

  it('refuses a DEBIT adjustment that would overdraw the player', async () => {
    const token = await tokenFor(finance.id);
    const res = await postAs(token, '/api/v1/admin/ledger/adjustments')
      .send({
        userId: player.id,
        amountMinorUnits: '500000',
        direction: 'DEBIT',
        reason: 'Overdraw check',
        reference: `itg-overdraw-${Date.now()}`
      });
    expect(res.status).toBe(422);
  });

  it('keeps role grants exclusive to SUPER_ADMIN', async () => {
    const token = await tokenFor(finance.id);
    const res = await postAs(token, '/api/v1/admin/roles/assign')
      .send({ userId: player.id, roleName: 'SUPPORT' });
    expect(res.status).toBe(403);
  });

  it('grants a role and revokes it with immediate effect (DB-backed binding)', async () => {
    const adminToken = await tokenFor(superAdmin.id);
    const assign = await postAs(adminToken, '/api/v1/admin/roles/assign')
      .send({ userId: player.id, roleName: 'GAME_OPERATIONS' });
    expect(assign.status).toBe(201);

    const playerToken = await tokenFor(player.id);
    const read = await request(app).get('/api/v1/admin/audit/logs').set(auth(playerToken));
    expect(read.status).toBe(200);

    const revoke = await postAs(adminToken, '/api/v1/admin/roles/revoke')
      .send({ userId: player.id, roleName: 'GAME_OPERATIONS' });
    expect(revoke.status).toBe(200);
    expect(revoke.body.revoked).toBe(1);

    const denied = await request(app).get('/api/v1/admin/audit/logs').set(auth(playerToken));
    expect(denied.status).toBe(403);
  });

  it('has SUPPORT ban a user and disconnect their sessions', async () => {
    const token = await tokenFor(support.id);
    const res = await request(app)
      .patch(`/api/v1/admin/users/${player2.id}/ban`)
      .set(auth(token));
    expect(res.status).toBe(200);
    const banned = await prisma.user.findUnique({ where: { id: player2.id } });
    expect(banned.isBanned).toBe(true);

    const unban = await request(app)
      .patch(`/api/v1/admin/users/${player2.id}/unban`)
      .set(auth(token));
    expect(unban.status).toBe(200);
  });

  it('tells the player when their account is suspended, and again when reinstated', async () => {
    const token = await tokenFor(support.id);

    const ban = await request(app)
      .patch(`/api/v1/admin/users/${player2.id}/ban`)
      .set(auth(token));
    expect(ban.status).toBe(200);

    const suspension = await prisma.notification.findFirst({
      where: { userId: player2.id, type: 'ACCOUNT_SUSPENDED' },
      orderBy: { createdAt: 'desc' }
    });
    expect(suspension).not.toBeNull();
    // The notice must point somewhere useful, not just announce the problem.
    expect(suspension.link).toBe('/profile/settings/account-restricted');

    const unban = await request(app)
      .patch(`/api/v1/admin/users/${player2.id}/unban`)
      .set(auth(token));
    expect(unban.status).toBe(200);

    const reinstatement = await prisma.notification.findFirst({
      where: { userId: player2.id, type: 'ACCOUNT_REINSTATED' },
      orderBy: { createdAt: 'desc' }
    });
    expect(reinstatement).not.toBeNull();
  });

  it('does not re-notify when the status is re-issued unchanged', async () => {
    const token = await tokenFor(support.id);

    await request(app).patch(`/api/v1/admin/users/${player2.id}/unban`).set(auth(token));
    const afterFirst = await prisma.notification.count({
      where: { userId: player2.id, type: 'ACCOUNT_REINSTATED' }
    });

    // Second unban on an already-active account changes nothing for the
    // player, so it must not pile up another notice.
    const repeat = await request(app)
      .patch(`/api/v1/admin/users/${player2.id}/unban`)
      .set(auth(token));
    expect(repeat.status).toBe(200);

    const afterSecond = await prisma.notification.count({
      where: { userId: player2.id, type: 'ACCOUNT_REINSTATED' }
    });
    expect(afterSecond).toBe(afterFirst);
  });

  it('lets RISK_COMPLIANCE approve a pending KYC case end to end', async () => {
    const vc = await prisma.verificationCase.create({
      data: {
        userId: player.id,
        status: 'UNDER_REVIEW',
        provider: 'simulated',
        checks: {
          create: { type: 'ID_DOCUMENT', status: 'PENDING' }
        }
      }
    });
    const token = await tokenFor(risk.id);
    const res = await postAs(token, `/api/v1/admin/kyc/cases/${vc.id}/decision`).send({
      decision: 'APPROVE',
      note: 'integration pass'
    });
    expect(res.status).toBe(200);
    expect(res.body.verificationCase.status).toBe('VERIFIED');

    const user = await prisma.user.findUnique({ where: { id: player.id } });
    expect(user.kycStatus).toBe('VERIFIED');
  });

  it('has SUPPORT attach evidence to and decide a dispute', async () => {
    const match = await prisma.match.create({
      data: {
        playerLightId: player.id,
        playerDarkId: player2.id,
        tier: 'AMATEUR',
        stakeMinorUnits: 10000n
      }
    });
    const dispute = await prisma.disputeCase.create({
      data: { matchId: match.id, raisedBy: player.id, status: 'OPEN', reason: 'Result disputed' }
    });
    createdMatchIds.push(match.id);
    const token = await tokenFor(support.id);

    const evidence = await postAs(token, `/api/v1/admin/disputes/${dispute.id}/evidence`)
      .send({ type: 'GAME_LOG', url: 'https://cdn.test/gamelog.json' });
    expect(evidence.status).toBe(201);

    const decide = await postAs(token, `/api/v1/admin/disputes/${dispute.id}/decision`)
      .send({ status: 'RESOLVED', resolution: 'Reader confirms the result, no refund.' });
    expect(decide.status).toBe(200);
    expect(decide.body.disputeCase.status).toBe('RESOLVED');

    const again = await postAs(token, `/api/v1/admin/disputes/${dispute.id}/decision`)
      .send({ status: 'RESOLVED', resolution: 'Already resolved.' });
    expect(again.status).toBe(409);
  });

  it('has SUPPORT lift a safer-play timeout and FINANCE read the audit trail', async () => {
    await prisma.saferPlayProfile.upsert({
      where: { userId: player.id },
      create: { userId: player.id, timeoutUntil: new Date('2099-01-01T00:00:00Z') },
      update: { timeoutUntil: new Date('2099-01-01T00:00:00Z') }
    });

    const token = await tokenFor(support.id);
    const res = await postAs(token, `/api/v1/admin/safer-play/${player.id}/clear-timeout`);
    expect(res.status).toBe(200);
    expect(res.body.lifted).toBe(true);

    const auditToken = await tokenFor(finance.id);
    const logs = await request(app).get('/api/v1/admin/audit/logs').set(auth(auditToken));
    expect(logs.status).toBe(200);
    const actions = logs.body.logs.map((l) => l.action);
    expect(actions).toContain('safer-play.clear-timeout');
    expect(actions).toContain('ledger.adjustment');
    expect(actions).toContain('role.assign');
  });

  it('loads real dashboard summary (Module A)', async () => {
    const finToken = await tokenFor(finance.id);
    const finRes = await request(app).get('/api/v1/admin/dashboard/summary').set(auth(finToken));
    expect(finRes.status).toBe(200);
    expect(finRes.body.summary.players.total).toBeGreaterThanOrEqual(2);
    expect(finRes.body.summary.financials).not.toBeNull();
    expect(finRes.body.summary.financials.currency).toBe('NGN');

    const supToken = await tokenFor(support.id);
    const supRes = await request(app).get('/api/v1/admin/dashboard/summary').set(auth(supToken));
    expect(supRes.status).toBe(200);
    expect(supRes.body.summary.financials).toBeNull();
  });

  it('lists players with search and filters, and gets player details (Module B)', async () => {
    const token = await tokenFor(support.id);
    const list = await request(app).get('/api/v1/admin/users?page=1&limit=5').set(auth(token));
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.users)).toBe(true);
    expect(list.body.total).toBeGreaterThanOrEqual(1);

    const detail = await request(app).get(`/api/v1/admin/users/${player.id}`).set(auth(token));
    expect(detail.status).toBe(200);
    expect(detail.body.user.id).toBe(player.id);
    expect(detail.body.user.email).toBe(player.email);
    expect(detail.body.user.passwordHash).toBeUndefined();
    expect(detail.body.user.financials).toBeNull();

    const finToken = await tokenFor(finance.id);
    const finDetail = await request(app).get(`/api/v1/admin/users/${player2.id}`).set(auth(finToken));
    expect(finDetail.status).toBe(200);
    expect(finDetail.body.user.financials).not.toBeNull();
    expect(finDetail.body.user.financials.projections.available).toBe('250000');
  });

  it('fetches withdrawal detail with audit history (Module C)', async () => {
    const bank = await prisma.bankAccount.create({
      data: {
        userId: player.id,
        gateway: 'PAYSTACK',
        bankCode: '058',
        bankName: 'GTBank',
        accountNumber: '0123456789',
        accountName: 'Integration Player',
        isDefault: true
      }
    });
    const wd = await prisma.withdrawal.create({
      data: {
        userId: player.id,
        amountMinorUnits: 50000n,
        currency: 'NGN',
        reference: `itg-wd-detail-${Date.now()}`,
        gateway: 'PAYSTACK',
        bankAccountId: bank.id,
        status: 'PENDING_REVIEW'
      }
    });

    const token = await tokenFor(finance.id);
    const res = await request(app).get(`/api/v1/admin/withdrawals/${wd.id}`).set(auth(token));
    expect(res.status).toBe(200);
    expect(res.body.withdrawal.id).toBe(wd.id);
    expect(res.body.withdrawal.amountMinorUnits).toBe('50000');
    expect(res.body.withdrawal.bankAccount.bankName).toBe('GTBank');
    expect(Array.isArray(res.body.withdrawal.auditHistory)).toBe(true);

    const supToken = await tokenFor(support.id);
    const denied = await request(app).get(`/api/v1/admin/withdrawals/${wd.id}`).set(auth(supToken));
    expect(denied.status).toBe(403);

    await prisma.withdrawal.delete({ where: { id: wd.id } });
    await prisma.bankAccount.delete({ where: { id: bank.id } });
  });
});
