import { useSyncExternalStore } from 'react';
import {
  getThemeSnapshot,
  setThemeMode,
  subscribeTheme,
  type ThemeMode,
} from '../utils/theme.ts';
import { MonitorIcon, MoonIcon, SunIcon } from './Icons.tsx';

const OPTIONS: Array<{ mode: ThemeMode; label: string; icon: typeof SunIcon }> = [
  { mode: 'light', label: 'Light', icon: SunIcon },
  { mode: 'dark', label: 'Dark', icon: MoonIcon },
  { mode: 'system', label: 'System', icon: MonitorIcon },
];

export function ThemeSelector() {
  const { mode, resolved } = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);

  return (
    <div className="theme-selector" role="radiogroup" aria-label="Color theme">
      {OPTIONS.map((option) => {
        const Icon = option.icon;
        const selected = mode === option.mode;
        const title =
          option.mode === 'system'
            ? `System (${resolved})`
            : option.label;
        return (
          <button
            key={option.mode}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={title}
            title={title}
            className="theme-selector-btn"
            onClick={() => setThemeMode(option.mode)}
          >
            <Icon size={13} />
            <span className="theme-selector-label">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
