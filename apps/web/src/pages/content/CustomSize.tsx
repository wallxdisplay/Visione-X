import { CANVAS_MAX_SIDE, CANVAS_MIN_SIDE, RESOLUTION_PRESETS } from '@wallx-play/layout-spec';
import { TextField } from '@wallx-play/ui';
import { useTranslation } from 'react-i18next';
import { CUSTOM_SIZE, parseSize, type SizeText } from './resolution';

export { CUSTOM_SIZE, parseSize, presetFor, withCanvasSize, type SizeText } from './resolution';

/** Options for a resolution select: the presets, then "Custom size". */
export function useResolutionOptions() {
  const { t } = useTranslation();
  return [
    ...RESOLUTION_PRESETS.map((p) => ({ value: p.id, label: t(`studio.presets.${p.id}`, { w: p.width, h: p.height }) })),
    { value: CUSTOM_SIZE, label: t('studio.presets.custom') },
  ];
}

/** Width and height fields (pixels) for a custom size. */
export function CustomSizeFields({
  value,
  onChange,
  disabled,
}: {
  value: SizeText;
  onChange: (next: SizeText) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const invalid = (v: string) =>
    v.trim() !== '' && !parseSize({ width: v, height: v }) ? t('studio.sideRange', { min: CANVAS_MIN_SIDE, max: CANVAS_MAX_SIDE }) : undefined;
  return (
    <div className="custom-size">
      <TextField
        label={t('studio.width')}
        type="number"
        inputMode="numeric"
        min={CANVAS_MIN_SIDE}
        max={CANVAS_MAX_SIDE}
        step={1}
        required
        disabled={disabled}
        value={value.width}
        error={invalid(value.width)}
        onChange={(e) => onChange({ ...value, width: e.target.value })}
      />
      <span className="custom-size__times" aria-hidden>
        ×
      </span>
      <TextField
        label={t('studio.height')}
        type="number"
        inputMode="numeric"
        min={CANVAS_MIN_SIDE}
        max={CANVAS_MAX_SIDE}
        step={1}
        required
        disabled={disabled}
        value={value.height}
        error={invalid(value.height)}
        onChange={(e) => onChange({ ...value, height: e.target.value })}
      />
    </div>
  );
}
