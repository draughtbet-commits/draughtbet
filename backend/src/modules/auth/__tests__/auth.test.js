import { jest } from '@jest/globals';

// Clear env vars to prevent real connections via dotenv
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';

const mockPrisma = {
  $transaction: jest.fn(),
  user: {
    findUnique: jest.fn(),
    update: jest.fn()
  },
  deviceFingerprint: {
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn()
  },
  ledgerAccount: {
    findMany: jest.fn()
  },
  ledgerEntry: {
    aggregate: jest.fn()
  },
  adminRoleAssignment: {
    findMany: jest.fn()
  },
  adminAuditLog: {
    create: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn()
  },
  userSession: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn()
  },
  securityEvent: {
    create: jest.fn()
  }
};

jest.unstable_mockModule('../../../utils/db.js', () => ({
  default: mockPrisma
}));

const sendEmailMock = jest.fn().mockResolvedValue({ delivered: true, skipped: false });
jest.unstable_mockModule('../../../services/emailService.js', () => ({
  sendEmail: sendEmailMock
}));

const { default: app } = await import('../../../app.js');
const { default: request } = await import('supertest');
const { AuthService } = await import('../service.js');
const { default: bcrypt } = await import('bcrypt');

const mockRedis = {
  set: jest.fn(),
  get: jest.fn(),
  del: jest.fn(),
  scanStream: jest.fn(),
  eval: jest.fn(),
};
mockRedis.get.mockResolvedValue('ng');

const logger = (await import('../../../utils/logger.js')).default;
jest.spyOn(logger, 'error').mockImplementation(() => {});
jest.spyOn(logger, 'info').mockImplementation(() => {});

// Override the module variables for testing
AuthService.__setPrisma(mockPrisma);
AuthService.__setRedis(mockRedis);

// A valid, non-banned user returned by requireAuth's DB lookup.
const authedUser = {
  id: 'user-id',
  email: 'test@example.com',
  tier: 'AMATEUR',
  isBanned: false
};

beforeEach(() => {
  jest.clearAllMocks();
  // requireAuth looks up the user by id for every protected request.
  mockPrisma.user.findUnique.mockResolvedValue(authedUser);
  // Default: no admin roles -> the RBAC gate denies (403) any admin route.
  mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([]);
});

describe('Auth System', () => {

  describe('POST /auth/register', () => {
    it('should reject under 18 users via Zod', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'Password1',
          dateOfBirth: new Date().toISOString() // today, so 0 years old
        });
      expect(res.status).toBe(400);
      expect(res.body.errors[0].message).toMatch(/18 years old/);
    });

    it('should reject weak passwords via Zod', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'weak',
          dateOfBirth: '2000-01-01'
        });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body.errors)).toMatch(/uppercase|lowercase|digit|8/);
    });

    it('should securely log registration failures without raw body', async () => {
      mockPrisma.$transaction.mockRejectedValueOnce(new Error('DB connection failed'));

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'NG',
          geoBinding: 'geo-abcdefgh',
          fingerprintHash: 'hash123'
        });

      expect(res.status).toBe(500); // generic error surfaced by express error handler
      expect(logger.error).toHaveBeenCalled();
      const logCall = logger.error.mock.calls[0][0];
      expect(logCall.email).toBe('test@example.com');
      expect(logCall.password).toBeUndefined();
    });

    it('should successfully register user in atomic transaction', async () => {
      mockPrisma.$transaction.mockResolvedValueOnce({ id: 'user-id' });

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'NG',
          geoBinding: 'geo-abcdefgh'
        });

      expect(res.status).toBe(201);
      expect(mockPrisma.$transaction).toHaveBeenCalled();
      // The geo evidence token is consumed on successful registration
      expect(mockRedis.del).toHaveBeenCalledWith('geo:binding:geo-abcdefgh');
    });

    it('sends a welcome email after successful registration', async () => {
      mockPrisma.$transaction.mockResolvedValueOnce({
        id: 'user-id',
        email: 'new@example.com',
        fullName: 'New Player'
      });

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'new@example.com',
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'NG',
          geoBinding: 'geo-abcdefgh'
        });

      expect(res.status).toBe(201);
      expect(sendEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'new@example.com',
          subject: expect.stringContaining('Welcome to Draught Bet')
        })
      );
    });

    it('should register with username/fullName/address/phone/countryCode and normalize phone', async () => {
      mockPrisma.$transaction.mockResolvedValueOnce({ id: 'user-id' });

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          phone: '08031234567',
          username: 'skilled_player',
          fullName: 'Jane Doe',
          address: '14 Marina Road, Lagos',
          password: 'StrongPassword1',
          dateOfBirth: '1995-05-10',
          countryCode: 'NG',
          geoBinding: 'geo-abcdefgh'
        });

      expect(res.status).toBe(201);
      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should reject registration from a blocked country', async () => {
      mockRedis.get.mockResolvedValueOnce('us');
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'US',
          geoBinding: 'geo-usresolv'
        });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('This app is not available in your country');
    });

    it('should reject registration when the geo token is expired or invalid', async () => {
      mockRedis.get.mockResolvedValueOnce(null);

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'NG',
          geoBinding: 'geo-staletoken'
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Geo evidence expired or invalid');
    });

    it('should reject registration when the geo token binds a different country', async () => {
      mockRedis.get.mockResolvedValueOnce('gh');

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'test@example.com',
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'NG',
          geoBinding: 'geo-ghresolv'
        });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('This app is not available in your country');
    });

    it('should reject registration with neither email nor phone via Zod', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          password: 'StrongPassword1',
          dateOfBirth: '2000-01-01',
          countryCode: 'NG',
          geoBinding: 'geo-abcdefgh'
        });

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body.errors)).toMatch(/Email or phone is required/);
    });
  });

  describe('POST /auth/check-availability', () => {
    it('should report an email as unavailable when it already exists', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'existing-user' });

      const res = await request(app)
        .post('/api/v1/auth/check-availability')
        .send({ type: 'email', value: 'taken@example.com' });

      expect(res.status).toBe(200);
      expect(res.body.available).toBe(false);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'taken@example.com' } })
      );
    });

    it('should report a phone as available when it is free', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);

      const res = await request(app)
        .post('/api/v1/auth/check-availability')
        .send({ type: 'phone', value: '08031234567' });

      expect(res.status).toBe(200);
      expect(res.body.available).toBe(true);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { phone: '+08031234567' } })
      );
    });
  });

  describe('POST /auth/geo-locate', () => {
    beforeEach(() => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          address: { country_code: 'ng', country: 'Nigeria' }
        })
      });
    });

    afterEach(() => {
      delete global.fetch;
    });

    it('should return allowed country from coordinates with a geo binding token', async () => {
      const res = await request(app)
        .post('/api/v1/auth/geo-locate')
        .send({ lat: 6.5244, lng: 3.3792 });

      expect(res.status).toBe(200);
      expect(res.body.countryCode).toBe('ng');
      expect(res.body.allowed).toBe(true);
      expect(typeof res.body.binding).toBe('string');
      expect(res.body.binding.length).toBeGreaterThan(8);
      expect(mockRedis.set).toHaveBeenCalledWith(
        `geo:binding:${res.body.binding}`,
        'ng',
        'EX',
        expect.any(Number)
      );
    });

    it('should flag restricted countries as blocked and mint no binding', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          address: { country_code: 'us', country: 'United States' }
        })
      });

      const res = await request(app)
        .post('/api/v1/auth/geo-locate')
        .send({ lat: 40.7128, lng: -74.0060 });

      expect(res.status).toBe(200);
      expect(res.body.allowed).toBe(false);
      expect(res.body.binding).toBeNull();
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('should validate coordinate ranges via Zod', async () => {
      const res = await request(app)
        .post('/api/v1/auth/geo-locate')
        .send({ lat: 999, lng: 0 });

      expect(res.status).toBe(400);
    });
  });

  describe('POST /auth/login', () => {
    it('should still authenticate a banned account (ban gates activity, not access)', async () => {
      const hash = await bcrypt.hash('StrongPassword1', 1);
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'user-id',
        email: 'banned@example.com',
        isBanned: true,
        passwordHash: hash
      });

      const wrongPassRes = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: 'banned@example.com',
          password: 'WrongPassword9'
        });
      expect(wrongPassRes.status).toBe(401);
      expect(wrongPassRes.body.error).toBe('Invalid credentials');

      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'user-id',
        email: 'banned@example.com',
        isBanned: true,
        passwordHash: hash
      });
      mockPrisma.userSession.create.mockResolvedValueOnce({ id: 'session-id' });

      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: 'banned@example.com',
          password: 'StrongPassword1'
        });

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeDefined();
      expect(res.body.refreshToken).toBeDefined();
    });

    it('should issue tokens on successful login', async () => {
      const hash = await bcrypt.hash('StrongPassword1', 1);
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'user-id',
        email: 'test@example.com',
        isBanned: false,
        passwordHash: hash
      });

      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: 'test@example.com',
          password: 'StrongPassword1'
        });

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('accessToken');
      expect(res.body).toHaveProperty('refreshToken');

      // Redis should have stored the refresh token
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.stringContaining('refresh:user-id:'),
        'valid',
        'EX',
        expect.any(Number)
      );
    });

    it('should log in with a phone number (non-email identifier)', async () => {
      const hash = await bcrypt.hash('StrongPassword1', 1);
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'user-id',
        phone: '+08123456789',
        isBanned: false,
        passwordHash: hash
      });

      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({
          phone: '08123456789',
          password: 'StrongPassword1'
        });

      expect(res.status).toBe(200);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { phone: '+08123456789' } })
      );
    });
  });

  describe('POST /auth/refresh', () => {
    it('rotates the refresh token and invalidates the old one atomically', async () => {
      mockRedis.eval.mockResolvedValueOnce(1);

      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({
          userId: 'user-id',
          refreshToken: 'old-token'
        });

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('accessToken');
      expect(res.body).toHaveProperty('refreshToken');
      expect(res.body.refreshToken).not.toBe('old-token');

      // The Lua script claimed the old key in a single round trip.
      expect(mockRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining('DEL'),
        1,
        'refresh:user-id:old-token'
      );
      expect(mockRedis.get).not.toHaveBeenCalled();
      expect(mockRedis.del).not.toHaveBeenCalled();
    });

    it('rejects reuse of a consumed refresh token', async () => {
      mockRedis.eval.mockResolvedValueOnce(null);

      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ userId: 'user-id', refreshToken: 'stale-token' });

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Invalid or expired refresh token');
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('still refreshes for a banned account (ban gates activity, not access)', async () => {
      mockRedis.eval.mockResolvedValueOnce(1);
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'user-id', isBanned: true });
      mockPrisma.userSession.update.mockResolvedValueOnce({ id: 'session-id' });
      mockPrisma.userSession.create.mockResolvedValueOnce({ id: 'session-id' });

      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ userId: 'user-id', refreshToken: 'old-token' });

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeDefined();
    });

    it('should refuse to refresh for a deleted account', async () => {
      mockRedis.eval.mockResolvedValueOnce(1);
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);

      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ userId: 'user-id', refreshToken: 'old-token' });

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Invalid or expired refresh token');
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('fails closed outside development/test when Redis is unavailable', async () => {
      const prevEnv = process.env.NODE_ENV;
      const offlineRedis = { ...mockRedis, status: 'reconnecting' };
      AuthService.__setRedis(offlineRedis);

      try {
        for (const env of ['production', 'staging', undefined]) {
          if (env === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = env;

          await expect(AuthService.issueTokens('user-id')).rejects.toThrow(
            'Authentication session store unavailable'
          );
          await expect(AuthService.refresh('user-id', 'old-token')).rejects.toThrow(
            'Authentication session store unavailable'
          );
          await expect(AuthService.createGeoBinding('ng')).resolves.toBeNull();
        }
      } finally {
        process.env.NODE_ENV = prevEnv;
        AuthService.__setRedis(mockRedis);
      }
    });

    it('enforces single-winner atomic PostgreSQL CAS rotation during dev/test Redis fallback', async () => {
      const offlineRedis = { ...mockRedis, status: 'reconnecting' };
      AuthService.__setRedis(offlineRedis);

      try {
        mockPrisma.userSession.findUnique.mockResolvedValue({
          id: 'sess-1',
          userId: 'user-id',
          family: 'fam-1',
          status: 'ACTIVE',
          expiresAt: new Date(Date.now() + 60_000)
        });
        mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-id', isBanned: false });
        // Simulate concurrent loser where another worker already flipped status != ACTIVE
        mockPrisma.userSession.updateMany.mockResolvedValueOnce({ count: 0 });

        await expect(AuthService.refresh('user-id', 'race-token')).rejects.toThrow(
          'Invalid or expired refresh token'
        );
        expect(mockPrisma.userSession.create).not.toHaveBeenCalled();
      } finally {
        AuthService.__setRedis(mockRedis);
      }
    });
  });

  describe('PATCH /admin/users/:userId/ban', () => {
    it('should deny non-admin accounts', async () => {
      const token = (await AuthService.issueTokens('user-id')).accessToken;

      const res = await request(app)
        .patch('/api/v1/admin/users/other/ban')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(403);
    });

    it('bans a user, revokes their refresh tokens and drops their sockets', async () => {
      const token = (await AuthService.issueTokens('admin')).accessToken;
      mockPrisma.user.findUnique
        .mockResolvedValueOnce({ id: 'admin', isAdmin: true, isBanned: false })
        .mockResolvedValueOnce({ id: 'target', isBanned: false });
      mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([
        { role: { name: 'SUPER_ADMIN' } }
      ]);
      mockPrisma.user.update.mockResolvedValueOnce({ id: 'target', email: 't@t', isBanned: true });
      mockRedis.scanStream.mockImplementation(() => ({
        [Symbol.asyncIterator]: async function* () { yield ['refresh:target:t1']; }
      }));

      const res = await request(app)
        .patch('/api/v1/admin/users/target/ban')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.user.isBanned).toBe(true);
      expect(res.body.message).toBe('Account suspended');
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'target' },
        data: { isBanned: true },
        select: { email: true, id: true, isBanned: true }
      });
      expect(mockRedis.del).toHaveBeenCalledWith(['refresh:target:t1']);
    });

    it('should return 404 when banning a missing user', async () => {
      const token = (await AuthService.issueTokens('admin')).accessToken;
      mockPrisma.user.findUnique
        .mockResolvedValueOnce({ id: 'admin', isAdmin: true, isBanned: false })
        .mockResolvedValueOnce(null);
      mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([
        { role: { name: 'SUPER_ADMIN' } }
      ]);

      const res = await request(app)
        .patch('/api/v1/admin/users/missing/ban')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /admin/users/:userId/unban', () => {
    it('should reinstate a banned user without revoking refresh tokens', async () => {
      const token = (await AuthService.issueTokens('admin')).accessToken;
      mockPrisma.user.findUnique
        .mockResolvedValueOnce({ id: 'admin', isAdmin: true, isBanned: false })
        .mockResolvedValueOnce({ id: 'target', isBanned: true });
      mockPrisma.adminRoleAssignment.findMany.mockResolvedValue([
        { role: { name: 'SUPER_ADMIN' } }
      ]);
      mockPrisma.user.update.mockResolvedValueOnce({ id: 'target', isBanned: false });

      const res = await request(app)
        .patch('/api/v1/admin/users/target/unban')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.user.isBanned).toBe(false);
      expect(res.body.message).toBe('Account reinstated');
      expect(mockRedis.del).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/logout', () => {
    it('invalidates the token and disconnects the user sockets on logout', async () => {
      const token = (await AuthService.issueTokens('user-id')).accessToken;

      const res = await request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${token}`)
        .send({ refreshToken: 'token-to-delete' });

      expect(res.status).toBe(200);
      expect(mockRedis.del).toHaveBeenCalledWith('refresh:user-id:token-to-delete');
    });
  });

  describe('GET /auth/me', () => {
    it('returns profile including the predesigned avatar', async () => {
      const token = (await AuthService.issueTokens('user-id')).accessToken;
      // requireAuth's lookup and getProfile both hit user.findUnique; mock the
      // full profile as the persistent return value. The balance shown comes
      // from the V2 ledger PLAYER_AVAILABLE net, not the Wallet row.
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'user-id',
        email: 'test@example.com',
        username: 'skilled_player',
        fullName: 'Jane Doe',
        avatar: 'avatar_03',
        tier: 'AMATEUR',
        isBanned: false,
        wallet: { currency: 'NGN' },
        _count: { notifications: 2 }
      });
      mockPrisma.ledgerAccount.findMany.mockResolvedValue([{ id: 'acc-1' }]);
      mockPrisma.ledgerEntry.aggregate.mockResolvedValue({
        _sum: { amountMinorUnits: 1000n }
      });

      const res = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.avatar).toBe('avatar_03');
      expect(res.body.username).toBe('skilled_player');
      expect(res.body.walletBalanceMinorUnits).toBe('1000');
    });
  });

  describe('PATCH /auth/me', () => {
    it('updates the avatar', async () => {
      const token = (await AuthService.issueTokens('user-id')).accessToken;
      mockPrisma.user.update.mockResolvedValueOnce({
        id: 'user-id',
        email: 'test@example.com',
        username: 'skilled_player',
        fullName: 'Jane Doe',
        avatar: 'avatar_07',
        tier: 'AMATEUR'
      });

      const res = await request(app)
        .patch('/api/v1/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ avatar: 'avatar_07' });

      expect(res.status).toBe(200);
      expect(res.body.avatar).toBe('avatar_07');
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-id' },
        data: { avatar: 'avatar_07' }
      });
    });

    it('rejects an empty avatar id', async () => {
      const token = (await AuthService.issueTokens('user-id')).accessToken;

      const res = await request(app)
        .patch('/api/v1/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ avatar: '' });

      expect(res.status).toBe(400);
    });
  });

});
