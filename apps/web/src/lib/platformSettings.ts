import { TRIAL_DAYS, activeTrialPromo, paths, type PlatformSettingsDoc, type TrialPromo } from '@wallx-play/shared';
import { useTranslation } from 'react-i18next';
import { formatDate } from './format';
import { useDoc } from './hooks';

/** Platform-wide settings (support contacts, notice banner, signups switch); readable when signed in. */
export function usePlatformSettings() {
  return useDoc<PlatformSettingsDoc>(paths.platformSettings());
}

/**
 * The free trial new organizations get now: the running offer (e.g. "a free trial until 4 Jun
 * 2027 with unlimited screens") or the normal trial ("a 14-day free trial").
 */
export function useTrialOffer(days = TRIAL_DAYS): { promo: TrialPromo | null; text: string } {
  const { t } = useTranslation();
  const settings = usePlatformSettings();
  const promo = settings.loading ? null : activeTrialPromo(settings.data, Date.now());
  const text = promo
    ? t(promo.unlimitedScreens ? 'trialOffer.untilUnlimited' : 'trialOffer.until', { date: formatDate(promo.until) })
    : t('trialOffer.days', { count: days });
  return { promo, text };
}
