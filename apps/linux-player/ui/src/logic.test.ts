import { describe, expect, it } from 'vitest';
import { TOUCH_IDLE, driftFix, timelinePosition, touchAct, touchEndsAt, touchPage, touched, videoDrift } from './logic';

describe('sync timeline (same as the Android player)', () => {
  it('finds the item every player in the group shows at a server time', () => {
    const d = [10_000, 5_000, 15_000]; // 30 s cycle
    expect(timelinePosition(d, 0, 0)).toEqual({ index: 0, startedAt: 0, endsAt: 10_000 });
    expect(timelinePosition(d, 0, 12_000)).toEqual({ index: 1, startedAt: 10_000, endsAt: 15_000 });
    expect(timelinePosition(d, 0, 61_000)).toEqual({ index: 0, startedAt: 60_000, endsAt: 70_000 });
    expect(timelinePosition(d, 100_000, 99_000).index).toBe(2); // before the anchor wraps backwards
  });

  it('keeps videos in step: small drift changes speed, large drift jumps', () => {
    expect(videoDrift(1_100, 1_000, 10_000)).toBe(100);
    expect(videoDrift(9_900, 100, 10_000)).toBe(-200); // across the loop
    expect(driftFix(20)).toEqual({ kind: 'none' });
    expect(driftFix(100)).toEqual({ kind: 'speed', speed: 0.95 });
    expect(driftFix(-100)).toEqual({ kind: 'speed', speed: 1.05 });
    expect(driftFix(900)).toEqual({ kind: 'seek' });
  });
});

describe('touch kiosk (same as the Android player)', () => {
  const info = { homeLayoutId: 'home', idleSec: 30, attract: true };

  it('a touch opens the home page, taps navigate, idle returns to the schedule', () => {
    expect(touchPage(TOUCH_IDLE, info)).toBeNull(); // attract loop plays
    let s = touched(TOUCH_IDLE, info, 1_000);
    expect(touchPage(s, info)).toBe('home');
    s = touchAct(s, info, { kind: 'page', layoutId: 'menu' }, 2_000);
    s = touchAct(s, info, { kind: 'page', layoutId: 'item' }, 3_000);
    expect(s.pages).toEqual(['home', 'menu', 'item']);
    s = touchAct(s, info, { kind: 'back' }, 4_000);
    expect(touchPage(s, info)).toBe('menu');
    expect(touchEndsAt(s, info)).toBe(34_000);
    s = touchAct(s, info, { kind: 'home' }, 5_000);
    expect(s.pages).toEqual(['home']);
  });

  it('without the attract loop the home page stays on screen', () => {
    expect(touchPage(TOUCH_IDLE, { ...info, attract: false })).toBe('home');
  });
});
