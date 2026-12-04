/**
 * Free-trial offer (launch: free until 4 June 2027 with unlimited screens). New trials already end
 * on the offer's end date (trialEndFor) and trials get unlimited screens in computeEntitlements;
 * this extends organizations that were already in a trial, once per offer end date, and lets
 * Super Admin change or end the offer. When the date passes, everything is back to the normal
 * TRIAL_DAYS trial on its own: those trials end, the monitor ends them and limits are recomputed.
 */
import { logger } from 'firebase-functions/v2';
import type { z } from 'zod';
import {
  PLATFORM_AUDIT_CHAIN,
  activeTrialPromo,
  normalizeSubscription,
  paths,
  type PlatformSettingsDoc,
  type SubscriptionDoc,
  type UpdateTrialPromoInput,
} from '@wallx-play/shared';
import { auditedTransaction, platformAudit } from '../lib/audit';
import { requirePlatform } from '../lib/authz';
import type { Actor, Deps } from '../lib/context';
import { entitlementsForSub } from '../lib/entitlements';
import { writeSubscription } from './billing';

/**
 * Organizations still in their free trial get it extended to the offer's end date, and their
 * entitlements recomputed (unlimited screens). Runs from the monitor; does nothing once done for
 * the current end date or when no offer runs. Returns how many trials were extended.
 */
export async function applyTrialPromo(deps: Deps): Promise<number> {
  const { db, now } = deps;
  const at = now();
  const settingsRef = db.doc(paths.platformSettings());
  const settings = (await settingsRef.get()).data() as PlatformSettingsDoc | undefined;
  const promo = activeTrialPromo(settings, at);
  if (!promo || settings?.trialPromoApplied === promo.until) return 0;

  const trialing = await db.collection(paths.orgs()).where('billing.status', '==', 'trialing').get();
  let extended = 0;
  for (const org of trialing.docs) {
    try {
      await auditedTransaction(db, [org.id], async (tx, audit) => {
        const raw = (await tx.get(db.doc(paths.orgSubscription(org.id)))).data() as SubscriptionDoc | undefined;
        if (!raw) return;
        const sub = normalizeSubscription(raw);
        // Only a running free trial (not a paid period, not a lapsed one).
        if (sub.status !== 'trialing' || sub.currentPeriodEnd !== null || sub.trialEndsAt === null) return;
        const longer = sub.trialEndsAt < promo.until;
        const next: SubscriptionDoc = longer ? { ...sub, trialEndsAt: promo.until, reminders: [], updatedAt: at, updatedBy: 'trial-offer' } : sub;
        const entitlements = await entitlementsForSub(tx, db, org.id, next, at);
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
            data: { from: sub.trialEndsAt, to: promo.until, unlimitedScreens: promo.unlimitedScreens },
          });
        }
      });
    } catch (err) {
      logger.error('Trial offer: extending a trial failed', { orgId: org.id, err: String(err) });
    }
  }
  await settingsRef.set({ trialPromoApplied: promo.until }, { merge: true });
  logger.info('Trial offer applied', { until: promo.until, trials: trialing.size, extended });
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
