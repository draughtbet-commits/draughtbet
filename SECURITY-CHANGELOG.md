# DraughtBet Security Remediation Changelog (`security/audit-remediation`)

This document summarizes the security vulnerabilities remediated during the adversarial security audit remediation pass on the DraughtBet backend and admin panel.

---

## 1. Financial & Ledger Integrity (`FIN-*`)

### `FIN-01` — `releaseWithdrawal` TOCTOU Double-Spend Race
- **Status:** Confirmed & Fixed (`fix(FIN-01)`)
- **Root Cause:** `WithdrawalService.releaseWithdrawal()` read `withdrawal.status` without acquiring a row lock and used an unguarded `tx.withdrawal.update({ where: { id } })`, allowing concurrent `beginPayout` and `rejectWithdrawal` requests to both succeed (releasing ledger funds back to `PLAYER_AVAILABLE` while simultaneously dispatching a live payout).
- **Fix:** Acquired `SELECT id FROM "Withdrawal" WHERE id = ${withdrawalId} FOR UPDATE` inside `releaseWithdrawal()` and replaced the unguarded `update` with a status-guarded `tx.withdrawal.updateMany({ where: { id: w.id, status: { in: [...RELEASABLE_STATUSES] } } })`, throwing `WithdrawalStateError` (`409`) if `claimed.count !== 1`.
- **Files Changed:**
  - `backend/src/modules/withdrawal/service.js`
  - `backend/src/modules/withdrawal/__tests__/withdrawal.service.test.js`

### `FIN-03` — Unserialized Balance Check in `AdminService.postAdjustment`
- **Status:** Confirmed & Fixed (`fix(FIN-03)`)
- **Root Cause:** `AdminService.postAdjustment()` opened a `READ COMMITTED` transaction and called `postAdjustment(tx, ...)` without locking the user's `Wallet` row via `lockWalletForUpdate(tx, userId)`, allowing concurrent `DEBIT` adjustments (or a `DEBIT` adjustment racing a player withdrawal) to pass `getLedgerAvailable` against the same snapshot and drive `PLAYER_AVAILABLE` negative.
- **Fix:** Ensured the `Wallet` row exists and acquired `await lockWalletForUpdate(tx, userId)` at the start of `AdminService.executeAdjustment`'s transaction before `postAdjustment` reads `getLedgerAvailable`.
- **Files Changed:**
  - `backend/src/modules/admin/service.js`
  - `backend/src/modules/admin/__tests__/ledgerAdjustmentConcurrency.test.js`

### `FIN-02` — Ledger Adjustments: Mandatory Reason, Self-Adjustment Block, Per-Adjustment Cap & Maker-Checker Approval
- **Status:** Confirmed & Fixed (`fix(FIN-02)`)
- **Root Cause:** `POST /api/v1/admin/ledger/adjustments` permitted single-admin arbitrary balance minting/burning with no per-adjustment cap, optional `reason`, no self-adjustment block (`userId === req.user.id`), and no four-eyes Maker-Checker approval workflow.
- **Fix:**
  - Enforced mandatory non-empty `reason` (`LedgerAdjustmentReasonRequiredError`, `400`).
  - Blocked self-adjustments (`userId === actorId` -> `LedgerSelfAdjustmentError`, `403` + `DENIED` audit log).
  - Enforced configurable single-adjustment cap (`LEDGER_ADJUSTMENT_MAX_MINOR`, default `100,000,000` kobo / `₦1,000,000`, `400`).
  - Enforced configurable Maker-Checker approval threshold (`LEDGER_ADJUSTMENT_APPROVAL_THRESHOLD_MINOR`, default `5,000,000` kobo / `₦50,000`): adjustments at or above `₦50,000` return `202 Accepted` (`status: 'PENDING_APPROVAL'`) and require a distinct second administrator (`approverId !== proposedBy` and `approverId !== userId`) via `POST /api/v1/admin/ledger/adjustments/:reference/approve` (`201`) or `/reject` (`200`).
- **Client / Admin-Web Impact:**
  - `POST /api/v1/admin/ledger/adjustments` now requires a non-empty `reason` field and returns `202 Accepted` (`{ status: 'PENDING_APPROVAL', adjustment }`) when `amountMinorUnits >= 5000000` (`₦50,000`).
  - Added `GET /api/v1/admin/ledger/adjustments/pending`, `POST /api/v1/admin/ledger/adjustments/:reference/approve`, and `POST /api/v1/admin/ledger/adjustments/:reference/reject`.
- **Files Changed:**
  - `backend/src/modules/admin/service.js`
  - `backend/src/modules/admin/controller.js`
  - `backend/src/modules/admin/__tests__/admin.test.js`

### `FIN-04` — Withdrawal Self-Approval, Single-Operator Payout, Unverified Manual Settlement & Silent `200 OK` on Invalid Approve State
- **Status:** Confirmed & Fixed (`fix(FIN-04)`)
- **Root Cause:**
  1. `approveWithdrawal`, `rejectWithdrawal`, and `beginPayout` did not block `withdrawal.userId === adminId` (self-approval) or require a distinct operator for `beginPayout` (`actorId !== withdrawal.reviewedBy`).
  2. `approveWithdrawal` returned `200 OK` instead of throwing `WithdrawalStateError` (`409`) when `updateMany` matched `0` rows on a non-`APPROVED` withdrawal.
  3. `reportPayoutResult` accepted `{ success: false }` on a withdrawal with an active `providerRef` without verifying live provider transfer status via `provider.verifyPayoutStatus`, allowing an operator to refund the player's ledger while the payment gateway still settled the bank transfer.
- **Fix:**
  - Added `WithdrawalSelfReviewError` (`403`) on `approveWithdrawal`, `releaseWithdrawal`/`rejectWithdrawal`, and `beginPayout`.
  - Added `WithdrawalMakerCheckerError` (`403`) on `beginPayout` when `actorId === withdrawal.reviewedBy`.
  - Made `approveWithdrawal` throw `WithdrawalStateError` (`409`) whenever `updated.count === 0 && row.status !== 'APPROVED'`.
  - In `reportPayoutResult`, when `w.providerRef` exists and `!skipProviderCheck` (manual admin `report-result`), verified live status via `provider.verifyPayoutStatus` and blocked conflicting manual overrides (`409`).
- **Client / Admin-Web Impact:**
  - `POST /api/v1/admin/withdrawals/:id/begin-payout` must be triggered by a different `FINANCE`/`SUPER_ADMIN` operator than the one who called `/approve` (`403` on same operator).
  - `POST /api/v1/admin/withdrawals/:id/approve` now returns `409 Conflict` when the withdrawal is in `PROCESSING`, `COMPLETED`, `FAILED`, or `RELEASED`.
- **Files Changed:**
  - `backend/src/modules/withdrawal/service.js`
  - `backend/src/modules/admin/controller.js`
  - `backend/src/modules/withdrawal/__tests__/withdrawal.service.test.js`

### `FIN-05` — Enforce Min, Max & 24h Daily Withdrawal Limits Under Wallet Lock
- **Status:** Confirmed & Fixed (`fix(FIN-05)`)
- **Root Cause:** `WithdrawalService.requestWithdrawal()` never enforced `minWithdrawalMinorUnits`, `maxWithdrawalMinorUnits`, or `dailyWithdrawalCeilingMinorUnits` from active `PlatformConfigVersion`.
- **Fix:** Added `WithdrawalLimitExceededError` (`422`) and `enforceWithdrawalLimits(tx, userId, amount)` inside `requestWithdrawal()` under `lockWalletForUpdate(tx, userId)`, reading active `PlatformConfigVersion` financial limits (with env fallbacks) and aggregating 24h withdrawals (`PENDING_REVIEW`, `APPROVED`, `PROCESSING`, `COMPLETED`).
- **Files Changed:**
  - `backend/src/modules/withdrawal/service.js`
  - `backend/src/modules/wallet/controller.js`
  - `backend/src/modules/withdrawal/__tests__/withdrawal.service.test.js`

---

## 2. Authentication, Session & RBAC (`AUTH-*`, `AUTHZ-*`)

### `AUTHZ-01` — Ban/Unban Privilege Escalation & Self-Ban Guards
- **Status:** Confirmed & Fixed (`fix(AUTHZ-01)`)
- **Root Cause:** `PATCH /api/v1/admin/users/:userId/ban` and `/unban` allowed any role with `USERS_MANAGE` (`SUPPORT`, `RISK_COMPLIANCE`) to ban a `SUPER_ADMIN` or another admin, and did not block self-ban (`targetId === req.user.id`).
- **Fix:** Blocked self-ban/unban (`403` + `DENIED` audit log) and restricted banning/unbanning any account with `isAdmin === true` or any `AdminRoleAssignment` strictly to `SUPER_ADMIN` (`403` + `DENIED` audit log).
- **Files Changed:**
  - `backend/src/modules/admin/controller.js`
  - `backend/src/modules/admin/__tests__/admin.test.js`

### `AUTH-01` — Pin `HS256` & Enforce Cached Active Session Family Check in `requireAuth`
- **Status:** Confirmed & Fixed (`fix(AUTH-01)`)
- **Root Cause:** `requireAuth` and `socketAuthMiddleware` called `jwt.verify(token, jwtSecret)` without pinning `algorithms: ['HS256']` and never checked whether `payload.sessionFamily` was revoked by logout, refresh-reuse detection, or ban during the 15-minute access token lifetime.
- **Fix:** Pinned `{ algorithms: ['HS256'] }` in `jwt.verify` (`middleware/auth.js` and `sockets/middleware.js`) and `{ algorithm: 'HS256' }` in `jwt.sign`, and added `AuthService.isSessionFamilyActive(userId, sessionFamily)` backed by a 30-second short-TTL cache (in-memory + Redis `sess:family:{userId}:{family}`) with immediate invalidation on `logout`, `revokeSessionFamily`, and `revokeAllRefreshTokens`.
- **Files Changed:**
  - `backend/src/middleware/auth.js`
  - `backend/src/sockets/middleware.js`
  - `backend/src/modules/auth/service.js`
  - `backend/src/modules/auth/controller.js`
  - `backend/src/modules/auth/__tests__/cookieAuthCsrf.test.js`

### `AUTHZ-02` & `AUTHZ-03` — Config Domain Permission Checks Across Lifecycle & Self-Review Guards on Disputes / Safer-Play Lifts
- **Status:** Confirmed & Fixed (`fix(AUTHZ-02,AUTHZ-03)`)
- **Root Cause:**
  - `checkDomainPermissions` was only checked on `POST /config/drafts` and `PATCH /config/drafts/:id` (new payload only), not against the existing draft/version's `modifiedDomains` on `PATCH`, `DELETE`, `POST /drafts/:id/submit`, `POST /versions/:id/approve`, or `POST /versions/:id/reject`.
  - `POST /api/v1/admin/disputes/:id/decide` and safer-play lift endpoints (`/clear-timeout`, `/end-self-exclusion`, `/users/:userId/restrictions`) lacked self-review blocks.
- **Fix:** Enforced `checkDomainPermissions(req.adminRoles, existing.modifiedDomains)` across `PATCH`, `DELETE`, `submit`, `approve`, and `reject` in `config/controller.js`, and blocked self-adjudication on disputes and self-lifts on safer-play endpoints (`403` + `DENIED` audit log).
- **Files Changed:**
  - `backend/src/modules/config/controller.js`
  - `backend/src/modules/config/__tests__/securityBoundaries.test.js`
  - `backend/src/modules/admin/controller.js`
  - `backend/src/modules/admin/__tests__/admin.test.js`

### `AUTH-02` — Per-Account Login Brute-Force Lockout & Session-Bound CSRF Tokens
- **Status:** Confirmed & Fixed (`fix(AUTH-02)`)
- **Root Cause:** Login rate limiting was IP-only (`req.ip`), allowing distributed credential stuffing against a target account identifier; double-submit CSRF tokens were HMAC-signed globally without binding the session `userId`.
- **Fix:** Added per-identifier failed login tracking and 15-minute lockout after 5 failed attempts (`LoginLockedError` -> `429 Too Many Requests` + `LOGIN_LOCKOUT_TRIGGERED` security event), and bound `userId` into v2 CSRF token HMAC signatures (`csrf:v2:{nonce}:{userBind}`).
- **Files Changed:**
  - `backend/src/modules/auth/service.js`
  - `backend/src/modules/auth/controller.js`
  - `backend/src/utils/authCookies.js`
  - `backend/src/middleware/csrf.js`
  - `backend/src/modules/auth/__tests__/cookieAuthCsrf.test.js`

---

## 3. Compliance, Game Integrity, Audit & Input Validation (`CMP-*`, `GAME-*`, `LOG-*`, `INJ-*`)

### `CMP-01` & `CMP-02` — Count `PENDING` Deposit Intents Under Wallet Lock, Route Limit Clears Through Cooling-Off & Lock Admin-Imposed Limits
- **Status:** Confirmed & Fixed (`fix(CMP-01,CMP-02)`)
- **Root Cause:**
  1. `enforceDepositLimit` only summed `COMPLETED` deposit intents and was not executed under a wallet row lock inside `createDepositIntent`, allowing concurrent `POST /api/v1/wallet/deposit-intent` requests to bypass the 24h deposit limit.
  2. `setDepositLimit(userId, null)` and `setStakeLimit(userId, null)` immediately cleared active limits to `null` (0h cooling-off) and allowed players to clear or raise compliance-imposed limits.
- **Fix:**
  - Expired stale `PENDING` intents older than `PENDING_DEPOSIT_EXPIRY_MINUTES` (default 30m) and aggregated `status: { in: ['COMPLETED', 'PENDING'] }` inside `enforceDepositLimit`, called under `lockWalletForUpdate(tx, userId)` in `createDepositIntent`.
  - Routed player limit clears through the 24h cooling-off flow (sentinel `pending = 0n` resolving to `null` only after `coolingHours` elapses).
  - Blocked players from clearing or raising admin-imposed deposit/stake limits (`AdminRestrictionLockedError`, `403`).
- **Client / App Impact:**
  - Player `PUT /api/v1/safer-play/deposit-limit` or `/stake-limit` with `amountMinorUnits: null` now stages a pending clear that takes effect after the 24h cooling-off period (`effectiveDepositLimitMinorUnits` remains active during cooling-off), and returns `403` if the active limit was imposed by compliance.
- **Files Changed:**
  - `backend/src/modules/saferPlay/service.js`
  - `backend/src/modules/saferPlay/controller.js`
  - `backend/src/modules/saferPlay/__tests__/saferPlay.test.js`
  - `backend/src/modules/wallet/service.js`
  - `backend/src/services/eligibilityService.js`

### `GAME-01` & `GAME-02` — Prohibit Admin Real-Money Play, Block Shared-Device/IP Callout Collusion & Require Funded Balance for Callouts/Matchmaking
- **Status:** Confirmed & Fixed (`fix(GAME-01,GAME-02)`)
- **Root Cause:**
  1. Administrative staff accounts were not blocked from real-money gameplay, callouts, or withdrawals, and `acceptCallout` did not check whether challenger and acceptor shared a device fingerprint or active session IP.
  2. `createCallout` and `POST /api/v1/matchmaking/join` did not verify available wallet balance upfront, and `matchmakingWorker` evicted both players when one player lacked funds at pairing time.
- **Fix:**
  - Blocked accounts with `isAdmin === true` or any `AdminRoleAssignment` in `assertEligibleForMoney` and `acceptCallout` (`403`).
  - Blocked callout acceptances when challenger and acceptor share any `DeviceFingerprint.fingerprintHash` or active `UserSession.ipAddress` (`403`).
  - Enforced pre-funding balance checks (`402`) and max open callout cap (`3`, `409`) on `createCallout` and `POST /api/v1/matchmaking/join`, and re-queued solvent players in `matchmakingWorker` when an opponent fails funding.
- **Files Changed:**
  - `backend/src/services/eligibilityService.js`
  - `backend/src/modules/callout/service.js`
  - `backend/src/modules/callout/controller.js`
  - `backend/src/modules/callout/__tests__/callout.test.js`
  - `backend/src/modules/matchmaking/controller.js`
  - `backend/src/modules/matchmaking/__tests__/matchmaking.test.js`
  - `backend/src/jobs/matchmakingWorker.js`

### `LOG-01` — Transactional Admin Audit Writes & Append-Only Database Triggers
- **Status:** Confirmed & Fixed (`fix(LOG-01)`)
- **Root Cause:** Admin mutations and audit writes were not bound to the same transaction, and `"AdminAuditLog"`, `"LedgerTransaction"`, and `"LedgerEntry"` lacked database-level immutability triggers.
- **Fix:** Added transactional `dbp: tx` audit helper support (`runWithAuditTx`) in `admin/controller.js` and added reversible migration `20261121000000_append_only_ledger_and_audit_triggers` (`migration.sql` + `down.sql`) installing `BEFORE UPDATE OR DELETE` immutability triggers on `"AdminAuditLog"`, `"LedgerTransaction"`, and `"LedgerEntry"`.
- **Files Changed:**
  - `backend/src/modules/admin/controller.js`
  - `backend/prisma/migrations/20261121000000_append_only_ledger_and_audit_triggers/migration.sql`
  - `backend/prisma/migrations/20261121000000_append_only_ledger_and_audit_triggers/down.sql`
  - `backend/scripts/__tests__/safeMigrate.test.js`

### `CMP-04`, `INJ-01` & `INJ-02` — Role-Based PII Masking, Simulation Loopback Guard & Bounded Config/Governance Pagination
- **Status:** Confirmed & Fixed (`fix(CMP-04,INJ-01,INJ-02)`)
- **Root Cause:**
  1. `AdminService.listUsers` and `getUserDetail` returned unmasked player `email`, `phone`, and `address` to roles without `USERS_MANAGE` / `VERIFICATION_REVIEW` (such as `GAME_OPERATIONS` and `READ_ONLY_AUDITOR`), and `GET /api/v1/admin/roles` keyed `groupBy(['roleId'])` counts by role name instead of role ID.
  2. `POST /api/v1/admin/simulation/start` accepted arbitrary `baseOrigin` URLs without restricting to loopback (`localhost` / `127.0.0.1`).
  3. `/config/versions`, `/feature-flags/:key/history`, `/maintenance/history`, and `/notification-templates/:codeOrId/history` parsed `limit` with raw `Number.parseInt` without an upper bound (`limit <= 100`).
- **Fix:** Masked player PII (`email`, `phone`, `address`) for roles without `USERS_MANAGE`/`VERIFICATION_REVIEW`/`WITHDRAWALS_PROCESS`, mapped `roleId` to role name in `GET /api/v1/admin/roles`, restricted `baseOrigin` in `simulationController.js` to `localhost`/`127.0.0.1` (`400`), and enforced `1 <= limit <= 100` and `page >= 1` (`400`) across all governance history endpoints.
- **Files Changed:**
  - `backend/src/modules/admin/controller.js`
  - `backend/src/modules/admin/service.js`
  - `backend/src/modules/admin/__tests__/admin.test.js`
  - `backend/src/simulation/simulationController.js`
  - `backend/src/modules/config/controller.js`
  - `backend/src/modules/featureFlags/controller.js`
  - `backend/src/modules/maintenance/controller.js`
  - `backend/src/modules/notificationTemplates/controller.js`
