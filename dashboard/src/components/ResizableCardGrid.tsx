import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  CARD_GRID_COLUMNS,
  loadCardSizes,
  persistCardSizes,
  snapCols,
  snapHeight,
  type CardSize,
  type CardSizeMap,
} from '../utils/cardSizes.ts';
import { getCardResizeMode, subscribeCardResizeMode } from '../utils/cardResizeMode.ts';

interface CardGridContextValue {
  columns: number;
  sizes: CardSizeMap;
  setSize: (id: string, size: CardSize) => void;
  gridRef: React.RefObject<HTMLDivElement | null>;
}

const CardGridContext = createContext<CardGridContextValue | null>(null);

export function useCardGrid(): CardGridContextValue {
  const ctx = useContext(CardGridContext);
  if (!ctx) {
    throw new Error('ResizableCard must be used inside ResizableCardGrid');
  }
  return ctx;
}

export function ResizableCardGrid({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [sizes, setSizes] = useState<CardSizeMap>(() => loadCardSizes());

  const setSize = useCallback((id: string, size: CardSize) => {
    setSizes((prev) => {
      const next = {
        ...prev,
        [id]: {
          cols: snapCols(size.cols),
          height: size.height == null ? null : snapHeight(size.height),
        },
      };
      persistCardSizes(next);
      return next;
    });
  }, []);

  const value = useMemo(
    () => ({ columns: CARD_GRID_COLUMNS, sizes, setSize, gridRef }),
    [sizes, setSize],
  );

  return (
    <CardGridContext.Provider value={value}>
      <div ref={gridRef} className={`resizable-card-grid ${className ?? ''}`.trim()}>
        {children}
      </div>
    </CardGridContext.Provider>
  );
}

interface ResizableCardProps {
  id: string;
  defaultCols: number;
  defaultHeight?: number | null;
  className?: string;
  children: React.ReactNode;
}

export function ResizableCard({
  id,
  defaultCols,
  defaultHeight = null,
  className,
  children,
}: ResizableCardProps) {
  const { sizes, setSize, gridRef, columns } = useCardGrid();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    startCols: number;
    startHeight: number;
  } | null>(null);

  const [draft, setDraft] = useState<CardSize | null>(null);
  const resizeMode = useSyncExternalStore(subscribeCardResizeMode, getCardResizeMode, getCardResizeMode);
  const saved = sizes[id];
  const cols = snapCols(draft?.cols ?? saved?.cols ?? defaultCols);
  const height = draft?.height ?? saved?.height ?? defaultHeight;

  const measureColumnStride = () => {
    const grid = gridRef.current;
    if (!grid) return 1;
    const styles = window.getComputedStyle(grid);
    const gap = Number.parseFloat(styles.columnGap || styles.gap || '12') || 12;
    const colWidth = (grid.clientWidth - gap * (columns - 1)) / columns;
    return Math.max(1, colWidth + gap);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!resizeMode && !dragRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = cardRef.current?.getBoundingClientRect();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startCols: cols,
      startHeight: height ?? rect?.height ?? 120,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.style.cursor = 'nwse-resize';
    document.body.style.userSelect = 'none';
  };

  const applyDrag = (clientX: number, clientY: number, persist: boolean) => {
    const drag = dragRef.current;
    if (!drag) return;
    const next = {
      cols: snapCols(drag.startCols + (clientX - drag.startX) / measureColumnStride()),
      height: snapHeight(drag.startHeight + (clientY - drag.startY)),
    };
    setDraft(next);
    if (persist) {
      setSize(id, next);
      setDraft(null);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return;
    applyDrag(e.clientX, e.clientY, false);
  };

  const endDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return;
    applyDrag(e.clientX, e.clientY, true);
    dragRef.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div
      ref={cardRef}
      className={`resizable-card ${className ?? ''}`.trim()}
      data-card-id={id}
      data-cols={cols}
      data-height={height ?? ''}
      style={{
        gridColumn: `span ${cols}`,
        minHeight: height != null ? `${height}px` : undefined,
      }}
    >
      {children}
      <button
        type="button"
        className="resizable-card-handle"
        aria-label="Resize card"
        aria-hidden={!resizeMode}
        tabIndex={resizeMode ? 0 : -1}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      />
    </div>
  );
}
