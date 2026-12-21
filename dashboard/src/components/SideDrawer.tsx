import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { XIcon } from './Icons.tsx';

interface SideDrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  width?: string;
  children: React.ReactNode;
}

/**
 * Reusable on-demand right slide-over drawer used for both Create and Edit forms,
 * rendered into `document.body` via portal so parent transforms/animations never clip it.
 */
export function SideDrawer({
  open,
  onClose,
  title,
  subtitle,
  width = '600px',
  children,
}: SideDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100vw',
        height: '100dvh',
        zIndex: 900,
        background: 'rgba(5, 6, 10, 0.72)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: `min(${width}, 96vw)`,
          height: '100%',
          background: 'var(--surface-1)',
          borderLeft: '1px solid var(--border-color)',
          boxShadow: '-20px 0 60px rgba(0, 0, 0, 0.55)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          className="card-header"
          style={{
            flexShrink: 0,
            padding: '16px 22px',
            borderBottom: '1px solid var(--border-color)',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <h3 className="card-title" style={{ fontSize: '15px' }}>{title}</h3>
            {subtitle && (
              <p className="card-subtitle" style={{ wordBreak: 'break-all' }}>{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={onClose}
            aria-label="Close drawer"
          >
            <XIcon size={15} />
          </button>
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}
