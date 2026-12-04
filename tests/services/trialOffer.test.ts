import { beforeEach, describe, expect, it } from 'vitest';
import { paths, type EntitlementsDoc, type SubscriptionDoc } from '@wallx-play/shared';
import { handle } from '../../functions/src/api/router';
import * as billing from '../../functions/src/billing/billing';
import { applyTrialPromo, updateTrialPromo } from '../../functions/src/billing/trialPromo';
import { runMonitor } from '../../functions/src/ops/monitor';
import { reviewOrgSignup } from '../../functions/src/orgs/review';
import { submitOrgSignup } from '../../functions/src/orgs/signup';
import * as screens from '../../functions/src/screens/screens';
import { advance, db, deps, expectCode, resetEmulator, superadmin, user } from './helpers';

const DAY = 86_400_000;
const sub = async (orgId: string) => (await db.doc(paths.orgSubscription(orgId)).get()).data() as SubscriptionDoc;
const ent = async (orgId: string) => (await db.doc(paths.orgEntitlements(orgId)).get()).data() as EntitlementsDoc;

async function newOrg(uid: string, expectedScreens = 5): Promise<string> {
  const owner = user(uid);
  const r = await submitOrgSignup(deps, owner, {
    orgName: `Org ${uid}`, contactName: 'Asha', phone: '+91 98200 12345', city: 'Pune', stateCode: '27', expectedScreens, timezone: 'Asia/Kolkata',
  });
  await reviewOrgSignup(deps, superadmin, { requestId: r.requestId, decision: 'approve' });
  return r.orgId;
}

async function pair(orgId: string, uid: string, name: string) {
  const reg = await handle(deps, {
    method: 'POST', path: '/api/v1/devices/register', headers: {}, ip: '10.0.0.9',
    body: { hardware: { manufacturer: 'X', model: 'Box', androidVersion: '12', sdkInt: 31, appVersion: '0.19.0', display: { width: 1920, height: 1080 } } },
  });
  return screens.claimDevice(deps, user(uid), {
    orgId, pairingCode: (reg.body as { pairingCode: string }).pairingCode, name, siteId: null, groupIds: [], orientation: 'landscape', resolution: { width: 1920, height: 1080 },
  });
}

beforeEach(async () => {
  await resetEmulator(); // the offer is off by default in tests
});

describe('free-trial offer', () => {
  it('extends running trials, gives new ones the offer, lifts the screen limit, and ends on the date', async () => {
    const before = await newOrg('alice');
    expect((await sub(before)).trialEndsAt).toBe(deps.now() + 14 * DAY);
    expect((await ent(before)).limits.screens).toBe(2);

    const until = deps.now() + 180 * DAY;
    await expectCode(updateTrialPromo(deps, user('bill', { platformRole: 'billing' }), { until, unlimitedScreens: true }), 'permission-denied');
    expect(await updateTrialPromo(deps, superadmin, { until, unlimitedScreens: true })).toEqual({ extended: 1 });
    expect((await sub(before)).trialEndsAt).toBe(until);
    expect((await ent(before)).limits.screens).toBeNull();
    expect(await applyTrialPromo(deps)).toBe(0); // done once per end date

    // A signup during the offer: trial to the offer's end, no screen limit, the screens they expect.
    const during = await newOrg('bob', 6);
    expect(await sub(during)).toMatchObject({ trialEndsAt: until, quantity: 6 });
    expect((await ent(during)).limits.screens).toBeNull();
    for (const n of ['A', 'B', 'C']) await pair(during, 'bob', n); // more than the trial plan's 2

    // The offer ends: trials end with it and the normal limits are back.
    advance(181 * DAY);
    await runMonitor(deps);
    expect((await sub(during)).status).toBe('restricted');
    expect((await ent(during)).limits.screens).toBe(2);

    // Afterwards new organizations get the normal trial again.
    const after = await newOrg('carol');
    expect((await sub(after)).trialEndsAt).toBe(deps.now() + 14 * DAY);
    expect((await ent(after)).limits.screens).toBe(2);
  });

  it('a free trial that ran out unpaid starts again; a customer who paid and lapsed does not', async () => {
    const lapsedFree = await newOrg('alice');
    const lapsedPaid = await newOrg('bob');
    await billing.updateSubscription(deps, user('bill', { platformRole: 'billing' }), { orgId: lapsedPaid, planId: 'starter', interval: 'monthly', quantity: 2, customPriceMinor: null, discountBps: 0, repriceApps: false, reason: 'Paying customer' });
    await billing.recordPayment(deps, user('bill', { platformRole: 'billing' }), { orgId: lapsedPaid, amountMinor: 1, method: 'upi', reference: 'UTR-1', paidAt: deps.now(), periods: 1 });
    advance(60 * DAY);
    await runMonitor(deps);
    expect((await sub(lapsedFree)).status).toBe('restricted');
    expect((await sub(lapsedPaid)).status).toBe('restricted');

    const until = deps.now() + 180 * DAY;
    expect(await updateTrialPromo(deps, superadmin, { until, unlimitedScreens: true })).toEqual({ extended: 1 });
    expect(await sub(lapsedFree)).toMatchObject({ status: 'trialing', trialEndsAt: until });
    expect((await ent(lapsedFree)).limits.screens).toBeNull();
    expect((await sub(lapsedPaid)).status).toBe('restricted');
  });

  it('staff can end the offer early: new trials are normal, running ones keep their date', async () => {
    const until = deps.now() + 180 * DAY;
    await updateTrialPromo(deps, superadmin, { until, unlimitedScreens: true });
    const during = await newOrg('alice');
    await updateTrialPromo(deps, superadmin, { until: null, unlimitedScreens: true });
    expect((await sub(during)).trialEndsAt).toBe(until);
    const after = await newOrg('bob');
    expect((await sub(after)).trialEndsAt).toBe(deps.now() + 14 * DAY);
  });
});
