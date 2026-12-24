import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  getThemeSnapshot,
  setThemeMode,
  subscribeTheme,
  type ThemeMode,
} from '../utils/theme.ts';
import { CheckIcon, ChevronDownIcon, MonitorIcon, MoonIcon, SunIcon } from './Icons.tsx';

const OPTIONS: Array<{ mode: ThemeMode; label: string; icon: typeof SunIcon }> = [
  { mode: 'light', label: 'Light', icon: SunIcon },
  { mode: 'dark', label: 'Dark', icon: MoonIcon },
  { mode: 'system', label: 'System', icon: MonitorIcon },
];

export function ThemeSelector() {
  const { mode, resolved } = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const current = OPTIONS.find((option) => option.mode === mode) ?? OPTIONS[2];
  const CurrentIcon = current.icon;
  const triggerLabel = mode === 'system' ? `System (${resolved})` : current.label;

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="theme-dropdown">
      <button
        type="button"
        className="input theme-dropdown-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Color theme: ${triggerLabel}`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <CurrentIcon size={13} />
        <span>{current.label}</span>
        <ChevronDownIcon size={13} />
      </button>

      {open && (
        <div className="theme-dropdown-menu" role="listbox" aria-label="Color theme options">
          {OPTIONS.map((option) => {
            const Icon = option.icon;
            const selected = mode === option.mode;
            const label = option.mode === 'system' ? `System (${resolved})` : option.label;
            return (
              <button
                key={option.mode}
                type="button"
                role="option"
                aria-selected={selected}
                className={`theme-dropdown-option ${selected ? 'theme-dropdown-option-active' : ''}`}
                onClick={() => {
                  setThemeMode(option.mode);
                  setOpen(false);
                }}
              >
                <span className="theme-dropdown-option-label">
                  <Icon size={13} />
                  {label}
                </span>
                {selected && <CheckIcon size={13} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
