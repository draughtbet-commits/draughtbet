import crypto from 'crypto';
import logger from '../../utils/logger.js';

export class KycProviderError extends Error {
  constructor(message = 'KYC provider error') {
    super(message);
    this.name = 'KycProviderError';
  }
}

/**
 * Simulated auto-verification is strictly forbidden in production and disabled
 * by default in development unless explicitly opted into (ALLOW_SIMULATED_KYC=true
 * or local dev SIMULATION_ENABLED=true).
 */
export const isSimulatedKycAllowed = () => {
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  if (process.env.NODE_ENV === 'test') {
    return true;
  }
  return (
    process.env.NODE_ENV === 'development' &&
    (process.env.ALLOW_SIMULATED_KYC === 'true' || process.env.SIMULATION_ENABLED === 'true')
  );
};

/**
 * Outcomes SIMULATED_KYC_RESULT may request. `pending` leaves the case open
 * the way a real provider would, which is what makes the in-review UI and the
 * admin approve/reject paths reachable without a live provider.
 */
export const SIMULATED_KYC_OUTCOMES = Object.freeze({
  pass: 'PASSED',
  fail: 'FAILED',
  pending: 'PENDING'
});

/**
 * Default safe KYC provider when no external automated KYC vendor (e.g. Dojah)
 * is integrated. Always places submissions into UNDER_REVIEW so an authorized
 * compliance reviewer must inspect and approve them; NEVER auto-verifies users.
 */
export class ManualReviewKycProvider {
  get mode() {
    return 'sync';
  }

  async start(_userId, { type = 'ID_DOCUMENT' } = {}) {
    return {
      providerReference: `manual-${crypto.randomUUID()}`,
      provider: 'manual',
      type
    };
  }

  async getResult(providerReference) {
    return {
      providerReference,
      provider: 'manual',
      status: 'UNDER_REVIEW',
      verdict: 'MANUAL_REVIEW_REQUIRED',
      checks: ['ID_DOCUMENT']
    };
  }
}

/**
 * Deterministic in-memory KYC provider strictly for automated tests and
 * explicitly opted-in local development simulations. Refuses to execute in
 * production so players can never self-verify via POST /verification/start.
 */
export class SimulatedKycProvider {
  constructor({ result = process.env.SIMULATED_KYC_RESULT || 'pass' } = {}) {
    if (!isSimulatedKycAllowed()) {
      throw new KycProviderError('Simulated KYC provider is disabled in this environment');
    }
    const outcome = SIMULATED_KYC_OUTCOMES[String(result).toLowerCase()];
    if (!outcome) {
      throw new KycProviderError(
        `Unknown SIMULATED_KYC_RESULT "${result}" (expected ${Object.keys(SIMULATED_KYC_OUTCOMES).join(', ')})`
      );
    }
    this.result = outcome;
  }

  get mode() {
    return 'sync';
  }

  async start(_userId, { type = 'ID_DOCUMENT' } = {}) {
    if (!isSimulatedKycAllowed()) {
      throw new KycProviderError('Simulated KYC provider is disabled in this environment');
    }
    return {
      providerReference: `sim-${crypto.randomUUID()}`,
      provider: 'simulated',
      type
    };
  }

  async getResult(providerReference) {
    if (!isSimulatedKycAllowed()) {
      throw new KycProviderError('Simulated KYC provider is disabled in this environment');
    }
    return {
      providerReference,
      provider: 'simulated',
      status: this.result,
      checks: ['ID_DOCUMENT']
    };
  }
}

/** Labels Dojah uses for a verification that reached a negative conclusion. */
const DOJAH_FAILURE_STATUSES = new Set(['failed', 'abandoned']);

/**
 * Dojah adapter.
 *
 * Dojah hosts the capture experience: the player completes ID capture and a
 * liveness selfie on their widget, and Dojah decides the outcome out of band.
 * So `start` does not call Dojah at all — we mint the `reference_id` that
 * identifies the attempt and hand back the widget URL to open. Dojah echoes
 * that reference back on the webhook, which is what lets an asynchronous result
 * be matched to its case.
 */
export class DojahKycProvider {
  constructor({
    appId = process.env.DOJAH_APP_ID,
    secretKey = process.env.DOJAH_SECRET_KEY,
    baseUrl = process.env.DOJAH_BASE_URL || 'https://sandbox.dojah.io',
    widgetId = process.env.DOJAH_WIDGET_ID,
    timeoutMs = 15000
  } = {}) {
    this.appId = appId;
    this.secretKey = secretKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.widgetId = widgetId;
    this.timeoutMs = timeoutMs;
  }

  /** The result arrives by webhook long after this call returns. */
  get mode() {
    return 'async';
  }

  async start(_userId) {
    if (!this.widgetId) {
      throw new KycProviderError('DOJAH_WIDGET_ID is not configured');
    }
    // Dojah requires at least 10 characters for a reference_id.
    const providerReference = `dbt-${crypto.randomUUID().replace(/-/g, '')}`;
    return {
      providerReference,
      provider: 'dojah',
      widgetUrl: this.widgetUrlFor(providerReference),
      widgetId: this.widgetId
    };
  }

  widgetUrlFor(providerReference) {
    const url = new URL('https://identity.dojah.io/');
    url.searchParams.set('widget_type', 'custom');
    url.searchParams.set('widget_id', this.widgetId);
    url.searchParams.set('reference_id', providerReference);
    return url.toString();
  }

  headers() {
    if (!this.appId || !this.secretKey) {
      throw new KycProviderError('Dojah credentials are not configured');
    }
    return { AppId: this.appId, Authorization: this.secretKey };
  }

  async getResult(providerReference) {
    const url = `${this.baseUrl}/api/v1/kyc/verification?reference_id=${encodeURIComponent(providerReference)}`;
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw new KycProviderError(`Dojah verification lookup failed: ${error.message}`);
    }

    if (res.status === 404) {
      return { providerReference, status: 'PENDING', checks: [] };
    }
    if (res.status === 429) {
      throw new KycProviderError('Dojah rate limited the verification lookup');
    }
    if (!res.ok) {
      throw new KycProviderError(`Dojah verification lookup returned ${res.status}`);
    }

    const payload = await res.json();
    return mapDojahVerification(payload);
  }

  verifyWebhookSignature(rawBody, signature) {
    if (!this.secretKey) {
      logger.error('Rejecting Dojah webhook: DOJAH_SECRET_KEY is not configured');
      return false;
    }
    if (typeof signature !== 'string' || signature.length === 0) return false;

    const expected = crypto.createHmac('sha256', this.secretKey).update(rawBody).digest('hex');
    const got = Buffer.from(signature);
    const want = Buffer.from(expected);
    if (got.length !== want.length) return false;
    return crypto.timingSafeEqual(got, want);
  }
}

const DOJAH_CHECK_TYPE_MAP = Object.freeze({
  id: 'ID_DOCUMENT',
  government_data: 'ID_DOCUMENT',
  selfie: 'SELFIE',
  address: 'PROOF_OF_ADDRESS',
  bvn: 'BVN',
  nin: 'NIN'
});

export const mapDojahVerification = (payload) => {
  const label = String(payload?.verification_status ?? '').toLowerCase();
  const data = payload?.data ?? {};

  const byType = new Map();
  for (const [key, value] of Object.entries(data)) {
    const type = DOJAH_CHECK_TYPE_MAP[key];
    if (!type || !value || typeof value !== 'object') continue;
    const passed = value.status === true;
    const seen = byType.get(type);
    byType.set(type, {
      type,
      passed: seen ? seen.passed && passed : passed,
      message: typeof value.message === 'string' ? value.message : null
    });
  }
  const checks = [...byType.values()];

  let status;
  if (label === 'completed') {
    status = payload?.status === true ? 'PASSED' : 'FAILED';
  } else if (DOJAH_FAILURE_STATUSES.has(label)) {
    status = 'FAILED';
  } else {
    status = 'PENDING';
  }

  return {
    providerReference: payload?.reference_id ?? null,
    status,
    checks,
    verificationType: payload?.verification_type ?? null,
    idType: payload?.id_type ?? null,
    message: typeof payload?.message === 'string' ? payload.message : null
  };
};

const PROVIDERS = {
  manual: () => new ManualReviewKycProvider(),
  simulated: () => new SimulatedKycProvider(),
  dojah: () => new DojahKycProvider()
};

export const ASYNC_KYC_PROVIDERS = Object.freeze(['dojah']);

export const resolveDefaultKycProviderName = () => {
  const configured = typeof process.env.KYC_PROVIDER === 'string'
    ? process.env.KYC_PROVIDER.trim().toLowerCase()
    : '';
  if (configured) {
    return configured;
  }
  return 'manual';
};

export const createKycProvider = (name = process.env.KYC_PROVIDER) => {
  if (!name) {
    if (process.env.NODE_ENV === 'production') {
      return new ManualReviewKycProvider();
    }
    throw new KycProviderError('KYC_PROVIDER is not configured');
  }
  const normalized = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (normalized === 'simulated' && process.env.NODE_ENV === 'production') {
    throw new KycProviderError(
      'KYC_PROVIDER is "simulated" in production, which would approve every applicant'
    );
  }
  if (normalized === 'simulated' && !isSimulatedKycAllowed()) {
    throw new KycProviderError(
      'Simulated KYC provider is forbidden in production or without explicit development opt-in'
    );
  }
  const factory = PROVIDERS[normalized];
  if (!factory) {
    throw new KycProviderError(`Unsupported or unconfigured KYC provider: ${normalized}`);
  }
  return factory();
};

export const SUPPORTED_KYC_PROVIDERS = Object.freeze(Object.keys(PROVIDERS));
