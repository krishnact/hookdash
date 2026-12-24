import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
} from '@codemirror/language';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { oneDark } from '@codemirror/theme-one-dark';
import {
  THEME_CHANGE_EVENT,
  getResolvedTheme,
  type ResolvedTheme,
} from '../utils/theme.ts';

export interface FieldSuggestion {
  path: string;
  type: string;
  preview: string;
  root?: string;
}

export interface CodeEditorHandle {
  insertAtCursor: (text: string) => void;
  focus: () => void;
}

interface CodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  language: 'javascript' | 'json';
  readOnly?: boolean;
  height?: string;
  minHeight?: string;
  placeholder?: string;
  fieldSuggestions?: FieldSuggestion[];
  contextSuggestions?: FieldSuggestion[];
  extraCompletions?: Array<{ label: string; type: string; apply?: string; detail?: string }>;
  onRunShortcut?: () => void;
  ariaLabel?: string;
}

const HOOKRELAY_DRAG_MIME = 'application/x-hookrelay-field';

const customTheme = EditorView.theme({
  '&.cm-editor': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--code-text)',
    fontSize: '12px',
    fontFamily: "var(--font-mono, 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace)",
    borderRadius: '6px',
    border: '1px solid var(--border-color)',
  },
  '&.cm-editor.cm-focused': {
    outline: 'none',
    borderColor: 'var(--accent-color)',
    boxShadow: '0 0 0 2px var(--focus-ring)',
  },
  '&.cm-editor .cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: '1.55',
    overflow: 'auto',
  },
  '&.cm-editor .cm-gutters': {
    backgroundColor: 'var(--code-gutter-bg)',
    color: 'var(--code-gutter-text)',
    borderRight: '1px solid var(--border-subtle)',
    borderTopLeftRadius: '6px',
    borderBottomLeftRadius: '6px',
  },
  '&.cm-editor .cm-activeLine': {
    backgroundColor: 'var(--accent-soft)',
  },
  '&.cm-editor .cm-activeLineGutter': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-text)',
  },
  '&.cm-editor .cm-content': {
    padding: '8px 0',
  },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--popover-bg)',
    border: '1px solid var(--border-color)',
    borderRadius: '6px',
    boxShadow: 'var(--shadow-lg)',
    color: 'var(--text-primary)',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--text-primary)',
  },
});

function syntaxTheme(resolved: ResolvedTheme) {
  return resolved === 'dark'
    ? [oneDark, customTheme]
    : [syntaxHighlighting(defaultHighlightStyle, { fallback: true }), customTheme];
}

const BUILTIN_JS_COMPLETIONS = [
  { label: 'payload', type: 'variable', detail: 'Parsed JSON body' },
  { label: 'headers', type: 'variable', detail: 'Incoming/outgoing headers map' },
  { label: 'query', type: 'variable', detail: 'Incoming query params as a map' },
  { label: 'query_string', type: 'variable', detail: 'Raw incoming query string' },
  { label: 'event_type', type: 'variable', detail: 'Detected event type string | null' },
  { label: 'source_name', type: 'variable', detail: 'Source name string' },
  { label: 'source', type: 'variable', detail: 'Source id, name, and provider' },
  { label: 'endpoint', type: 'variable', detail: 'Current endpoint id, url, drain, and batch settings' },
  { label: 'router', type: 'variable', detail: 'Router id, name, and endpoints' },
  { label: 'workspace', type: 'variable', detail: 'Workspace id and slug' },
  { label: 'request', type: 'variable', detail: 'Incoming request headers, body, and signature' },
  { label: 'event', type: 'variable', detail: 'Event id, type, and receipt metadata' },
  { label: 'delivery', type: 'variable', detail: 'Delivery id, attempt, and batch flags' },
  { label: 'context', type: 'variable', detail: 'Full transform context object' },
  { label: 'getField', type: 'function', apply: "getField('path', null)", detail: 'Read nested payload field' },
  { label: 'matchField', type: 'function', apply: "matchField('path', 'eq', 'value')", detail: 'Filter by payload field' },
  { label: 'renderTemplate', type: 'function', apply: "renderTemplate('{{source.name}}')", detail: 'Render a {{path}} template against context' },
  { label: 'drop', type: 'snippet', apply: "return { payload, decisions: { drop: true, reason: '' } };", detail: 'Skip forwarding this event' },
  { label: 'decisions', type: 'snippet', apply: "return { payload, decisions: { include_endpoints: [], exclude_endpoints: [], delay_ms: 0, max_retries: 8, defer_until: '', dedupe_key: '' } };", detail: 'Router delivery decisions' },
];

const CONTEXT_ROOTS = ['payload', 'headers', 'query', 'source', 'endpoint', 'router', 'workspace', 'request', 'event', 'delivery', 'context'];

export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  {
    value,
    onChange,
    language,
    readOnly = false,
    height,
    minHeight = '140px',
    placeholder,
    fieldSuggestions = [],
    contextSuggestions = [],
    extraCompletions = [],
    onRunShortcut,
    ariaLabel,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onRunRef = useRef(onRunShortcut);
  const suggestionsRef = useRef<FieldSuggestion[]>(fieldSuggestions);
  const contextSuggestionsRef = useRef<FieldSuggestion[]>(contextSuggestions);
  const extraCompletionsRef = useRef(extraCompletions);
  const readOnlyCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const [dragOver, setDragOver] = useState(false);

  onChangeRef.current = onChange;
  onRunRef.current = onRunShortcut;
  suggestionsRef.current = fieldSuggestions;
  contextSuggestionsRef.current = contextSuggestions;
  extraCompletionsRef.current = extraCompletions;

  useImperativeHandle(ref, () => ({
    insertAtCursor(text: string) {
      const view = viewRef.current;
      if (!view || readOnly) return;
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text },
        selection: { anchor: sel.from + text.length },
      });
      view.focus();
    },
    focus() {
      viewRef.current?.focus();
    },
  }));

  useEffect(() => {
    if (!containerRef.current) return;

    const jsCompletionSource = (context: CompletionContext): CompletionResult | null => {
      // Complete payload field paths inside getField('...') or matchField('...')
      const stringArg = context.matchBefore(/(?:getField|matchField)\(\s*['"][^'"]*/);
      if (stringArg) {
        const quoteIdx = Math.max(stringArg.text.lastIndexOf("'"), stringArg.text.lastIndexOf('"'));
        const typed = stringArg.text.slice(quoteIdx + 1);
        const from = stringArg.from + quoteIdx + 1;
        const opts = suggestionsRef.current
          .filter((f) => f.path.toLowerCase().includes(typed.toLowerCase()))
          .map((f) => ({
            label: f.path,
            type: 'property',
            detail: `${f.type} · ${f.preview}`,
          }));
        if (opts.length === 0) return null;
        return { from, options: opts };
      }

      // Complete payload.<path> and other context roots such as source.name or router.endpoints
      const member = context.matchBefore(new RegExp(`(?:${CONTEXT_ROOTS.join('|')})\\.[a-zA-Z0-9_.'"\\[\\]-]*`));
      if (member) {
        const dot = member.text.indexOf('.');
        const root = member.text.slice(0, dot);
        const typed = member.text.slice(dot + 1);
        const from = member.from + dot + 1;
        const pool = root === 'payload' && contextSuggestionsRef.current.length === 0
          ? suggestionsRef.current
          : contextSuggestionsRef.current.filter((f) => (f.root ?? 'payload') === root || f.path === root || f.path.startsWith(`${root}.`));
        const opts = pool
          .map((f) => {
            const relative = f.path === root ? '' : f.path.startsWith(`${root}.`) ? f.path.slice(root.length + 1) : f.path;
            return { field: f, relative };
          })
          .filter(({ relative }) => relative && relative.toLowerCase().startsWith(typed.toLowerCase()))
          .map(({ field, relative }) => ({
            label: relative,
            type: 'property',
            detail: `${field.type} · ${field.preview}`,
          }));
        if (opts.length === 0) return null;
        return { from, options: opts };
      }

      const word = context.matchBefore(/\w*/);
      if (!word || (word.from === word.to && !context.explicit)) return null;
      return {
        from: word.from,
        options: [...BUILTIN_JS_COMPLETIONS, ...extraCompletionsRef.current],
      };
    };

    const runShortcut = keymap.of([
      {
        key: 'Mod-Enter',
        run: () => {
          if (onRunRef.current) {
            onRunRef.current();
            return true;
          }
          return false;
        },
      },
    ]);

    const extensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      history(),
      foldGutter(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      themeCompartment.current.of(syntaxTheme(getResolvedTheme())),
      EditorView.theme({
        '&': {
          ...(height ? { height } : {}),
          minHeight,
        },
      }),
      language === 'javascript' ? javascript() : json(),
      ...(language === 'javascript'
        ? [autocompletion({ override: [jsCompletionSource] })]
        : []),
      ...(placeholder ? [cmPlaceholder(placeholder)] : []),
      runShortcut,
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      readOnlyCompartment.current.of(EditorState.readOnly.of(readOnly)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && onChangeRef.current) {
          onChangeRef.current(update.state.doc.toString());
        }
      }),
      EditorView.domEventHandlers({
        dragover: (event) => {
          if (readOnly) return false;
          if (event.dataTransfer?.types.includes(HOOKRELAY_DRAG_MIME) || event.dataTransfer?.types.includes('text/plain')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            setDragOver(true);
            return true;
          }
          return false;
        },
        dragleave: () => {
          setDragOver(false);
          return false;
        },
        drop: (event, view) => {
          setDragOver(false);
          if (readOnly) return false;
          const custom = event.dataTransfer?.getData(HOOKRELAY_DRAG_MIME);
          const snippet = custom || event.dataTransfer?.getData('text/plain');
          if (!snippet) return false;
          event.preventDefault();
          const coords = { x: event.clientX, y: event.clientY };
          const dropPos = view.posAtCoords(coords) ?? view.state.selection.main.from;
          view.dispatch({
            changes: { from: dropPos, to: dropPos, insert: snippet },
            selection: { anchor: dropPos + snippet.length },
          });
          view.focus();
          return true;
        },
      }),
      EditorView.contentAttributes.of(ariaLabel ? { 'aria-label': ariaLabel } : {}),
    ];

    const state = EditorState.create({
      doc: value,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Recreate only when structural props change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, height, minHeight, placeholder, ariaLabel]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [readOnly]);

  useEffect(() => {
    const applyEditorTheme = () => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: themeCompartment.current.reconfigure(syntaxTheme(getResolvedTheme())),
      });
    };
    window.addEventListener(THEME_CHANGE_EVENT, applyEditorTheme);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, applyEditorTheme);
  }, []);

  return (
    <div
      ref={containerRef}
      style={{
        width: '100%',
        height: height ?? undefined,
        borderRadius: '6px',
        boxShadow: dragOver ? '0 0 0 2px rgba(59, 130, 246, 0.55)' : undefined,
        transition: 'box-shadow 0.12s ease',
      }}
    />
  );
});

export { HOOKRELAY_DRAG_MIME };
