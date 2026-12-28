import { describe, expect, it } from 'vitest';
import { CANVAS_MAX_SIDE, CANVAS_MIN_SIDE, Canvas } from './index';

describe('Canvas size', () => {
  const canvas = (width: number, height: number) => Canvas.safeParse({ width, height, orientation: 'landscape' }).success;

  it('accepts small LED panels', () => {
    expect(canvas(240, 240)).toBe(true);
    expect(canvas(128, 64)).toBe(true);
    expect(canvas(32, 16)).toBe(true);
  });

  it('rejects sides outside the limits or not whole pixels', () => {
    expect(canvas(CANVAS_MIN_SIDE - 1, 240)).toBe(false);
    expect(canvas(240, CANVAS_MAX_SIDE + 1)).toBe(false);
    expect(canvas(240.5, 240)).toBe(false);
  });
});
