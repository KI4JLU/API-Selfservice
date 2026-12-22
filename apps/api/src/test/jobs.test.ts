import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { account, apiKeys, eq, jobState, user as userTable } from '@api-selfservice/db';
import { runAffiliationCheck, runDeletionReminder, runKeyExpiry } from '../jobs/index.js';
import { syncIdpClaims } from '../services/users.js';
import { approvedCostCenterFor, BASE_NOW, createTestApp, DAY, expectError, syncProvidersWithFree, uniqEmail, type Client, type TestApp } from './harness.js';

describe('jobs', () => {
  let t: TestApp;
  let admin: Client;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await t.login({ admin: true });
    await syncProvidersWithFree(admin);
  });
  afterAll(() => t.close());
  beforeEach(() => {
    t.clock.now = new Date(BASE_NOW);
  });

  const at = (days: number) => new Date(BASE_NOW.getTime() + days * DAY);

  async function userWithKey(name = 'k') {
    const u = await t.login();
    const cc = await approvedCostCenterFor(t, admin, u);
    const k = (await u.post('/api-keys', { name, models: ['gpt-4o'], costCenterId: cc.id })).body as { id: string; expiresAt: string };
    return { u, cc, k, litellmKeyId: await t.litellmKeyIdOf(k.id) };
  }

  describe('runKeyExpiry', () => {
    it('warns once at 7d and 1d with a renew link, marks the key expired without blocking it in LiteLLM (#11)', async () => {
      const { u, k, litellmKeyId } = await userWithKey('expiring');
      expect(new Date(k.expiresAt).getTime()).toBe(at(182).getTime());

      // far away: nothing
      t.clock.now = at(100);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 0, expired: 0 });
      expect(await t.notificationsOf('key_expires_7d', u.email)).toHaveLength(0);

      // 13 days before expiry: still nothing since #11
      t.clock.now = at(169);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 0, expired: 0 });

      // 6 days before expiry: 7d warning, once, with a link that opens the renewal
      t.clock.now = at(176);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 1, expired: 0 });
      expect(await t.notificationsOf('key_expires_7d', u.email)).toHaveLength(1);
      const mail = t.mailer.sent.find((m) => m.to === u.email && m.subject.includes('7 Tagen'));
      expect(mail?.text).toContain('expiring');
      expect(mail?.text).toContain(k.expiresAt.slice(0, 10));
      expect(mail?.text).toContain(`/keys?renew=${k.id}`);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 0, expired: 0 });
      expect(await t.notificationsOf('key_expires_7d', u.email)).toHaveLength(1);
      expect((await t.keyRow(k.id)).notified14d).toBe(true);
      expect((await t.keyRow(k.id)).status).toBe('active');

      // half a day before expiry: 1d warning, once
      t.clock.now = at(181.5);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 1, expired: 0 });
      expect(await t.notificationsOf('key_expires_1d', u.email)).toHaveLength(1);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 0, expired: 0 });
      expect(await t.notificationsOf('key_expires_1d', u.email)).toHaveLength(1);

      // expiry: status expired and a mail; LiteLLM enforces `expires` itself, no block
      t.clock.now = at(183);
      const r = await admin.post('/admin/jobs/key-expiry');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ warned: 0, expired: 1 });
      const row = await t.keyRow(k.id);
      expect(row.status).toBe('expired');
      expect(row.blockedReason).toBe('expired');
      expect(t.mock.keys.get(litellmKeyId)!.blocked).toBe(false);
      expect(t.mock.keys.get(litellmKeyId)!.expires).toBe(k.expiresAt);
      expect(await t.notificationsOf('key_expired', u.email)).toHaveLength(1);
      expect((await u.get('/api-keys')).body.items[0].status).toBe('expired');
      // a second run does nothing more
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 0, expired: 0 });
      expect(await t.notificationsOf('key_expired', u.email)).toHaveLength(1);

      // the same secret cannot run past creation + 182 days; a renewal gives a new key
      expectError(await u.patch(`/api-keys/${k.id}`, { expiresAt: at(190).toISOString() }), 422, 'KEY_EXPIRY_OUT_OF_RANGE');
      const renewed = await u.post(`/api-keys/${k.id}/renew`, {});
      expect(renewed.status).toBe(201);
      expect(renewed.body.status).toBe('active');
      expect(new Date(renewed.body.expiresAt).getTime()).toBe(at(183 + 182).getTime());
    });

    it('a renewed key that keeps running gets no reminders and no expiry mail (review)', async () => {
      const { u, k } = await userWithKey('renewed');
      t.clock.now = at(170);
      const r = await u.post(`/api-keys/${k.id}/renew`, {});
      expect(r.status).toBe(201);
      expect((await t.keyRow(k.id)).replacedBy).toBe(r.body.id);
      t.clock.now = at(176);
      await runKeyExpiry(t.deps);
      t.clock.now = at(181.5);
      await runKeyExpiry(t.deps);
      t.clock.now = at(183);
      await runKeyExpiry(t.deps);
      expect((await t.keyRow(k.id)).status).toBe('expired');
      for (const type of ['key_expires_7d', 'key_expires_1d', 'key_expired'] as const) expect(await t.notificationsOf(type, u.email)).toHaveLength(0);
    });

    it('a key that jumps straight past the 1d threshold gets only the 1d warning; blocked keys are ignored', async () => {
      const { u, k } = await userWithKey('late');
      const { k: blocked } = await userWithKey('blocked');
      await admin.post(`/admin/api-keys/${blocked.id}/block`, { blocked: true });
      t.clock.now = at(181.9);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 1, expired: 0 });
      expect(await t.notificationsOf('key_expires_1d', u.email)).toHaveLength(1);
      expect(await t.notificationsOf('key_expires_7d', u.email)).toHaveLength(0);
      expect((await t.keyRow(k.id)).notified14d).toBe(true);
      t.clock.now = at(200);
      expect(await runKeyExpiry(t.deps)).toEqual({ warned: 0, expired: 1 });
      expect((await t.keyRow(blocked.id)).status).toBe('blocked');
    });
  });

  describe('runDeletionReminder', () => {
    it('mails admins once per user deactivated longer than DELETION_GRACE_DAYS', async () => {
      const victim = await t.login({ name: 'Gone' });
      const recent = await t.login({ name: 'Recent' });
      await admin.post(`/admin/users/${victim.userId}/deactivate`);
      t.clock.now = at(200);
      await admin.post(`/admin/users/${recent.userId}/deactivate`);

      expect(await runDeletionReminder(t.deps)).toEqual({ due: 0, sent: 0 });
      t.clock.now = at(366);
      expect(await runDeletionReminder(t.deps)).toEqual({ due: 1, sent: 1 });
      const mails = await t.notificationsOf('deletion_due', admin.email);
      expect(mails).toHaveLength(1);
      const mail = t.mailer.sent.find((m) => m.to === admin.email && m.subject.startsWith('Löschfrist'));
      expect(mail?.subject).toContain(victim.email);
      expect(mail?.text).toContain(BASE_NOW.toISOString().slice(0, 10));
      // no mail to the deactivated user, only once for admins
      expect(await t.notificationsOf('deletion_due', victim.email)).toHaveLength(0);
      expect(await runDeletionReminder(t.deps)).toEqual({ due: 1, sent: 0 });
      // the second one becomes due later
      t.clock.now = at(200 + 366);
      expect(await runDeletionReminder(t.deps)).toEqual({ due: 2, sent: 1 });
      expect(await t.notificationsOf('deletion_due', admin.email)).toHaveLength(2);
      // reactivated users are no longer due
      await admin.post(`/admin/users/${victim.userId}/reactivate`);
      expect(await runDeletionReminder(t.deps)).toEqual({ due: 1, sent: 0 });
    });
  });

  describe('runAffiliationCheck', () => {
    it('deactivates users whose captured affiliation is invalid, once', async () => {
      const { u, k, litellmKeyId } = await userWithKey();
      const fine = await t.login();
      await t.db
        .update(userTable)
        .set({ affiliationValid: false, affiliation: ['alumni'] })
        .where(eq(userTable.id, u.userId));
      expectError(await u.get('/me'), 403, 'ACCOUNT_INVALID_AFFILIATION');

      // without Keycloak admin credentials the captured claims are used
      expect(await runAffiliationCheck(t.deps, null)).toMatchObject({ deactivated: 1, aborted: false });
      const view = (await admin.get(`/admin/users/${u.userId}`)).body;
      expect(view).toMatchObject({ status: 'deactivated', deletedReason: 'affiliation' });
      expect((await t.keyRow(k.id)).status).toBe('blocked');
      expect((await t.keyRow(k.id)).blockedReason).toBe('affiliation_invalid');
      expect(t.mock.keys.get(litellmKeyId)!.blocked).toBe(true);
      expect(await t.notificationsOf('account_invalid_deactivated', u.email)).toHaveLength(1);
      expect(await t.notificationsOf('account_invalid_deactivated', admin.email)).toHaveLength(1);
      expect((await fine.get('/me')).status).toBe(200);
      // already deactivated users are not processed again
      expect(await runAffiliationCheck(t.deps, null)).toMatchObject({ deactivated: 0, aborted: false });
      expect(await t.notificationsOf('account_invalid_deactivated', u.email)).toHaveLength(1);
    });

    it('is a no-op when KEYCLOAK_AFFILIATION_VALID is empty', async () => {
      const deps = { ...t.deps, env: { ...t.deps.env, KEYCLOAK_AFFILIATION_VALID: [] } };
      const u = await t.login();
      await t.db.update(userTable).set({ affiliationValid: false }).where(eq(userTable.id, u.userId));
      expect(await runAffiliationCheck(deps, null)).toEqual({ checked: 0, deactivated: 0, aborted: false });
      expect((await admin.get(`/admin/users/${u.userId}`)).body.status).toBe('active');
      await t.db.update(userTable).set({ affiliationValid: true }).where(eq(userTable.id, u.userId));
    });

    it('with a Keycloak admin client every active user with a subject is re-checked; errors abort without deactivating', async () => {
      const mk = async (sub: string | null) => {
        const c = await t.login();
        // the Keycloak subject lives in the Better Auth account row (no user column any more)
        if (sub) await t.db.insert(account).values({ accountId: sub, providerId: 'keycloak', userId: c.userId });
        return c;
      };
      const run = uniqEmail('kc').slice(3, 11);
      const valid = await mk(`valid-${run}`);
      const disabled = await mk(`disabled-${run}`);
      const gone = await mk(`gone-${run}`);
      const alumni = await mk(`alumni-${run}`);
      const noSub = await mk(null);
      const fake = {
        async getUser(sub: string) {
          if (sub === `valid-${run}`) return { enabled: true, groups: ['LiteLLMAdmin'], affiliation: ['staff'] };
          if (sub === `disabled-${run}`) return { enabled: false, groups: [], affiliation: ['member'] };
          if (sub === `alumni-${run}`) return { enabled: true, groups: [], affiliation: ['alumni'] };
          if (sub === `gone-${run}`) return null;
          return { enabled: true, groups: [], affiliation: ['member'] };
        },
      };
      const res = await runAffiliationCheck(t.deps, fake);
      expect(res.aborted).toBe(false);
      expect(res.deactivated).toBeGreaterThanOrEqual(3);
      expect(res.checked).toBeGreaterThanOrEqual(4);
      const status = async (c: Client) => (await admin.get(`/admin/users/${c.userId}`)).body as { status: string; deletedReason: string | null; role: string; roleFromIdp: boolean };
      expect(await status(valid)).toMatchObject({ status: 'active', role: 'admin', roleFromIdp: true });
      expect(await status(disabled)).toMatchObject({ status: 'deactivated', deletedReason: 'affiliation' });
      expect(await status(gone)).toMatchObject({ status: 'deactivated', deletedReason: 'affiliation' });
      expect(await status(alumni)).toMatchObject({ status: 'deactivated', deletedReason: 'affiliation' });
      expect(await status(noSub)).toMatchObject({ status: 'active' });
      // the check does not count as a login
      const row = (await t.db.query.user.findFirst({ where: eq(userTable.id, valid.userId) }))!;
      expect(row.lastLoginAt?.getTime()).toBeLessThan(t.clock.now.getTime() + 1);
      expect(row.affiliation).toEqual(['staff']);

      // Keycloak outage: abort, nobody deactivated (O-7)
      const failing = {
        async getUser() {
          throw new Error('503');
        },
      };
      const before = (await admin.get('/admin/users?pageSize=200')).body.total;
      expect(await runAffiliationCheck(t.deps, failing)).toEqual({ checked: 0, deactivated: 0, aborted: true });
      expect((await admin.get('/admin/users?pageSize=200')).body.total).toBe(before);
      expect(await status(valid)).toMatchObject({ status: 'active' });
    });
  });

  describe('budget blocks and lasting blocks', () => {
    // these tests move the clock ahead; the next ingest must not start from there
    beforeEach(async () => {
      await t.db.delete(jobState).where(eq(jobState.key, 'ingest:last_time'));
    });

    const nextMonth = () => new Date(Date.UTC(BASE_NOW.getUTCFullYear(), BASE_NOW.getUTCMonth() + 1, 2));

    /** A user whose only key is blocked because the given monthly budget is exhausted. */
    async function exhausted(budget: 'user' | 'cost_center') {
      const x = await userWithKey();
      if (budget === 'user') await admin.put(`/admin/users/${x.u.userId}/budget`, { amount: 10, period: 'monthly' });
      else expect((await admin.patch(`/cost-centers/${x.cc.id}`, { maxBudget: 10, budgetPeriod: 'monthly' })).status).toBe(200);
      await t.addLog(x.k.id, { spend: 11, startTime: t.ago(1) });
      await t.ingest();
      expect(await t.keyRow(x.k.id)).toMatchObject({ status: 'blocked', blockedReason: `${budget}_budget` });
      return x;
    }

    async function expectBlocked(x: Awaited<ReturnType<typeof exhausted>>, reason: string) {
      expect(await t.keyRow(x.k.id)).toMatchObject({ status: 'blocked', blockedReason: reason });
      expect(t.mock.keys.get(x.litellmKeyId)!.blocked).toBe(true);
    }

    it.each(['user', 'cost_center'] as const)('a new period of the %s budget unblocks keys of active users only', async (budget) => {
      const active = await exhausted(budget);
      const left = await exhausted(budget);
      const invalid = await exhausted(budget);
      await admin.post(`/admin/users/${left.u.userId}/deactivate`);
      await syncIdpClaims(t.deps, invalid.u.userId, { sub: null, affiliation: ['alumni'], isAdmin: false, affiliationValid: false });
      await expectBlocked(left, 'user_deactivated');
      await expectBlocked(invalid, 'affiliation_invalid');

      t.clock.now = nextMonth();
      await t.ingest();
      expect((await t.keyRow(active.k.id)).status).toBe('active');
      expect(t.mock.keys.get(active.litellmKeyId)!.blocked).toBe(false);
      await expectBlocked(left, 'user_deactivated');
      await expectBlocked(invalid, 'affiliation_invalid');

      // F-USR-3: keys stay blocked after reactivation
      await admin.post(`/admin/users/${left.u.userId}/reactivate`);
      await t.ingest();
      await expectBlocked(left, 'user_deactivated');
    });

    it.each(['user', 'cost_center'] as const)('keys of users deactivated before the fix (still blocked for the %s budget) stay blocked', async (budget) => {
      const x = await exhausted(budget);
      await admin.post(`/admin/users/${x.u.userId}/deactivate`);
      await t.db
        .update(apiKeys)
        .set({ blockedReason: `${budget}_budget` })
        .where(eq(apiKeys.id, x.k.id));
      t.clock.now = nextMonth();
      await t.ingest();
      await expectBlocked(x, `${budget}_budget`);
    });

    it('a new user budget period does not unblock keys of an archived cost center', async () => {
      const x = await exhausted('user');
      await admin.post(`/admin/cost-centers/${x.cc.id}/archive`);
      await expectBlocked(x, 'cost_center_archived');
      t.clock.now = nextMonth();
      await t.ingest();
      await expectBlocked(x, 'cost_center_archived');
    });

    it('a manual block by an admin keeps its reason when the user is deactivated', async () => {
      const { u, k } = await userWithKey();
      await admin.post(`/admin/api-keys/${k.id}/block`, { blocked: true });
      await admin.post(`/admin/users/${u.userId}/deactivate`);
      expect(await t.keyRow(k.id)).toMatchObject({ status: 'blocked', blockedReason: 'admin' });
    });
  });

  describe('syncIdpClaims', () => {
    const claims = (o: Partial<{ sub: string | null; affiliation: string[]; isAdmin: boolean; affiliationValid: boolean }>) => ({
      sub: 'kc-sub',
      affiliation: ['member'],
      isAdmin: false,
      affiliationValid: true,
      ...o,
    });

    it('promotes on admin group membership and demotes when it disappears; manual admins stay', async () => {
      const u = await t.login();
      await syncIdpClaims(t.deps, u.userId, claims({ isAdmin: true }));
      let row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row).toMatchObject({ role: 'admin', roleFromIdp: true, affiliation: ['member'], affiliationValid: true });
      expect(t.mock.users.get(u.userId)?.ssoUserId).toBe('kc-sub');
      expect(row.lastLoginAt?.toISOString()).toBe(t.clock.now.toISOString());
      expect((await u.get('/me')).body.role).toBe('admin');

      await syncIdpClaims(t.deps, u.userId, claims({ isAdmin: false, sub: null }));
      row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row).toMatchObject({ role: 'user', roleFromIdp: false });

      // an admin granted in the portal is not touched by the IdP
      await admin.patch(`/admin/users/${u.userId}/role`, { role: 'admin' });
      await syncIdpClaims(t.deps, u.userId, claims({ isAdmin: false }));
      row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row).toMatchObject({ role: 'admin', roleFromIdp: false });

      // null claims (no id token) only touch lastLoginAt
      t.clock.now = at(1);
      await syncIdpClaims(t.deps, u.userId, null);
      row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row.role).toBe('admin');
      expect(row.lastLoginAt?.toISOString()).toBe(at(1).toISOString());
      await syncIdpClaims(t.deps, 'unknown-user', claims({}));
    });

    it('deactivates on invalid affiliation and reactivates automatically when valid again', async () => {
      const { u, k, litellmKeyId } = await userWithKey();
      await syncIdpClaims(t.deps, u.userId, claims({ affiliation: ['alumni'], affiliationValid: false }));
      let row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row).toMatchObject({ affiliationValid: false, affiliation: ['alumni'], deletedReason: 'affiliation' });
      expect(row.deletedAt).not.toBeNull();
      expectError(await u.get('/me'), 403, 'ACCOUNT_INVALID_AFFILIATION');
      expect((await t.keyRow(k.id)).status).toBe('blocked');
      expect(t.mock.keys.get(litellmKeyId)!.blocked).toBe(true);
      expect(await t.notificationsOf('account_invalid_deactivated', u.email)).toHaveLength(1);

      await syncIdpClaims(t.deps, u.userId, claims({ affiliation: ['staff'], affiliationValid: true }));
      row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row).toMatchObject({ affiliationValid: true, deletedAt: null, deletedReason: null, affiliation: ['staff'] });
      expect((await u.get('/me')).status).toBe(200);
      expect(t.mock.users.get(u.userId)!.blocked).toBe(false);
      // keys remain blocked after reactivation (F-USR-3)
      expect((await t.keyRow(k.id)).status).toBe('blocked');
    });

    it('does not reactivate users that were deactivated by an admin', async () => {
      const u = await t.login();
      await admin.post(`/admin/users/${u.userId}/deactivate`);
      await syncIdpClaims(t.deps, u.userId, claims({ affiliationValid: true }));
      const row = (await t.db.query.user.findFirst({ where: eq(userTable.id, u.userId) }))!;
      expect(row.deletedAt).not.toBeNull();
      expect(row.deletedReason).toBe('admin');
      expectError(await u.get('/me'), 403, 'ACCOUNT_DEACTIVATED');
    });
  });
});
