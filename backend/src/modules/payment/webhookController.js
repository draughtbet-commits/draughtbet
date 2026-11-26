import express from 'express';
import { processDepositWebhook, processDepositFailure, parseDecimalMajorToMinor } from '../wallet/service.js';
import { PaystackGateway } from './PaystackGateway.js';
import { FlutterwaveGateway } from './FlutterwaveGateway.js';
import { WithdrawalService } from '../withdrawal/service.js';
import {
  isWebhookAuthAbuseBlocked,
  recordWebhookInvalidSignature
} from '../../middleware/rateLimit.js';
import { recordWebhookReceived, recordWebhookResult } from './webhookEventLog.js';
import logger from '../../utils/logger.js';

export const webhookRouter = express.Router();

const paystackGateway = new PaystackGateway();
const flutterwaveGateway = new FlutterwaveGateway();
// Payout webhook handling only reports a result (no provider calls), but the
// two real gateways are injected for an honest wiring.
const withdrawalService = new WithdrawalService({
  providers: { PAYSTACK: paystackGateway, FLUTTERWAVE: flutterwaveGateway }
});

// Webhooks must use raw body parsing to verify signatures exactly (bounded to 1mb)
webhookRouter.use(express.raw({ type: 'application/json', limit: '1mb' }));

const handleDepositResult = async (_res, result) => {
  if (result.handled && !result.alreadyApplied) {
    return { status: 'PROCESSED' };
  }

  if (result.alreadyApplied) {
    logger.info('Deposit webhook already applied (duplicate) — acknowledged without re-credit');
    return { status: 'IGNORED_DUPLICATE' };
  }

  logger.warn({ reason: result.reason }, 'Deposit webhook acknowledged without credit');
  return { status: 'REJECTED', errorCode: result.reason };
};

const parseWebhookPayload = (rawBody) => {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    return { ok: false, error: 'Empty webhook payload' };
  }
  try {
    const parsed = JSON.parse(rawBody.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Webhook payload must be a JSON object' };
    }
    if (typeof parsed.event !== 'string' || !parsed.event.trim()) {
      return { ok: false, error: 'Webhook payload missing event' };
    }
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, error: 'Malformed webhook JSON payload' };
  }
};

const respond = (res, outcome) =>
  res.status(outcome?.status === 'INVALID_SIGNATURE' ? 401 : 200).send('OK');

const finalize = async ({ provider, dedupeKey }, outcome) =>
  recordWebhookResult({
    provider,
    dedupeKey,
    processingStatus: outcome.status,
    errorCode: outcome.errorCode
  });

webhookRouter.post('/paystack', async (req, res) => {
  let dedupeKey;
  let providerReference;
  try {
    if (await isWebhookAuthAbuseBlocked(req, 'paystack')) {
      res.set('Retry-After', '60');
      return res.status(429).send('Too many invalid webhook authentication attempts');
    }

    const signature = req.headers['x-paystack-signature'];
    const rawBody = req.body; // Buffer because of express.raw
    const parsed = parseWebhookPayload(rawBody);
    const previewPayload = parsed.ok ? parsed.payload : null;
    providerReference = previewPayload?.data?.reference ?? null;
    const eventType = previewPayload?.event ?? null;

    if (!Buffer.isBuffer(rawBody) || !paystackGateway.verifyWebhookSignature(rawBody, signature)) {
      const abuse = await recordWebhookInvalidSignature(req, 'paystack');
      logger.warn(
        {
          event: 'webhook_invalid_signature',
          provider: 'paystack',
          requestId: req.id,
          ip: req.ip,
          invalidHits: abuse.totalHits
        },
        'Invalid Paystack webhook signature'
      );
      if (Buffer.isBuffer(rawBody) && rawBody.length > 0) {
        dedupeKey = await recordWebhookReceived({
          provider: 'PAYSTACK',
          providerEventId: eventType,
          providerReference,
          eventType,
          signatureValid: false,
          rawBody
        });
        await finalize(
          { provider: 'PAYSTACK', dedupeKey },
          { status: 'REJECTED', errorCode: 'INVALID_SIGNATURE' }
        );
      }
      if (abuse.blocked) {
        res.set('Retry-After', '60');
        return res.status(429).send('Too many invalid webhook authentication attempts');
      }
      return res.status(401).send('Unauthorized');
    }

    if (!parsed.ok) {
      logger.warn({ provider: 'paystack', requestId: req.id, reason: parsed.error }, 'Malformed Paystack webhook');
      return res.status(400).send(parsed.error);
    }
    const payload = parsed.payload;

    dedupeKey = await recordWebhookReceived({
      provider: 'PAYSTACK',
      providerEventId: eventType,
      providerReference,
      eventType,
      signatureValid: true,
      rawBody
    });

    if (payload.event === 'charge.success') {
      const data = payload.data;
      if (!data || typeof data !== 'object') {
        return res.status(400).send('Missing webhook data object');
      }
      const reference = data.reference;
      const userId = data.metadata?.userId;

      if (!userId) {
        logger.error({ reference, requestId: req.id }, 'Paystack webhook payload missing userId in metadata');
        await finalize({ provider: 'PAYSTACK', dedupeKey }, { status: 'REJECTED', errorCode: 'MISSING_USER_ID' });
        return res.status(400).send('Missing userId in metadata');
      }

      const result = await processDepositWebhook({
        reference,
        amountMinorUnits: data.amount,
        currency: data.currency,
        gateway: 'PAYSTACK',
        userId
      });

      const outcome = await handleDepositResult(res, result, userId);
      await finalize({ provider: 'PAYSTACK', dedupeKey }, outcome);
      return respond(res, outcome);
    }

    if (payload.event === 'charge.failed') {
      const data = payload.data;
      const failure = await processDepositFailure({
        reference: data?.reference,
        gateway: 'PAYSTACK',
        userId: data?.metadata?.userId ?? null
      });
      const outcome = failure.handled
        ? { status: 'PROCESSED' }
        : failure.alreadyApplied
          ? { status: 'IGNORED_DUPLICATE' }
          : { status: 'REJECTED', errorCode: failure.reason };
      await finalize({ provider: 'PAYSTACK', dedupeKey }, outcome);
      return respond(res, outcome);
    }

    if (payload.event.startsWith('transfer.')) {
      if (!payload.data || typeof payload.data !== 'object') {
        return res.status(400).send('Missing transfer data object');
      }
      const payoutResult = await withdrawalService.handlePayoutCallback({
        gateway: 'PAYSTACK',
        eventType: payload.event,
        data: payload.data
      });
      const outcome = payoutResult?.replayed
        ? { status: 'IGNORED_DUPLICATE' }
        : payoutResult?.handled
          ? { status: 'PROCESSED' }
          : { status: 'REJECTED', errorCode: payoutResult?.reason ?? 'UNHANDLED_PAYOUT_EVENT' };
      await finalize({ provider: 'PAYSTACK', dedupeKey }, outcome);
      return respond(res, outcome);
    }

    await finalize({ provider: 'PAYSTACK', dedupeKey }, { status: 'PROCESSED' });
    respond(res, { status: 'PROCESSED' });
  } catch (error) {
    logger.error({ error, requestId: req.id }, 'Paystack webhook error');
    await recordWebhookResult({
      provider: 'PAYSTACK',
      dedupeKey,
      processingStatus: 'FAILED',
      errorCode: 'INTERNAL_ERROR'
    });
    res.status(500).send('Internal Server Error');
  }
});

webhookRouter.post('/flutterwave', async (req, res) => {
  let dedupeKey;
  let providerReference;
  try {
    if (await isWebhookAuthAbuseBlocked(req, 'flutterwave')) {
      res.set('Retry-After', '60');
      return res.status(429).send('Too many invalid webhook authentication attempts');
    }

    const signature = req.headers['verif-hash'];
    const rawBody = req.body;
    const parsed = parseWebhookPayload(rawBody);
    const previewPayload = parsed.ok ? parsed.payload : null;
    providerReference = previewPayload?.data?.tx_ref ?? null;
    const eventType = previewPayload?.event ?? null;

    if (!Buffer.isBuffer(rawBody) || !flutterwaveGateway.verifyWebhookSignature(rawBody, signature)) {
      const abuse = await recordWebhookInvalidSignature(req, 'flutterwave');
      logger.warn(
        {
          event: 'webhook_invalid_signature',
          provider: 'flutterwave',
          requestId: req.id,
          ip: req.ip,
          invalidHits: abuse.totalHits
        },
        'Invalid Flutterwave webhook signature'
      );
      if (Buffer.isBuffer(rawBody) && rawBody.length > 0) {
        dedupeKey = await recordWebhookReceived({
          provider: 'FLUTTERWAVE',
          providerEventId: eventType,
          providerReference,
          eventType,
          signatureValid: false,
          rawBody
        });
        await finalize(
          { provider: 'FLUTTERWAVE', dedupeKey },
          { status: 'REJECTED', errorCode: 'INVALID_SIGNATURE' }
        );
      }
      if (abuse.blocked) {
        res.set('Retry-After', '60');
        return res.status(429).send('Too many invalid webhook authentication attempts');
      }
      return res.status(401).send('Unauthorized');
    }

    if (!parsed.ok) {
      logger.warn({ provider: 'flutterwave', requestId: req.id, reason: parsed.error }, 'Malformed Flutterwave webhook');
      return res.status(400).send(parsed.error);
    }
    const payload = parsed.payload;

    dedupeKey = await recordWebhookReceived({
      provider: 'FLUTTERWAVE',
      providerEventId: eventType,
      providerReference,
      eventType,
      signatureValid: true,
      rawBody
    });

    if (payload.event === 'charge.completed') {
      const data = payload.data;
      if (!data || typeof data !== 'object') {
        return res.status(400).send('Missing webhook data object');
      }
      if (data.status === 'successful') {
        const reference = data.tx_ref;
        const amountMinorUnits = parseDecimalMajorToMinor(data.amount);
        const userId = data.meta?.userId;

        if (!userId) {
          logger.error({ reference, requestId: req.id }, 'Flutterwave webhook payload missing userId in meta');
          await finalize({ provider: 'FLUTTERWAVE', dedupeKey }, { status: 'REJECTED', errorCode: 'MISSING_USER_ID' });
          return res.status(400).send('Missing userId in meta');
        }

        const result = await processDepositWebhook({
          reference,
          amountMinorUnits,
          currency: data.currency,
          gateway: 'FLUTTERWAVE',
          userId
        });

        const outcome = await handleDepositResult(res, result, userId);
        await finalize({ provider: 'FLUTTERWAVE', dedupeKey }, outcome);
        return respond(res, outcome);
      }

      if (data.status === 'failed') {
        const failure = await processDepositFailure({
          reference: data.tx_ref,
          gateway: 'FLUTTERWAVE',
          userId: data.meta?.userId ?? null
        });
        const outcome = failure.handled
          ? { status: 'PROCESSED' }
          : failure.alreadyApplied
            ? { status: 'IGNORED_DUPLICATE' }
            : { status: 'REJECTED', errorCode: failure.reason };
        await finalize({ provider: 'FLUTTERWAVE', dedupeKey }, outcome);
        return respond(res, outcome);
      }
    }

    if (payload.event.startsWith('transfer.')) {
      if (!payload.data || typeof payload.data !== 'object') {
        return res.status(400).send('Missing transfer data object');
      }
      const payoutResult = await withdrawalService.handlePayoutCallback({
        gateway: 'FLUTTERWAVE',
        eventType: payload.event,
        data: payload.data
      });
      const outcome = payoutResult?.replayed
        ? { status: 'IGNORED_DUPLICATE' }
        : payoutResult?.handled
          ? { status: 'PROCESSED' }
          : { status: 'REJECTED', errorCode: payoutResult?.reason ?? 'UNHANDLED_PAYOUT_EVENT' };
      await finalize({ provider: 'FLUTTERWAVE', dedupeKey }, outcome);
      return respond(res, outcome);
    }

    await finalize({ provider: 'FLUTTERWAVE', dedupeKey }, { status: 'PROCESSED' });
    respond(res, { status: 'PROCESSED' });
  } catch (error) {
    logger.error({ error, requestId: req.id }, 'Flutterwave webhook error');
    await recordWebhookResult({
      provider: 'FLUTTERWAVE',
      dedupeKey,
      processingStatus: 'FAILED',
      errorCode: 'INTERNAL_ERROR'
    });
    res.status(500).send('Internal Server Error');
  }
});

export default webhookRouter;
