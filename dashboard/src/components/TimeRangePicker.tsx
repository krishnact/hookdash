import { useEffect, useRef, useState } from 'react';
import { CheckIcon, ChevronDownIcon, ClockIcon } from './Icons.tsx';
import {
  TIME_RANGE_PRESETS,
  applyTimeRangePreset,
  localInputToIso,
  resolveTimeRange,
  timeRangeLabel,
  type DatePresetId,
  type TimeRangeState,
} from '../utils/timeRange.ts';

interface TimeRangePickerProps {
  value: TimeRangeState;
  onChange: (next: TimeRangeState) => void;
}

const DROPDOWN_OPTIONS: { id: DatePresetId; label: string }[] = [
  ...TIME_RANGE_PRESETS.map((preset) => ({
    id: preset.id,
    label:
      preset.id === '15m'
        ? 'Last 15 minutes'
        : preset.id === '90m'
          ? 'Last 90 minutes'
          : preset.id === '24h'
            ? 'Last 24 hours'
            : preset.id === '7d'
              ? 'Last 7 days'
              : preset.id === '30d'
                ? 'Last 30 days'
                : preset.label,
  })),
  { id: 'custom', label: 'Custom range' },
];

function triggerLabel(value: TimeRangeState): string {
  if (value.preset === 'custom') return 'Custom range';
  return DROPDOWN_OPTIONS.find((option) => option.id === value.preset)?.label ?? timeRangeLabel(value);
}

export function TimeRangePicker({ value, onChange }: TimeRangePickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const resolved = resolveTimeRange(value);
  const invalid = Boolean(
    resolved.fromIso && resolved.toIso && Date.parse(resolved.fromIso) > Date.parse(resolved.toIso),
  );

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

  const selectPreset = (preset: DatePresetId) => {
    onChange(applyTimeRangePreset(preset, value));
    if (preset !== 'custom') setOpen(false);
  };

  return (
    <div ref={rootRef} className="time-range-dropdown">
      <button
        type="button"
        className="input time-range-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Time range"
        onClick={() => setOpen((prev) => !prev)}
      >
        <ClockIcon size={13} />
        <span>{triggerLabel(value)}</span>
        <ChevronDownIcon size={13} />
      </button>

      {open && (
        <div className="time-range-menu" role="listbox" aria-label="Time range options">
          {DROPDOWN_OPTIONS.map((option) => {
            const selected = value.preset === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`time-range-option ${selected ? 'time-range-option-active' : ''}`}
                onClick={() => selectPreset(option.id)}
              >
                <span>{option.label}</span>
                {selected && <CheckIcon size={13} />}
              </button>
            );
          })}

          {value.preset === 'custom' && (
            <div className="time-range-custom">
              <label>
                <span>From</span>
                <input
                  type="datetime-local"
                  className="input mono"
                  value={value.fromLocal}
                  onChange={(e) => {
                    const fromLocal = e.target.value;
                    onChange({
                      preset: 'custom',
                      fromLocal,
                      toLocal: value.toLocal,
                      fromIso: localInputToIso(fromLocal, false),
                      toIso: value.toIso || localInputToIso(value.toLocal, true),
                    });
                  }}
                />
              </label>
              <label>
                <span>To</span>
                <input
                  type="datetime-local"
                  className="input mono"
                  value={value.toLocal}
                  onChange={(e) => {
                    const toLocal = e.target.value;
                    onChange({
                      preset: 'custom',
                      fromLocal: value.fromLocal,
                      toLocal,
                      fromIso: value.fromIso || localInputToIso(value.fromLocal, false),
                      toIso: localInputToIso(toLocal, true),
                    });
                  }}
                />
              </label>
              {invalid && <span className="time-range-error">“From” must be earlier than “To”.</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
