import { useState, useRef, useEffect, useId } from 'react';

interface HelpTooltipProps {
  text: string;
  defaultValue?: string;
  range?: string;
  label?: string;
}

export function HelpTooltip({ text, defaultValue, range, label }: HelpTooltipProps) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();

  useEffect(() => {
    if (!pinned) return;
    const handleOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinned(false);
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false);
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [pinned]);

  const show = open || pinned;

  return (
    <span
      ref={wrapRef}
      className="help-wrap"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (!pinned) setOpen(false);
      }}
    >
      <button
        type="button"
        className="help-trigger"
        aria-label={label ? `Help for ${label}` : 'Show help'}
        aria-expanded={show}
        aria-describedby={show ? tooltipId : undefined}
        onClick={() => {
          setPinned((prev) => {
            const next = !prev;
            setOpen(next);
            return next;
          });
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          if (!pinned) setOpen(false);
        }}
      >
        ?
      </button>

      {show && (
        <span id={tooltipId} role="tooltip" className="help-popover">
          <span>{text}</span>
          {(defaultValue || range) && (
            <span className="help-popover-meta" style={{ display: 'block' }}>
              {defaultValue && <span>Default: {defaultValue}</span>}
              {defaultValue && range && <span> · </span>}
              {range && <span>Range: {range}</span>}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
