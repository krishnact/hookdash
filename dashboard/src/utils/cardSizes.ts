export const CARD_SIZES_STORAGE_KEY = 'hookrelay.cardSizes';
export const CARD_GRID_COLUMNS = 12;
export const CARD_HEIGHT_INCREMENT = 8;
export const CARD_MIN_COLS = 2;
export const CARD_MAX_COLS = 12;
export const CARD_MIN_HEIGHT = 88;
export const CARD_MAX_HEIGHT = 640;

export interface CardSize {
  cols: number;
  height: number | null;
}

export type CardSizeMap = Record<string, CardSize>;

export function snapCols(value: number, min = CARD_MIN_COLS, max = CARD_MAX_COLS): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function snapHeight(value: number): number {
  const snapped = Math.round(value / CARD_HEIGHT_INCREMENT) * CARD_HEIGHT_INCREMENT;
  return Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, snapped));
}

export function loadCardSizes(): CardSizeMap {
  try {
    const raw = window.localStorage.getItem(CARD_SIZES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<CardSize>>;
    const next: CardSizeMap = {};
    for (const [id, size] of Object.entries(parsed ?? {})) {
      if (!size || typeof size !== 'object') continue;
      const cols = snapCols(Number(size.cols));
      const height = size.height == null ? null : snapHeight(Number(size.height));
      if (!Number.isFinite(cols)) continue;
      next[id] = { cols, height: height != null && Number.isFinite(height) ? height : null };
    }
    return next;
  } catch {
    return {};
  }
}

export function persistCardSizes(sizes: CardSizeMap): void {
  try {
    window.localStorage.setItem(CARD_SIZES_STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // Ignore storage errors
  }
}
