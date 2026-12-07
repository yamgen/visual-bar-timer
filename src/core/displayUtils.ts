import { DisplayInfo } from './types';

export const BAR_DISPLAY_PRIMARY_VALUE = 'primary';

export interface BarDisplaySelectOption {
  value: string;
  label: string;
  disconnected?: boolean;
}

export function sanitizeBarDisplayId(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    return null;
  }
  return val;
}

export function sortDisplays(displays: readonly DisplayInfo[]): DisplayInfo[] {
  return [...displays].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    if (a.x !== b.x) return a.x - b.x;
    if (a.y !== b.y) return a.y - b.y;
    return a.id - b.id;
  });
}

export function formatDisplayOptionLabel(display: DisplayInfo, index: number): string {
  const num = index + 1;
  const trimmedName = display.label.trim();
  const resolution =
    display.width > 0 && display.height > 0 ? `${Math.round(display.width)}×${Math.round(display.height)}` : '';
  const metaParts: string[] = [];
  if (resolution) metaParts.push(resolution);
  if (display.isPrimary) metaParts.push('メイン');
  const meta = metaParts.length > 0 ? ` (${metaParts.join('・')})` : '';

  if (trimmedName) {
    return `${num}: ${trimmedName}${meta}`;
  }
  return `ディスプレイ ${num}${meta}`;
}

export function buildBarDisplaySelectOptions(
  displays: readonly DisplayInfo[],
  selectedId: number | null,
): BarDisplaySelectOption[] {
  const sorted = sortDisplays(displays);
  const options: BarDisplaySelectOption[] = [
    {
      value: BAR_DISPLAY_PRIMARY_VALUE,
      label: 'プライマリ (自動)',
    },
  ];

  sorted.forEach((display, index) => {
    options.push({
      value: String(display.id),
      label: formatDisplayOptionLabel(display, index),
    });
  });

  if (selectedId !== null && !sorted.some((d) => d.id === selectedId)) {
    options.push({
      value: String(selectedId),
      label: '未接続のディスプレイ (メインに表示)',
      disconnected: true,
    });
  }

  return options;
}

export function parseBarDisplaySelectValue(value: string): number | null {
  if (!value || value === BAR_DISPLAY_PRIMARY_VALUE) {
    return null;
  }
  const parsed = Number(value);
  return sanitizeBarDisplayId(parsed);
}

export function resolveEffectiveBarDisplayId(
  displays: readonly DisplayInfo[],
  preferredId: number | null,
): number | null {
  if (displays.length === 0) return null;
  if (preferredId !== null) {
    const matched = displays.find((d) => d.id === preferredId);
    if (matched) return matched.id;
  }
  const primary = displays.find((d) => d.isPrimary);
  return (primary ?? displays[0]).id;
}
