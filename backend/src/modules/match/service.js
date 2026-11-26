/**
 * MatchService — V2 match lifecycle.
 *
 * Owns the match state machine, participants, commercial/game-term snapshots
 * and availability queries. It NEVER touches balances directly: every money
 * movement goes through StakeService (reserve/release) or, later, the
 * settlement flow. This module is dependency-light so every socket and job can
 * import its status constants without pulling in wallet code. Every function
 * takes the data client (a Prisma tx or the root client) explicitly.
 *
 * Status vocabulary (MatchStatus enum):
 *   PRETTERMINAL — a match that still occupies its players: DRAFT, OPEN,
 *                  FUNDED, READY, IN_PLAY, plus legacy ACTIVE.
 *   LIVE         — the running-game set: IN_PLAY (post-refactor) and the legacy
 *                  ACTIVE value that pre-refactor matches were created with.
 *   Terminal     — SETTLED, COMPLETED, FORFEITED, DISPUTED, CANCELLED, EXPIRED,
 *                  RELEASED (the settlement path keeps writing COMPLETED for back-compat).
 */

export const LIVE_STATUSES = Object.freeze(['ACTIVE', 'IN_PLAY']);

export const RESERVED_STATUSES = Object.freeze(['DRAFT', 'OPEN', 'FUNDED', 'READY']);

export const PRETTERMINAL_STATUSES = Object.freeze([
  'DRAFT',
  'OPEN',
  'FUNDED',
  'READY',
  'IN_PLAY',
  'ACTIVE'
]);

export class InvalidTransitionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

export class MatchNotFoundError extends Error {
  constructor(message = 'Match not found') {
    super(message);
    this.name = 'MatchNotFoundError';
  }
}

export class NotParticipantError extends Error {
  constructor(message = 'Not a participant of this match') {
    super(message);
    this.name = 'NotParticipantError';
  }
}

export class MatchNotReadyError extends Error {
  constructor(message = 'Match is not in a state that can be marked ready') {
    super(message);
    this.name = 'MatchNotReadyError';
  }
}

/**
 * Allowed state transitions. The map below covers the structured lifecycle:
 * funding, ready, start, and abandonment before start. Settlement claims its
 * own transition (LIVE -> SETTLED) atomically inside the settlement service.
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  DRAFT: ['OPEN', 'CANCELLED', 'EXPIRED'],
  OPEN: ['FUNDED', 'CANCELLED', 'EXPIRED'],
  FUNDED: ['READY', 'RELEASED', 'CANCELLED', 'EXPIRED'],
  READY: ['IN_PLAY', 'RELEASED', 'CANCELLED', 'EXPIRED'],
  IN_PLAY: ['SETTLED'],
  ACTIVE: []
});

export const isLiveStatus = (status) => LIVE_STATUSES.includes(status);

export const isPreterminalStatus = (status) => PRETTERMINAL_STATUSES.includes(status);

/**
 * Creates the canonical Match in OPEN state with both MatchParticipant rows
 * (LIGHT/DARK) and the frozen commercial/game-term snapshots. No balances are
 * touched here — funding/reservation is StakeService's job, which then moves
 * the match OPEN -> FUNDED.
 */
export async function createMatch(
  client,
  {
    matchId,
    playerLightId,
    playerDarkId,
    tier,
    stakeMinorUnits,
    commissionPercent,
    timeControlSeconds,
    rulesetVersion,
    configurationVersion,
    currency
  }
) {
  // Stamp the frozen ruleset and platform-config version in effect at funding,
  // so later changes never retroactively alter what this match was played under.
  // Both resolve to null on schema lag so a match can never be blocked.
  const rulesetDefId =
    client?.rulesetVersion?.findFirst
      ? (await client.rulesetVersion.findFirst({ where: { active: true } }))?.id
      : null;
  const configVersionId =
    client?.platformConfigVersion?.findFirst
      ? (
          await client.platformConfigVersion.findFirst({
            where: { status: 'ACTIVE' },
            orderBy: { version: 'desc' }
          })
        )?.id
      : null;
  return await client.match.create({
    data: {
      id: matchId,
      playerLightId,
      playerDarkId,
      tier,
      stakeMinorUnits,
      status: 'OPEN',
      settlementCommissionPercent: commissionPercent,
      timeControlSeconds,
      ...(rulesetVersion !== undefined && rulesetVersion !== null ? { rulesetVersion } : {}),
      ...(configurationVersion !== undefined && configurationVersion !== null ? { configurationVersion } : {}),
      ...(currency !== undefined && currency !== null ? { currency } : {}),
      ...(rulesetDefId ? { rulesetDefId } : {}),
      ...(configVersionId ? { configVersionId } : {}),
      participants: {
        create: [
          { userId: playerLightId, side: 'LIGHT' },
          { userId: playerDarkId, side: 'DARK' }
        ]
      }
    }
  });
}

/**
 * Validated transition (throws on an illegal move). For use inside the callers'
 * transaction where the wallet locks serialize competing transitions.
 */
export async function transitionMatch(client, matchId, toStatus) {
  const current = await client.match.findUnique({
    where: { id: matchId },
    select: { status: true }
  });
  if (!current) throw new InvalidTransitionError(`Match not found: ${matchId}`);
  const allowed = ALLOWED_TRANSITIONS[current.status] ?? [];
  if (!allowed.includes(toStatus)) {
    throw new InvalidTransitionError(
      `Invalid match transition ${current.status} -> ${toStatus}`
    );
  }
  return await client.match.update({
    where: { id: matchId },
    data: { status: toStatus }
  });
}

/**
 * Idempotent CAS transition: advances the match only when its current status is
 * one of `fromStatuses`. Returns the number of rows updated (0 = not ours to
 * move). Used for the idempotent hooks (FUNDED -> READY on activation,
 * READY -> IN_PLAY on first live move) that may race a retrying actor.
 */
export async function transitionMatchWhere(client, matchId, fromStatuses, toStatus, extraData = {}) {
  const result = await client.match.updateMany({
    where: { id: matchId, status: { in: fromStatuses } },
    data: { status: toStatus, ...extraData }
  });
  return result.count;
}

/**
 * True when any of `playerIds` already holds a pre-terminal match. This is the
 * single choke point for "one game at a time": the queue-join guard, the
 * call-out accept guard, and the atomic funding re-check (inside the locked
 * wallet transaction) all use it, so a player can never be double-queued or
 * double-funded across those paths.
 */
export async function hasPreterminalMatchForPlayers(client, playerIds) {
  const row = await client.match.findFirst({
    where: {
      status: { in: PRETTERMINAL_STATUSES },
      // A free-play game is a practice game: it never counts as "one game at a
      // time", so it can never block a real match.
      mode: { not: 'FREE_PLAY' },
      OR: playerIds.flatMap((userId) => [
        { playerLightId: userId },
        { playerDarkId: userId }
      ])
    },
    select: { id: true }
  });
  return Boolean(row);
}

/**
 * A participant marks the match ready (contract §7 POST /matches/{id}/ready).
 * Only a match that is still pre-play can be readied: FUNDED advances to READY;
 * an already-READY retry is an idempotent no-op. Anything else (already live,
 * released, cancelled, expired) refuses. The explicit two-player ready gate and
 * its timeout are coordinated with the socket layer — this REST
 * endpoint records the server-visible readiness state only.
 */
export async function markReady(client, matchId, userId) {
  const match = await client.match.findUnique({
    where: { id: matchId },
    select: { id: true, status: true, playerLightId: true, playerDarkId: true }
  });
  if (!match) throw new MatchNotFoundError();
  if (match.playerLightId !== userId && match.playerDarkId !== userId) {
    throw new NotParticipantError();
  }
  if (match.status === 'READY') {
    return { matchId, status: 'READY', ready: true };
  }
  if (match.status !== 'FUNDED') {
    throw new MatchNotReadyError('Only a funded, not-yet-started match can be marked ready');
  }
  await transitionMatch(client, matchId, 'READY');
  return { matchId, status: 'READY', ready: true };
}

export default {
  LIVE_STATUSES,
  RESERVED_STATUSES,
  PRETTERMINAL_STATUSES,
  ALLOWED_TRANSITIONS,
  InvalidTransitionError,
  MatchNotFoundError,
  NotParticipantError,
  MatchNotReadyError,
  isLiveStatus,
  isPreterminalStatus,
  createMatch,
  transitionMatch,
  transitionMatchWhere,
  hasPreterminalMatchForPlayers,
  markReady
};