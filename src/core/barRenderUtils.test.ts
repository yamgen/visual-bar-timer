import { describe, expect, it } from 'vitest';
import { shouldUpdateBarRender } from './barRenderUtils';

describe('shouldUpdateBarRender', () => {
  it('always updates on initial render when prevPx is null', () => {
    const res = shouldUpdateBarRender(null, 0.5, 1920, false);
    expect(res.shouldUpdate).toBe(true);
    expect(res.nextPx).toBe(960);
    expect(res.clampedRatio).toBe(0.5);
  });

  it('skips updates when movement is smaller than 1px on a long timer', () => {
    // 1920px wide, 60-minute timer (3600s): 1 second moves ~0.533px
    const first = shouldUpdateBarRender(null, 1.0, 1920, false);
    expect(first.shouldUpdate).toBe(true);

    const after1s = shouldUpdateBarRender(first.nextPx, 3599 / 3600, 1920, false);
    expect(after1s.shouldUpdate).toBe(false);

    // After 2 seconds (~1.067px total movement from last rendered position), update triggers
    const after2s = shouldUpdateBarRender(first.nextPx, 3598 / 3600, 1920, false);
    expect(after2s.shouldUpdate).toBe(true);
  });

  it('always updates when forceUpdate is true even if movement is < 1px', () => {
    const res = shouldUpdateBarRender(960, 960.2 / 1920, 1920, true);
    expect(res.shouldUpdate).toBe(true);
  });

  it('always updates when reaching 0% or 100% endpoint from a sub-pixel distance', () => {
    const toZero = shouldUpdateBarRender(0.4, 0, 1920, false);
    expect(toZero.shouldUpdate).toBe(true);
    expect(toZero.nextPx).toBe(0);

    const alreadyZero = shouldUpdateBarRender(0, 0, 1920, false);
    expect(alreadyZero.shouldUpdate).toBe(false);

    const toFull = shouldUpdateBarRender(1919.6, 1, 1920, false);
    expect(toFull.shouldUpdate).toBe(true);
    expect(toFull.nextPx).toBe(1920);
  });

  it('clamps out-of-range ratios and falls back safely when width is 0', () => {
    const over = shouldUpdateBarRender(null, 1.5, 0, false);
    expect(over.clampedRatio).toBe(1);
    expect(over.nextPx).toBe(1000);

    const under = shouldUpdateBarRender(null, -0.2, 0, false);
    expect(under.clampedRatio).toBe(0);
    expect(under.nextPx).toBe(0);
  });
});
