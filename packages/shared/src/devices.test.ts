import { describe, expect, it } from 'vitest';
import { ClaimDeviceInput } from './devices';

describe('ClaimDeviceInput', () => {
  const claim = (width: number, height: number) =>
    ClaimDeviceInput.safeParse({
      orgId: 'org1',
      pairingCode: 'FGNAQB',
      name: 'Demo Huidu',
      siteId: null,
      groupIds: [],
      orientation: 'landscape',
      resolution: { width, height },
    });

  it('accepts a small square LED panel', () => {
    expect(claim(240, 240).success).toBe(true);
  });

  it('rejects a side below 16 pixels', () => {
    expect(claim(8, 240).success).toBe(false);
  });
});
