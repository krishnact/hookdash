import React, { useState } from 'react';
import { HOOKRELAY_DRAG_MIME, type FieldSuggestion } from './CodeEditor.tsx';
import { GripVerticalIcon } from './Icons.tsx';

export type InsertMode = 'getField' | 'matchField' | 'payload' | 'path';

export function flattenPayloadFields(data: unknown, prefix = '', maxDepth = 6): FieldSuggestion[] {
  if (maxDepth <= 0 || data === null || data === undefined || typeof data !== 'object') {
    return [];
  }
  const out: FieldSuggestion[] = [];
  const entries = Array.isArray(data)
    ? data.slice(0, 10).map((val, idx) => [String(idx), val] as const)
    : Object.entries(data as Record<string, unknown>);

  for (const [key, val] of entries) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (val === null) {
      out.push({ path, type: 'null', preview: 'null' });
    } else if (Array.isArray(val)) {
      out.push({ path, type: 'arr', preview: `[${val.length}]` });
      out.push(...flattenPayloadFields(val, path, maxDepth - 1));
    } else if (typeof val === 'object') {
      out.push({ path, type: 'obj', preview: `{${Object.keys(val).length}}` });
      out.push(...flattenPayloadFields(val, path, maxDepth - 1));
    } else if (typeof val === 'string') {
      out.push({ path, type: 'str', preview: `"${val.length > 24 ? `${val.slice(0, 24)}…` : val}"` });
    } else if (typeof val === 'number') {
      out.push({ path, type: 'num', preview: String(val) });
    } else if (typeof val === 'boolean') {
      out.push({ path, type: 'bool', preview: String(val) });
    }
  }
  return out;
}

export function jsAccess(root: string, path: string): string {
  if (!path) return root;
  const parts = path.split('.');
  const expr = parts
    .map((p) => (/^\d+$/.test(p) ? `[${p}]` : /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(p) ? `.${p}` : `['${p.replace(/'/g, "\\'")}']`))
    .join('');
  return `${root}${expr}`;
}

export function buildFieldSnippet(path: string, value: unknown, mode: InsertMode, rootExpr = 'payload'): string {
  const payloadField = rootExpr === 'payload' && mode !== 'path';
  const escapedPath = path.replace(/'/g, "\\'");
  if (payloadField && mode === 'getField') {
    return `getField('${escapedPath}')`;
  }
  if (payloadField && mode === 'matchField') {
    if (typeof value === 'number') {
      return `matchField('${escapedPath}', 'gte', ${value})`;
    }
    if (typeof value === 'boolean') {
      return `matchField('${escapedPath}', 'eq', ${String(value)})`;
    }
    if (value === null) {
      return `matchField('${escapedPath}', 'exists')`;
    }
    if (typeof value === 'string') {
      const escapedVal = value.replace(/'/g, "\\'");
      return `matchField('${escapedPath}', 'eq', '${escapedVal}')`;
    }
    return `matchField('${escapedPath}', 'exists')`;
  }
  return jsAccess(rootExpr, path);
}

interface PayloadTreeProps {
  data: unknown;
  insertMode: InsertMode;
  onInsertSnippet: (snippet: string) => void;
  rootExpr?: string;
}

function typeBadgeColor(val: unknown): string {
  if (val === null) return 'var(--payload-null)';
  if (typeof val === 'string') return 'var(--payload-string)';
  if (typeof val === 'number') return 'var(--payload-number)';
  if (typeof val === 'boolean') return 'var(--payload-boolean)';
  if (Array.isArray(val)) return 'var(--payload-array)';
  return 'var(--payload-object)';
}

function valueSummary(val: unknown): string {
  if (val === null) return 'null';
  if (typeof val === 'string') return `"${val.length > 28 ? `${val.slice(0, 28)}…` : val}"`;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) return `[${val.length}]`;
  if (typeof val === 'object') return `{${Object.keys(val as object).length}}`;
  return String(val);
}

interface NodeProps {
  label: string;
  path: string;
  value: unknown;
  depth: number;
  insertMode: InsertMode;
  onInsertSnippet: (snippet: string) => void;
  rootExpr?: string;
}

function TreeNode({ label, path, value, depth, insertMode, onInsertSnippet, rootExpr = 'payload' }: NodeProps) {
  const isContainer = value !== null && typeof value === 'object';
  const [expanded, setExpanded] = useState(depth < 2);

  const snippet = buildFieldSnippet(path, value, insertMode, rootExpr);

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData(HOOKRELAY_DRAG_MIME, snippet);
    e.dataTransfer.setData('text/plain', snippet);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const children = isContainer
    ? Array.isArray(value)
      ? value.slice(0, 15).map((v, idx) => ({ key: String(idx), val: v }))
      : Object.entries(value as Record<string, unknown>).map(([k, v]) => ({ key: k, val: v }))
    : [];

  return (
    <div>
      <div
        draggable
        onDragStart={handleDragStart}
        onClick={() => onInsertSnippet(snippet)}
        title={`Drag or click to insert: ${snippet}`}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '5px',
          padding: '3px 6px',
          paddingLeft: `${6 + depth * 12}px`,
          borderRadius: '4px',
          cursor: 'grab',
          fontSize: '11.5px',
          fontFamily: 'var(--font-mono)',
          userSelect: 'none',
          transition: 'background 0.1s ease',
        }}
        onMouseEnter={(e) => {
          (e.currentTarget as HTMLDivElement).style.background = 'var(--accent-soft)';
        }}
        onMouseLeave={(e) => {
          (e.currentTarget as HTMLDivElement).style.background = 'transparent';
        }}
      >
        <GripVerticalIcon size={11} style={{ color: 'var(--text-muted)', flexShrink: 0, opacity: 0.7 }} />
        {isContainer && children.length > 0 ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((prev) => !prev);
            }}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              padding: 0,
              width: '12px',
              fontSize: '10px',
              lineHeight: 1,
              flexShrink: 0,
            }}
            aria-label={expanded ? 'Collapse' : 'Expand'}
          >
            {expanded ? '▾' : '▸'}
          </button>
        ) : (
          <span style={{ width: '12px', flexShrink: 0 }} />
        )}
        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{label}</span>
        <span style={{ color: 'var(--text-muted)' }}>:</span>
        <span
          style={{
            color: typeBadgeColor(value),
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            fontSize: '11px',
          }}
        >
          {valueSummary(value)}
        </span>
      </div>

      {isContainer && expanded && children.length > 0 && (
        <div>
          {children.map((child) => (
            <TreeNode
              key={`${path}.${child.key}`}
              label={child.key}
              path={path ? `${path}.${child.key}` : child.key}
              value={child.val}
              depth={depth + 1}
              insertMode={insertMode}
              onInsertSnippet={onInsertSnippet}
              rootExpr={rootExpr}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function PayloadTree({ data, insertMode, onInsertSnippet, rootExpr = 'payload' }: PayloadTreeProps) {
  if (data === null || data === undefined || typeof data !== 'object') {
    return (
      <div style={{ padding: '12px', fontSize: '12px', color: 'var(--text-muted)' }}>
        Sample payload is not valid JSON object. Switch to JSON view to edit.
      </div>
    );
  }

  const entries = Array.isArray(data)
    ? data.slice(0, 15).map((v, idx) => ({ key: String(idx), val: v }))
    : Object.entries(data as Record<string, unknown>).map(([key, val]) => ({ key, val }));

  if (entries.length === 0) {
    return (
      <div style={{ padding: '12px', fontSize: '12px', color: 'var(--text-muted)' }}>
        Empty JSON payload.
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1px', padding: '6px 4px' }}>
      {entries.map((entry) => (
        <TreeNode
          key={entry.key}
          label={entry.key}
          path={entry.key}
          value={entry.val}
          depth={0}
          insertMode={insertMode}
          onInsertSnippet={onInsertSnippet}
          rootExpr={rootExpr}
        />
      ))}
    </div>
  );
}

export function ContextTree({
  data,
  insertMode,
  onInsertSnippet,
}: {
  data: Record<string, unknown>;
  insertMode: InsertMode;
  onInsertSnippet: (snippet: string) => void;
}) {
  const entries = Object.entries(data);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1px', padding: '6px 4px' }}>
      {entries.map(([key, value]) => (
        <TreeNode
          key={key}
          label={key}
          path=""
          value={value}
          depth={0}
          insertMode={key === 'payload' ? insertMode : 'path'}
          onInsertSnippet={onInsertSnippet}
          rootExpr={key}
        />
      ))}
    </div>
  );
}
