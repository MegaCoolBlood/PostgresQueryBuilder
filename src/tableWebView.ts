import * as vscode from 'vscode';
import { ConnectionManager } from './connectionManager';
import { QueryRunner, buildRelationListQuery, uniqueFieldNames, type CommitTarget, type ForeignKeyInfo, type ReferencingTableInfo } from './queryRunner';
import { ExportService } from './exportService';
import { ColumnMappingManager, MAPPING_CONDITION_OPERATORS, type CustomColumnMapping } from './columnMappingManager';
import { PermanentConstraintManager } from './permanentConstraintManager';
import { SavedQueryStore, SavedQueryParameter, SavedQueryParameterValues } from './savedQueryStore';
import { ManageBookmarksPanel } from './manageBookmarksPanel';
import { ModifyHistoryStore, isModifyingSql, splitSqlStatements } from './modifyHistoryStore';
import { buildRelatedTableJoin, deriveQualifier, type RelatedJoinCondition } from './statementBuilder';
import { QualifierStore, onDidChangeTableAliases } from './tableStatementDrop';
import { getErrorMessage, Logger } from './logger';
import { getIconSprite, getSharedStyles } from './webviewAssets';
import { connectionColorAttribute, getNonce } from './webviewUtils';
import { parseConnectionColor } from './connectionColors';
import { formatSqlChecked } from './plpgsqlFormatter';
import { getFormatOptions, isFormatterEnabled } from './formatSettings';
import type { ViewCapabilities, TableEditPlan } from './resultSource';
import { resultColumnAliases } from './resultSource';
import { addHiddenKeyColumns, isHiddenKeyColumn, planHiddenKeyColumns, type HiddenKeyColumn } from './hiddenKeyColumns';
import { autoRefreshIntervalError, autoRefreshRefusal, exportQueryRefusal, formatAutoRefreshInterval, parseAutoRefreshInterval } from './autoRefresh';
import { loadCompletionCatalog, loadCompletionColumns } from './sqlCompletion';
import type { DbSession, DbSessionManager, DbSessionRef } from './dbSession';
import { resetSessionWithConfirmation, type QueryViewLoad, type ViewerPlacement } from './sqlFileSession';
import { executableColumnType, executableTypePickItems, type ExecutableValueRunner } from './executableColumns';
import { EXPORT_FILE_EXTENSIONS, exportDialogChoiceFrom, type ExportDialogChoice, type ExportDialogRequest, type ExportFileAssist, type ExportFormat } from './exportInstructions';
import { ExportCancelledError, ExportTracker, notificationProgress } from './exportProgress';
import { getJoinBuilderAssets } from './joinDialog';
import { addBuilderTables, builderSqlFromState, builderTableRefs, loadBuilderMetadata, type QueryViewOptions } from './dataViewerBuilder';
import type { ApplyTarget } from './applyToDocument';
import { cellFormatHeader, queryBarVariableNames } from './selectStatementExtractor';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Asks the values of the placeholders and variables of a query the user runs
 * (`:name`, `$1`, PL/pgSQL variables) and returns the SQL with them filled in,
 * or undefined when cancelled.
 */
export type VariableValuePrompt = (sql: string, variables: readonly string[]) => Promise<string | undefined>;

/** Said after a save that joined a transaction the user opened in the session. */
const PENDING_HINT = 'they become permanent once that transaction is committed with COMMIT or Commit in the PostgreSQL Messages panel.';

/**
 * One open Data Viewer panel. Both entry points — a table opened from the tree
 * and an ad-hoc SELECT opened via "View Data" — create the same kind of
 * session, so every feature is available in both. The difference is only the
 * SQL the panel starts with; what the panel may do with the result is derived
 * from the result itself (see {@link ViewCapabilities}).
 */
interface PanelSession {
    /** Unique key in {@link TableWebViewManager.sessions}. */
    id: string;
    panel: vscode.WebviewPanel;
    origin: 'table' | 'query';
    /** Source table of the current result, once known. */
    schema: string;
    table: string;
    /** Bucket used to store this panel's query history. */
    historyKey: string;
    /** Columns of the result currently shown, used to check entered values. */
    columns: ResultColumn[];
    /** Every table the current result draws columns from, once known. */
    sourceTables: TableEditPlan[];
    /** Key columns selected silently for the current query, if any. */
    hiddenKeys: HiddenKeyColumn[];
    /** How this panel holds its database session, unique per panel. */
    holder: string;
    /** The session its queries run on; absent when the manager has no sessions (tests). */
    dbSession?: DbSession;
    /** Handed to the tabs opened from this one, so they share its session. */
    dbSessionRef?: DbSessionRef;
    /** Told once how the panel's first query ended; see {@link TableWebViewManager.openQueryViewWithLoad}. */
    onFirstLoad?: (outcome: QueryViewLoad) => void;
    /** Set for an Export tab: told what its export dialog chose, or undefined when cancelled. */
    onExportChoice?: (choice: ExportDialogChoice | undefined) => void;
    /** Set for an Export tab: why a choice cannot be taken; the dialog then stays open. */
    validateExportChoice?: (choice: ExportDialogChoice) => string | undefined;
    /** Set for an Export tab that writes an instruction: placeholder suggestions and the preview of its file. */
    exportFileAssist?: ExportFileAssist;
    /** The export this panel is running, so its Cancel button can stop it. */
    runningExport?: ExportTracker;
    /** Where Apply to File writes the panel's query, for one opened by "Edit SELECT in Query Builder". */
    applyTarget?: ApplyTarget;
    disposed: boolean;
}

/** Settle the first-load promise of a panel, once. */
function settleFirstLoad(session: PanelSession, outcome: QueryViewLoad): void {
    const settle = session.onFirstLoad;
    session.onFirstLoad = undefined;
    settle?.(outcome);
}

/** Shared context passed to each webview message handler. */
interface MessageContext {
    session: PanelSession;
    message: any;
    queryRunner: QueryRunner;
    /** Set by a handler that ended without running its query, e.g. because no connection was chosen. */
    nothingRan?: boolean;
}

/** Where the Data Viewer reports the runs of its queries for the "Select History". */
export interface SelectHistorySink {
    record(sql: string, source?: string, connection?: string, startedAt?: number): Promise<void>;
    finish(sql: string, startedAt: number, status: 'done' | 'failed' | 'cancelled', durationMs?: number, detail?: string): Promise<void>;
}

/** Minimal shape of a `pg` field descriptor used to build result columns. */
export interface ResultFieldInfo {
    name: string;
    dataTypeID: number;
    /** Postgres type modifier (`varchar(5)` -> 9, no modifier -> -1). */
    dataTypeModifier?: number;
    tableID?: number;
    columnID?: number;
}

/** A Data Viewer column as posted to the webview. */
export interface ResultColumn {
    name: string;
    dataType: string;
    /** Type including its modifier, e.g. `character varying(5)`, `numeric(10,2)`. */
    fullType: string;
    isNullable: boolean;
    columnDefault: null;
    comment: string | null;
}

/**
 * Map raw `pg` field descriptors to Data Viewer column objects, resolving the
 * type name (via `typeMap`, keyed by data-type OID), the type including its
 * modifier (via `fullTypeMap`, keyed by `"typeOID:typeModifier"`) and the
 * column comment (via `commentMap`, keyed by `"tableOID:columnNumber"`). Fields
 * that do not originate from a table column (`tableID`/`columnID` <= 0, e.g.
 * computed expressions or literals in a custom SELECT) get no comment.
 */
export function buildCustomResultColumns(
    fields: ReadonlyArray<ResultFieldInfo>,
    typeMap: Record<number, string>,
    commentMap: Record<string, string>,
    fullTypeMap: Record<string, string> = {}
): ResultColumn[] {
    return fields.map((f) => {
        const tableId = f.tableID ?? 0;
        const columnId = f.columnID ?? 0;
        const comment = (tableId > 0 && columnId > 0)
            ? (commentMap[`${tableId}:${columnId}`] ?? null)
            : null;
        const dataType = typeMap[f.dataTypeID] || '';
        return {
            name: f.name,
            dataType,
            fullType: fullTypeMap[`${f.dataTypeID}:${f.dataTypeModifier ?? -1}`] || dataType,
            isNullable: true,
            columnDefault: null,
            comment
        };
    });
}

/**
 * Build a fast "describe" probe query that returns the result columns of a
 * custom SELECT without fetching any rows, so the Data Viewer can render the
 * header and filter row immediately while the real query is still running.
 *
 * Only a single-statement `SELECT`/`WITH` query can be safely wrapped this way;
 * anything else (DML, multiple statements, empty input) returns `null` so the
 * caller skips the early render and falls back to rendering columns from the
 * full result. `singleStatement` must already be a single SQL statement.
 */
export function buildColumnProbeSql(singleStatement: string): string | null {
    if (typeof singleStatement !== 'string') {
        return null;
    }
    const trimmed = singleStatement.trim().replace(/;+\s*$/, '').trim();
    if (!trimmed) {
        return null;
    }
    if (!/^(select|with)\b/i.test(trimmed)) {
        return null;
    }
    // A -- comment on the last line would swallow the closing parenthesis.
    const close = /--[^\n]*$/.test(trimmed) ? '\n)' : ')';
    return `SELECT * FROM (${trimmed}${close} AS _pqb_cols LIMIT 0`;
}

/**
 * File extension for the scratch file a single cell value is opened in, so the
 * editor picks the matching language for JSON and XML columns and falls back to
 * plain text for everything else.
 */
export function cellEditorFileExtension(dataType: string): string {
    const type = String(dataType ?? '').toLowerCase();
    if (type.includes('json')) {
        return 'json';
    }
    if (type.includes('xml')) {
        return 'xml';
    }
    return 'txt';
}

/**
 * Name of the scratch file a single cell value is opened in. Table and column
 * come from the database, so every character that could steer the path
 * elsewhere is replaced — the result is always a plain file name.
 */
export function buildCellEditorFileName(table: string, column: string, dataType: string): string {
    const safe = (part: string, fallback: string): string => {
        const cleaned = String(part ?? '')
            .replace(/[^A-Za-z0-9_-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 40);
        return cleaned || fallback;
    };
    return `${safe(table, 'result')}.${safe(column, 'value')}.${cellEditorFileExtension(dataType)}`;
}

/** Webview URIs of the Monaco bundle the query bar loads. */
export interface QueryEditorAssets {
    script: string;
    css: string;
    worker: string;
}

/**
 * The Monaco files of `dist/monaco/` as webview URIs, or null when they were
 * not built (or the webview cannot map them) — the query bar then stays a
 * plain text box.
 */
export function queryEditorAssets(
    extensionPath: string,
    toWebviewUri: ((file: string) => string) | undefined,
    exists: (file: string) => boolean = fs.existsSync
): QueryEditorAssets | null {
    const dir = path.join(extensionPath, 'dist', 'monaco');
    const files = { script: 'monaco.js', css: 'monaco.css', worker: 'editor.worker.js' };
    if (!toWebviewUri || !Object.values(files).every((f) => exists(path.join(dir, f)))) {
        return null;
    }
    return {
        script: toWebviewUri(path.join(dir, files.script)),
        css: toWebviewUri(path.join(dir, files.css)),
        worker: toWebviewUri(path.join(dir, files.worker))
    };
}

/** globalState key of the height the user dragged the Data Viewer's query box to. */
export const QUERY_BAR_HEIGHT_KEY = 'dataViewer.queryBarHeight';
const QUERY_BAR_HEIGHT_MIN = 24;
const QUERY_BAR_HEIGHT_MAX = 4000;

/**
 * The stored height of the query box in pixels, or null when the box follows
 * its statement. Anything that is not a positive number means null.
 */
export function normalizeQueryBarHeight(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return null;
    }
    return Math.round(Math.min(Math.max(value, QUERY_BAR_HEIGHT_MIN), QUERY_BAR_HEIGHT_MAX));
}

/** Setting: above how many rows Shift+Ctrl+A asks before loading them all; 0 never asks. */
export const LOAD_ALL_WARNING_SETTING = 'dataViewer.loadAllWarningRows';
const LOAD_ALL_WARNING_DEFAULT = 100000;
export const LOAD_AND_SELECT_ALL = 'Load and Select All';

/** The row limit of {@link LOAD_ALL_WARNING_SETTING}; anything that is not a number of rows means the default. */
export function loadAllWarningRows(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : LOAD_ALL_WARNING_DEFAULT;
}

/** Whether loading every row of a result of `total` rows needs the user's yes first. */
export function needsLoadAllWarning(total: number | null, warnRows: number): boolean {
    return warnRows > 0 && typeof total === 'number' && total > warnRows;
}

/** The question Shift+Ctrl+A asks before loading `total` rows, of which `loaded` are there. */
export function loadAllWarningText(total: number, loaded: number): { message: string; detail: string } {
    const n = (value: number): string => value.toLocaleString('en-US');
    return {
        message: `Load and select all ${n(total)} rows?`,
        detail: `${n(Math.max(0, total - loaded))} of them are not loaded yet. Loading them can take a while and needs memory in VS Code. `
            + 'The setting "Data Viewer: Load All Warning Rows" says from how many rows on this is asked.'
    };
}

/**
 * Format the query bar's statement with the PL/pgSQL formatter and the user's
 * settings — the same result as Shift+Alt+F in a .sql file. A rejected or
 * disabled run is explained to the user and leaves the text unchanged; `quiet`
 * suppresses those messages for the automatic formatting of generated queries.
 */
export function formatQueryBarText(sql: string, quiet = false): { ok: boolean; text: string } {
    if (!isFormatterEnabled()) {
        if (!quiet) {
            vscode.window.showInformationMessage('The SQL formatter is turned off (postgresQueryBuilder.format.enable).');
        }
        return { ok: false, text: sql };
    }
    const outcome = formatSqlChecked(sql, getFormatOptions());
    if (!outcome.ok) {
        if (!quiet) {
            vscode.window.showWarningMessage(`Formatting skipped to protect your code: ${outcome.reason ?? 'unknown reason'}`);
        }
        return { ok: false, text: sql };
    }
    if (!quiet && outcome.checkWarnings && outcome.checkWarnings.length > 0) {
        vscode.window.showWarningMessage(`Formatted with warnings: ${outcome.checkWarnings.join(' ')}`);
    }
    // A query box has no use for the trailing newline a file gets.
    return { ok: true, text: outcome.text.replace(/\s+$/, '') };
}

/**
 * Content Security Policy of the Data Viewer. It renders database content, so
 * script runs only from the nonce-bearing inline block and the extension's own
 * resources (the Monaco bundle); Monaco additionally needs its stylesheet and
 * codicon font from there and starts its workers from a `blob:` URL.
 */
export function buildDataViewerCsp(cspSource: string, nonce: string): string {
    const src = cspSource ? ` ${cspSource}` : '';
    return [
        `default-src 'none'`,
        `style-src${src} 'unsafe-inline'`,
        `font-src${src} data:`,
        `img-src${src} data:`,
        `script-src 'nonce-${nonce}'${src}`,
        `worker-src${src} blob:`
    ].join('; ') + ';';
}

/**
 * Put the CSP `<meta>` into the template's head and the nonce on its
 * `<script>` tags. Must run before the placeholders are filled.
 */
export function applyDataViewerCsp(html: string, cspSource: string, nonce: string): string {
    const meta = `<meta http-equiv="Content-Security-Policy" content="${buildDataViewerCsp(cspSource, nonce)}">`;
    return html
        .replace('</title>', () => `</title>\n    ${meta}`)
        .replace(/<script>/g, () => `<script nonce="${nonce}">`);
}

/** One cell value currently open in an editor tab. */
interface CellEditorLink {
    sessionId: string;
    rowIdx: number;
    column: string;
    /** Opaque row identity from the webview, echoed back on save. */
    rowToken?: unknown;
    /** Set when the panel the cell came from was closed. */
    orphaned?: boolean;
}

export class TableWebViewManager {
    private sessions: Map<string, PanelSession> = new Map();
    private pendingFilters: Map<string, { column: string; value: string; conditions?: any[] }> = new Map();
    private context: vscode.ExtensionContext;
    private connectionManager: ConnectionManager;
    private exportService: ExportService;
    private columnMappingManager: ColumnMappingManager;
    private permanentConstraintManager: PermanentConstraintManager;
    private savedQueryStore?: SavedQueryStore;
    private modifyHistoryStore?: ModifyHistoryStore;
    private querySessionCounter = 0;
    private exportDialogCounter = 0;
    private panelCounter = 0;
    private dbSessions?: DbSessionManager;
    /** Runs the values of executable columns; set once the extension has wired it. */
    private executableValueRunner?: ExecutableValueRunner;
    private selectHistory?: SelectHistorySink;
    private variablePrompt?: VariableValuePrompt;
    /** Cell values currently open in an editor tab, keyed by scratch file path. */
    private cellEditors: Map<string, CellEditorLink> = new Map();
    private cellEditorCounter = 0;
    private readonly sessionFocus = new vscode.EventEmitter<DbSessionRef>();
    /** A Data Viewer tab became the active one; tells the database session it runs on. */
    readonly onDidFocusSession = this.sessionFocus.event;

    constructor(context: vscode.ExtensionContext, connectionManager: ConnectionManager, columnMappingManager: ColumnMappingManager, permanentConstraintManager: PermanentConstraintManager, modifyHistoryStore?: ModifyHistoryStore, savedQueryStore?: SavedQueryStore, dbSessions?: DbSessionManager) {
        this.context = context;
        this.connectionManager = connectionManager;
        this.exportService = new ExportService(context);
        this.columnMappingManager = columnMappingManager;
        this.permanentConstraintManager = permanentConstraintManager;
        this.modifyHistoryStore = modifyHistoryStore;
        this.savedQueryStore = savedQueryStore;
        this.dbSessions = dbSessions;
        context.subscriptions.push(this.sessionFocus);

        // Every panel on a session shows whether it is open and who shares it.
        if (dbSessions) {
            context.subscriptions.push(dbSessions.onDidChange((key) => {
                for (const session of this.sessions.values()) {
                    if (session.dbSession?.key === key) {
                        this.postSessionInfo(session);
                    }
                }
            }));
        }

        // Push refreshed mappings to every open panel when the underlying store
        // changes (e.g. workspace file edit, import, scope move).
        context.subscriptions.push(
            this.columnMappingManager.onDidChange(() => this.broadcastMappings())
        );

        // A cell opened in an editor tab is written back to its panel on save,
        // and its scratch file is removed once the tab is closed.
        context.subscriptions.push(
            vscode.workspace.onDidSaveTextDocument((doc) => this.pushCellEditorValue(doc)),
            vscode.workspace.onDidCloseTextDocument((doc) => this.releaseCellEditor(doc))
        );

        // A saved table alias changes what the query bar's autocomplete writes
        // after a table, so every open panel drops the catalog it has cached.
        context.subscriptions.push(
            onDidChangeTableAliases(() => {
                for (const session of this.sessions.values()) {
                    this.post(session, { command: 'completionCatalogChanged' });
                }
            })
        );
    }

    /**
     * Give the panels what runs the values of executable columns. It is set
     * after construction because it opens Data Viewers through this manager.
     */
    setExecutableValueRunner(runner: ExecutableValueRunner): void {
        this.executableValueRunner = runner;
    }

    /** Where the queries of a Data Viewer that shows no one table are remembered (the "Select History"). */
    setSelectHistory(history: SelectHistorySink): void {
        this.selectHistory = history;
    }

    /** Asks the values of a query's placeholders when it is run; set once the extension has wired it. */
    setVariableValuePrompt(prompt: VariableValuePrompt): void {
        this.variablePrompt = prompt;
    }

    private broadcastMappings(): void {
        for (const session of this.sessions.values()) {
            if (session.disposed || session.sourceTables.length === 0) {
                continue;
            }
            this.post(session, {
                command: 'customMappingsLoaded',
                mappings: this.collectMappings(session.sourceTables)
            });
        }
    }

    /** Post a message to a panel unless it has already been disposed. */
    private post(session: PanelSession, message: any): void {
        if (session.disposed) {
            return;
        }
        try {
            session.panel.webview.postMessage(message);
        } catch {
            // Panel may have been disposed between the check and the post.
        }
    }

    /**
     * Create a Data Viewer panel and wire it to the shared message handlers.
     * Used for both entry points so a panel opened for an ad-hoc SELECT behaves
     * exactly like one opened for a table.
     */
    private createSession(
        id: string,
        title: string,
        origin: 'table' | 'query',
        schema: string,
        table: string,
        historyKey: string,
        viewColumn: vscode.ViewColumn,
        sessionRef?: DbSessionRef,
        preserveFocus = false
    ): PanelSession {
        const panel = vscode.window.createWebviewPanel(
            'postgresTableView',
            title,
            { viewColumn, preserveFocus },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.file(path.join(this.context.extensionPath, 'src', 'webview')),
                    vscode.Uri.file(path.join(this.context.extensionPath, 'dist', 'monaco'))
                ]
            }
        );

        const holder = `panel:${++this.panelCounter}`;
        const session: PanelSession = { id, panel, origin, schema, table, historyKey, columns: [], sourceTables: [], hiddenKeys: [], holder, disposed: false };
        this.sessions.set(id, session);

        // A panel opened on its own gets its own database session; one opened
        // from a SQL file or from another panel shares that one's session.
        const dbSessions = this.dbSessions;
        if (dbSessions) {
            const ref = sessionRef ?? { key: `tab:${this.panelCounter}`, label: title };
            session.dbSessionRef = ref;
            session.dbSession = dbSessions.acquire(ref, holder);
        }

        panel.onDidDispose(() => {
            session.disposed = true;
            // Nobody is left to see the file of an export the panel started.
            session.runningExport?.cancel();
            settleFirstLoad(session, { status: 'closed' });
            this.sessions.delete(id);
            if (dbSessions && session.dbSessionRef) {
                dbSessions.release(session.dbSessionRef.key, holder);
            }
            // A reopened panel reuses the id; an editor tab of the closed one
            // must not write into it. The link stays so closing the tab still
            // removes its scratch file.
            for (const link of this.cellEditors.values()) {
                if (link.sessionId === id) link.orphaned = true;
            }
        });

        panel.webview.html = this.getWebviewContent(panel.webview);

        // Push connection updates to the webview while it's open.
        const connSub = this.connectionManager.onConnectionChanged(() => {
            this.post(session, {
                command: 'connectionChanged',
                connectionName: this.getConnectionName(),
                connectionColor: parseConnectionColor(this.connectionManager.getActiveConnectionConfig()?.color) ?? ''
            });
        });
        panel.onDidDispose(() => connSub.dispose());

        // Auto refresh pauses while the panel is not visible; the messages
        // panel follows the tab that becomes active.
        const viewStateSub = panel.onDidChangeViewState(() => {
            this.post(session, { command: 'viewStateChanged', visible: panel.visible });
            if (panel.active && session.dbSessionRef) {
                this.sessionFocus.fire(session.dbSessionRef);
            }
        });
        panel.onDidDispose(() => viewStateSub.dispose());
        if (!preserveFocus && session.dbSessionRef) {
            this.sessionFocus.fire(session.dbSessionRef);
        }

        panel.webview.onDidReceiveMessage(async (message) => {
            const handler = this.messageHandlers[message.command];
            if (!handler) {
                console.warn(`Data Viewer: unhandled webview message "${message.command}"`);
                return;
            }
            const queryRunner = new QueryRunner(this.connectionManager, undefined, session.dbSession);
            // The first query the panel runs on its own (not a page appended
            // to it, not an auto refresh) is what a script waits for.
            const firstLoad = message.command === 'loadRows' && !message.append && !message.autoRefresh;
            const historyRun = this.startHistoryRun(session, message);
            const ctx: MessageContext = { session, message, queryRunner };
            try {
                await handler.call(this, ctx);
                this.finishHistoryRun(session, historyRun, { nothingRan: ctx.nothingRan });
                if (firstLoad) {
                    settleFirstLoad(session, { status: 'loaded' });
                }
            } catch (err: unknown) {
                this.finishHistoryRun(session, historyRun, { error: err });
                if (firstLoad) {
                    settleFirstLoad(session, { status: 'failed', error: getErrorMessage(err) });
                }
                // Always release the loading state, otherwise the grid keeps
                // showing a spinner for a query that already failed. A failed
                // auto refresh is named so the panel can switch it off.
                const autoRefreshId = message.command === 'loadRows' && message.autoRefresh && !message.append
                    ? message.autoRefreshId
                    : undefined;
                const loadId = message.command === 'loadRows' && typeof message.loadId === 'number' ? message.loadId : undefined;
                this.post(session, { command: 'error', text: getErrorMessage(err), autoRefreshId, loadId });
                // Closing the panel ends its session and with it a running
                // query; that is no error worth reporting.
                if (!session.disposed) {
                    vscode.window.showErrorMessage(`Query error: ${getErrorMessage(err)}`);
                }
            }
        });

        return session;
    }

    /** Tell a panel which database session its queries run on. */
    private postSessionInfo(session: PanelSession): void {
        const db = session.dbSession;
        if (!db || !this.dbSessions) {
            return;
        }
        this.post(session, {
            command: 'sessionInfo',
            session: {
                label: db.label,
                own: db.owner === session.holder,
                sharedWith: Math.max(0, this.dbSessions.holderCount(db.key) - 1),
                open: db.isOpen,
                pid: db.processId
            }
        });
    }

    private async handleResetSession(ctx: MessageContext): Promise<void> {
        const db = ctx.session.dbSession;
        if (!db || !this.dbSessions) {
            return;
        }
        await resetSessionWithConfirmation(db, Math.max(0, this.dbSessions.holderCount(db.key) - 1));
    }

    /**
     * @param sessionRef The database session to run on — that of the panel or
     * SQL file it was opened from. Without one the panel gets its own.
     */
    async openTableView(schema: string, table: string, sessionRef?: DbSessionRef): Promise<void> {
        const id = `table:${schema}.${table}`;

        const existing = this.sessions.get(id);
        if (existing) {
            existing.panel.reveal();
            return;
        }

        // Opening a table requires a live connection to load its data. If none
        // is active, prompt the user to pick one before creating the panel.
        if (!await this.connectionManager.ensureConnected()) {
            return;
        }

        let tableReference = `${schema}.${table}`;
        try {
            // A shared session may resolve names differently than the pool
            // (SET search_path), so the default query is built where it runs.
            const sharedSession = sessionRef ? this.dbSessions?.get(sessionRef.key) : undefined;
            const initQueryRunner = new QueryRunner(this.connectionManager, undefined, sharedSession);
            tableReference = (await initQueryRunner.getSelectBuildInfo(schema, table)).tableReference;
        } catch {
            // Ignore init formatting errors; the first load provides the
            // authoritative value.
        }

        const session = this.createSession(
            id, `${schema}.${table}`, 'table', schema, table, `${schema}.${table}`, vscode.ViewColumn.One, sessionRef
        );

        const qualifyColumnsWithAlias = vscode.workspace.getConfiguration('postgresQueryBuilder')
            .get<boolean>('qualifyColumnsWithAlias', false);
        // When the option is on, reuse the alias the user may have persisted for
        // this table via the drag-to-editor Select statement. An empty value
        // lets the webview derive one from the first column name.
        const tableAlias = qualifyColumnsWithAlias
            ? (new QualifierStore(this.context.globalState).get(schema, table) ?? '')
            : '';

        this.post(session, {
            command: 'init',
            origin: 'table',
            schema,
            table,
            title: `${schema}.${table}`,
            tableReference,
            alwaysQuote: vscode.workspace.getConfiguration('postgresQueryBuilder').get<boolean>('alwaysQuote', false),
            completionTableAlias: vscode.workspace.getConfiguration('postgresQueryBuilder').get<boolean>('completion.tableAlias', true),
            qualifyColumnsWithAlias,
            tableAlias,
            newMappingDefaultWorkspace: vscode.workspace.getConfiguration('postgresQueryBuilder').get<boolean>('newMappingsToWorkspace', false),
            thousandSeparator: vscode.workspace.getConfiguration('postgresQueryBuilder').get<string>('thousandSeparator', ' '),
            duplicateRowResetDefaults: vscode.workspace.getConfiguration('postgresQueryBuilder').get<string>('duplicateRowResetDefaults', 'volatile'),
            connectionName: this.getConnectionName(),
            permanentConstraints: this.permanentConstraintManager.getConstraints(schema, table),
            permanentSorts: this.permanentConstraintManager.getSorts(schema, table),
            queryBarHeight: this.getQueryBarHeight()
        });
        this.postSessionInfo(session);
    }

    /**
     * Open the Data Viewer for an ad-hoc SELECT (e.g. the "View Data" command
     * run inside a procedure body). The panel offers the same features as one
     * opened from the table tree — editing, constraints, mappings and export
     * are enabled as far as the result's source columns allow.
     *
     * @param sql The runnable SELECT statement.
     * @param title A short label shown in the toolbar.
     * @param viewColumn Where to place the panel (defaults to a side-by-side split).
     * @param savedQuery A saved query whose `:name` placeholders the panel asks for before running.
     * @param sessionRef The database session to run on — that of the SQL file
     * or panel it was opened from. Without one the panel gets its own.
     * @param options The tab it opens on, whether the query waits for Run, and
     * where Apply to File writes the query (see {@link QueryViewOptions}).
     */
    async openQueryView(
        sql: string,
        title: string,
        viewColumn: vscode.ViewColumn = vscode.ViewColumn.Beside,
        savedQuery?: { id: string; parameters: SavedQueryParameter[]; values: SavedQueryParameterValues },
        sessionRef?: DbSessionRef,
        options: QueryViewOptions = {}
    ): Promise<void> {
        await this.createQueryPanel(sql, title, viewColumn, savedQuery, sessionRef, undefined, false, options);
    }

    /**
     * Open the Data Viewer for `sql` on the session `sessionRef` and tell when
     * its first query has run, so a script can go on in order: `loaded`,
     * `failed` with the error, or `closed` when the tab went away first.
     * `viewColumn()` names the editor group the panel ended up in, so a script
     * can open its next Data Viewers there as tabs of the same group.
     * Resolves to undefined when no connection could be made.
     */
    async openQueryViewWithLoad(
        sql: string,
        title: string,
        sessionRef: DbSessionRef,
        placement: ViewerPlacement = {}
    ): Promise<{ loaded: Promise<QueryViewLoad>; viewColumn: () => vscode.ViewColumn | undefined } | undefined> {
        let settle: (outcome: QueryViewLoad) => void = () => undefined;
        const loaded = new Promise<QueryViewLoad>((resolve) => { settle = resolve; });
        const session = await this.createQueryPanel(
            sql, title, placement.viewColumn ?? vscode.ViewColumn.Beside, undefined, sessionRef, settle, placement.preserveFocus
        );
        return session ? { loaded, viewColumn: () => session.panel.viewColumn } : undefined;
    }

    private async createQueryPanel(
        sql: string,
        title: string,
        viewColumn: vscode.ViewColumn,
        savedQuery: { id: string; parameters: SavedQueryParameter[]; values: SavedQueryParameterValues } | undefined,
        sessionRef: DbSessionRef | undefined,
        onFirstLoad?: (outcome: QueryViewLoad) => void,
        preserveFocus = false,
        options: QueryViewOptions = {}
    ): Promise<PanelSession | undefined> {
        // Running the query needs a connection; without this the panel would
        // open and spin forever.
        if (!await this.connectionManager.ensureConnected()) {
            return undefined;
        }

        const id = `query:${++this.querySessionCounter}`;
        const session = this.createSession(id, title, 'query', '', '', `query:${title}`, viewColumn, sessionRef, preserveFocus);
        session.onFirstLoad = onFirstLoad;
        session.applyTarget = options.applyTarget;
        const parameters = savedQuery?.parameters ?? [];

        this.post(session, {
            command: 'init',
            origin: 'query',
            schema: '',
            table: '',
            title,
            sql,
            tableReference: '',
            alwaysQuote: vscode.workspace.getConfiguration('postgresQueryBuilder').get<boolean>('alwaysQuote', false),
            completionTableAlias: vscode.workspace.getConfiguration('postgresQueryBuilder').get<boolean>('completion.tableAlias', true),
            newMappingDefaultWorkspace: vscode.workspace.getConfiguration('postgresQueryBuilder').get<boolean>('newMappingsToWorkspace', false),
            thousandSeparator: vscode.workspace.getConfiguration('postgresQueryBuilder').get<string>('thousandSeparator', ' '),
            duplicateRowResetDefaults: vscode.workspace.getConfiguration('postgresQueryBuilder').get<string>('duplicateRowResetDefaults', 'volatile'),
            connectionName: this.getConnectionName(),
            permanentConstraints: [],
            permanentSorts: [],
            savedQueryId: savedQuery?.id || '',
            savedQueryParameters: parameters,
            savedQueryValues: savedQuery?.values ?? {},
            // With placeholders the panel must collect values before it can run.
            awaitParameters: parameters.length > 0,
            // The tab the panel opens on, and false when the query waits for Run.
            tab: options.tab === 'builder' ? 'builder' : 'data',
            run: options.run !== false,
            applyTarget: options.applyTarget ? { label: options.applyTarget.label } : null,
            queryBarHeight: this.getQueryBarHeight()
        });
        this.postSessionInfo(session);
        return session;
    }

    /** Maps each webview message command to its handler method. */
    private readonly messageHandlers: Record<string, (ctx: MessageContext) => Promise<void> | void> = {
        loadRows: this.handleLoadRows,
        getTotalCount: this.handleGetTotalCount,
        confirmLoadAllRows: this.handleConfirmLoadAllRows,
        previewSQL: this.handlePreviewSQL,
        commitChanges: this.handleCommitChanges,
        showError: this.handleShowError,
        saveQueryHistory: this.handleSaveQueryHistory,
        getQueryHistory: this.handleGetQueryHistory,
        openForeignKey: this.handleOpenForeignKey,
        openRelatedJoin: this.handleOpenRelatedJoin,
        addCustomMapping: this.handleAddCustomMapping,
        updateCustomMapping: this.handleUpdateCustomMapping,
        deleteCustomMapping: this.handleDeleteCustomMapping,
        savePermanentConstraints: this.handleSavePermanentConstraints,
        bookmarkQuery: this.handleBookmarkQuery,
        deleteSavedQuery: this.handleDeleteSavedQuery,
        saveSavedQueryValues: this.handleSaveSavedQueryValues,
        getTablesForTypeahead: this.handleGetTablesForTypeahead,
        getColumnsForTypeahead: this.handleGetColumnsForTypeahead,
        browseExportLocation: this.handleBrowseExportLocation,
        getExportDefaults: this.handleGetExportDefaults,
        saveExportDefaults: this.handleSaveExportDefaults,
        exportData: this.handleExportData,
        cancelExport: this.handleCancelExport,
        selectConnection: this.handleSelectConnection,
        validateValue: this.handleValidateValue,
        openCellInEditor: this.handleOpenCellInEditor,
        openGeneratedStatement: this.handleOpenGeneratedStatement,
        queryEditorRequest: this.handleQueryEditorRequest,
        saveQueryBarHeight: this.handleSaveQueryBarHeight,
        chooseAutoRefreshInterval: this.handleChooseAutoRefreshInterval,
        resetSession: this.handleResetSession,
        runExecutableValue: this.handleRunExecutableValue,
        chooseExecutableType: this.handleChooseExecutableType,
        exportDialogResult: this.handleExportDialogResult,
        exportPlaceholderSuggest: this.handleExportPlaceholderSuggest,
        exportTargetPreview: this.handleExportTargetPreview,
        joinBuilderRequest: this.handleJoinBuilderRequest,
        prepareRun: this.handlePrepareRun,
        applyToFile: this.handleApplyToFile
    };

    /**
     * The Query Builder tab asks the host (`joinBuilderRequest`) and is always
     * answered with `joinBuilderResponse` carrying its `requestId` and `kind`,
     * and `result` null when it cannot be served — failures are logged, not
     * shown, as they happen while the user edits:
     *  - `metadata` `{ tables }`: columns, saved aliases and join edges
     *    ({@link loadBuilderMetadata}); a table without schema is looked up on
     *    the search path.
     *  - `sql` `{ state }`: the formatted SELECT of a builder state.
     *  - `addTables` `{ tables }` (those in the builder): the tables just
     *    dragged or picked from a list, with their join edges.
     *  - `saveAlias` `{ schema, table, alias }`: keeps the alias for the table;
     *    answers `{ schema, table, alias }`.
     */
    private async handleJoinBuilderRequest(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const kind = String(message.kind ?? '');
        const qualifiers = new QualifierStore(this.context.globalState);
        let result: unknown = null;
        try {
            if (kind === 'sql') {
                result = builderSqlFromState(message.state);
            } else if (kind === 'metadata') {
                const tables = builderTableRefs(message.tables);
                if (tables.length > 0 && this.connectionManager.isConnected()) {
                    result = await loadBuilderMetadata(queryRunner, this.columnMappingManager, qualifiers, tables,
                        (table) => this.resolveTableSchema(table));
                }
            } else if (kind === 'addTables') {
                if (await this.connectionManager.ensureConnected()) {
                    result = await addBuilderTables(queryRunner, this.columnMappingManager, qualifiers, builderTableRefs(message.tables));
                }
            } else if (kind === 'saveAlias') {
                const alias = String(message.alias ?? '').trim();
                const schema = String(message.schema ?? '');
                const table = String(message.table ?? '');
                if (alias && schema && table) {
                    await qualifiers.set(schema, table, alias);
                    result = { schema, table, alias };
                }
            }
        } catch (err: unknown) {
            Logger.error(`TableWebViewManager.handleJoinBuilderRequest(${kind})`, err);
            result = null;
        }
        this.post(session, { command: 'joinBuilderResponse', requestId: message.requestId, kind, result });
    }

    /** The schema an unqualified table name resolves to on the search path, if it exists. */
    private async resolveTableSchema(table: string): Promise<string | undefined> {
        const rows = await this.connectionManager.queryMetadata(
            `SELECT n.nspname AS schema
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.oid = pg_catalog.to_regclass($1)`,
            [`"${table.replace(/"/g, '""')}"`]
        );
        const schema = rows[0]?.schema;
        return typeof schema === 'string' && schema ? schema : undefined;
    }

    /**
     * Run asks here first (`prepareRun`): a query with placeholders (`:name`,
     * `:'name'`, `:"name"`, `$1`) gets their values from the user, the query
     * bar keeps the placeholders. Nothing else is taken for a variable here —
     * `CURRENT_DATE` or a PL/pgSQL name is plain SQL. Answered with
     * `runPrepared` carrying the SQL to run, or `cancelled` when the values
     * were not given.
     */
    private async handlePrepareRun(ctx: MessageContext): Promise<void> {
        const { session, message } = ctx;
        const sql = typeof message.sql === 'string' ? message.sql : '';
        let run: string | undefined = sql;
        try {
            const variables = this.variablePrompt ? queryBarVariableNames(sql) : [];
            if (this.variablePrompt && variables.length > 0) {
                run = await this.variablePrompt(sql, variables);
            }
        } catch (err: unknown) {
            // The database reports what is wrong with the query as it is.
            Logger.error('TableWebViewManager.handlePrepareRun', err);
            run = sql;
        }
        this.post(session, {
            command: 'runPrepared',
            requestId: message.requestId,
            sql: run ?? null,
            cancelled: run === undefined
        });
    }

    /**
     * Apply to File: write the query of the query bar (formatted) over the
     * statement of the SQL file the panel was opened on. Answered with
     * `applyToFileDone`; the outcome is shown to the user.
     */
    private async handleApplyToFile(ctx: MessageContext): Promise<void> {
        const { session, message } = ctx;
        const target = session.applyTarget;
        let outcome: { ok: boolean; message: string };
        if (!target) {
            outcome = { ok: false, message: 'This Data Viewer was not opened from a SQL file, so there is no statement to replace.' };
        } else {
            const formatted = formatQueryBarText(String(message.sql ?? ''), true).text;
            outcome = await target.apply(formatted);
        }
        if (outcome.ok) {
            vscode.window.showInformationMessage(outcome.message);
        } else {
            vscode.window.showErrorMessage(outcome.message);
        }
        this.post(session, { command: 'applyToFileDone', ok: outcome.ok, message: outcome.message });
    }

    /**
     * Open an "Export" tab that holds only the export dialog of the Data
     * Viewer, prefilled from an `-- @export … dialog` instruction and showing
     * the query it exports, read-only. Nothing runs in it; it closes itself
     * once the dialog is answered.
     * Resolves to the choice, or undefined when it was cancelled or closed.
     */
    openExportDialog(request: ExportDialogRequest): Promise<ExportDialogChoice | undefined> {
        return new Promise((resolve) => {
            const id = `export:${++this.exportDialogCounter}`;
            const session = this.createSession(id, request.title, 'query', '', '', 'export', vscode.ViewColumn.Active, request.sessionRef);
            let settled = false;
            const settle = (choice: ExportDialogChoice | undefined): void => {
                if (!settled) {
                    settled = true;
                    resolve(choice);
                }
            };
            session.onExportChoice = (choice) => {
                settle(choice);
                session.panel.dispose();
            };
            session.validateExportChoice = request.validate;
            session.exportFileAssist = request.fileAssist;
            session.panel.onDidDispose(() => settle(undefined));
            this.post(session, {
                command: 'init',
                origin: 'query',
                schema: '',
                table: '',
                title: request.title,
                sql: request.sql,
                tableReference: '',
                connectionName: this.getConnectionName(),
                permanentConstraints: [],
                permanentSorts: [],
                exportOnly: {
                    format: request.format,
                    fileName: request.fileName,
                    folder: request.folder,
                    options: request.options,
                    sql: request.sql,
                    purpose: request.purpose ?? 'export',
                    submitLabel: request.submitLabel ?? 'Export',
                    askAtRunTime: request.askAtRunTime === true,
                    fileAssist: request.fileAssist !== undefined
                }
            });
        });
    }

    /** Placeholder suggestions for the file name or folder of an instruction's export dialog. */
    private handleExportPlaceholderSuggest(ctx: MessageContext): void {
        const { session, message } = ctx;
        const text = typeof message.text === 'string' ? message.text : '';
        const cursor = Number.isInteger(message.cursor) ? message.cursor : text.length;
        const result = session.exportFileAssist?.complete(text, cursor) ?? null;
        this.post(session, {
            command: 'exportPlaceholderSuggestions',
            requestId: message.requestId,
            from: result?.from ?? cursor,
            items: result?.items ?? []
        });
    }

    /** Where the file of the instruction being written would go if it ran now. */
    private handleExportTargetPreview(ctx: MessageContext): void {
        const { session, message } = ctx;
        const assist = session.exportFileAssist;
        if (!assist) return;
        const format: ExportFormat = Object.prototype.hasOwnProperty.call(EXPORT_FILE_EXTENSIONS, message.format) ? message.format : 'csv';
        this.post(session, {
            command: 'exportTargetPreviewResult',
            requestId: message.requestId,
            preview: assist.preview(String(message.fileName ?? ''), String(message.folder ?? ''), format)
        });
    }

    /**
     * The answer of the export dialog of an Export tab; a Cancel arrives with
     * no options. A choice the tab's check refuses is sent back with the
     * reason, and the dialog stays open.
     */
    private handleExportDialogResult(ctx: MessageContext): void {
        const { session } = ctx;
        const choice = exportDialogChoiceFrom(ctx.message.options);
        const problem = choice && session.validateExportChoice ? session.validateExportChoice(choice) : undefined;
        if (problem) {
            this.post(session, { command: 'exportDialogInvalid', message: problem });
            return;
        }
        session.onExportChoice?.(choice);
    }

    /**
     * Run the value of a cell of an executable column, as the prefix of the
     * column asks, and tell the panel how it ended so it can mark the cell.
     */
    private async handleRunExecutableValue(ctx: MessageContext): Promise<void> {
        const column = String(ctx.message.column ?? '');
        const value = typeof ctx.message.value === 'string' ? ctx.message.value : '';
        const type = executableColumnType(column);
        if (!type || !this.executableValueRunner) {
            return;
        }
        const outcome = await this.executableValueRunner.run(type, value, {
            session: ctx.session.dbSession,
            ref: ctx.session.dbSessionRef
        });
        this.post(ctx.session, { command: 'executableValueDone', column, value, outcome });
    }

    /** Ask what a column should do when one of its values is run; null when cancelled. */
    private async handleChooseExecutableType(ctx: MessageContext): Promise<void> {
        const column = String(ctx.message.column ?? '');
        const picked = await vscode.window.showQuickPick(executableTypePickItems(executableColumnType(column)), {
            title: `Make Column "${column}" Executable`,
            placeHolder: 'What a click on a value of this column does; the column alias in the query gets the matching prefix'
        });
        this.post(ctx.session, { command: 'executableTypeChosen', column, prefix: picked ? picked.prefix : null });
    }

    /** Ask for a custom auto refresh interval and answer with the seconds, or null when cancelled. */
    private async handleChooseAutoRefreshInterval(ctx: MessageContext): Promise<void> {
        const current = Number(ctx.message.current) || 0;
        const text = await vscode.window.showInputBox({
            title: 'Auto Refresh Interval',
            prompt: 'How often the Data Viewer re-runs its query, for example 45s, 2m or 1h 30m',
            value: current > 0 ? formatAutoRefreshInterval(current) : '',
            validateInput: autoRefreshIntervalError
        });
        const seconds = text === undefined || autoRefreshIntervalError(text) ? null : parseAutoRefreshInterval(text);
        this.post(ctx.session, { command: 'autoRefreshIntervalChosen', seconds });
    }

    /**
     * Run the SQL currently shown in a panel and push rows, columns and the
     * resulting capabilities back. This is the single data path of the Data
     * Viewer: the default table view is simply the query the panel starts with.
     */
    private async handleLoadRows(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const sql: string = message.sql;
        const baseSql: string = message.baseSql || sql;
        const append = !!message.append;
        // A timed re-run of the panel's query: it must never prompt, never
        // repeat a statement that writes, and never re-render more than the rows.
        const autoRefresh = !!message.autoRefresh && !append;
        const autoRefreshId = autoRefresh ? message.autoRefreshId : undefined;
        // Echoed in every answer, so the panel can drop answers to a load it
        // has since replaced: the host runs messages concurrently.
        const loadId: number | undefined = typeof message.loadId === 'number' ? message.loadId : undefined;

        if (!sql || !sql.trim()) {
            this.post(session, { command: 'loadingFinished', loadId });
            return;
        }
        if (autoRefresh) {
            const refusal = autoRefreshRefusal(sql);
            if (refusal) {
                this.post(session, { command: 'autoRefreshStopped', reason: refusal, autoRefreshId });
                return;
            }
            if (!this.connectionManager.isConnected()) {
                this.post(session, { command: 'autoRefreshSkipped', reason: 'notConnected', autoRefreshId });
                return;
            }
        }
        if (!await this.connectionManager.ensureConnected()) {
            ctx.nothingRan = true;
            this.post(session, { command: 'loadingFinished', loadId });
            return;
        }

        // Render columns + filter row immediately while the full query runs.
        let capabilities = append ? undefined : await this.tryPostEarlyColumns(session, baseSql, !autoRefresh, loadId);

        // Key columns the query leaves out are selected silently, so a change
        // is written back by the key instead of by all displayed values.
        if (!append) {
            session.hiddenKeys = capabilities
                ? planHiddenKeyColumns(baseSql, capabilities.tables, session.columns.map((c) => c.name))
                : [];
        }
        const execSql = addHiddenKeyColumns(sql, session.hiddenKeys);

        const execStart = Date.now();
        let result;
        try {
            result = await queryRunner.executeSQL(execSql);
        } catch (err) {
            if (execSql === sql) {
                throw err;
            }
            // The added key columns must never cost the user their result.
            console.warn(`Falling back to the plain query: ${getErrorMessage(err)}`);
            session.hiddenKeys = [];
            result = await queryRunner.executeSQL(sql);
        }
        const durationMs = Date.now() - execStart;

        if (this.modifyHistoryStore) {
            for (const stmt of splitSqlStatements(sql)) {
                if (isModifyingSql(stmt)) {
                    this.modifyHistoryStore.add({ sql: stmt, schema: session.schema, table: session.table });
                }
            }
        }

        let columns = await this.resolveResultColumns(result.fields || []);
        // The result now carries the key columns, so the plan has to be built
        // from it rather than from the probe of the original query.
        if (!append && (!capabilities || session.hiddenKeys.length > 0)) {
            capabilities = await queryRunner.resolveEditPlan(result.fields || [], execSql);
        }
        columns = this.hideKeyColumns(columns, capabilities);
        session.columns = columns;

        const tableInfo = capabilities ? await this.adoptSourceTable(session, capabilities, queryRunner) : undefined;

        this.post(session, {
            command: 'rowsLoaded',
            rows: result.rows,
            columns,
            capabilities,
            append,
            autoRefresh,
            autoRefreshId,
            loadId,
            connectionName: this.getConnectionName(),
            durationMs,
            ...tableInfo
        });

        if (append) {
            return;
        }

        if (message.wantTotal) {
            const totalCount = await queryRunner.getQueryRowCount(baseSql);
            this.post(session, { command: 'totalCountLoaded', totalCount, autoRefreshId, loadId });
        }

        // Deliver the relation metadata of every source table as it resolves,
        // so foreign-key navigation and mappings work for ad-hoc queries too.
        // An auto refresh re-runs the same query, whose metadata is already
        // there; posting it again would re-render the grid several times.
        if (capabilities) {
            session.sourceTables = capabilities.tables;
            if (!autoRefresh) {
                this.loadRelationMetadata(session, capabilities, queryRunner);
            }
        }

        const pendingFilter = this.pendingFilters.get(session.id);
        if (pendingFilter) {
            this.pendingFilters.delete(session.id);
            this.post(session, {
                command: 'applyFilter',
                column: pendingFilter.column,
                value: pendingFilter.value,
                conditions: pendingFilter.conditions || []
            });
        }
    }

    /**
     * Keep the silently selected key columns out of the view: they exist only
     * so a row can be identified, so they are removed from the columns and from
     * everything the grid resolves a column name through — but not from the
     * identity columns, which is what they were selected for.
     */
    private hideKeyColumns(columns: ResultColumn[], capabilities: ViewCapabilities | undefined): ResultColumn[] {
        if (capabilities) {
            for (const name of Object.keys(capabilities.columnSources)) {
                if (isHiddenKeyColumn(name)) {
                    delete capabilities.columnSources[name];
                }
            }
            capabilities.editableColumns = capabilities.editableColumns.filter((n) => !isHiddenKeyColumn(n));
            for (const plan of capabilities.tables) {
                plan.columns = plan.columns.filter((c) => !isHiddenKeyColumn(c.name));
            }
        }
        return columns.filter((c) => !isHiddenKeyColumn(c.name));
    }

    /**
     * Remember the table a result came from and return the extra fields the
     * webview needs to treat it as that table's view (constraints, mappings,
     * default query).
     */    private async adoptSourceTable(
        session: PanelSession,
        capabilities: ViewCapabilities,
        queryRunner: QueryRunner
    ): Promise<{ schema: string; table: string; tableReference: string; alwaysQuote: boolean; permanentConstraints: any[]; permanentSorts: any[] } | undefined> {
        if (!capabilities.schema || !capabilities.table) {
            return undefined;
        }
        session.schema = capabilities.schema;
        session.table = capabilities.table;
        const info = await queryRunner.getSelectBuildInfo(capabilities.schema, capabilities.table);
        return {
            schema: capabilities.schema,
            table: capabilities.table,
            tableReference: info.tableReference,
            alwaysQuote: info.alwaysQuote,
            permanentConstraints: this.permanentConstraintManager.getConstraints(capabilities.schema, capabilities.table),
            permanentSorts: this.permanentConstraintManager.getSorts(capabilities.schema, capabilities.table)
        };
    }

    /** Load primary keys, foreign keys, referencing tables and mappings. */
    private loadRelationMetadata(session: PanelSession, capabilities: ViewCapabilities, queryRunner: QueryRunner): void {
        const { schema, table } = capabilities;
        // Editing needs the key and the defaults of the one table written to.
        if (schema && table) {
            queryRunner.getPrimaryKeys(schema, table)
                .then(primaryKeys => this.post(session, { command: 'primaryKeysLoaded', primaryKeys }))
                .catch(err => console.warn(`Failed to load PKs: ${getErrorMessage(err)}`));

            queryRunner.getColumnDefaults(schema, table)
                .then(columnDefaults => this.post(session, { command: 'columnDefaultsLoaded', columnDefaults }))
                .catch(err => console.warn(`Failed to load column defaults: ${getErrorMessage(err)}`));
        }

        this.loadRelations(session, capabilities.tables, queryRunner)
            .catch(err => console.warn(`Failed to load relations: ${getErrorMessage(err)}`));
        this.post(session, {
            command: 'customMappingsLoaded',
            mappings: this.collectMappings(capabilities.tables)
        });
    }

    /**
     * Foreign keys and referencing tables of every source table, keyed by the
     * result columns that expose them. A joined or aliased query therefore
     * navigates exactly like a table opened from the tree.
     */
    private async loadRelations(session: PanelSession, tables: TableEditPlan[], queryRunner: QueryRunner): Promise<void> {
        const foreignKeys: ForeignKeyInfo[] = [];
        const referencingTables: ReferencingTableInfo[] = [];
        for (const plan of tables) {
            const aliases = resultColumnAliases(plan);
            for (const fk of await queryRunner.getForeignKeys(plan.schema, plan.table)) {
                for (const name of aliases.get(fk.column) ?? []) {
                    foreignKeys.push({ ...fk, column: name });
                }
            }
            for (const ref of await queryRunner.getReferencingTables(plan.schema, plan.table)) {
                for (const name of aliases.get(ref.localColumn) ?? []) {
                    referencingTables.push({ ...ref, localColumn: name });
                }
            }
        }
        this.post(session, { command: 'foreignKeysLoaded', foreignKeys });
        this.post(session, { command: 'referencingTablesLoaded', referencingTables });
    }

    /** The mappings of every source table, keyed by the result columns. */
    private collectMappings(tables: TableEditPlan[]): CustomColumnMapping[] {
        const mappings: CustomColumnMapping[] = [];
        for (const plan of tables) {
            const aliases = resultColumnAliases(plan);
            // A source column keeps its name unless the query renamed it.
            const rename = (column: string): string => aliases.get(column)?.[0] ?? column;
            for (const mapping of this.columnMappingManager.getMappingsForTable(plan.schema, plan.table)) {
                for (const name of aliases.get(mapping.sourceColumn) ?? []) {
                    const renamed: CustomColumnMapping = {
                        ...mapping,
                        sourceColumn: name,
                        conditions: (mapping.conditions ?? []).map(c => ({ ...c, column: rename(c.column) }))
                    };
                    if (mapping.additionalColumnPairs) {
                        renamed.additionalColumnPairs = mapping.additionalColumnPairs
                            .map(p => ({ ...p, sourceColumn: rename(p.sourceColumn) }));
                    }
                    mappings.push(renamed);
                }
            }
        }
        return mappings;
    }

    /**
     * Count all rows the current query returns. Requested explicitly (by
     * clicking the row-count indicator) because counting an arbitrary query can
     * be expensive.
     */
    private async handleGetTotalCount(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const sql: string = message.sql;
        if (!sql || !sql.trim()) {
            return;
        }
        const totalCount = await queryRunner.getQueryRowCount(sql);
        this.post(session, { command: 'totalCountLoaded', totalCount });
    }

    /**
     * Shift+Ctrl+A is about to load every row of the current query: count
     * them, when the panel does not know how many there are yet, and ask
     * before loading more than the setting allows. The answer carries the
     * count; a count that fails is reported like any other error.
     */
    private async handleConfirmLoadAllRows(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const sql = typeof message.sql === 'string' ? message.sql : '';
        const loaded = typeof message.loadedRows === 'number' ? message.loadedRows : 0;
        const warnRows = loadAllWarningRows(vscode.workspace.getConfiguration('postgresQueryBuilder').get<number>(LOAD_ALL_WARNING_SETTING));
        let totalCount: number | null = typeof message.totalCount === 'number' ? message.totalCount : null;
        if (warnRows > 0 && totalCount === null && sql.trim()) {
            totalCount = await queryRunner.getQueryRowCount(sql);
        }
        let confirmed = true;
        if (totalCount !== null && needsLoadAllWarning(totalCount, warnRows)) {
            const { message: question, detail } = loadAllWarningText(totalCount, loaded);
            confirmed = await vscode.window.showWarningMessage(question, { modal: true, detail }, LOAD_AND_SELECT_ALL) === LOAD_AND_SELECT_ALL;
        }
        this.post(session, { command: 'loadAllRowsAnswer', sql, confirmed, totalCount });
    }

    /**
     * Normalize the write targets sent by the webview. Each target names the
     * source table its changes belong to, so a result joined from several
     * tables can be committed in one go.
     */
    private toCommitTargets(message: any): CommitTarget[] {
        const targets = Array.isArray(message.targets) ? message.targets : [];
        return targets
            .filter((t: any) => t && t.schema && t.table && t.changes)
            .map((t: any) => ({
                schema: String(t.schema),
                table: String(t.table),
                identityStrategy: t.identityStrategy,
                changes: {
                    updates: Array.isArray(t.changes.updates) ? t.changes.updates : [],
                    inserts: Array.isArray(t.changes.inserts) ? t.changes.inserts : [],
                    deletes: Array.isArray(t.changes.deletes) ? t.changes.deletes : []
                }
            }));
    }

    private async handlePreviewSQL(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const targets = this.toCommitTargets(message);
        // A fresh QueryRunner knows no column types yet; without them a json
        // value or a value-matched row would preview differently than it saves.
        await queryRunner.preloadColumnTypes(targets);
        const sql = queryRunner.generateSQL(targets);
        this.post(session, {
            command: 'sqlPreview',
            sql,
            connectionName: this.getConnectionName()
        });
    }

    /**
     * Open a statement the webview generated (a group UPDATE/DELETE) in a new
     * SQL editor tab so the user can review and adjust it before running it.
     */
    private async handleOpenGeneratedStatement(ctx: MessageContext): Promise<void> {
        const sql = typeof ctx.message.sql === 'string' ? ctx.message.sql.trim() : '';
        if (!sql) {
            return;
        }
        const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
    }

    private async handleCommitChanges(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        // The user may edit the statements in the preview dialog; then that
        // script is executed verbatim instead of the generated parameterized
        // statements.
        const editedSql: string = typeof message.sql === 'string' ? message.sql.trim() : '';
        if (editedSql) {
            const outcome = await queryRunner.executeStatements(editedSql);
            this.recordModifyHistory(splitSqlStatements(editedSql).map(sql => ({
                sql,
                schema: session.schema,
                table: session.table
            })));
            this.post(session, { command: 'commitSuccess' });
            vscode.window.showInformationMessage(outcome === 'pending'
                ? `Edited statements ran inside the open transaction of the database session; ${PENDING_HINT}`
                : 'Edited statements committed');
            return;
        }

        const targets = this.toCommitTargets(message);
        if (targets.length === 0) {
            // Nothing could be mapped back to a table (e.g. computed columns
            // only) - tell the user instead of silently dropping the changes.
            throw new Error('These changes cannot be saved: no writable source table could be determined for them.');
        }
        const outcome = await queryRunner.commitChanges(targets);
        this.recordModifyHistory(targets.flatMap(target =>
            splitSqlStatements(queryRunner.generateSQL([target]))
                .map(sql => ({ sql, schema: target.schema, table: target.table }))
        ));
        this.post(session, { command: 'commitSuccess' });
        const names = [...new Set(targets.map(t => `${t.schema}.${t.table}`))].join(', ');
        vscode.window.showInformationMessage(outcome === 'pending'
            ? `Changes saved to ${names} inside the open transaction of the database session; ${PENDING_HINT}`
            : `Changes committed to ${names}`);
    }

    private recordModifyHistory(entries: Array<{ sql: string; schema?: string; table?: string }>): void {
        if (!this.modifyHistoryStore || entries.length === 0) {
            return;
        }
        try {
            this.modifyHistoryStore.addMany(entries);
        } catch { /* ignore history failures */ }
    }

    private handleShowError(ctx: MessageContext): void {
        vscode.window.showErrorMessage(ctx.message.text);
    }

    /**
     * Let the database decide whether an entered value fits its column. The
     * grid only asks for types it cannot judge itself (timestamps, enums, JSON,
     * custom types), so this costs one cheap round trip per such edit.
     */
    private async handleValidateValue(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const column = session.columns.find((c) => c.name === message.column);
        const result = column
            ? await queryRunner.checkValueCast(column.fullType, message.value)
            : { valid: true };
        this.post(session, {
            command: 'validationResult',
            requestId: message.requestId,
            valid: result.valid,
            reason: (result as { reason?: string }).reason
        });
    }

    /**
     * Open a single cell value in an editor tab, so a long text, a JSON
     * document or an XML fragment can be read and edited with the full editor
     * instead of a grid cell. The value is written to a scratch file inside the
     * extension's storage; saving that file writes the value back into the cell
     * as a pending change, closing the tab removes the file.
     */
    private async handleOpenCellInEditor(ctx: MessageContext): Promise<void> {
        const { session, message } = ctx;
        const column = String(message.column ?? '');
        const rowIdx = Number(message.rowIdx);
        const text = typeof message.value === 'string' ? message.value : '';

        const dir = path.join(this.context.globalStorageUri.fsPath, 'cell-edits', String(++this.cellEditorCounter));
        await fs.promises.mkdir(dir, { recursive: true });
        const filePath = path.join(dir, buildCellEditorFileName(session.table, column, String(message.dataType ?? '')));
        await fs.promises.writeFile(filePath, text, 'utf8');

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
        await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Beside });

        if (message.readOnly || !Number.isInteger(rowIdx) || rowIdx < 0) {
            vscode.window.setStatusBarMessage(`${column} cannot be edited here — changes are not written back.`, 6000);
            return;
        }
        this.cellEditors.set(this.cellEditorKey(filePath), { sessionId: session.id, rowIdx, column, rowToken: message.rowToken });
        vscode.window.setStatusBarMessage(`Save this file to write the value back into "${column}".`, 6000);
    }

    /** Windows paths differ only in case, so the lookup key is normalised. */
    private cellEditorKey(fsPath: string): string {
        const normalised = path.normalize(fsPath);
        return process.platform === 'win32' ? normalised.toLowerCase() : normalised;
    }

    /** Send the saved content of a cell scratch file back to its panel. */
    private pushCellEditorValue(doc: vscode.TextDocument): void {
        const link = this.cellEditors.get(this.cellEditorKey(doc.uri.fsPath));
        if (!link) {
            return;
        }
        const session = link.orphaned ? undefined : this.sessions.get(link.sessionId);
        if (!session) {
            // Kept, so closing the tab still removes the scratch file.
            link.orphaned = true;
            vscode.window.setStatusBarMessage(`The Data Viewer this value came from was closed; "${link.column}" was not written back.`, 6000);
            return;
        }
        this.post(session, {
            command: 'cellEditorValue',
            rowIdx: link.rowIdx,
            column: link.column,
            rowToken: link.rowToken,
            value: doc.getText()
        });
    }

    /** Drop a closed cell editor and delete the scratch file it worked on. */
    private releaseCellEditor(doc: vscode.TextDocument): void {
        const key = this.cellEditorKey(doc.uri.fsPath);
        if (!this.cellEditors.delete(key)) {
            return;
        }
        // Only ever the private per-cell folder this manager created.
        fs.promises.rm(path.dirname(doc.uri.fsPath), { recursive: true, force: true }).catch(() => {});
    }

    /**
     * Resolve the columns of a custom-query result: map each field's type OID to
     * a type name and look up the column comment for fields that come straight
     * from a table column (`tableID`/`columnID`). This makes the column-comment
     * tooltip work for custom SELECTs too, not just the default table view.
     */
    private async resolveResultColumns(fields: ReadonlyArray<ResultFieldInfo>): Promise<ResultColumn[]> {
        // Resolve field type OIDs to type names, and (OID, modifier) pairs to the
        // type as it is written in DDL: `format_type` is what tells the client
        // about `varchar(5)` or `numeric(10,2)`, so it can check entered values.
        const typed = fields.filter((f) => f.dataTypeID > 0);
        const typeMap: Record<number, string> = {};
        const fullTypeMap: Record<string, string> = {};
        if (typed.length > 0) {
            const typeRows = await this.connectionManager.query(
                `SELECT u.oid, u.typmod, t.typname, format_type(u.oid, u.typmod) AS full_type
                 FROM unnest($1::oid[], $2::int4[]) AS u(oid, typmod)
                 JOIN pg_type t ON t.oid = u.oid`,
                [typed.map((f) => f.dataTypeID), typed.map((f) => f.dataTypeModifier ?? -1)]
            );
            for (const row of typeRows.rows) {
                typeMap[row.oid] = row.typname;
                if (row.full_type) {
                    fullTypeMap[`${row.oid}:${row.typmod}`] = row.full_type;
                }
            }
        }

        // Resolve column comments for fields that originate from a table column.
        const commentMap: Record<string, string> = {};
        const tableIds = Array.from(new Set(fields.map((f) => f.tableID).filter((id): id is number => typeof id === 'number' && id > 0)));
        const columnIds = Array.from(new Set(fields.map((f) => f.columnID).filter((id): id is number => typeof id === 'number' && id > 0)));
        if (tableIds.length > 0 && columnIds.length > 0) {
            const descRows = await this.connectionManager.queryMetadata(
                `SELECT objoid, objsubid, description
                 FROM pg_catalog.pg_description
                 WHERE classoid = 'pg_catalog.pg_class'::regclass
                   AND objoid = ANY($1) AND objsubid = ANY($2)`,
                [tableIds, columnIds]
            );
            for (const row of descRows) {
                commentMap[`${row.objoid}:${row.objsubid}`] = row.description;
            }
        }

        return buildCustomResultColumns(fields, typeMap, commentMap, fullTypeMap);
    }

    /**
     * Try to resolve the columns of a query quickly (without fetching its rows)
     * and post them to the webview so the header and filter row render
     * immediately, before the full query returns. Returns the capabilities
     * derived from the probe, or `undefined` when the query cannot be probed
     * (non-SELECT, multiple statements, ...).
     */
    private async tryPostEarlyColumns(session: PanelSession, sql: string, post = true, loadId?: number): Promise<ViewCapabilities | undefined> {
        try {
            const statements = splitSqlStatements(sql).map((s) => s.trim()).filter((s) => s.length > 0);
            if (statements.length !== 1) {
                return undefined;
            }
            const probeSql = buildColumnProbeSql(statements[0]);
            if (!probeSql) {
                return undefined;
            }
            // On a session the probe runs there as well, so the columns and the
            // table they are saved to are those of the rows shown — a SET
            // search_path or a temporary table of the session changes both.
            // Inside the user's transaction it is skipped, because a probe that
            // fails would abort that transaction.
            const probe = session.dbSession
                ? await session.dbSession.queryOutsideTransaction(probeSql)
                : await this.connectionManager.query(probeSql);
            if (!probe || !probe.fields || probe.fields.length === 0) {
                return undefined;
            }
            // Same renaming as for the real result, so the early header does not
            // change once the rows arrive.
            const fields = uniqueFieldNames(probe.fields, statements[0]);
            const columns = await this.resolveResultColumns(fields);
            session.columns = columns;
            const queryRunner = new QueryRunner(this.connectionManager);
            const capabilities = await queryRunner.resolveEditPlan(fields, statements[0]);
            if (post) {
                this.post(session, { command: 'columnsLoaded', columns, capabilities, loadId });
            }
            return capabilities;
        } catch {
            // Ignore probe failures (non-SELECT, multi-statement, invalid wrap,
            // etc.); the full query result renders the columns afterwards.
            return undefined;
        }
    }

    private handleSaveQueryHistory(ctx: MessageContext): void {
        const { session, message } = ctx;
        this.saveQueryToHistory(session.historyKey, message.sql);
        this.post(session, {
            command: 'queryHistoryUpdated',
            history: this.getQueryHistory(session.historyKey)
        });
    }

    /**
     * A query the user runs in a Data Viewer that shows no one table goes into
     * the Select History, which shows it running until {@link finishHistoryRun}.
     * A table keeps its queries in its own history.
     */
    private startHistoryRun(session: PanelSession, message: any): { sql: string; startedAt: number; interruptions: number } | undefined {
        const fresh = message.command === 'loadRows' && !message.append && !message.autoRefresh;
        if (!fresh || session.origin !== 'query' || !this.selectHistory || typeof message.historySql !== 'string') return undefined;
        const run = { sql: message.historySql, startedAt: Date.now(), interruptions: session.dbSession?.interruptions ?? 0 };
        // Where it ran: the SQL file whose session it shares, else the title of its Data Viewer.
        const source = session.dbSessionRef?.label ?? session.historyKey.replace(/^query:/, '');
        this.selectHistory.record(run.sql, source, this.getConnectionName(), run.startedAt)
            .catch((err: unknown) => Logger.error('TableWebViewManager.selectHistory', err));
        return run;
    }

    /**
     * How a run of the Select History ended. A query that fails because its
     * tab was closed, its session reset or the connection switched while it
     * ran was cancelled, not wrong.
     */
    private finishHistoryRun(
        session: PanelSession,
        run: { sql: string; startedAt: number; interruptions: number } | undefined,
        outcome: { error?: unknown; nothingRan?: boolean }
    ): void {
        if (!run || !this.selectHistory) return;
        const durationMs = Date.now() - run.startedAt;
        const interrupted = session.disposed || (session.dbSession?.interruptions ?? 0) !== run.interruptions;
        let status: 'done' | 'failed' | 'cancelled' = 'done';
        let detail: string | undefined;
        if (outcome.nothingRan) {
            status = 'cancelled';
            detail = 'No connection was chosen, so the query did not run.';
        } else if (outcome.error !== undefined) {
            status = interrupted ? 'cancelled' : 'failed';
            detail = interrupted
                ? (session.disposed ? 'The Data Viewer was closed while the query ran.' : 'The database session was reset or the connection switched while the query ran.')
                : getErrorMessage(outcome.error);
        }
        this.selectHistory.finish(run.sql, run.startedAt, status, durationMs, detail)
            .catch((err: unknown) => Logger.error('TableWebViewManager.selectHistory', err));
    }

    private handleGetQueryHistory(ctx: MessageContext): void {
        const { session } = ctx;
        this.post(session, {
            command: 'queryHistoryUpdated',
            history: this.getQueryHistory(session.historyKey)
        });
    }

    private async handleSelectConnection(): Promise<void> {
        // Opens the connection picker. Switching fires onConnectionChanged,
        // which pushes a `connectionChanged` message back to every open panel.
        await this.connectionManager.selectConnection();
    }

    private async handleOpenForeignKey(ctx: MessageContext): Promise<void> {
        const { message } = ctx;
        const fkSchema = message.refSchema;
        const fkTable = message.refTable;
        const fkColumn = message.refColumn;
        const fkValue = message.value;
        const conditions = Array.isArray(message.conditions) ? message.conditions : [];
        await this.openTableViewWithFilter(fkSchema, fkTable, fkColumn, fkValue, conditions, ctx.session.dbSessionRef);
    }

    /**
     * Open a related table from a column header: the related table becomes the
     * FROM table and the table on screen is joined to it, carrying its WHERE
     * clause into the ON clause. No single row is involved, so the whole
     * filtered result set is followed along the relation at once.
     */
    private async handleOpenRelatedJoin(ctx: MessageContext): Promise<void> {
        const { message } = ctx;
        const sourceSchema = String(message.sourceSchema || '');
        const sourceTable = String(message.sourceTable || '');
        const targetSchema = String(message.targetSchema || '');
        const targetTable = String(message.targetTable || '');
        const pairs = Array.isArray(message.columnPairs) ? message.columnPairs : [];
        if (!sourceTable || !targetTable || pairs.length === 0) {
            return;
        }

        try {
            // The table references are resolved where the joined query will run.
            const data = await ctx.queryRunner.getMultiTableJoinData([
                { schema: targetSchema, table: targetTable },
                { schema: sourceSchema, table: sourceTable }
            ]);
            const [target, source] = data.tables;
            if (!target || !source) {
                return;
            }

            // Every identifier must be a column of the table it belongs to;
            // that keeps a crafted message from reaching the SQL text.
            const quoterFor = (t: { columns: string[]; rawColumns: string[] }) => (name: string): string => {
                const idx = t.rawColumns.indexOf(name);
                if (idx === -1) {
                    throw new Error(`Unknown column: ${name}`);
                }
                return t.columns[idx];
            };
            const quoteTarget = quoterFor(target);

            // A query that is not a plain single-table SELECT cannot hand over
            // its WHERE clause, so it is joined in whole as a derived table.
            const derivedSql = typeof message.sourceSql === 'string' ? message.sourceSql.trim().replace(/;\s*$/, '') : '';
            // Inside a derived table the columns carry the names the query gave
            // them, which is what the webview then reports as source columns.
            const derivedColumns: string[] = derivedSql && Array.isArray(message.sourceColumns)
                ? message.sourceColumns.map((c: unknown) => String(c))
                : [];
            const quoteSource = derivedColumns.length > 0
                ? quoterFor({ rawColumns: derivedColumns, columns: derivedColumns.map(c => `"${c.replace(/"/g, '""')}"`) })
                : quoterFor(source);

            const columnPairs = pairs.map((p: { sourceColumn: string; targetColumn: string }) => ({
                sourceColumn: quoteSource(String(p.sourceColumn)),
                targetColumn: quoteTarget(String(p.targetColumn))
            }));
            const toConditions = (raw: unknown, quote: (name: string) => string): RelatedJoinCondition[] =>
                (Array.isArray(raw) ? raw : [])
                    .filter((c) => c && typeof c.column === 'string' && MAPPING_CONDITION_OPERATORS.has(String(c.operator)))
                    .map((c) => ({ column: quote(String(c.column)), operator: String(c.operator), value: String(c.value ?? '') }));

            const sharesColumnName = target.rawColumns.some(c => source.rawColumns.includes(c));
            // The JOINs of the query on screen can be carried over instead of
            // wrapping it up as a derived table; they reference its aliases, so
            // the source table has to keep the alias it had there.
            const carriedAlias = String(message.sourceAlias || '');
            const carriedJoins = !derivedSql
                && typeof message.sourceJoins === 'string'
                && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(carriedAlias)
                ? message.sourceJoins.trim()
                : '';
            let targetAlias = '';
            let sourceAlias = '';
            if (derivedSql || sharesColumnName || carriedJoins) {
                targetAlias = deriveQualifier(target.firstColumnRaw, target.table);
                sourceAlias = carriedJoins ? carriedAlias : deriveQualifier(source.firstColumnRaw, source.table);
                if (sourceAlias.toLowerCase() === targetAlias.toLowerCase()) {
                    // The carried alias cannot move, so the target gives way.
                    if (carriedJoins) {
                        targetAlias = `${targetAlias}2`;
                    } else {
                        sourceAlias = `${sourceAlias}2`;
                    }
                }
            }

            const sql = buildRelatedTableJoin({
                target: { tableReference: target.tableReference, columns: target.columns, alias: targetAlias },
                source: {
                    tableReference: derivedSql ? `(${derivedSql})` : source.tableReference,
                    columns: carriedJoins ? [] : source.columns,
                    alias: sourceAlias,
                    joins: carriedJoins
                },
                columnPairs,
                sourceConditions: toConditions(message.sourceConditions, quoteSource),
                targetConditions: toConditions(message.targetConditions, quoteTarget),
                sourceWhere: typeof message.where === 'string' ? message.where.trim() : '',
                sourceOrderBy: typeof message.orderBy === 'string' ? message.orderBy.trim() : ''
            });
            if (!sql) {
                return;
            }
            await this.openQueryView(sql, `${targetSchema}.${targetTable} × ${sourceTable}`, undefined, undefined, ctx.session.dbSessionRef);
        } catch (err: unknown) {
            vscode.window.showErrorMessage(`Failed to open the related table: ${getErrorMessage(err)}`);
        }
    }

    private async handleAddCustomMapping(ctx: MessageContext): Promise<void> {
        const { message } = ctx;
        const scope = message.scope === 'workspace' ? 'workspace' : 'global';
        await this.columnMappingManager.addMapping(message.mapping, scope);
        // onDidChange will broadcast to all panels.
    }

    private async handleUpdateCustomMapping(ctx: MessageContext): Promise<void> {
        await this.columnMappingManager.updateMapping(ctx.message.mappingId, ctx.message.mapping);
    }

    private async handleDeleteCustomMapping(ctx: MessageContext): Promise<void> {
        // Confirmed here because confirm() is blocked inside webviews.
        const answer = await vscode.window.showWarningMessage('Delete this custom mapping?', { modal: true }, 'Delete');
        if (answer !== 'Delete') return;
        await this.columnMappingManager.deleteMapping(ctx.message.mappingId);
    }

    private async handleSavePermanentConstraints(ctx: MessageContext): Promise<void> {
        const { session, message } = ctx;
        if (!session.schema || !session.table) {
            vscode.window.showErrorMessage('Constraints can only be saved for a result that comes from a single table.');
            return;
        }
        await this.permanentConstraintManager.setConstraints(
            session.schema, session.table, Array.isArray(message.conditions) ? message.conditions : []
        );
        await this.permanentConstraintManager.setSorts(
            session.schema, session.table, Array.isArray(message.sorts) ? message.sorts : []
        );
    }

    /**
     * Describe the query of this panel in the dialog of the Bookmarked Queries
     * panel, so a bookmark is created and edited in exactly one place.
     */
    private handleBookmarkQuery(ctx: MessageContext): void {
        const { session, message } = ctx;
        const store = this.savedQueryStore;
        if (!store) {
            return;
        }
        const sql = typeof message.sql === 'string' ? message.sql.trim() : '';
        if (!sql) {
            vscode.window.showWarningMessage('There is no statement to bookmark.');
            return;
        }
        // The grid adopts the stored query, so bookmarking it a second time
        // updates it instead of piling up near-identical copies.
        const onSaved = (id: string) => {
            const stored = store.get(id);
            this.post(session, {
                command: 'savedQuerySaved',
                id,
                sql: stored?.sql ?? sql,
                parameters: stored?.parameters ?? []
            });
        };
        const existing = typeof message.id === 'string' && message.id ? store.get(message.id) : undefined;
        const header = cellFormatHeader(sql);
        const storedHeader = existing ? cellFormatHeader(existing.sql) : '';
        ManageBookmarksPanel.show(store, existing
            ? {
                id: existing.id, onSaved,
                editSql: header === storedHeader ? undefined : header + existing.sql.slice(storedHeader.length)
            }
            : {
                draft: {
                    name: typeof message.name === 'string' ? message.name : '',
                    sql,
                    schema: session.schema,
                    table: session.table
                },
                onSaved
            });
    }

    private async handleDeleteSavedQuery(ctx: MessageContext): Promise<void> {
        if (typeof ctx.message.id === 'string' && ctx.message.id) {
            await this.savedQueryStore?.delete(ctx.message.id);
        }
    }

    private async handleSaveSavedQueryValues(ctx: MessageContext): Promise<void> {
        const { message } = ctx;
        if (typeof message.id === 'string' && message.id) {
            await this.savedQueryStore?.setParameterValues(message.id, message.values || {});
            await this.savedQueryStore?.touch(message.id);
        }
    }

    private async handleGetTablesForTypeahead(ctx: MessageContext): Promise<void> {
        const { session } = ctx;
        try {
            const tables = await this.connectionManager.queryMetadata(
                buildRelationListQuery()
            );
            this.post(session, {
                command: 'tablesForTypeahead',
                tables: tables.map((r) => ({ schema: r.table_schema, table: r.table_name }))
            });
        } catch (err: unknown) {
            console.warn(`Failed to load tables for typeahead: ${getErrorMessage(err)}`);
        }
    }

    private async handleGetColumnsForTypeahead(ctx: MessageContext): Promise<void> {
        const { session, message } = ctx;
        try {
            const cols = await this.connectionManager.queryMetadata(
                `SELECT column_name FROM information_schema.columns
                 WHERE table_schema = $1 AND table_name = $2
                 ORDER BY ordinal_position`,
                [message.schema, message.table]
            );
            this.post(session, {
                command: 'columnsForTypeahead',
                columns: cols.map((r) => r.column_name),
                forSchema: message.schema,
                forTable: message.table
            });
        } catch (err: unknown) {
            console.warn(`Failed to load columns for typeahead: ${getErrorMessage(err)}`);
        }
    }

    /**
     * Serves the SQL editor of the query bar: the catalog and the columns its
     * autocomplete offers, and formatting with the extension's PL/pgSQL
     * formatter. Every request is answered — with `null` when it cannot be — so
     * the editor never waits; failures are logged instead of shown, because
     * they happen while typing.
     */
    private async handleQueryEditorRequest(ctx: MessageContext): Promise<void> {
        const { session, message } = ctx;
        let result: unknown = null;
        try {
            if (message.kind === 'catalog') {
                const qualifiers = new QualifierStore(this.context.globalState);
                result = await loadCompletionCatalog(this.connectionManager, (schema, table) => qualifiers.get(schema, table));
            } else if (message.kind === 'columns') {
                result = await loadCompletionColumns(this.connectionManager, String(message.schema ?? ''), String(message.table ?? ''));
            } else if (message.kind === 'format') {
                result = formatQueryBarText(String(message.sql ?? ''), message.quiet === true);
            }
        } catch (err: unknown) {
            Logger.error('TableWebViewManager.handleQueryEditorRequest', err);
        }
        this.post(session, { command: 'queryEditorResponse', requestId: message.requestId, result });
    }

    private async handleBrowseExportLocation(ctx: MessageContext): Promise<void> {
        const { session } = ctx;
        const folderUri = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Export Folder'
        });
        if (folderUri && folderUri.length > 0) {
            this.post(session, {
                command: 'exportLocationSelected',
                path: folderUri[0].fsPath
            });
        }
    }

    private handleGetExportDefaults(ctx: MessageContext): void {
        this.post(ctx.session, {
            command: 'exportDefaultsLoaded',
            defaults: this.exportService.getDefaults()
        });
    }

    private async handleSaveQueryBarHeight(ctx: MessageContext): Promise<void> {
        const height = normalizeQueryBarHeight(ctx.message.height);
        // Every open Data Viewer takes the new height over at once.
        for (const other of this.sessions.values()) {
            if (other !== ctx.session) {
                this.post(other, { command: 'queryBarHeightChanged', height });
            }
        }
        await this.context.globalState.update(QUERY_BAR_HEIGHT_KEY, height ?? undefined);
    }

    private getQueryBarHeight(): number | null {
        return normalizeQueryBarHeight(this.context.globalState.get<unknown>(QUERY_BAR_HEIGHT_KEY));
    }

    private handleSaveExportDefaults(ctx: MessageContext): void {
        const { message } = ctx;
        this.exportService.saveDefaults(message.format, message.options);
        if (message.saveLocation) {
            this.exportService.saveSaveLocation(message.saveLocation);
        }
        vscode.window.showInformationMessage(`Export defaults saved for ${message.format.toUpperCase()}`);
    }

    private async handleExportData(ctx: MessageContext): Promise<void> {
        const { session, message, queryRunner } = ctx;
        const opts = message.options;
        const { schema, table } = session;
        // Without a query and without a source table there is nothing to export.
        if (!message.sql && !table) {
            vscode.window.showErrorMessage('Export failed: no query to export.');
            return;
        }
        // The webview sends the query exactly as it should be exported (paging
        // LIMIT already removed, a user-written LIMIT kept). It is run without
        // being shown, so only a single read is allowed.
        const refusal = message.sql ? exportQueryRefusal(message.sql) : null;
        if (refusal) {
            vscode.window.showErrorMessage(`Export failed: ${refusal}`);
            return;
        }
        const extensions: Record<string, string> = { csv: '.csv', json: '.json', xml: '.xml', insert: '.sql', excel: '.xlsx' };
        const ext = extensions[opts.format] || '';
        const filterMap: Record<string, { [key: string]: string[] }> = {
            csv: { 'CSV Files': ['csv'] },
            json: { 'JSON Files': ['json'] },
            xml: { 'XML Files': ['xml'] },
            insert: { 'SQL Files': ['sql'] },
            excel: { 'Excel Files': ['xlsx'] }
        };

        // Determine default directory from saved location or workspace
        const savedLocation = opts.saveLocation || this.exportService.getSaveLocation();
        const defaultDir = savedLocation || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';

        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(defaultDir, opts.filename)),
            filters: filterMap[opts.format] || {}
        });

        if (!uri) return;
        if (session.runningExport) {
            vscode.window.showWarningMessage('An export of this Data Viewer is still running; wait for it or cancel it first.');
            return;
        }
        if (!await this.connectionManager.ensureConnected()) return;

        const fileName = path.basename(uri.fsPath);
        try {
            const exported = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Exporting to ${fileName}`, cancellable: true },
                async (progress, token) => {
                    const toNotification = notificationProgress(progress);
                    const tracker = new ExportTracker({
                        cancelBackend: (pid) => this.cancelBackend(pid),
                        onChange: (state) => {
                            toNotification(state);
                            this.post(session, { command: 'exportProgress', ...state, fileName });
                        }
                    });
                    session.runningExport = tracker;
                    token.onCancellationRequested(() => tracker.cancel());
                    let exportRows: any[];
                    if (message.sql) {
                        // Only one statement passed the refusal above; without its semicolon.
                        const statement = splitSqlStatements(message.sql)[0] ?? message.sql;
                        exportRows = (await queryRunner.fetchForExport(statement, tracker)).rows;
                    } else {
                        // Fallback: fetch all from table
                        tracker.report({ phase: 'fetching', done: 0, total: null });
                        const totalCount = await queryRunner.getRowCount(schema, table);
                        exportRows = await queryRunner.fetchRows(schema, table, 0, totalCount);
                        tracker.throwIfCancelled();
                    }
                    await this.exportService.exportData(exportRows, message.columns, { ...opts, filePath: uri.fsPath }, tracker);
                    return exportRows.length;
                }
            );
            this.post(session, {
                command: 'exportSuccess',
                filePath: uri.fsPath
            });
            vscode.window.showInformationMessage(`Exported ${exported} rows to ${fileName}`);
        } catch (exportErr: unknown) {
            if (exportErr instanceof ExportCancelledError) {
                vscode.window.showInformationMessage(`Export to ${fileName} cancelled; no file was written.`);
            } else {
                vscode.window.showErrorMessage(`Export failed: ${getErrorMessage(exportErr)}`);
            }
        } finally {
            session.runningExport = undefined;
            this.post(session, { command: 'exportFinished' });
        }
    }

    /** Cancel button of the export progress bar in the toolbar. */
    private handleCancelExport(ctx: MessageContext): void {
        ctx.session.runningExport?.cancel();
    }

    /** Ask the server to cancel the statement a backend process is running. */
    private async cancelBackend(pid: number): Promise<void> {
        try {
            await this.connectionManager.query('SELECT pg_cancel_backend($1)', [pid]);
        } catch (err) {
            Logger.error('TableWebViewManager.cancelBackend', err);
        }
    }

    private getWebviewContent(webview: vscode.Webview): string {
        const htmlPath = path.join(this.context.extensionPath, 'src', 'webview', 'tableView.html');
        const cssPath = path.join(this.context.extensionPath, 'src', 'webview', 'tableView.css');
        const jsPath = path.join(this.context.extensionPath, 'src', 'webview', 'tableView.js');
        const editorJsPath = path.join(this.context.extensionPath, 'src', 'webview', 'queryEditor.js');

        let html = fs.readFileSync(htmlPath, 'utf8');
        const css = fs.readFileSync(cssPath, 'utf8');
        const js = fs.readFileSync(jsPath, 'utf8');
        const editorJs = fs.readFileSync(editorJsPath, 'utf8');
        const assets = queryEditorAssets(
            this.context.extensionPath,
            typeof webview.asWebviewUri === 'function' ? (file) => webview.asWebviewUri(vscode.Uri.file(file)).toString() : undefined
        );
        // The SQL editor module comes first: tableView.js attaches it to the query box.
        const script = `window.QUERY_EDITOR_ASSETS = ${JSON.stringify(assets)};\n${editorJs}\n${js}`;
        // The Query Builder tab's component, in a script block of its own.
        const joinBuilder = getJoinBuilderAssets();

        // The policy and nonce go in before the placeholders are filled, so a
        // "<script>" inside the injected code can never pick up the nonce.
        html = applyDataViewerCsp(html, webview.cspSource || '', getNonce());
        // Marked before the scripts go in, so no "<body>" inside them is matched.
        html = html.replace('<body>', () => `<body${connectionColorAttribute(this.connectionManager.getActiveConnectionConfig())}>`);

        // Inject CSS and JS inline for simplicity. The replacement must be a
        // function: with a string replacement, `$'`/`$&` inside the script (e.g.
        // a comparison against a '$' character) would expand to parts of the
        // HTML and corrupt the injected code.
        html = html.replace('/* SHARED_CSS_PLACEHOLDER */', () => getSharedStyles());
        html = html.replace('<!-- ICON_SPRITE_PLACEHOLDER -->', () => getIconSprite());
        html = html.replace('/* CSS_PLACEHOLDER */', () => css);
        html = html.replace('/* JOIN_BUILDER_CSS_PLACEHOLDER */', () => joinBuilder.css);
        html = html.replace('/* JOIN_BUILDER_JS_PLACEHOLDER */', () => joinBuilder.script);
        html = html.replace('/* JS_PLACEHOLDER */', () => script);

        return html;
    }

    private getConnectionName(): string {
        const cfg = this.connectionManager.getActiveConnectionConfig();
        if (!cfg) return '';
        return cfg.name || `${cfg.host}:${cfg.port}/${cfg.database}`;
    }

    private getQueryHistory(historyKey: string): { sql: string; lastUsed: number }[] {
        const key = `queryHistory:${historyKey}`;
        const history = this.context.globalState.get<{ sql: string; lastUsed: number }[]>(key, []);
        return history.sort((a, b) => b.lastUsed - a.lastUsed);
    }

    private saveQueryToHistory(historyKey: string, sql: string): void {
        const key = `queryHistory:${historyKey}`;
        let history = this.context.globalState.get<{ sql: string; lastUsed: number }[]>(key, []);
        // Remove existing entry for same SQL
        history = history.filter(h => h.sql !== sql);
        // Add at front with current timestamp
        history.unshift({ sql, lastUsed: Date.now() });
        // Keep max 50 entries
        if (history.length > 50) {
            history = history.slice(0, 50);
        }
        this.context.globalState.update(key, history);
    }

    async openTableViewWithFilter(schema: string, table: string, column: string, value: any, conditions: any[] = [], sessionRef?: DbSessionRef): Promise<void> {
        const id = `table:${schema}.${table}`;
        const existing = this.sessions.get(id);

        if (existing) {
            // Panel already exists and has data loaded — send filter directly
            existing.panel.reveal();
            this.post(existing, {
                command: 'applyFilter',
                column: column,
                value: String(value),
                conditions: conditions || []
            });
        } else {
            // Panel will be created — store filter to send after the first load
            this.pendingFilters.set(id, { column, value: String(value), conditions: conditions || [] });
            await this.openTableView(schema, table, sessionRef);
        }
    }
}
