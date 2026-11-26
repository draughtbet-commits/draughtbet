-- Additive, idempotent migration recovering all V2 player backend schema additions
-- while preserving all Phase 4 Admin Governance and SupportCase tables.

-- 1. User contact verification and Google sign-in columns
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "phoneVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "googleId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "User_googleId_key" ON "User"("googleId");

-- 2. ChallengeType enum additions
ALTER TYPE "ChallengeType" ADD VALUE IF NOT EXISTS 'EMAIL_VERIFY';
ALTER TYPE "ChallengeType" ADD VALUE IF NOT EXISTS 'PHONE_VERIFY';
ALTER TYPE "ChallengeType" ADD VALUE IF NOT EXISTS 'PASSWORD_RESET';

-- 3. LedgerEntryType contract enum values
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'DEPOSIT_PENDING';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'DEPOSIT_CONFIRMED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'DEPOSIT_FAILED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'DEPOSIT_REVERSED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'STAKE_RESERVED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'STAKE_RELEASED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'MATCH_SETTLED_WIN';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'MATCH_SETTLED_LOSS';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'MATCH_SETTLED_DRAW';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_PENDING';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_CONFIRMED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_FAILED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_REVERSED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_RELEASED';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'ADJUSTMENT_CREDIT';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'ADJUSTMENT_DEBIT';

-- 4. DepositIntent client idempotency key & DepositQuote
ALTER TABLE "DepositIntent" ADD COLUMN IF NOT EXISTS "clientIdempotencyKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "DepositIntent_userId_clientIdempotencyKey_key"
  ON "DepositIntent"("userId", "clientIdempotencyKey");

DO $$ BEGIN
  CREATE TYPE "DepositQuoteStatus" AS ENUM ('ACTIVE', 'CONSUMED', 'EXPIRED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "DepositQuote" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amountMinorUnits" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'NGN',
    "feeMinorUnits" BIGINT NOT NULL DEFAULT 0,
    "totalMinorUnits" BIGINT NOT NULL,
    "paymentMethods" JSONB NOT NULL,
    "status" "DepositQuoteStatus" NOT NULL DEFAULT 'ACTIVE',
    "idempotencyKey" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedByIntentId" TEXT,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DepositQuote_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "DepositQuote_userId_status_idx" ON "DepositQuote"("userId", "status");
CREATE INDEX IF NOT EXISTS "DepositQuote_status_expiresAt_idx" ON "DepositQuote"("status", "expiresAt");
CREATE UNIQUE INDEX IF NOT EXISTS "DepositQuote_consumedByIntentId_key" ON "DepositQuote"("consumedByIntentId");
CREATE UNIQUE INDEX IF NOT EXISTS "DepositQuote_userId_idempotencyKey_key" ON "DepositQuote"("userId", "idempotencyKey");
DO $$ BEGIN
  ALTER TABLE "DepositQuote" ADD CONSTRAINT "DepositQuote_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 5. PlatformSettings deposit quote & Elo ranking columns + range stake defaults
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "paystackEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "flutterwaveEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "paystackFeeBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "flutterwaveFeeBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "depositMinP" BIGINT NOT NULL DEFAULT 10000;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "depositMaxP" BIGINT NOT NULL DEFAULT 50000000;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "depositQuoteTtlSeconds" INTEGER NOT NULL DEFAULT 900;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "startingRating" INTEGER NOT NULL DEFAULT 1200;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "provisionalMatchCount" INTEGER NOT NULL DEFAULT 20;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "provisionalKFactor" INTEGER NOT NULL DEFAULT 40;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "establishedKFactor" INTEGER NOT NULL DEFAULT 24;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "masterRankMinRating" INTEGER NOT NULL DEFAULT 1400;
ALTER TABLE "PlatformSettings" ADD COLUMN IF NOT EXISTS "proRankMinRating" INTEGER NOT NULL DEFAULT 1800;

-- 6. RulesetVersion, Match V2 columns (rated, visibility, roomCode, mode, botLevel, botPlayerId, rulesetDefId, configVersionId), MatchReceipt.reference
CREATE TABLE IF NOT EXISTS "RulesetVersion" (
    "id" VARCHAR(80) NOT NULL,
    "displayName" VARCHAR(120) NOT NULL,
    "engineVersion" VARCHAR(64) NOT NULL,
    "config" JSONB NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "RulesetVersion_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "rated" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "visibility" TEXT NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "roomCode" TEXT;
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "mode" TEXT NOT NULL DEFAULT 'RANKED';
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "botLevel" INTEGER;
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "botPlayerId" TEXT;
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "rulesetDefId" VARCHAR(80);
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "configVersionId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "Match_roomCode_key" ON "Match"("roomCode");
CREATE INDEX IF NOT EXISTS "Match_mode_status_idx" ON "Match"("mode", "status");
DO $$ BEGIN
  ALTER TABLE "Match" ADD CONSTRAINT "Match_rulesetDefId_fkey"
    FOREIGN KEY ("rulesetDefId") REFERENCES "RulesetVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "Match" ADD CONSTRAINT "Match_configVersionId_fkey"
    FOREIGN KEY ("configVersionId") REFERENCES "PlatformConfigVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "MatchReceipt" ADD COLUMN IF NOT EXISTS "reference" TEXT;
UPDATE "MatchReceipt" SET "reference" = 'rcpt-' || md5(random()::text || clock_timestamp()::text) WHERE "reference" IS NULL;
ALTER TABLE "MatchReceipt" ALTER COLUMN "reference" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "MatchReceipt_reference_key" ON "MatchReceipt"("reference");

-- 7. MatchChallenge (Direct player challenges)
DO $$ BEGIN
  CREATE TYPE "MatchChallengeStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED', 'EXPIRED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "MatchChallenge" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "inviterId" TEXT NOT NULL,
    "inviteeId" TEXT NOT NULL,
    "stakeMinorUnits" BIGINT NOT NULL DEFAULT 0,
    "status" "MatchChallengeStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MatchChallenge_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MatchChallenge_matchId_idx" ON "MatchChallenge"("matchId");
CREATE INDEX IF NOT EXISTS "MatchChallenge_inviteeId_status_idx" ON "MatchChallenge"("inviteeId", "status");
CREATE INDEX IF NOT EXISTS "MatchChallenge_inviterId_inviteeId_status_idx" ON "MatchChallenge"("inviterId", "inviteeId", "status");
DO $$ BEGIN
  ALTER TABLE "MatchChallenge" ADD CONSTRAINT "MatchChallenge_matchId_fkey"
    FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 8. VerificationCase V2 fields, KycDocument, VerificationWebhookEvent, PaymentWebhookEvent
DO $$ BEGIN
  CREATE TYPE "WebhookProcessingStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED_DUPLICATE', 'REJECTED', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "VerificationCase" ADD COLUMN IF NOT EXISTS "providerReference" TEXT;
ALTER TABLE "VerificationCase" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
CREATE UNIQUE INDEX IF NOT EXISTS "VerificationCase_providerReference_key" ON "VerificationCase"("providerReference");

CREATE TABLE IF NOT EXISTS "KycDocument" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "verificationCaseId" TEXT NOT NULL,
    "documentType" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "KycDocument_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "KycDocument_objectKey_key" ON "KycDocument"("objectKey");
CREATE INDEX IF NOT EXISTS "KycDocument_verificationCaseId_documentType_idx" ON "KycDocument"("verificationCaseId", "documentType");
DO $$ BEGIN
  ALTER TABLE "KycDocument" ADD CONSTRAINT "KycDocument_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "KycDocument" ADD CONSTRAINT "KycDocument_verificationCaseId_fkey"
    FOREIGN KEY ("verificationCaseId") REFERENCES "VerificationCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "VerificationWebhookEvent" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "providerReference" TEXT,
    "eventType" TEXT,
    "signatureValid" BOOLEAN NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "processingStatus" "WebhookProcessingStatus" NOT NULL DEFAULT 'RECEIVED',
    "errorCode" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "VerificationWebhookEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "VerificationWebhookEvent_dedupeKey_key" ON "VerificationWebhookEvent"("dedupeKey");
CREATE INDEX IF NOT EXISTS "VerificationWebhookEvent_provider_providerReference_idx" ON "VerificationWebhookEvent"("provider", "providerReference");
CREATE INDEX IF NOT EXISTS "VerificationWebhookEvent_processingStatus_receivedAt_idx" ON "VerificationWebhookEvent"("processingStatus", "receivedAt");

CREATE TABLE IF NOT EXISTS "PaymentWebhookEvent" (
    "id" TEXT NOT NULL,
    "provider" "Gateway" NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "providerEventId" TEXT,
    "providerReference" TEXT,
    "eventType" TEXT,
    "signatureValid" BOOLEAN NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "processingStatus" "WebhookProcessingStatus" NOT NULL DEFAULT 'RECEIVED',
    "metadata" JSONB,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "errorCode" TEXT,

    CONSTRAINT "PaymentWebhookEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentWebhookEvent_dedupeKey_key" ON "PaymentWebhookEvent"("dedupeKey");
CREATE INDEX IF NOT EXISTS "PaymentWebhookEvent_provider_providerReference_idx" ON "PaymentWebhookEvent"("provider", "providerReference");
CREATE INDEX IF NOT EXISTS "PaymentWebhookEvent_processingStatus_receivedAt_idx" ON "PaymentWebhookEvent"("processingStatus", "receivedAt");

-- 9. SaferPlayDailyUsage, DevicePushToken, PlayerStats, RatingEvent, ReconciliationIssue
CREATE TABLE IF NOT EXISTS "SaferPlayDailyUsage" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "usageDate" DATE NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'NGN',
    "depositCommittedMinorUnits" BIGINT NOT NULL DEFAULT 0,
    "stakeCommittedMinorUnits" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SaferPlayDailyUsage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SaferPlayDailyUsage_userId_usageDate_currency_key" ON "SaferPlayDailyUsage"("userId", "usageDate", "currency");
CREATE INDEX IF NOT EXISTS "SaferPlayDailyUsage_usageDate_idx" ON "SaferPlayDailyUsage"("usageDate");
DO $$ BEGIN
  ALTER TABLE "SaferPlayDailyUsage" ADD CONSTRAINT "SaferPlayDailyUsage_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "DevicePushToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT,
    "tokenHash" TEXT NOT NULL,
    "tokenCiphertext" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "DevicePushToken_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DevicePushToken_tokenHash_key" ON "DevicePushToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "DevicePushToken_userId_active_idx" ON "DevicePushToken"("userId", "active");
DO $$ BEGIN
  ALTER TABLE "DevicePushToken" ADD CONSTRAINT "DevicePushToken_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "DevicePushToken" ADD CONSTRAINT "DevicePushToken_deviceId_fkey"
    FOREIGN KEY ("deviceId") REFERENCES "DeviceFingerprint"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "PlayerStats" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL DEFAULT 1200,
    "wins" INTEGER NOT NULL DEFAULT 0,
    "losses" INTEGER NOT NULL DEFAULT 0,
    "draws" INTEGER NOT NULL DEFAULT 0,
    "totalMatches" INTEGER NOT NULL DEFAULT 0,
    "currentStreak" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlayerStats_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PlayerStats_userId_key" ON "PlayerStats"("userId");
CREATE INDEX IF NOT EXISTS "PlayerStats_rating_idx" ON "PlayerStats"("rating");
DO $$ BEGIN
  ALTER TABLE "PlayerStats" ADD CONSTRAINT "PlayerStats_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "RatingResult" AS ENUM ('WIN', 'LOSS', 'DRAW', 'REVERSAL');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "RatingReason" AS ENUM ('NORMAL', 'TIMEOUT', 'RESIGNATION', 'DISCONNECT', 'ADMIN_REVERSAL');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "RatingEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "ratingBefore" INTEGER NOT NULL,
    "ratingAfter" INTEGER NOT NULL,
    "delta" INTEGER NOT NULL,
    "previousRank" "Tier" NOT NULL DEFAULT 'AMATEUR',
    "newRank" "Tier" NOT NULL DEFAULT 'AMATEUR',
    "result" "RatingResult" NOT NULL DEFAULT 'DRAW',
    "reason" "RatingReason" NOT NULL DEFAULT 'NORMAL',
    "rated" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RatingEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "RatingEvent_userId_matchId_result_key" ON "RatingEvent"("userId", "matchId", "result");
CREATE INDEX IF NOT EXISTS "RatingEvent_matchId_idx" ON "RatingEvent"("matchId");
CREATE INDEX IF NOT EXISTS "RatingEvent_userId_createdAt_idx" ON "RatingEvent"("userId", "createdAt");
DO $$ BEGIN
  ALTER TABLE "RatingEvent" ADD CONSTRAINT "RatingEvent_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "RatingEvent" ADD CONSTRAINT "RatingEvent_matchId_fkey"
    FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ReconciliationIssueType" AS ENUM ('LEDGER_UNBALANCED', 'WALLET_PROJECTION_MISMATCH', 'MATCH_SETTLEMENT_MISMATCH', 'DEPOSIT_PROVIDER_MISMATCH', 'WITHDRAWAL_PROVIDER_MISMATCH', 'OTHER');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "ReconciliationIssue" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "type" "ReconciliationIssueType" NOT NULL,
    "severity" "RiskSeverity" NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "expected" TEXT,
    "actual" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolution" TEXT,

    CONSTRAINT "ReconciliationIssue_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ReconciliationIssue_runId_type_idx" ON "ReconciliationIssue"("runId", "type");
CREATE INDEX IF NOT EXISTS "ReconciliationIssue_resolvedAt_severity_idx" ON "ReconciliationIssue"("resolvedAt", "severity");
DO $$ BEGIN
  ALTER TABLE "ReconciliationIssue" ADD CONSTRAINT "ReconciliationIssue_runId_fkey"
    FOREIGN KEY ("runId") REFERENCES "FinancialReconciliationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 10. Unified SupportCase + SupportCaseEvent + DisputeCase + MatchResultCorrection
DO $$ BEGIN
  CREATE TYPE "SupportCaseType" AS ENUM ('GENERAL', 'PAYMENT', 'WITHDRAWAL', 'KYC', 'MATCH', 'ACCOUNT', 'SAFER_PLAY');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TYPE "SupportCaseStatus" ADD VALUE IF NOT EXISTS 'WAITING_USER';

ALTER TABLE "SupportCase" ALTER COLUMN "description" DROP NOT NULL;
ALTER TABLE "SupportCase" ADD COLUMN IF NOT EXISTS "type" "SupportCaseType" NOT NULL DEFAULT 'GENERAL';
ALTER TABLE "SupportCase" ADD COLUMN IF NOT EXISTS "assignedAdminUserId" TEXT;
ALTER TABLE "SupportCase" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "SupportCase_userId_status_createdAt_idx" ON "SupportCase"("userId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "SupportCase_relatedMatchId_idx" ON "SupportCase"("relatedMatchId");

CREATE TABLE IF NOT EXISTS "SupportCaseEvent" (
    "id" TEXT NOT NULL,
    "supportCaseId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "eventType" TEXT NOT NULL,
    "message" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SupportCaseEvent_supportCaseId_createdAt_idx" ON "SupportCaseEvent"("supportCaseId", "createdAt");
DO $$ BEGIN
  ALTER TABLE "SupportCaseEvent" ADD CONSTRAINT "SupportCaseEvent_supportCaseId_fkey"
    FOREIGN KEY ("supportCaseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "DisputeCase" ADD COLUMN IF NOT EXISTS "category" TEXT;
ALTER TABLE "DisputeCase" ADD COLUMN IF NOT EXISTS "supportCaseId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "DisputeCase_supportCaseId_key" ON "DisputeCase"("supportCaseId");
DO $$ BEGIN
  ALTER TABLE "DisputeCase" ADD CONSTRAINT "DisputeCase_supportCaseId_fkey"
    FOREIGN KEY ("supportCaseId") REFERENCES "SupportCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "MatchResultCorrection" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "disputeCaseId" TEXT NOT NULL,
    "priorWinnerId" TEXT,
    "correctedWinnerId" TEXT,
    "priorEndReason" TEXT,
    "correctedEndReason" TEXT,
    "reason" TEXT NOT NULL,
    "decidedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MatchResultCorrection_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MatchResultCorrection_matchId_idx" ON "MatchResultCorrection"("matchId");
CREATE INDEX IF NOT EXISTS "MatchResultCorrection_disputeCaseId_idx" ON "MatchResultCorrection"("disputeCaseId");
DO $$ BEGIN
  ALTER TABLE "MatchResultCorrection" ADD CONSTRAINT "MatchResultCorrection_matchId_fkey"
    FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "MatchResultCorrection" ADD CONSTRAINT "MatchResultCorrection_disputeCaseId_fkey"
    FOREIGN KEY ("disputeCaseId") REFERENCES "DisputeCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
