import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { resolveActiveConfigVersion } from '../../../services/configVersionsService.js';
import { createMatch } from '../../match/service.js';

describe('Active Platform Configuration Resolution and Match Stamping', () => {
  let mockClient;

  beforeEach(() => {
    mockClient = {
      platformConfigVersion: {
        findFirst: jest.fn(),
        update: jest.fn()
      },
      rulesetVersion: {
        findFirst: jest.fn()
      },
      match: {
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: data.id, ...data }))
      }
    };
  });

  describe('1. An ACTIVE configuration existing', () => {
    it('resolveActiveConfigVersion returns the active config version ID using { status: "ACTIVE" }', async () => {
      mockClient.platformConfigVersion.findFirst.mockResolvedValueOnce({
        id: 'cfg-active-v1',
        version: 1,
        status: 'ACTIVE'
      });

      const activeId = await resolveActiveConfigVersion(mockClient);

      expect(activeId).toBe('cfg-active-v1');
      expect(mockClient.platformConfigVersion.findFirst).toHaveBeenCalledWith({
        where: { status: 'ACTIVE' },
        orderBy: { version: 'desc' }
      });
    });

    it('createMatch queries { status: "ACTIVE" } and stamps configVersionId on created match', async () => {
      mockClient.platformConfigVersion.findFirst.mockResolvedValueOnce({
        id: 'cfg-active-v1',
        version: 1,
        status: 'ACTIVE'
      });

      const match = await createMatch(mockClient, {
        matchId: 'm-100',
        playerLightId: 'p1',
        playerDarkId: 'p2',
        tier: 'AMATEUR',
        stakeMinorUnits: 1000n,
        commissionPercent: 10,
        timeControlSeconds: 60,
        currency: 'NGN'
      });

      expect(mockClient.platformConfigVersion.findFirst).toHaveBeenCalledWith({
        where: { status: 'ACTIVE' },
        orderBy: { version: 'desc' }
      });
      expect(mockClient.match.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          id: 'm-100',
          configVersionId: 'cfg-active-v1',
          settlementCommissionPercent: 10,
          timeControlSeconds: 60
        })
      });
      expect(match.configVersionId).toBe('cfg-active-v1');
    });
  });

  describe('2. No ACTIVE configuration existing', () => {
    it('resolveActiveConfigVersion returns null without throwing when no active config exists', async () => {
      mockClient.platformConfigVersion.findFirst.mockResolvedValueOnce(null);

      const activeId = await resolveActiveConfigVersion(mockClient);

      expect(activeId).toBeNull();
      expect(mockClient.platformConfigVersion.findFirst).toHaveBeenCalledWith({
        where: { status: 'ACTIVE' },
        orderBy: { version: 'desc' }
      });
    });

    it('createMatch creates match without configVersionId and does not throw on schema lag or missing active config', async () => {
      mockClient.platformConfigVersion.findFirst.mockResolvedValueOnce(null);

      const match = await createMatch(mockClient, {
        matchId: 'm-101',
        playerLightId: 'p1',
        playerDarkId: 'p2',
        tier: 'AMATEUR',
        stakeMinorUnits: 1000n,
        commissionPercent: 10,
        timeControlSeconds: 60,
        currency: 'NGN'
      });

      expect(mockClient.match.create).toHaveBeenCalledWith({
        data: expect.not.objectContaining({
          configVersionId: expect.anything()
        })
      });
      expect(match.id).toBe('m-101');
      expect(match.configVersionId).toBeUndefined();
    });
  });

  describe('3. Multiple historical SUPERSEDED versions', () => {
    it('correctly ignores superseded versions and resolves the single active version', async () => {
      // Simulate database with versions 1, 2, 3 SUPERSEDED, version 4 ACTIVE
      const databaseRows = [
        { id: 'cfg-v1', version: 1, status: 'SUPERSEDED' },
        { id: 'cfg-v2', version: 2, status: 'SUPERSEDED' },
        { id: 'cfg-v3', version: 3, status: 'SUPERSEDED' },
        { id: 'cfg-v4', version: 4, status: 'ACTIVE' }
      ];

      mockClient.platformConfigVersion.findFirst.mockImplementation(async ({ where, orderBy }) => {
        // Faithful reproduction of Prisma query semantics
        const filtered = databaseRows.filter((row) => {
          if (where?.status && row.status !== where.status) return false;
          return true;
        });
        if (orderBy?.version === 'desc') {
          filtered.sort((a, b) => b.version - a.version);
        }
        return filtered[0] || null;
      });

      const activeId = await resolveActiveConfigVersion(mockClient);
      expect(activeId).toBe('cfg-v4');

      const match = await createMatch(mockClient, {
        matchId: 'm-102',
        playerLightId: 'p1',
        playerDarkId: 'p2',
        tier: 'PRO',
        stakeMinorUnits: 5000n,
        commissionPercent: 10,
        timeControlSeconds: 45,
        currency: 'NGN'
      });

      expect(match.configVersionId).toBe('cfg-v4');
    });

    it('returns null if all versions are SUPERSEDED and none are ACTIVE', async () => {
      const databaseRows = [
        { id: 'cfg-v1', version: 1, status: 'SUPERSEDED' },
        { id: 'cfg-v2', version: 2, status: 'SUPERSEDED' }
      ];

      mockClient.platformConfigVersion.findFirst.mockImplementation(async ({ where }) => {
        return databaseRows.find((row) => row.status === where?.status) || null;
      });

      const activeId = await resolveActiveConfigVersion(mockClient);
      expect(activeId).toBeNull();
    });
  });

  describe('4. Configuration activation and subsequent match creation', () => {
    it('stamps newly activated configuration onto subsequent matches after activation transition', async () => {
      let activeRow = {
        id: 'cfg-v1',
        version: 1,
        status: 'ACTIVE'
      };

      mockClient.platformConfigVersion.findFirst.mockImplementation(async ({ where }) => {
        if (where?.status === 'ACTIVE' && activeRow?.status === 'ACTIVE') {
          return activeRow;
        }
        return null;
      });

      // Match 1 created while v1 is ACTIVE
      const match1 = await createMatch(mockClient, {
        matchId: 'm-before-activation',
        playerLightId: 'p1',
        playerDarkId: 'p2',
        tier: 'AMATEUR',
        stakeMinorUnits: 2000n,
        commissionPercent: 10,
        timeControlSeconds: 60,
        currency: 'NGN'
      });
      expect(match1.configVersionId).toBe('cfg-v1');

      // Admin activates version 2: v1 becomes SUPERSEDED, v2 becomes ACTIVE
      activeRow = {
        id: 'cfg-v2',
        version: 2,
        status: 'ACTIVE',
        activatedAt: new Date()
      };

      // Match 2 created after v2 activation
      const match2 = await createMatch(mockClient, {
        matchId: 'm-after-activation',
        playerLightId: 'p1',
        playerDarkId: 'p2',
        tier: 'AMATEUR',
        stakeMinorUnits: 2000n,
        commissionPercent: 10,
        timeControlSeconds: 60,
        currency: 'NGN'
      });
      expect(match2.configVersionId).toBe('cfg-v2');
      expect(match2.configVersionId).not.toBe(match1.configVersionId);
    });
  });
});
