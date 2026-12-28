import { describe, expect, it } from 'vitest';
import { CUSTOM_SIZE, parseSize, presetFor, withCanvasSize } from './resolution';

describe('custom resolution', () => {
  it('parses whole pixel sizes within limits', () => {
    expect(parseSize({ width: '240', height: '240' })).toEqual({ width: 240, height: 240 });
    expect(parseSize({ width: ' 128 ', height: '64' })).toEqual({ width: 128, height: 64 });
    expect(parseSize({ width: '', height: '240' })).toBeNull();
    expect(parseSize({ width: '240.5', height: '240' })).toBeNull();
    expect(parseSize({ width: '15', height: '240' })).toBeNull();
    expect(parseSize({ width: '7681', height: '240' })).toBeNull();
  });

  it('finds presets in either orientation, else custom', () => {
    expect(presetFor({ width: 1920, height: 1080 })).toBe('fhd');
    expect(presetFor({ width: 1080, height: 1920 })).toBe('fhd');
    expect(presetFor({ width: 240, height: 240 })).toBe(CUSTOM_SIZE);
    // Same long side as Full HD but not the same shape: not Full HD.
    expect(presetFor({ width: 1920, height: 480 })).toBe(CUSTOM_SIZE);
  });

  it('resizes a canvas and lets the size decide the orientation', () => {
    const layout = { canvas: { width: 1920, height: 1080, orientation: 'landscape' as const, background: '#000000' } };
    expect(withCanvasSize(layout, { width: 64, height: 128 }).canvas).toMatchObject({ width: 64, height: 128, orientation: 'portrait' });
    expect(withCanvasSize(layout, { width: 240, height: 240 }).canvas).toMatchObject({ width: 240, height: 240, orientation: 'landscape' });
  });
});
