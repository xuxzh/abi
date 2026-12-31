import type { CatalogTable, DataSourceDialect, SqlErrorLocation } from '@abi/shared';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  MSSQL,
  MySQL,
  PostgreSQL,
  StandardSQL,
  sql as sqlLanguage,
  type SQLNamespace,
} from '@codemirror/lang-sql';
import {
  bracketMatching,
  defaultHighlightStyle,
  syntaxHighlighting,
} from '@codemirror/language';
import { setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

export interface SqlEditorHandle {
  insertText: (text: string) => void;
  focus: () => void;
}

export interface SqlEditorProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onRun: () => void;
  readonly dialect?: DataSourceDialect;
  readonly catalogTables: readonly CatalogTable[];
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly errorLocation?: SqlErrorLocation;
  readonly errorMessage?: string;
  readonly disabled?: boolean;
}

function resolveCodeMirrorDialect(dialect: DataSourceDialect | undefined) {
  switch (dialect) {
    case 'postgresql':
      return PostgreSQL;
    case 'mysql':
      return MySQL;
    case 'mssql':
      return MSSQL;
    default:
      return StandardSQL;
  }
}

/**
 * Builds CodeMirror SQL completion schema strictly from the Approved Scope catalog.
 */
export function buildApprovedCompletionSchema(
  tables: readonly CatalogTable[],
): SQLNamespace {
  const root: Record<string, SQLNamespace | readonly string[]> = {};
  const bareTableColumns = new Map<string, Set<string>>();

  for (const table of tables) {
    const colNames = table.columns.map((c) => c.name);
    let schemaNode = root[table.schema];
    if (!schemaNode || Array.isArray(schemaNode)) {
      schemaNode = {};
      root[table.schema] = schemaNode;
    }
    (schemaNode as Record<string, readonly string[]>)[table.name] = colNames;

    const existing = bareTableColumns.get(table.name) ?? new Set<string>();
    for (const col of colNames) existing.add(col);
    bareTableColumns.set(table.name, existing);
  }

  // Also expose bare table names for single-schema convenience without widening scope.
  for (const [tableName, cols] of bareTableColumns.entries()) {
    if (!(tableName in root)) {
      root[tableName] = [...cols];
    }
  }

  return root;
}

function resolveDocOffset(
  doc: EditorState['doc'],
  location: SqlErrorLocation,
): { from: number; to: number } | null {
  if (doc.length === 0) return null;

  if (typeof location.line === 'number' && location.line >= 1) {
    const lineNo = Math.min(location.line, doc.lines);
    const line = doc.line(lineNo);
    const colOffset =
      typeof location.column === 'number' && location.column >= 1
        ? Math.min(location.column - 1, Math.max(0, line.length - 1))
        : 0;
    const from = Math.min(line.from + colOffset, doc.length);
    const to = Math.min(Math.max(from + 1, line.to), doc.length);
    return { from, to: Math.max(from, to) };
  }

  if (typeof location.position === 'number' && location.position >= 1) {
    const from = Math.min(location.position - 1, Math.max(0, doc.length - 1));
    return { from, to: Math.min(from + 1, doc.length) };
  }

  return null;
}

const editorTheme = EditorView.theme({
  '&': {
    fontSize: '13px',
    borderRadius: '2px',
    border: '1px solid var(--border)',
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    minHeight: '190px',
    maxHeight: '340px',
  },
  '&.cm-focused': {
    outline: '2px solid var(--ring)',
    outlineOffset: '-1px',
  },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    overflow: 'auto',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--muted)',
    color: 'var(--muted-foreground)',
    borderRight: '1px solid var(--split)',
  },
  '.cm-content': {
    padding: '8px 0',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 45%, transparent)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 60%, transparent)',
  },
  '.cm-diagnostic-error': {
    borderBottom: '2px wavy var(--destructive)',
  },
});

export const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
  {
    value,
    onChange,
    onRun,
    dialect,
    catalogTables,
    placeholder,
    ariaLabel,
    errorLocation,
    errorMessage,
    disabled,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sqlCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const placeholderCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onRunRef = useRef(onRun);
  const syncValueRef = useRef(value);

  onChangeRef.current = onChange;
  onRunRef.current = onRun;
  syncValueRef.current = value;

  useImperativeHandle(
    ref,
    () => ({
      insertText(text: string) {
        const view = viewRef.current;
        if (!view) return;
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
        });
        view.focus();
      },
      focus() {
        viewRef.current?.focus();
      },
    }),
    [],
  );

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const schema = buildApprovedCompletionSchema(catalogTables);
    const state = EditorState.create({
      doc: syncValueRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        bracketMatching(),
        closeBrackets(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        autocompletion(),
        editorTheme,
        placeholderCompartmentRef.current.of(
          placeholder ? cmPlaceholder(placeholder) : [],
        ),
        readOnlyCompartmentRef.current.of(
          EditorState.readOnly.of(Boolean(disabled)),
        ),
        sqlCompartmentRef.current.of(
          sqlLanguage({
            dialect: resolveCodeMirrorDialect(dialect),
            schema,
            upperCaseKeywords: true,
          }),
        ),
        EditorView.contentAttributes.of({
          'aria-label': ariaLabel ?? 'SQL Editor',
        }),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              onRunRef.current();
              return true;
            },
          },
          ...closeBracketsKeymap,
          ...completionKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Reconfigure SQL dialect & Approved Scope completion whenever source/catalog changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const schema = buildApprovedCompletionSchema(catalogTables);
    view.dispatch({
      effects: sqlCompartmentRef.current.reconfigure(
        sqlLanguage({
          dialect: resolveCodeMirrorDialect(dialect),
          schema,
          upperCaseKeywords: true,
        }),
      ),
    });
  }, [dialect, catalogTables]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure(
        EditorState.readOnly.of(Boolean(disabled)),
      ),
    });
  }, [disabled]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: placeholderCompartmentRef.current.reconfigure(
        placeholder ? cmPlaceholder(placeholder) : [],
      ),
    });
  }, [placeholder]);

  // Synchronize external value resets (e.g., account switch clearing store).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  // Highlight PG syntax error position via @codemirror/lint diagnostics.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const diagnostics: Diagnostic[] = [];
    if (errorLocation && errorMessage) {
      const range = resolveDocOffset(view.state.doc, errorLocation);
      if (range) {
        diagnostics.push({
          from: range.from,
          to: range.to,
          severity: 'error',
          message: errorMessage,
        });
      }
    }
    view.dispatch(setDiagnostics(view.state, diagnostics));
  }, [errorLocation, errorMessage]);

  return <div ref={containerRef} data-testid="sql-workbench-editor" className="w-full" />;
});
