import jwt from 'jsonwebtoken';
import prisma from '../utils/db.js';
import logger from '../utils/logger.js';
import { getJwtSecret } from '../utils/jwtEnv.js';
import { resolveAppVersionPolicy, isVersionSupported } from '../utils/appVersion.js';
import { AuthService } from '../modules/auth/service.js';

const JWT_SECRET = getJwtSecret();

/**
 * Rejects sockets from unsupported app builds before the connection is
 * established. The version arrives via the handshake auth object (preferred,
 * `auth: { token, version }`) or the x-app-version header; unparseable or
 * unsupported versions are refused with a distinct upgrade-required error so
 * the client never silently falls back to older behaviour.
 */
const enforceAppVersion = (socket) => {
  const policy = resolveAppVersionPolicy();
  if (!policy) return null;

  const version = socket.handshake?.auth?.version
    || socket.handshake?.headers?.['x-app-version']
    || null;

  if (!version || !isVersionSupported(version)) {
    return new Error('UPGRADE_REQUIRED: update the app to continue');
  }
  return null;
};

/**
 * Socket.IO authentication middleware
 * Extracts JWT from `auth.token` or `handshake.headers.authorization`.
 * Verifies the signature AND re-checks the account in the database so a
 * suspended/banned user cannot authenticate a socket even with a valid,
 * unexpired access token. Records the access-token expiry so the server can
 * enforce connection lifetime (see guardSocketHandler).
 */
export const socketAuthMiddleware = async (socket, next) => {
  try {
    // 1. Try to get token from socket.handshake.auth (preferred in Socket.IO v3+)
    let token = socket.handshake.auth?.token;

    // 2. Fallback to authorization header
    if (!token && socket.handshake.headers?.authorization) {
      const authHeader = socket.handshake.headers.authorization;
      if (authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
      }
    }

    if (!token) {
      return next(new Error('Authentication error: Token missing'));
    }

    const versionError = enforceAppVersion(socket);
    if (versionError) {
      return next(versionError);
    }

    // Verify token with pinned HS256 algorithm and active session family check
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    if (
      typeof decoded.sessionFamily === 'string' &&
      decoded.sessionFamily.length > 0 &&
      !(await AuthService.isSessionFamilyActive(decoded.userId, decoded.sessionFamily))
    ) {
      return next(new Error('Authentication error: Session revoked'));
    }

    // Re-check the account still exists and is not banned
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, isBanned: true }
    });
    if (!user || user.isBanned) {
      return next(new Error('ACCOUNT_SUSPENDED: This account is suspended'));
    }

    // Attach decoded user info to the socket
    socket.user = {
      userId: decoded.userId,
      tokenExpiresAt: decoded.exp ? decoded.exp * 1000 : null
    };

    next();
  } catch (err) {
    // Distinguish an expired token from an invalid one. They used to collapse
    // into one opaque message, so the client could only react by retrying the
    // same dead token forever — an expired access token is recoverable by
    // refreshing, an invalid one is not.
    const expired = err?.name === 'TokenExpiredError';
    const code = expired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID';
    logger.warn(
      { err: err.message, code, socketId: socket.id },
      'Socket authentication failed'
    );
    next(new Error(`${code}: ${expired ? 'Access token expired' : 'Invalid or expired token'}`));
  }
};