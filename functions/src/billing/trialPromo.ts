/**
 * Free-trial offer (launch: free until 4 June 2027 with unlimited screens). New trials already end
 * on the offer's end date (trialEndFor) and trials get unlimited screens in computeEntitlements;
 * this extends organizations already in a trial (or whose free trial ran out unpaid), once per
 * offer end date, and lets
 * Super Admin change or end the offer. When the date passes, everything is back to the normal
 * TRIAL_DAYS trial on its own: those trials end, the monitor ends them and limits are recomputed.
 */
import { logger } from 'firebase-functions/v2';
import type { z } from 'zod';
import {
  PLATFORM_AUDIT_CHAIN,
  activeTrialPromo,
  billingState,
  normalizeSubscription,
  paths,
  type OrgDoc,
  type PlatformSettingsDoc,
  type TrialPromo,
  type SubscriptionDoc,
  type UpdateTrialPromoInput,
} from '@wallx-play/shared';
import { auditedTransaction, platformAudit } from '../lib/audit';
import { requirePlatform } from '../lib/authz';
import type { Actor, Deps } from '../lib/context';
import { entitlementsForSub } from '../lib/entitlements';
import { writeSubscription } from './billing';

/** What applyTrialPromo has done: the offer's end date and the rule version (2: lapsed trials too). */
const appliedMarker = (promo: TrialPromo) => `${promo.until}:2`;

/**
 * Brings organizations onto the offer, once per end date (runs from the monitor):
 * - a free trial still running is extended to the offer's end date;
 * - a free trial that ran out without any payment ever recorded (not billed to a reseller)
 *   starts again until then — "free trial for everyone". Organizations that paid stay as they are.
 * Entitlements are recomputed (unlimited screens). Returns how many trials were extended or restarted.
 */
export async function applyTrialPromo(deps: Deps): Promise<number> {
  const { db, now } = deps;
  const at = now();
  const settingsRef = db.doc(paths.platformSettings());
  const settings = (await settingsRef.get()).data() as PlatformSettingsDoc | undefined;
  const promo = activeTrialPromo(settings, at);
  if (!promo || settings?.trialPromoApplied === appliedMarker(promo)) return 0;

  const candidates = await db.collection(paths.orgs()).where('billing.status', 'in', ['trialing', 'restricted']).get();
  let extended = 0;
  for (const org of candidates.docs) {
    if ((org.data() as OrgDoc).status !== 'active') continue; // suspended by WallX: leave alone
    try {
      await auditedTransaction(db, [org.id], async (tx, audit) => {
        const raw = (await tx.get(db.doc(paths.orgSubscription(org.id)))).data() as SubscriptionDoc | undefined;
        if (!raw) return;
        const sub = normalizeSubscription(raw);
        const running = sub.status === 'trialing' && sub.currentPeriodEnd === null && sub.trialEndsAt !== null;
        const lapsedFree = sub.status === 'restricted' && sub.lastPaymentAt === null && !sub.billedTo;
        if (!running && !lapsedFree) return;
        const longer = lapsedFree || (sub.trialEndsAt ?? 0) < promo.until;
        const next: SubscriptionDoc = longer ? { ...sub, trialEndsAt: promo.until, reminders: [], updatedAt: at, updatedBy: 'trial-offer' } : sub;
        const entitlements = await entitlementsForSub(tx, db, org.id, { ...next, status: billingState(next, at).status }, at);
        if (longer) writeSubscription(tx, db, org.id, next, at);
        tx.set(db.doc(paths.orgEntitlements(org.id)), entitlements);
        if (longer) {
          extended++;
          audit(org.id, {
            at,
            actorType: 'system',
            actorId: 'trial-offer',
            orgId: org.id,
            action: 'billing.trial.extended',
            target: { type: 'subscription', id: org.id },
            data: { from: sub.trialEndsAt, to: promo.until, restarted: lapsedFree, unlimitedScreens: promo.unlimitedScreens },
          });
        }
      });
    } catch (err) {
      logger.error('Trial offer: extending a trial failed', { orgId: org.id, err: String(err) });
    }
  }
  await settingsRef.set({ trialPromoApplied: appliedMarker(promo) }, { merge: true });
  logger.info('Trial offer applied', { until: promo.until, candidates: candidates.size, extended });
  return extended;
}

/** Super Admin: change the offer's end date (current trials follow), or end it for new trials. */
export async function updateTrialPromo(deps: Deps, actor: Actor, input: z.infer<typeof UpdateTrialPromoInput>): Promise<{ extended: number }> {
  const { db, now } = deps;
  requirePlatform(actor, 'settings.edit');
  const ref = db.doc(paths.platformSettings());
  await auditedTransaction(db, [PLATFORM_AUDIT_CHAIN], async (tx, audit) => {
    const before = ((await tx.get(ref)).data() ?? {}) as PlatformSettingsDoc;
    const at = now();
    const trialPromo = input.until === null ? null : { until: input.until, unlimitedScreens: input.unlimitedScreens };
    tx.set(ref, { trialPromo, trialPromoApplied: null, updatedAt: at, updatedBy: actor.uid }, { merge: true });
    audit(PLATFORM_AUDIT_CHAIN, {
      at,
      ...platformAudit(actor),
      orgId: null,
      action: 'platform.trialPromo.updated',
      target: { type: 'platformSettings', id: 'settings' },
      data: { from: before.trialPromo ?? 'launch offer', to: trialPromo },
    });
  });
  return { extended: await applyTrialPromo(deps) };
}
