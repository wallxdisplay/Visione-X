/**
 * Where the renderer gets its data. The web app reads Firestore and Storage; the Linux player
 * reads its local agent (cached files, values from the device API). Each app passes its own
 * source once, at its root, with RenderDataProvider. The members are React hooks: keep the
 * object stable (define it once at module level) so hook order never changes.
 */
import type { DataBinding, LiveValue } from '@wallx-play/layout-spec';
import type { DataSourceValue } from '@wallx-play/shared';
import { createContext, useContext, type ReactNode } from 'react';

export interface RenderDataSource {
  /** URL to show a stored file (media display variant, original or thumbnail); null while unknown. */
  useFileUrl(path: string | null): string | null;
  /** Latest value of a bound sensor channel (undefined while loading, null when there is none). */
  useLiveValue(orgId: string | undefined, binding: DataBinding | undefined): LiveValue | null | undefined;
  /** Readings of one channel over the last `minutes` ([epoch ms, value] points). */
  useReadings(orgId: string | undefined, sensorDeviceId: string | undefined, channelId: string | undefined, minutes: number): { points: Array<[number, number]>; loading: boolean };
  /** A channel's display name (chart legends). */
  useChannelName(orgId: string | undefined, sensorDeviceId: string | undefined, channelId: string | undefined): string | null;
  /** Current value of a weather / air quality / RSS data source. */
  useDataSourceValue(orgId: string | undefined, dataSourceId: string | undefined): { value: DataSourceValue | null | undefined };
}

/** No data (e.g. in a context without a source): media and live widgets show their empty states. */
export const EMPTY_RENDER_DATA: RenderDataSource = {
  useFileUrl: () => null,
  useLiveValue: () => null,
  useReadings: () => ({ points: [], loading: false }),
  useChannelName: () => null,
  useDataSourceValue: () => ({ value: null }),
};

const RenderDataContext = createContext<RenderDataSource>(EMPTY_RENDER_DATA);

export function RenderDataProvider({ value, children }: { value: RenderDataSource; children: ReactNode }) {
  return <RenderDataContext.Provider value={value}>{children}</RenderDataContext.Provider>;
}

export const useRenderData = () => useContext(RenderDataContext);
