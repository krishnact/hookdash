import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckIcon, ChevronDownIcon, XIcon } from './Icons.tsx';

export interface MultiSelectOption {
  value: string;
  label: string;
  sublabel?: string;
}

interface MultiSelectDropdownProps {
  placeholder: string;
  pluralLabel: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  ariaLabel?: string;
}

export function MultiSelectDropdown({
  placeholder,
  pluralLabel,
  options,
  selected,
  onChange,
  ariaLabel,
}: MultiSelectDropdownProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const filteredOptions = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.sublabel ? opt.sublabel.toLowerCase().includes(q) : false),
    );
  }, [options, search]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const buttonLabel = useMemo(() => {
    if (selected.length === 0) return placeholder;
    if (selected.length === 1) {
      return options.find((o) => o.value === selected[0])?.label ?? selected[0];
    }
    return `${selected.length} ${pluralLabel}`;
  }, [selected, options, placeholder, pluralLabel]);

  const toggleValue = (value: string) => {
    if (selectedSet.has(value)) {
      onChange(selected.filter((v) => v !== value));
    } else {
      onChange([...selected, value]);
    }
  };

  const selectAllVisible = () => {
    const next = new Set(selected);
    for (const opt of filteredOptions) {
      next.add(opt.value);
    }
    onChange(Array.from(next));
  };

  const clearAll = () => {
    onChange([]);
  };

  const active = selected.length > 0;

  return (
    <div ref={rootRef} className="multi-select">
      <button
        type="button"
        className={`input multi-select-trigger ${active ? 'multi-select-active' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel ?? placeholder}
        onClick={() => {
          setOpen((prev) => !prev);
          setSearch('');
        }}
      >
        <span className="multi-select-label" title={buttonLabel}>
          {buttonLabel}
        </span>
        <span className="multi-select-icons">
          {active && (
            <span
              role="button"
              tabIndex={-1}
              aria-label={`Clear ${pluralLabel}`}
              className="multi-select-clear"
              onClick={(e) => {
                e.stopPropagation();
                clearAll();
              }}
            >
              <XIcon size={11} />
            </span>
          )}
          <ChevronDownIcon size={13} />
        </span>
      </button>

      {open && (
        <div className="multi-select-menu" role="listbox" aria-multiselectable="true">
          {options.length > 6 && (
            <div className="multi-select-search">
              <input
                type="text"
                className="input"
                style={{ padding: '5px 8px', fontSize: '12px' }}
                placeholder={`Filter ${pluralLabel.toLowerCase()}...`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                autoFocus
              />
            </div>
          )}

          <div className="multi-select-actions">
            <button
              type="button"
              className="btn-link"
              onClick={selectAllVisible}
              disabled={filteredOptions.length === 0}
            >
              Select all
            </button>
            <button
              type="button"
              className="btn-link"
              onClick={clearAll}
              disabled={selected.length === 0}
            >
              Clear
            </button>
          </div>

          <div className="multi-select-list">
            {filteredOptions.length === 0 ? (
              <div className="multi-select-empty">No matches</div>
            ) : (
              filteredOptions.map((opt) => {
                const checked = selectedSet.has(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    className={`multi-select-option ${checked ? 'is-selected' : ''}`}
                    onClick={() => toggleValue(opt.value)}
                  >
                    <span className={`multi-select-check ${checked ? 'is-checked' : ''}`}>
                      {checked && <CheckIcon size={10} />}
                    </span>
                    <span className="multi-select-option-text">
                      <span className="multi-select-option-label">{opt.label}</span>
                      {opt.sublabel && (
                        <span className="multi-select-option-sublabel">{opt.sublabel}</span>
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
