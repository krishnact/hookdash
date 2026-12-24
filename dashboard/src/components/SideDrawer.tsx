import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GripVerticalIcon, XIcon } from './Icons.tsx';

interface SideDrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  width?: string;
  resizable?: boolean;
  storageKey?: string;
  children: React.ReactNode;
}

const MIN_DRAWER_WIDTH = 360;

function parseWidthPx(width: string, fallback = 600): number {
  const parsed = Number.parseFloat(width);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clampDrawerWidth(width: number): number {
  const max = Math.max(MIN_DRAWER_WIDTH, Math.floor(window.innerWidth * 0.96));
  return Math.min(max, Math.max(MIN_DRAWER_WIDTH, Math.round(width)));
}

function readStoredWidth(storageKey: string | undefined, fallback: number): number {
  if (!storageKey) return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw ? Number.parseFloat(raw) : NaN;
    return Number.isFinite(parsed) ? clampDrawerWidth(parsed) : fallback;
  } catch {
    return fallback;
  }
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
  resizable = false,
  storageKey,
  children,
}: SideDrawerProps) {
  const defaultWidth = parseWidthPx(width);
  const [drawerWidth, setDrawerWidth] = useState(() =>
    resizable ? readStoredWidth(storageKey, defaultWidth) : defaultWidth,
  );
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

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

  useEffect(() => {
    if (!resizable) {
      setDrawerWidth(defaultWidth);
      return;
    }
    setDrawerWidth(readStoredWidth(storageKey, defaultWidth));
  }, [defaultWidth, resizable, storageKey]);

  useEffect(() => {
    if (!open || !resizable) return;
    const onResize = () => setDrawerWidth((current) => clampDrawerWidth(current));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, resizable]);

  const persistWidth = (next: number) => {
    if (!storageKey) return;
    try {
      window.localStorage.setItem(storageKey, String(next));
    } catch {
      // Ignore storage errors
    }
  };

  const onResizePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!resizable) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { startX: e.clientX, startWidth: drawerWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  const onResizePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return;
    const next = clampDrawerWidth(dragRef.current.startWidth + (dragRef.current.startX - e.clientX));
    setDrawerWidth(next);
  };

  const endResize = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return;
    const next = clampDrawerWidth(dragRef.current.startWidth + (dragRef.current.startX - e.clientX));
    dragRef.current = null;
    setDrawerWidth(next);
    persistWidth(next);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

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
        background: 'var(--overlay-scrim)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      <div
        className="side-drawer"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: resizable ? `min(${drawerWidth}px, 96vw)` : `min(${width}, 96vw)`,
          height: '100%',
          background: 'var(--surface-1)',
          borderLeft: '1px solid var(--border-color)',
          boxShadow: 'var(--shadow-drawer)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        {resizable && (
          <button
            type="button"
            className="side-drawer-resize"
            aria-label="Resize panel"
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={endResize}
            onPointerCancel={endResize}
          >
            <GripVerticalIcon size={14} />
          </button>
        )}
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
