import { CANVAS_MAX_SIDE, CANVAS_MIN_SIDE, RESOLUTION_PRESETS, type LayoutBody } from '@wallx-play/layout-spec';

/** Resolution picker value for "type your own width × height" (LED panels of any size). */
export const CUSTOM_SIZE = 'custom';

export interface SizeText {
  width: string;
  height: string;
}

/** The typed size, or null when either side is not a whole number of pixels within limits. */
export function parseSize(size: SizeText): { width: number; height: number } | null {
  const side = (v: string) => {
    const n = Number(v.trim());
    return v.trim() !== '' && Number.isInteger(n) && n >= CANVAS_MIN_SIDE && n <= CANVAS_MAX_SIDE ? n : null;
  };
  const width = side(size.width);
  const height = side(size.height);
  return width && height ? { width, height } : null;
}

/** The preset matching a size in either orientation, or CUSTOM_SIZE. */
export function presetFor(size: { width: number; height: number }): string {
  const long = Math.max(size.width, size.height);
  const short = Math.min(size.width, size.height);
  return RESOLUTION_PRESETS.find((p) => p.width === long && p.height === short)?.id ?? CUSTOM_SIZE;
}

/** A layout resized to exactly this size; the orientation follows it (a square keeps its own). */
export function withCanvasSize<T extends Pick<LayoutBody, 'canvas'>>(layout: T, size: { width: number; height: number }): T {
  const orientation: LayoutBody['canvas']['orientation'] =
    size.width === size.height ? layout.canvas.orientation : size.width > size.height ? 'landscape' : 'portrait';
  return { ...layout, canvas: { ...layout.canvas, width: size.width, height: size.height, orientation } };
}
