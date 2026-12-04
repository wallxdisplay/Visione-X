/**
 * Platform-wide settings (platform/settings), edited by superadmins in Super Admin → Platform
 * settings and readable by every signed-in user: support contacts for the Help page, a notice
 * banner for everyone (e.g. planned maintenance) and whether new organizations may sign up.
 * The player signing-key fingerprint is kept here too (set by the first player release).
 */
import { z } from 'zod';
import type { OnlinePaymentSettings } from './payments';

export const SupportContacts = z.object({
  email: z.union([z.string().trim().toLowerCase().email().max(200), z.literal('')]),
  phone: z.string().trim().max(30),
  whatsapp: z.string().trim().max(30),
  /** e.g. "Mon–Sat, 9:30–18:30 IST" */
  hours: z.string().trim().max(120),
});
export type SupportContacts = z.infer<typeof SupportContacts>;

export const PlatformBanner = z.object({
  message: z.string().trim().min(1).max(300),
  tone: z.enum(['info', 'warning']),
  /** Hidden automatically after this time (epoch ms); null = until removed. */
  until: z.number().int().nullable(),
});
export type PlatformBanner = z.infer<typeof PlatformBanner>;

export interface PlatformSettingsDoc {
  support?: SupportContacts;
  banner?: PlatformBanner | null;
  /** New organization signups (default: open). */
  signupsOpen?: boolean;
  /** Online payments (Razorpay): off until WallX switches them on. */
  payments?: OnlinePaymentSettings;
  /** Free-trial offer; absent = LAUNCH_TRIAL_PROMO, null = ended. */
  trialPromo?: TrialPromo | null;
  /** What the monitor last applied to running and lapsed trials ("<end date>:<rule version>"). */
  trialPromoApplied?: string | number | null;
  playerSignerSha256?: string;
  updatedAt?: number;
  updatedBy?: string;
}

export const UpdatePlatformSettingsInput = z.object({
  support: SupportContacts,
  banner: PlatformBanner.nullable(),
  signupsOpen: z.boolean(),
});

export const EMPTY_SUPPORT_CONTACTS: SupportContacts = { email: '', phone: '', whatsapp: '', hours: '' };

/** The banner to show now, if any. */
export function activeBanner(settings: PlatformSettingsDoc | undefined, now: number): PlatformBanner | null {
  const b = settings?.banner;
  return b && (b.until === null || b.until > now) ? b : null;
}

export const signupsOpen = (settings: PlatformSettingsDoc | undefined) => settings?.signupsOpen !== false;

// ---------------------------------------------------------------- free-trial offer

/** A time-limited offer: every trial runs until `until`, with unlimited screens if set. */
export interface TrialPromo {
  until: number;
  unlimitedScreens: boolean;
}

/**
 * Launch offer: everyone gets a free trial with unlimited screens until 4 June 2027 (end of
 * day, India time). Staff can change or end it in Platform settings; after it, trials are back
 * to TRIAL_DAYS with the trial plan's limits.
 */
export const LAUNCH_TRIAL_PROMO: TrialPromo = { until: Date.parse('2027-06-04T23:59:59+05:30'), unlimitedScreens: true };

/** The offer running now, if any (absent setting = the launch offer; null = ended by staff). */
export function activeTrialPromo(settings: Pick<PlatformSettingsDoc, 'trialPromo'> | undefined, now: number): TrialPromo | null {
  const promo = settings?.trialPromo === undefined ? LAUNCH_TRIAL_PROMO : settings.trialPromo;
  return promo && now < promo.until ? promo : null;
}

/** When a trial starting now ends: the offer's end while it runs, else after `days`. */
export function trialEndFor(settings: Pick<PlatformSettingsDoc, 'trialPromo'> | undefined, now: number, days: number): number {
  const normal = now + days * 86_400_000;
  const promo = activeTrialPromo(settings, now);
  return promo ? Math.max(promo.until, normal) : normal;
}

/** Super Admin: change the offer's end date, or end it (until null). */
export const UpdateTrialPromoInput = z.object({
  until: z.number().int().positive().nullable(),
  unlimitedScreens: z.boolean(),
});
