/**
 * Weather, RSS and air quality widgets for the web renderer (Studio preview). The Android
 * player draws the same widgets natively (ui/DataWidgets.kt) from /devices/data. Sizes are
 * fractions of the zone (cqh/cqw).
 */
import { weatherCondition, weatherIcon, type Widget } from '@wallx-play/layout-spec';
import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useRenderData } from './data';

type W<T extends Widget['type']> = Extract<Widget, { type: T }>;

const base = (style: { color?: string; background?: string } | undefined): CSSProperties => ({
  color: style?.color ?? '#FFFFFF',
  background: style?.background ?? 'transparent',
});

const round = (c: number) => `${Math.round(c)}°`;

function Placeholder({ text, style }: { text: string; style: CSSProperties }) {
  return (
    <div className="r-fill r-sensor" style={style}>
      <span className="r-sensor__nodata">{text}</span>
    </div>
  );
}

/** True for light text colours (the credit then uses white, else Google's dark grey). */
function isLight(color: unknown): boolean {
  const hex = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : '#FFFFFF';
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 140;
}

/** Provider credit required by its terms ("Google Maps" exactly: never translated). */
function Credit({ text, color }: { text: string | null | undefined; color: unknown }) {
  return text ? (
    <div className="r-weather__credit" translate="no" style={{ color: isLight(color) ? '#FFFFFF' : '#1F1F1F' }}>
      {text}
    </div>
  ) : null;
}

export function WeatherView({ widget, orgId }: { widget: W<'weather'>; orgId?: string }) {
  const { t } = useTranslation();
  const { value } = useRenderData().useDataSourceValue(orgId, widget.dataSourceId);
  const style = base(widget.style);
  if (value === undefined) return <Placeholder text="…" style={style} />;
  const w = value?.weather;
  if (!w) return <Placeholder text={value?.error ?? t('render.data.nodata')} style={style} />;
  const cond = weatherCondition(w.current.code);
  const forecast = widget.layout === 'forecast';
  const weekday = (date: string) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
  return (
    <div className={`r-fill r-weather${forecast ? ' r-weather--forecast' : ''}`} style={style}>
      <div className="r-weather__now">
        <span className="r-weather__icon" aria-hidden>
          {weatherIcon(cond, w.current.isDay)}
        </span>
        <div className="r-weather__main">
          <div className="r-weather__place">{value!.name}</div>
          <div className="r-weather__temp wxp-tabular">{round(w.current.tempC)}</div>
          <div className="r-weather__cond">
            {t(`render.weather.${cond}`)}
            {w.current.feelsLikeC !== null ? ` · ${t('render.weather.feels', { t: round(w.current.feelsLikeC) })}` : ''}
          </div>
        </div>
      </div>
      {forecast ? (
        <div className="r-weather__days">
          {w.daily.slice(1, 4).map((d) => (
            <div key={d.date} className="r-weather__day">
              <span>{weekday(d.date)}</span>
              <span aria-hidden>{weatherIcon(weatherCondition(d.code))}</span>
              <span className="wxp-tabular">
                {round(d.maxC)} <span className="r-weather__min">{round(d.minC)}</span>
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {!value!.ok ? <div className="r-sensor__note">{t('render.data.stale')}</div> : null}
      <Credit text={w.attribution} color={style.color} />
    </div>
  );
}

export function AqiView({ widget, orgId }: { widget: W<'aqi'>; orgId?: string }) {
  const { t } = useTranslation();
  const { value } = useRenderData().useDataSourceValue(orgId, widget.dataSourceId);
  const style = base(widget.style);
  if (value === undefined) return <Placeholder text="…" style={style} />;
  const a = value?.airQuality;
  if (!a) return <Placeholder text={value?.error ?? t('render.data.nodata')} style={style} />;
  const band = a.index.color;
  const detailed = widget.layout === 'detailed';
  return (
    <div className={`r-fill r-aqi${detailed ? ' r-aqi--detailed' : ''}`} style={style}>
      <div className="r-aqi__place">{value!.name}</div>
      <div className="r-aqi__score">
        {band ? <span className="r-aqi__swatch" style={{ background: band }} aria-hidden /> : null}
        <span className="r-aqi__value wxp-tabular">{a.index.display}</span>
        <span className="r-aqi__unit">{t('render.aqi.label')}</span>
      </div>
      {a.index.category ? (
        <div className="r-aqi__category" style={band ? { background: band, color: isLight(band) ? '#111827' : '#FFFFFF' } : undefined}>
          {a.index.category}
        </div>
      ) : null}
      {detailed ? (
        <div className="r-aqi__meta">
          {[a.index.dominantPollutant ? t('render.aqi.pollutant', { p: a.index.dominantPollutant }) : null, a.index.name].filter(Boolean).join(' · ')}
        </div>
      ) : null}
      {!value!.ok ? <div className="r-sensor__note">{t('render.data.stale')}</div> : null}
      <Credit text={a.attribution} color={style.color} />
    </div>
  );
}

export function RssView({ widget, orgId }: { widget: W<'rss'>; orgId?: string }) {
  const { t } = useTranslation();
  const { value } = useRenderData().useDataSourceValue(orgId, widget.dataSourceId);
  const [index, setIndex] = useState(0);
  const items = value?.rss?.items ?? [];
  useEffect(() => {
    if (items.length < 2) return;
    const id = setInterval(() => setIndex((i) => (i + 1) % items.length), widget.itemDurationSec * 1000);
    return () => clearInterval(id);
  }, [items.length, widget.itemDurationSec]);
  const style = base(widget.style);
  if (value === undefined) return <Placeholder text="…" style={style} />;
  if (!items.length) return <Placeholder text={value?.error ?? t('render.data.nodata')} style={style} />;
  const item = items[index % items.length]!;
  return (
    <div className="r-fill r-rss" style={style}>
      {widget.showFeedTitle && value!.rss!.feedTitle ? <div className="r-rss__feed">{value!.rss!.feedTitle}</div> : null}
      <div key={index} className="r-rss__title r-transition-fade" style={{ fontSize: `min(${(widget.style?.fontScale ?? 0.14) * 100}cqh, 7cqw)`, fontWeight: widget.style?.bold ? 700 : 600 }}>
        {item.title}
      </div>
    </div>
  );
}
