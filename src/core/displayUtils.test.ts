import { describe, expect, it } from 'vitest';
import {
  BAR_DISPLAY_PRIMARY_VALUE,
  buildBarDisplaySelectOptions,
  formatDisplayOptionLabel,
  parseBarDisplaySelectValue,
  resolveEffectiveBarDisplayId,
  sanitizeBarDisplayId,
  sortDisplays,
} from './displayUtils';
import { DisplayInfo } from './types';

describe('displayUtils', () => {
  const primary: DisplayInfo = {
    id: 101,
    label: 'DELL U2720Q',
    isPrimary: true,
    width: 3840,
    height: 2160,
    x: 0,
    y: 0,
  };

  const leftSub: DisplayInfo = {
    id: 202,
    label: '',
    isPrimary: false,
    width: 1920,
    height: 1080,
    x: -1920,
    y: 0,
  };

  const rightSub: DisplayInfo = {
    id: 303,
    label: 'LG ULTRAGEAR',
    isPrimary: false,
    width: 2560,
    height: 1440,
    x: 1920,
    y: 0,
  };

  it('sanitizes bar display IDs safely including 0 and rejects invalid values', () => {
    expect(sanitizeBarDisplayId(0)).toBe(0);
    expect(sanitizeBarDisplayId(2528732444)).toBe(2528732444);
    expect(sanitizeBarDisplayId(null)).toBeNull();
    expect(sanitizeBarDisplayId(undefined)).toBeNull();
    expect(sanitizeBarDisplayId('101')).toBeNull();
    expect(sanitizeBarDisplayId(NaN)).toBeNull();
    expect(sanitizeBarDisplayId(Infinity)).toBeNull();
    expect(sanitizeBarDisplayId(1.5)).toBeNull();
  });

  it('sorts primary display first, then remaining displays left-to-right and top-to-bottom', () => {
    const sorted = sortDisplays([rightSub, leftSub, primary]);
    expect(sorted.map((d) => d.id)).toEqual([101, 202, 303]);
  });

  it('formats display labels with name, resolution, and primary marker', () => {
    expect(formatDisplayOptionLabel(primary, 0)).toBe('1: DELL U2720Q (3840×2160・メイン)');
    expect(formatDisplayOptionLabel(leftSub, 1)).toBe('ディスプレイ 2 (1920×1080)');
    expect(formatDisplayOptionLabel(rightSub, 2)).toBe('3: LG ULTRAGEAR (2560×1440)');
  });

  it('builds select options with primary auto entry and connected displays', () => {
    const options = buildBarDisplaySelectOptions([rightSub, primary], null);
    expect(options).toEqual([
      { value: BAR_DISPLAY_PRIMARY_VALUE, label: 'プライマリ (自動)' },
      { value: '101', label: '1: DELL U2720Q (3840×2160・メイン)' },
      { value: '303', label: '2: LG ULTRAGEAR (2560×1440)' },
    ]);
  });

  it('appends a disconnected fallback option when saved display ID is not currently attached', () => {
    const options = buildBarDisplaySelectOptions([primary], 999);
    expect(options).toHaveLength(3);
    expect(options[2]).toEqual({
      value: '999',
      label: '未接続のディスプレイ (メインに表示)',
      disconnected: true,
    });
  });

  it('parses select values back into display IDs or null for primary', () => {
    expect(parseBarDisplaySelectValue(BAR_DISPLAY_PRIMARY_VALUE)).toBeNull();
    expect(parseBarDisplaySelectValue('')).toBeNull();
    expect(parseBarDisplaySelectValue('0')).toBe(0);
    expect(parseBarDisplaySelectValue('2528732444')).toBe(2528732444);
    expect(parseBarDisplaySelectValue('invalid')).toBeNull();
  });

  it('resolves preferred display if connected, otherwise falls back to primary', () => {
    expect(resolveEffectiveBarDisplayId([primary, rightSub], 303)).toBe(303);
    expect(resolveEffectiveBarDisplayId([primary, rightSub], 999)).toBe(101);
    expect(resolveEffectiveBarDisplayId([rightSub, primary], null)).toBe(101);
    expect(resolveEffectiveBarDisplayId([], null)).toBeNull();
  });
});
