/**
 * The web app's data for the shared renderer (@wallx-play/render): files from Storage, sensor
 * values and readings from Firestore, weather / RSS through the data source function.
 */
import { paths, type SensorChannelDoc } from '@wallx-play/shared';
import type { RenderDataSource } from '@wallx-play/render';
import { useStorageUrl } from './data';
import { useDataSourceValue } from './dataSources';
import { useLiveValue, useReadings } from './sensors';
import { useDoc } from '../lib/hooks';

export const webRenderData: RenderDataSource = {
  useFileUrl: useStorageUrl,
  useLiveValue,
  useReadings,
  useChannelName(orgId, sensorDeviceId, channelId) {
    const channel = useDoc<SensorChannelDoc>(orgId && sensorDeviceId && channelId ? paths.sensorChannel(orgId, sensorDeviceId, channelId) : null);
    return channel.data?.name ?? null;
  },
  useDataSourceValue,
};
