export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'hookrelay.theme';
export const THEME_CHANGE_EVENT = 'hookrelay:themechange';

const THEME_MODES: ThemeMode[] = ['light', 'dark', 'system'];

type ThemeSnapshot = {
  mode: ThemeMode;
  resolved: ResolvedTheme;
};

const listeners = new Set<() => void>();

let currentMode: ThemeMode = 'system';
let currentResolved: ResolvedTheme = 'dark';
let snapshot: ThemeSnapshot = { mode: currentMode, resolved: currentResolved };
let initialized = false;

function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && THEME_MODES.includes(value as ThemeMode);
}

export function getStoredThemeMode(): ThemeMode {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? getSystemTheme() : mode;
}

function notify() {
  for (const listener of listeners) listener();
  window.dispatchEvent(
    new CustomEvent(THEME_CHANGE_EVENT, {
      detail: { mode: currentMode, resolved: currentResolved },
    }),
  );
}

export function applyTheme(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  currentMode = mode;
  currentResolved = resolved;
  snapshot = { mode: currentMode, resolved: currentResolved };

  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.setAttribute('data-theme-mode', mode);
  root.style.colorScheme = resolved;
  return resolved;
}

export function setThemeMode(mode: ThemeMode): ResolvedTheme {
  const next = isThemeMode(mode) ? mode : 'system';
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage errors; still apply for this session.
  }
  const resolved = applyTheme(next);
  notify();
  return resolved;
}

export function getThemeSnapshot(): ThemeSnapshot {
  return snapshot;
}

export function getResolvedTheme(): ResolvedTheme {
  return currentResolved;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function syncFromStorage() {
  applyTheme(getStoredThemeMode());
  notify();
}

export function initTheme(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  applyTheme(getStoredThemeMode());

  const media = window.matchMedia('(prefers-color-scheme: light)');
  const onSystemChange = () => {
    if (currentMode === 'system') {
      applyTheme('system');
      notify();
    }
  };
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', onSystemChange);
  } else {
    media.addListener(onSystemChange);
  }

  window.addEventListener('storage', (event) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null) {
      syncFromStorage();
    }
  });
}
