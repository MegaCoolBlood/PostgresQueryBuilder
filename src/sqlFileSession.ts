import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { FieldDef, QueryResult } from 'pg';
import type { ConnectionManager } from './connectionManager';
import { COMMIT_MODE_LABELS, refusedInTransaction, statementRefusedInTransaction } from './dbSession';
import type { CommitMode, DbSession, DbSessionManager, DbSessionRef, SessionClient, SessionNotice } from './dbSession';
import { ExportCancelledError, ExportTracker, fetchRowsInBatches } from './exportProgress';
import { isModifyingSql, type ModifyHistoryStore } from './modifyHistoryStore';
import { getErrorMessage, Logger } from './logger';
import { uniqueFieldNames } from './queryRunner';
import {
    MESSAGES_PANEL_NAME,
    elapsedText,
    exportMessage,
    formatSessionMessage,
    noticeMessage,
    statementStartedMessage,
    transactionMessage,
    type SessionMessage,
    type SessionMessageSink,
    type StatementResult
} from './sessionMessages';
import {
    EXPORT_FILE_EXTENSIONS,
    defaultExportFileName,
    exportChoiceProblem,
    exportPlaceholders,
    exportSettingsFor,
    exportTargetErrors,
    fileVariableNames,
    planExportInstructions,
    resolveExportTarget,
    type ExportFormat,
    type ExportInstruction,
    type ExportSettings,
    type InstructionError,
    type PlannedStatement,
    type QueryExporter
} from './exportInstructions';
import { cellFormatHeader, cellFormatHeaderStart, queryPlaceholderNames } from './selectStatementExtractor';
import { substituteTypedVariables, variableValueText, type VariableAnswers } from './sqlVariableValues';

/** How an open SQL file holds its session. */
const FILE_HOLDER = 'file';

/** The session of a SQL file, shared by the Data Viewers opened from it. */
export function fileSessionRef(uri: { toString(): string }, fileName: string): DbSessionRef {
    return { key: `file:${uri.toString()}`, label: path.basename(fileName) };
}

/**
 * The session whose messages to show when `document` becomes the active
 * editor: that of a SQL file on disk or not yet saved, or of any other file
 * that already has messages. Undefined for everything else — a diff, an
 * output, a settings file — so the panel keeps what it showed.
 */
export function messageLogRefFor(
    document: { uri: { scheme?: string; toString(): string }; fileName: string; languageId: string },
    sqlLanguages: ReadonlyArray<string>,
    hasLog: (key: string) => boolean
): DbSessionRef | undefined {
    const ref = fileSessionRef(document.uri, document.fileName);
    if (hasLog(ref.key)) return ref;
    const scheme = document.uri.scheme ?? 'file';
    return sqlLanguages.includes(document.languageId) && (scheme === 'file' || scheme === 'untitled') ? ref : undefined;
}

/** Bounds of the text in `[start, end)` without surrounding blanks, or null when it is blank. */
function trimmedRange(masked: string, start: number, end: number): { start: number; end: number } | null {
    while (start < end && /\s/.test(masked[start])) start++;
    while (end > start && /\s/.test(masked[end - 1])) end--;
    return start < end ? { start, end } : null;
}

/**
 * A copy of `text` in which comments are blanked and strings, quoted names and
 * dollar-quoted bodies are filled with `_`, so a semicolon is left only where
 * it ends a statement and a statement still ends at its closing quote.
 * Offsets and line breaks are kept.
 */
export function codeMask(text: string): string {
    const out = text.split('');
    const n = text.length;
    const fill = (from: number, to: number, ch: string): void => {
        for (let k = from; k < to && k < n; k++) {
            if (out[k] !== '\n' && out[k] !== '\r') out[k] = ch;
        }
    };
    let i = 0;
    while (i < n) {
        const c = text[i];
        const c2 = text[i + 1];
        if (c === '-' && c2 === '-') {
            let j = i + 2;
            while (j < n && text[j] !== '\n') j++;
            fill(i, j, ' ');
            i = j;
            continue;
        }
        // Block comments nest in PostgreSQL.
        if (c === '/' && c2 === '*') {
            let j = i + 2;
            let depth = 1;
            while (j < n && depth > 0) {
                if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; }
                else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; }
                else j++;
            }
            fill(i, j, ' ');
            i = j;
            continue;
        }
        if (c === "'" || c === '"') {
            // Only an E'…' string knows backslash escapes.
            const escapes = c === "'" && /[eE]/.test(text[i - 1] ?? '') && !/[A-Za-z0-9_]/.test(text[i - 2] ?? '');
            let j = i + 1;
            while (j < n) {
                if (escapes && text[j] === '\\') { j += 2; continue; }
                if (text[j] === c) {
                    if (text[j + 1] === c) { j += 2; continue; }
                    j++;
                    break;
                }
                j++;
            }
            fill(i, j, '_');
            i = j;
            continue;
        }
        // A `$` inside a name (`a$b$c`) or a positional parameter (`$1`) does
        // not start a dollar quote, and a tag never starts with a digit.
        if (c === '$' && !/[A-Za-z0-9_$\u0080-\uffff]/.test(text[i - 1] ?? '')) {
            const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(text.slice(i, i + 64));
            if (tag) {
                const close = text.indexOf(tag[0], i + tag[0].length);
                const j = close === -1 ? n : close + tag[0].length;
                fill(i, j, '_');
                i = j;
                continue;
            }
        }
        i++;
    }
    return out.join('');
}

/**
 * Positions of the semicolons that end a statement, followed by the end of the
 * text. The body of a `BEGIN ATOMIC … END` function or procedure separates its
 * statements with semicolons too; like psql, those do not end the statement.
 */
function statementEnds(masked: string): number[] {
    const ends: number[] = [];
    let depth = 0;
    let previous = '';
    for (const match of masked.matchAll(/[A-Za-z_][A-Za-z0-9_$]*|;/g)) {
        const token = match[0].toLowerCase();
        if (token === ';') {
            if (depth === 0) ends.push(match.index ?? 0);
        } else if (token === 'atomic' && previous === 'begin') {
            depth++;
        } else if (depth > 0 && token === 'case') {
            depth++;
        } else if (depth > 0 && token === 'end') {
            depth--;
        }
        previous = token;
    }
    ends.push(masked.length);
    return ends;
}

/**
 * The top-level statements of `text` as `[start, end)` ranges without their
 * semicolon and without leading or trailing comments (except a Data Viewer
 * formatting header on a query not being exported). A semicolon inside a
 * string, a quoted name, a comment, a dollar-quoted body (a `DO` block, a
 * function body) or a `BEGIN ATOMIC` body does not end a statement.
 */
export function statementRanges(text: string): Array<{ start: number; end: number } | null> {
    const masked = codeMask(text);
    let from = 0;
    return statementEnds(masked).map((end) => {
        const range = trimmedRange(masked, from, end);
        if (range && /^(?:select|with)\b/i.test(text.slice(range.start, range.start + 7))) {
            const prefix = text.slice(from, range.start);
            // Export planning reads its instructions in the gap before the range.
            if (!/^[ \t]*--[ \t]*@export\b/im.test(prefix)) {
                const header = cellFormatHeaderStart(prefix);
                if (header >= 0) range.start = from + header;
            }
        }
        from = end + 1;
        return range;
    });
}

/** The SQL to execute and where it starts in the document. */
export interface StatementTarget {
    sql: string;
    start: number;
}

/**
 * Exactly the selected text, or null when nothing (or only blanks and
 * comments) is selected. Nothing is guessed from the cursor position: what
 * runs is what the user marked.
 */
export function statementToExecute(text: string, selectionStart: number, selectionEnd: number): StatementTarget | null {
    if (selectionEnd <= selectionStart) {
        return null;
    }
    const sql = text.slice(selectionStart, selectionEnd);
    return codeMask(sql).trim() ? { sql, start: selectionStart } : null;
}

/** The statements of a script, split like {@link statementRanges}. */
export function splitStatements(sql: string): string[] {
    return statementRanges(sql)
        .filter((range): range is { start: number; end: number } => range !== null)
        .map((range) => sql.slice(range.start, range.end));
}

/**
 * Whether Execute Selection runs `statements` one after the other, like
 * Execute File, instead of as one query: always in Commit per statement, and
 * whenever one of them cannot run in a transaction block — sent as one query,
 * the statements form one.
 */
export function selectionRunsStepwise(mode: CommitMode, statements: ReadonlyArray<string>): boolean {
    return statements.length > 1 && (mode === 'statement' || statements.some(refusedInTransaction));
}

/** The start of `sql` on one line, to name a statement in a message. */
function statementHead(sql: string): string {
    const oneLine = sql.replace(/\s+/g, ' ').trim();
    return oneLine.length > 60 ? `${oneLine.slice(0, 60).trimEnd()}…` : oneLine;
}

/**
 * How a run goes after the check of {@link SqlFileSessions.checkTransactionBlocks}:
 * the commit mode it runs in, when not the session's own, and how the
 * transaction left open before it is ended first.
 */
interface RunSetup {
    mode?: CommitMode;
    end?: 'commit' | 'rollback';
}

/** Whether the `$1` of `sql` are its own parameters — of a PREPARE or CREATE FUNCTION / PROCEDURE — and no placeholders to ask for. */
function ownsPositionalParameters(sql: string): boolean {
    return /^\s*(?:prepare|create\s+(?:or\s+replace\s+)?(?:function|procedure))\b/i.test(codeMask(sql));
}

/** A `:name` placeholder as `{:name}` of `file=` names it, in lower case: `:'bis'` and `:"bis"` are `:bis`. */
function fileVariableKey(name: string): string {
    return `:${name.slice(1).replace(/^(['"])(.*)\1$/, '$2')}`.toLowerCase();
}

/**
 * The placeholders a run of `statements` asks values for, each once, in the
 * order they first appear: the `:name`, `:'name'`, `:"name"` and `$1` of the
 * statements — not the `$1` of a PREPARE or CREATE FUNCTION, its own
 * parameters — and then each `{:name}` of a `file=` that no statement holds.
 */
export function runPlaceholderNames(statements: ReadonlyArray<{ sql: string; instruction?: ExportInstruction }>): string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const { sql } of statements) {
        const ownParameters = ownsPositionalParameters(sql);
        for (const name of queryPlaceholderNames(sql)) {
            if ((ownParameters && name.startsWith('$')) || seen.has(name.toLowerCase())) continue;
            seen.add(name.toLowerCase());
            names.push(name);
        }
    }
    const inFileNames = new Set(names.filter((name) => name.startsWith(':')).map(fileVariableKey));
    for (const { instruction } of statements) {
        for (const name of fileVariableNames(instruction?.file ?? '')) {
            if (inFileNames.has(name.toLowerCase())) continue;
            inFileNames.add(name.toLowerCase());
            names.push(name);
        }
    }
    return names;
}

/** `sql` with the entered values in place of its placeholders; the `$1` of a PREPARE or CREATE FUNCTION stay. */
export function fillRunPlaceholders(sql: string, answers: VariableAnswers): string {
    const inputs = ownsPositionalParameters(sql)
        ? Object.fromEntries(Object.entries(answers.inputs).filter(([name]) => !name.startsWith('$')))
        : answers.inputs;
    return substituteTypedVariables(sql, inputs, { thousandSeparator: answers.thousandSeparator }).sql;
}

/** The values of the `{:name}` of `file=`, by `:name` in lower case; the first of `:bis` and `:'bis'` counts. */
export function fileNameVariables(answers: VariableAnswers): Record<string, string> {
    const values: Record<string, string> = {};
    for (const [name, input] of Object.entries(answers.inputs)) {
        if (!name.startsWith(':')) continue;
        const key = fileVariableKey(name);
        if (!(key in values)) values[key] = variableValueText(input, { thousandSeparator: answers.thousandSeparator });
    }
    return values;
}

/** The selection `target` with the statements whose placeholders were filled in replaced; undefined when none was. */
function filledTarget(target: StatementTarget, statements: ReadonlyArray<PlannedStatement>): string | undefined {
    let sql = target.sql;
    let changed = false;
    for (let i = statements.length - 1; i >= 0; i--) {
        const statement = statements[i];
        if (statement.sql === undefined) continue;
        changed = true;
        sql = sql.slice(0, statement.start - target.start) + statement.sql + sql.slice(statement.end - target.start);
    }
    return changed ? sql : undefined;
}

/** Asks the values of `names` for a run, with `sql` in the preview; undefined when the user cancels. */
export type RunVariablePrompt = (sql: string, names: readonly string[], actionLabel: string) => Promise<VariableAnswers | undefined>;

/**
 * True for a statement whose result is rows to look at — a `SELECT`, `VALUES`
 * or `TABLE`, or a `WITH` query ending in one — and that is better shown in
 * the Data Viewer than counted. Not a `WITH` that writes data, and not
 * `SELECT … INTO`, which creates a table.
 */
export function isResultQuery(statement: string): boolean {
    const code = codeMask(statement)
        .toLowerCase()
        .replace(/\bfor\s+(no\s+key\s+)?update\b/g, ' ')
        .trim();
    if (!/^(select|values|table|with)\b/.test(code)) {
        return false;
    }
    return !/\b(insert|update|delete|merge|into)\b/.test(code);
}

/** The tab title of a Data Viewer opened for `sql`, as "View Data" names it. */
export function queryViewTitle(sql: string): string {
    const body = sql.slice(cellFormatHeader(sql).length);
    const oneLine = body.replace(/\s+/g, ' ').trim();
    return 'View Data: ' + (oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine);
}

const ROW_COUNT_COMMANDS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'COPY', 'FETCH', 'MOVE']);

function rowsText(count: number): string {
    return `${count} ${count === 1 ? 'row' : 'rows'}`;
}

function durationText(ms: number): string {
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export { elapsedText };

/** Time for {@link ElapsedProgress}; tests pass a clock they move themselves. */
export interface ProgressClock {
    now(): number;
    every(ms: number, tick: () => void): { dispose(): void };
}

const systemClock: ProgressClock = {
    now: () => Date.now(),
    every: (ms, tick) => {
        const handle = setInterval(tick, ms);
        return { dispose: () => clearInterval(handle) };
    }
};

/**
 * The message of a run's notification, followed by how long the run has been
 * going — `statement 3 of 12 · 1 min 05 s elapsed` — and renewed every second,
 * so a statement that runs for minutes still shows that time passes.
 */
export class ElapsedProgress {
    private message = '';
    private readonly started: number;
    private readonly timer: { dispose(): void };

    constructor(
        private readonly progress: { report(value: { message?: string; increment?: number }): void },
        private readonly clock: ProgressClock = systemClock
    ) {
        this.started = clock.now();
        this.timer = clock.every(1000, () => this.show());
        this.show();
    }

    /** Show `message` in front of the elapsed time; `increment` moves the bar. */
    report(message: string, increment?: number): void {
        this.message = message;
        this.show(increment);
    }

    dispose(): void {
        this.timer.dispose();
    }

    private show(increment?: number): void {
        const elapsed = `${elapsedText(this.clock.now() - this.started)} elapsed`;
        this.progress.report({
            message: this.message ? `${this.message} · ${elapsed}` : elapsed,
            ...(increment !== undefined ? { increment } : {})
        });
    }
}

/** What `pg` reports for one statement. */
export interface ExecutionResult {
    command?: string | null;
    rowCount?: number | null;
}

/** One line telling what the executed statements did, e.g. `UPDATE affected 3 rows in 12 ms.` */
export function summarizeExecution(results: ReadonlyArray<ExecutionResult>, ms: number): string {
    const time = durationText(ms);
    const counted = (r: ExecutionResult): number | null => {
        const command = (r.command ?? '').toUpperCase();
        return ROW_COUNT_COMMANDS.has(command) && typeof r.rowCount === 'number' ? r.rowCount : null;
    };
    if (results.length === 1) {
        const command = (results[0].command ?? '').toUpperCase();
        const count = counted(results[0]);
        if (count !== null) {
            return command === 'SELECT'
                ? `SELECT returned ${rowsText(count)} in ${time}.`
                : `${command} affected ${rowsText(count)} in ${time}.`;
        }
        return `${command || 'The statement'} completed in ${time}.`;
    }
    const parts = results.map((r) => {
        const command = (r.command ?? '').toUpperCase() || 'empty statement';
        const count = counted(r);
        return count === null ? command : `${command} (${rowsText(count)})`;
    });
    return `${results.length} statements completed in ${time}: ${parts.join(', ')}.`;
}

/** Commands whose zero rows mean that nothing matched, which may well be a mistake. */
const MATCHING_COMMANDS = new Set(['UPDATE', 'DELETE', 'MERGE']);

/**
 * What one query did, from what `pg` reports, for its line in the log:
 * `UPDATE 42 rows`, `CREATE`, `DO, UPDATE 3 rows`. An UPDATE, DELETE or
 * MERGE that matched no row makes it a warning. Undefined when nothing was
 * reported.
 */
export function statementResult(results: ReadonlyArray<ExecutionResult>): StatementResult | undefined {
    const parts: string[] = [];
    let unmatched = 0;
    for (const result of results) {
        const command = (result.command ?? '').toUpperCase();
        if (!command) continue;
        const count = ROW_COUNT_COMMANDS.has(command) && typeof result.rowCount === 'number' ? result.rowCount : null;
        parts.push(count === null ? command : `${command} ${rowsText(count)}`);
        if (count === 0 && MATCHING_COMMANDS.has(command)) unmatched++;
    }
    if (parts.length === 0) return undefined;
    if (unmatched === 0) return { text: parts.join(', ') };
    const note = parts.length === 1 ? 'no row matched'
        : `${unmatched === 1 ? 'one statement' : `${unmatched} statements`} matched no row`;
    return { text: `${parts.join(', ')} — ${note}`, warning: true };
}

/** Commands whose rows a run adds up for its closing line in the log. */
const CHANGING_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'COPY']);

/** How a run of statements went, for {@link runSummaryText}. */
export interface RunOutcome {
    command: 'Execute File' | 'Execute Selection';
    total: number;
    ms: number;
    /** What every statement that ran reported. */
    results: ReadonlyArray<ExecutionResult>;
    stop?: { reason: 'failed'; index: number; line: number } | { reason: 'cancelled'; index: number };
    /** How the transaction of the run ended, if it had one: `committed`, `the transaction is left open`. */
    ending?: string;
}

/**
 * The closing line of a run in the log: `Execute File ran all 5 statements in
 * 1.2 s: INSERT 10 rows, UPDATE 42 rows, DELETE 0 rows; committed.`, or where
 * it stopped. The rows are added up per command that changes data.
 */
export function runSummaryText(run: RunOutcome): string {
    const time = durationText(run.ms);
    const { stop } = run;
    const head = !stop
        ? `${run.command} ran ${run.total === 1 ? 'the statement' : `all ${run.total} statements`} in ${time}`
        : stop.reason === 'failed'
            ? `${run.command} stopped at statement ${stop.index + 1} of ${run.total} (line ${stop.line}) after ${time}`
            : `${run.command} was cancelled after ${time}, with ${stop.index} of ${run.total} statements run`;
    const rows = new Map<string, number>();
    for (const result of run.results) {
        const command = (result.command ?? '').toUpperCase();
        if (CHANGING_COMMANDS.has(command) && typeof result.rowCount === 'number') {
            rows.set(command, (rows.get(command) ?? 0) + result.rowCount);
        }
    }
    const counts = [...rows].map(([command, count]) => `${command} ${rowsText(count)}`).join(', ');
    return `${head}${counts ? `: ${counts}` : ''}${run.ending ? `; ${run.ending}` : ''}.`;
}

/** What a run leaves behind when it did not end the transaction of its session itself. */
function openTransactionText(session: DbSession): string | undefined {
    const state = session.transactionState;
    if (state === 'open') return 'the transaction is left open';
    if (state === 'failed') return 'the failed transaction is left open';
    return undefined;
}

/** A query of a run that went to a file instead of the Data Viewer. */
export interface ExportedQuery {
    rows: number;
    path: string;
}

/**
 * One line telling what "Execute File" did, e.g. `Ran all 12 statements of
 * payroll.sql in 1.2 s; 2 queries opened in the Data Viewer.` A single export
 * names its file; several are listed in the messages output.
 */
export function summarizeFileRun(label: string, total: number, opened: number, ms: number, exported: ReadonlyArray<ExportedQuery> = []): string {
    const all = total === 1 ? 'the statement' : `all ${total} statements`;
    const viewers = opened === 0 ? '' : `; ${opened} ${opened === 1 ? 'query' : 'queries'} opened in the Data Viewer`;
    const files = exported.length === 0 ? ''
        : exported.length === 1 ? `; ${rowsText(exported[0].rows)} exported to ${exported[0].path}`
        : `; ${exported.length} queries exported, listed in the "${MESSAGES_PANEL_NAME}" panel`;
    return `Ran ${all} of ${label} in ${durationText(ms)}${viewers}${files}.`;
}

/**
 * The value a single statement returned when it is one row of one column —
 * such as the `true` of `SELECT pg_terminate_backend(…)` — or undefined.
 */
export function resultValueText(results: ReadonlyArray<{ rows?: unknown[]; fields?: ReadonlyArray<{ name: string }> }>): string | undefined {
    if (results.length !== 1) return undefined;
    const { rows, fields } = results[0];
    if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(fields) || fields.length !== 1) return undefined;
    const value = (rows[0] as Record<string, unknown> | null)?.[fields[0].name];
    if (value === null || value === undefined) return 'NULL';
    const text = value instanceof Date ? value.toISOString()
        : typeof value === 'object' ? JSON.stringify(value)
        : String(value);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** How a statement run for a Data Viewer ended; see {@link SqlFileSessions.executeOnSession}. */
export type StatementOutcome =
    | { status: 'executed'; message: string }
    | { status: 'cancelled' }
    | { status: 'failed'; message: string };

/** The error of a failed statement for a message, with the first line of its context. */
export function statementErrorText(err: unknown): string {
    const where = (err as { where?: unknown } | null)?.where;
    const context = typeof where === 'string' ? where.split('\n')[0] : '';
    return `${getErrorMessage(err)}${context ? ` (${context})` : ''}`;
}

/** A server message as a line (plus its detail lines), as it is copied from the messages panel. */
export function formatServerMessage(label: string, notice: SessionNotice, now: Date = new Date()): string {
    return formatSessionMessage(noticeMessage(label, notice, now));
}

/**
 * Where in the document a failed statement went wrong: PostgreSQL reports the
 * 1-based character position of a syntax error in the statement it got.
 */
export function errorOffset(err: unknown, start: number, length: number): number | null {
    const position = Number((err as { position?: unknown } | null)?.position);
    if (!Number.isInteger(position) || position < 1 || position > length + 1) {
        return null;
    }
    return start + position - 1;
}

/** True when an editor tab with this input shows the document `uri`. */
export function tabShowsUri(input: unknown, uri: string): boolean {
    if (!input || typeof input !== 'object') {
        return false;
    }
    const candidate = input as { uri?: unknown; modified?: unknown; original?: unknown };
    return [candidate.uri, candidate.modified, candidate.original]
        .some((value) => value !== undefined && value !== null && String(value) === uri);
}

/**
 * Ask before throwing a session's state away, then reset it. A session whose
 * connection is not open has nothing to lose, which the user is told instead.
 */
export async function resetSessionWithConfirmation(session: DbSession, sharedWith: number): Promise<boolean> {
    if (!session.isOpen) {
        vscode.window.showInformationMessage(
            `No database session is open for "${session.label}" yet; the next statement opens one.`
        );
        return false;
    }
    const resetLabel = 'Reset Session';
    const shared = sharedWith > 0
        ? ` ${sharedWith} other ${sharedWith === 1 ? 'tab uses' : 'tabs use'} this session as well.`
        : '';
    const answer = await vscode.window.showWarningMessage(
        `Reset the database session of "${session.label}"?`,
        {
            modal: true,
            detail: 'Settings made with SET or set_config, temporary tables and an open transaction are discarded, '
                + `and a running statement is cancelled. The next statement opens a new session.${shared}`
        },
        resetLabel
    );
    if (answer !== resetLabel) {
        return false;
    }
    session.reset();
    vscode.window.setStatusBarMessage(`The database session of "${session.label}" was reset.`, 5000);
    return true;
}

/** How the first query of a Data Viewer opened by a script ended. */
export type QueryViewLoad = { status: 'loaded' } | { status: 'failed'; error: string } | { status: 'closed' };

/** Where a Data Viewer opened by a script goes, and whether the editor keeps the focus. */
export interface ViewerPlacement {
    viewColumn?: vscode.ViewColumn;
    preserveFocus?: boolean;
}

/**
 * Opens a Data Viewer for `sql` on the session `ref`; `loaded` settles once its
 * first query has run, and `viewColumn()` names the editor group it is in.
 * Undefined when no connection could be made.
 */
export type OpenQueryView = (
    sql: string,
    title: string,
    ref: DbSessionRef,
    placement?: ViewerPlacement
) => Promise<{ loaded: Promise<QueryViewLoad>; viewColumn?: () => vscode.ViewColumn | undefined } | undefined>;

/** Thrown inside the session when Cancel was pressed before the statement got its turn. */
class CancelledBeforeStart extends Error {}

/**
 * How many messages the server sent during one command. Only the number is
 * kept: the messages themselves go to the log of the session, and a script
 * that raises a notice per row must not pile them up in memory as well.
 */
export interface NoticeCount {
    count: number;
}

/** Run `work` on `client`, counting what the server says meanwhile into `notices`. */
async function withNotices<T>(client: SessionClient, notices: NoticeCount, work: () => Promise<T>): Promise<T> {
    const count = (): void => { notices.count++; };
    client.on('notice', count);
    try {
        return await work();
    } finally {
        client.removeListener('notice', count);
    }
}

/**
 * Runs statements of one command on a session, so that Cancel only ever
 * reaches them: a statement that has not had its turn yet is skipped, the one
 * running has its server process asked to cancel, and the session does not go
 * on to the next statement before that request has been handled.
 */
class CancellableRun {
    cancelled = false;
    /** Settles when Cancel is pressed. */
    readonly whenCancelled: Promise<void>;
    private markCancelled: () => void = () => undefined;
    private runningPid: number | null = null;
    private cancelRequest: Promise<void> | null = null;

    constructor(private readonly cancelBackend: (pid: number) => Promise<void>) {
        this.whenCancelled = new Promise((resolve) => { this.markCancelled = resolve; });
    }

    cancel(): void {
        this.cancelled = true;
        this.markCancelled();
        if (this.runningPid !== null && !this.cancelRequest) {
            this.cancelRequest = this.cancelBackend(this.runningPid);
        }
    }

    run(session: DbSession, sql: string, notices: NoticeCount): Promise<QueryResult | QueryResult[]> {
        return session.run(async (client) => {
            if (this.cancelled) {
                throw new CancelledBeforeStart();
            }
            // Manual commit and commit per run: the statement runs in a transaction.
            await session.beginOn(client, sql);
            const count = (): void => { notices.count++; };
            client.on('notice', count);
            this.runningPid = client.processID ?? null;
            try {
                return await client.query(sql) as QueryResult | QueryResult[];
            } finally {
                this.runningPid = null;
                client.removeListener('notice', count);
                // The statement may end before a slow cancel request reaches
                // the server; the session's next statement must not start
                // until it has, or it gets cancelled instead.
                if (this.cancelRequest) {
                    await this.cancelRequest;
                    this.cancelRequest = null;
                }
            }
        });
    }
}

/**
 * The database sessions of SQL files. A file gets its session with the first
 * "Execute Selection", "Execute File" or "View Data", the Data Viewers opened
 * from it share that session, and it ends once the file and all those Data
 * Viewers are closed.
 */
export class SqlFileSessions implements vscode.Disposable {
    /** Sessions held by an open SQL file: session key → document URI. */
    private readonly held = new Map<string, string>();
    private readonly subscriptions: vscode.Disposable[] = [];
    /** Asks the values of the placeholders of a run; without it they reach the server as written. */
    private variablePrompt?: RunVariablePrompt;

    constructor(
        private readonly sessions: DbSessionManager,
        private readonly connectionManager: ConnectionManager,
        private readonly messages: SessionMessageSink,
        private readonly modifyHistoryStore?: ModifyHistoryStore,
        private readonly openQueryView?: OpenQueryView,
        private readonly exporter?: QueryExporter,
        /** The time the notifications of a run count; tests move it themselves. */
        private readonly clock?: ProgressClock
    ) {
        this.subscriptions.push(
            vscode.workspace.onDidCloseTextDocument(() => this.releaseClosedFiles()),
            vscode.window.tabGroups.onDidChangeTabs(() => this.releaseClosedFiles())
        );
    }

    /** The session of `document`, kept until the file's last tab is closed. */
    acquire(document: vscode.TextDocument): { ref: DbSessionRef; session: DbSession } {
        const ref = fileSessionRef(document.uri, document.fileName);
        const session = this.sessions.acquire(ref, FILE_HOLDER);
        this.held.set(ref.key, document.uri.toString());
        return { ref, session };
    }

    /** How Execute File and Execute Selection ask the values of `:name` and `$1`, once per run. */
    setVariablePrompt(prompt: RunVariablePrompt): void {
        this.variablePrompt = prompt;
    }

    /**
     * Ask once for the values of every placeholder of a run — the `:name` and
     * `$1` of its statements and the `{:name}` of the `file=` of its exports —
     * and fill them in: the statements as they run, with `sql` set on those
     * that took a value, and the values for the file names. Null when the
     * user cancels.
     */
    private async askRunPlaceholders(
        document: vscode.TextDocument,
        text: string,
        statements: ReadonlyArray<PlannedStatement>
    ): Promise<{ statements: PlannedStatement[]; fileVariables: Record<string, string> } | null> {
        const runs = statements.map((statement) => ({ sql: text.slice(statement.start, statement.end), instruction: statement.instruction }));
        const names = runPlaceholderNames(runs);
        if (names.length === 0 || !this.variablePrompt) {
            return { statements: [...statements], fileVariables: {} };
        }
        // The preview of the form shows the statements that take a value, under their instruction.
        const asking = new Set(names.map((name) => name.toLowerCase()));
        const lines = text.split(/\r?\n/);
        const preview = runs
            .filter((run) => runPlaceholderNames([run]).some((name) => asking.has(name.toLowerCase())))
            .map((run) => {
                const sql = /;\s*$/.test(run.sql) ? run.sql : `${run.sql};`;
                return run.instruction ? `${(lines[run.instruction.line] ?? '').trim()}\n${sql}` : sql;
            })
            .join('\n\n');
        const answers = await this.variablePrompt(preview, names, 'Execute');
        if (!answers) {
            return null;
        }
        return {
            statements: statements.map((statement, index) => {
                const sql = fillRunPlaceholders(runs[index].sql, answers);
                return sql === runs[index].sql ? statement : { ...statement, sql };
            }),
            fileVariables: fileNameVariables(answers)
        };
    }

    /**
     * Run exactly the selected text in the file's session. Meant for what has
     * no result to show — a `DO` block, a `CALL`, `SET`, `set_config(…)` —
     * before looking at data with "View Data". A selection that is a single
     * query returning rows is opened in the Data Viewer on the same session
     * instead of being counted.
     */
    async execute(editor: vscode.TextEditor | undefined): Promise<void> {
        if (!editor) {
            vscode.window.showWarningMessage('Open a SQL file and select the statements to execute.');
            return;
        }
        const document = editor.document;
        const text = document.getText();
        const target = statementToExecute(
            text,
            document.offsetAt(editor.selection.start),
            document.offsetAt(editor.selection.end)
        );
        if (!target) {
            vscode.window.showWarningMessage('Select the statements to execute: Execute Selection runs exactly the selected text.');
            return;
        }
        const plan = this.planSelection(document, text, target);
        if (plan.errors.length > 0) {
            this.reportInstructionErrors(editor, 'Execute Selection', plan.errors);
            return;
        }
        if (!await this.connectionManager.ensureConnected()) {
            return;
        }
        // A single query that opens as it is in the Data Viewer is asked for its placeholders there.
        const single = splitStatements(target.sql);
        const viewerAsks = !!this.openQueryView && single.length === 1 && isResultQuery(single[0])
            && !plan.statements.some((statement) => statement.instruction);
        const filled = viewerAsks
            ? { statements: plan.statements, fileVariables: {} }
            : await this.askRunPlaceholders(document, text, plan.statements);
        if (!filled) {
            return;
        }
        const { ref, session } = this.acquire(document);
        const sqls = filled.statements.map((statement) => statement.sql ?? text.slice(statement.start, statement.end));
        const setup = await this.checkTransactionBlocks(document, ref, session, filled.statements, sqls, 'Execute Selection');
        if (!setup) {
            return;
        }
        this.messages.runStarting(ref);
        if (setup.end && !await this.endTransaction(ref, session, setup.end, 'the open transaction before the run')) {
            return;
        }
        await session.withCommitMode(setup.mode, () =>
            // A selection holding an export instruction runs statement by
            // statement, like Execute File, so each query can go where it is told.
            filled.statements.some((statement) => statement.instruction) || selectionRunsStepwise(session.commitMode, sqls)
                ? this.runStepwise(editor, filled.statements, 'Execute Selection', filled.fileVariables)
                : this.executeWhole(editor, target, ref, session, filledTarget(target, filled.statements)));
    }

    /**
     * Execute Selection of `target` as one query, or in the Data Viewer when it
     * is a single query returning rows; `runSql` is what runs instead when
     * values went into its placeholders.
     */
    private async executeWhole(
        editor: vscode.TextEditor,
        target: StatementTarget,
        ref: DbSessionRef,
        session: DbSession,
        runSql?: string
    ): Promise<void> {
        const statements = splitStatements(target.sql);
        const opensViewer = !!this.openQueryView && statements.length === 1 && isResultQuery(statements[0]);
        // A query only shown in the Data Viewer changes nothing a run would have to commit.
        const ownsTransaction = !opensViewer && this.ownsRunTransaction(session);
        if (this.openQueryView && opensViewer) {
            try {
                if (session.commitMode === 'manual') await session.beginForStatement(target.sql);
            } catch (err: unknown) {
                this.reportFailure(editor, target, ref, err);
                return;
            }
            await this.openQueryView(statements[0], queryViewTitle(statements[0]), ref);
            return;
        }

        const notices: NoticeCount = { count: 0 };
        const started = Date.now();
        const clock = this.clock ?? systemClock;
        const statementStarted = clock.now();
        const entry = this.logStatementStart(ref, editor.document, { start: target.start, end: target.start + target.sql.length }, statementStarted);
        let outcome: QueryResult | QueryResult[];
        try {
            outcome = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Executing in the database session of "${ref.label}"`,
                    cancellable: true
                },
                (progress, token) => {
                    const runner = new CancellableRun((pid) => this.cancelBackend(pid));
                    token.onCancellationRequested(() => runner.cancel());
                    const elapsed = new ElapsedProgress(progress, this.clock);
                    return runner.run(session, runSql ?? target.sql, notices).finally(() => elapsed.dispose());
                }
            );
        } catch (err: unknown) {
            if (err instanceof CancelledBeforeStart) {
                this.messages.finish(ref, entry, 'cancelled', clock.now() - statementStarted);
                vscode.window.showInformationMessage('Execute Selection was cancelled before it started; nothing ran.');
            } else {
                this.messages.finish(ref, entry, 'failed', clock.now() - statementStarted);
                this.reportFailure(editor, target, ref, err, { filled: runSql !== undefined });
            }
            if (ownsTransaction) await this.endRunTransaction(ref, session, false);
            return;
        }
        const results = Array.isArray(outcome) ? outcome : [outcome];
        this.messages.finish(ref, entry, 'done', clock.now() - statementStarted, statementResult(results));
        if (ownsTransaction) await this.endRunTransaction(ref, session, true);

        this.recordModifyHistory(runSql ?? target.sql);
        let message = summarizeExecution(results, Date.now() - started);
        if (notices.count > 0) {
            message += this.noticesText(ref, notices.count);
        }
        vscode.window.showInformationMessage(message);
    }

    /**
     * Run the whole file from top to bottom, one statement after the other, in
     * the file's session. A query returning rows opens in the Data Viewer on
     * that session, and the run goes on only once its first page has loaded,
     * so it sees the data exactly as the statements above left it; a query
     * under an `-- @export` instruction is written to a file instead. Every
     * instruction is checked before the first statement runs, and the run
     * stops at the first statement that fails.
     */
    async executeFile(editor: vscode.TextEditor | undefined): Promise<void> {
        if (!editor) {
            vscode.window.showWarningMessage('Open the SQL file to execute.');
            return;
        }
        const document = editor.document;
        const text = document.getText();
        const ranges = statementRanges(text).filter((range): range is { start: number; end: number } => range !== null);
        if (ranges.length === 0) {
            vscode.window.showWarningMessage('The file holds no statement to execute.');
            return;
        }
        const plan = planExportInstructions(text, ranges, isResultQuery);
        const errors = [...plan.errors, ...this.targetErrors(document, plan.statements)];
        if (errors.length > 0) {
            this.reportInstructionErrors(editor, 'Execute File', errors);
            return;
        }
        if (!await this.connectionManager.ensureConnected()) {
            return;
        }
        const filled = await this.askRunPlaceholders(document, text, plan.statements);
        if (!filled) {
            return;
        }
        const { ref, session } = this.acquire(document);
        const sqls = filled.statements.map((statement) => statement.sql ?? text.slice(statement.start, statement.end));
        const setup = await this.checkTransactionBlocks(document, ref, session, filled.statements, sqls, 'Execute File');
        if (!setup) {
            return;
        }
        this.messages.runStarting(ref);
        if (setup.end && !await this.endTransaction(ref, session, setup.end, 'the open transaction before the run')) {
            return;
        }
        await session.withCommitMode(setup.mode, () => this.runStepwise(editor, filled.statements, 'Execute File', filled.fileVariables));
    }

    /**
     * Before anything runs: when a statement that cannot run in a transaction
     * block — `CREATE INDEX CONCURRENTLY` — would land in one, the transaction
     * the session has open or the one an earlier statement opens in Manual
     * commit or Commit per run, ask whether to run every statement on its own
     * instead. The session keeps its commit mode. Null when cancelled.
     */
    private async checkTransactionBlocks(
        document: vscode.TextDocument,
        ref: DbSessionRef,
        session: DbSession,
        statements: ReadonlyArray<PlannedStatement>,
        sqls: ReadonlyArray<string>,
        command: 'Execute File' | 'Execute Selection'
    ): Promise<RunSetup | null> {
        const state = session.transactionState;
        const mode = session.commitMode;
        const found = statementRefusedInTransaction(mode, sqls, state === 'open' || state === 'failed');
        if (!found) {
            return {};
        }
        const line = document.positionAt(statements[found.index].start).line + 1;
        const what = `Statement ${found.index + 1} (line ${line}), "${statementHead(sqls[found.index])}", cannot run inside a transaction block`;
        const perStatement = 'each statement is committed on its own, as in "Commit per statement"; the session stays in '
            + `"${COMMIT_MODE_LABELS[mode]}".`;
        const RUN = 'Run per Statement';
        const COMMIT = 'Commit and Run per Statement';
        const ROLLBACK = 'Roll Back and Run per Statement';
        if (found.transaction === 'opened') {
            const choice = await vscode.window.showWarningMessage(
                `${what}, but in "${COMMIT_MODE_LABELS[mode]}" an earlier statement opens one, so ${command} would stop there.`,
                { modal: true, detail: `With ${RUN}, ${perStatement}` },
                RUN
            );
            return choice === RUN ? { mode: 'statement' } : null;
        }
        const failed = state === 'failed';
        const choices = failed ? [ROLLBACK] : [COMMIT, ROLLBACK];
        const choice = await vscode.window.showWarningMessage(
            `${what}, but the database session of ${ref.label} has ${failed ? 'a failed' : 'an open'} transaction, so ${command} would stop there.`,
            {
                modal: true,
                detail: `${failed ? 'The failed transaction can only be rolled back' : 'The open transaction is committed or rolled back first'}; then ${perStatement}`
            },
            ...choices
        );
        if (choice === COMMIT) return { mode: 'statement', end: 'commit' };
        if (choice === ROLLBACK) return { mode: 'statement', end: 'rollback' };
        return null;
    }

    /**
     * The statements of a selection with their export instructions. The
     * instruction of the first one may stand above the selection, on the
     * comment lines between it and the statement before it in the file.
     */
    private planSelection(
        document: vscode.TextDocument,
        text: string,
        target: StatementTarget
    ): { statements: PlannedStatement[]; errors: InstructionError[] } {
        const ranges = statementRanges(target.sql)
            .filter((range): range is { start: number; end: number } => range !== null)
            .map((range) => ({ start: range.start + target.start, end: range.end + target.start }));
        const firstStart = ranges.length > 0 ? ranges[0].start : target.start;
        const firstGapStart = statementRanges(text)
            .filter((range): range is { start: number; end: number } => range !== null && range.end <= firstStart)
            .reduce((last, range) => Math.max(last, range.end), 0);
        const plan = planExportInstructions(text, ranges, isResultQuery, {
            firstGapStart: Math.min(firstGapStart, target.start),
            trailingEnd: target.start + target.sql.length
        });
        return { statements: plan.statements, errors: [...plan.errors, ...this.targetErrors(document, plan.statements)] };
    }

    /** A `file=` that cannot name a file — a wrong placeholder, a relative path in an unsaved file — before anything runs. */
    private targetErrors(document: vscode.TextDocument, statements: ReadonlyArray<PlannedStatement>): InstructionError[] {
        return exportTargetErrors(statements, this.documentFolder(document), exportPlaceholders(new Date(), document.fileName));
    }

    /** Say why a run did not start and put the cursor on the first wrong instruction. */
    private reportInstructionErrors(editor: vscode.TextEditor, command: string, errors: ReadonlyArray<InstructionError>): void {
        const first = errors[0];
        const more = errors.length > 1 ? ` (${errors.length - 1} more ${errors.length === 2 ? 'instruction is' : 'instructions are'} wrong as well)` : '';
        const position = new vscode.Position(first.line, 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        vscode.window.showErrorMessage(`${command} did not start, nothing ran. The @export instruction on line ${first.line + 1}: ${first.message}${more}`);
    }

    /** The folder of a saved SQL file; undefined for one never saved. */
    private documentFolder(document: vscode.TextDocument): string | undefined {
        return document.isUntitled ? undefined : path.dirname(document.fileName);
    }

    /**
     * Run `statements` of the document from top to bottom, one after the
     * other, in the file's session. A query returning rows opens in the Data
     * Viewer on that session, and the run goes on only once its first page has
     * loaded; a query under an `-- @export` instruction is written to a file
     * instead. The run stops at the first statement that fails and at a Cancel
     * — in its notification or in a dialog of an export. A statement runs as
     * its `sql` when values went into its placeholders, and `fileVariables`
     * fill the `{:name}` of the files it exports to.
     */
    private async runStepwise(
        editor: vscode.TextEditor,
        statements: ReadonlyArray<PlannedStatement>,
        command: 'Execute File' | 'Execute Selection',
        fileVariables: Readonly<Record<string, string>> = {}
    ): Promise<void> {
        const document = editor.document;
        const text = document.getText();
        const { ref, session } = this.acquire(document);
        const label = command === 'Execute File' ? ref.label : `the selection in ${ref.label}`;
        const notices: NoticeCount = { count: 0 };
        const started = Date.now();
        const total = statements.length;
        type Stop = { reason: 'failed'; index: number; error: unknown; inViewer: boolean } | { reason: 'cancelled'; index: number };
        let opened = 0;
        const exported: ExportedQuery[] = [];
        /** What the statements that ran reported, for the closing line of the log. */
        const ran: ExecutionResult[] = [];
        const ownsTransaction = this.ownsRunTransaction(session);

        const stop = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: `Executing ${label}`,
                cancellable: true
            },
            async (progress, token): Promise<Stop | null> => {
                const runner = new CancellableRun((pid) => this.cancelBackend(pid));
                token.onCancellationRequested(() => runner.cancel());
                const elapsed = new ElapsedProgress(progress, this.clock);
                try {
                    // All Data Viewers of the run go into one group beside the
                    // file, as tabs: the file keeps the focus, so "beside" stays
                    // the same group, and once the first one is placed, the others
                    // follow it there even if the focus moved meanwhile.
                    let viewerColumn: vscode.ViewColumn | undefined;
                    const clock = this.clock ?? systemClock;
                    for (let index = 0; index < total; index++) {
                        if (runner.cancelled) {
                            return { reason: 'cancelled', index };
                        }
                        elapsed.report(`statement ${index + 1} of ${total}`, 100 / total);
                        const statement = statements[index];
                        const sql = statement.sql ?? text.slice(statement.start, statement.end);
                        const statementStarted = clock.now();
                        const entry = this.logStatementStart(ref, document, statement, statementStarted);
                        // The panel comes into view once per run, with the first statement, without
                        // taking the focus; closed during the run, it stays closed.
                        if (index === 0) {
                            this.messages.reveal(ref);
                        }
                        // Anything that escapes below counts as a failure of the statement.
                        let status: 'done' | 'failed' | 'cancelled' = 'failed';
                        let result: StatementResult | undefined;
                        try {
                            const statementStop = await (async (): Promise<Stop | null> => {
                                // Manual commit and commit per run: an export and a query of the
                                // Data Viewer run in the transaction as well; a plain statement
                                // opens it in its own turn (CancellableRun.run).
                                if (statement.instruction || (this.openQueryView && isResultQuery(sql))) {
                                    try {
                                        await session.beginForStatement(sql);
                                    } catch (err: unknown) {
                                        return { reason: 'failed', index, error: err, inViewer: false };
                                    }
                                }
                                if (statement.instruction) {
                                    const line = document.positionAt(statement.start).line;
                                    const outcome = await this.exportQuery(statement.instruction, sql, line, document, ref, session, runner, notices,
                                        (message) => elapsed.report(`statement ${index + 1} of ${total} · ${message}`), fileVariables);
                                    if (outcome.status === 'cancelled') {
                                        return { reason: 'cancelled', index };
                                    }
                                    if (outcome.status === 'failed') {
                                        return { reason: 'failed', index, error: outcome.error, inViewer: false };
                                    }
                                    exported.push(outcome.query);
                                    result = { text: `${rowsText(outcome.query.rows)} exported` };
                                    return null;
                                }

                                if (this.openQueryView && isResultQuery(sql)) {
                                    const view = await this.openQueryView(sql, queryViewTitle(sql), ref, {
                                        viewColumn: viewerColumn ?? vscode.ViewColumn.Beside,
                                        preserveFocus: true
                                    });
                                    if (!view) {
                                        return { reason: 'cancelled', index };
                                    }
                                    opened++;
                                    const load = await Promise.race([view.loaded, runner.whenCancelled.then(() => null)]);
                                    // Known for sure only once the panel has shown itself.
                                    const column = view.viewColumn?.();
                                    if (viewerColumn === undefined && column !== undefined && column > 0) {
                                        viewerColumn = column;
                                    }
                                    if (load === null) {
                                        return { reason: 'cancelled', index: index + 1 };
                                    }
                                    if (load.status === 'failed') {
                                        return { reason: 'failed', index, error: new Error(load.error), inViewer: true };
                                    }
                                    result = { text: 'shown in the Data Viewer' };
                                    return null;
                                }

                                try {
                                    const outcome = await runner.run(session, sql, notices);
                                    const results = Array.isArray(outcome) ? outcome : [outcome];
                                    ran.push(...results);
                                    result = statementResult(results);
                                } catch (err: unknown) {
                                    // A statement stopped by Cancel fails with "canceling
                                    // statement due to user request"; that is no error.
                                    if (err instanceof CancelledBeforeStart || runner.cancelled) {
                                        return { reason: 'cancelled', index };
                                    }
                                    return { reason: 'failed', index, error: err, inViewer: false };
                                }
                                this.recordModifyHistory(sql);
                                return null;
                            })();
                            status = statementStop ? statementStop.reason : 'done';
                            if (statementStop) {
                                return statementStop;
                            }
                        } finally {
                            this.messages.finish(ref, entry, status, clock.now() - statementStarted, status === 'done' ? result : undefined);
                        }
                    }
                    return null;
                } finally {
                    elapsed.dispose();
                }
            }
        );

        const ms = Date.now() - started;
        // The transaction of the run ends first, so the closing line of the log can say how.
        const close = async (outcome: RunOutcome['stop']): Promise<void> => {
            const ending = ownsTransaction ? await this.endRunTransaction(ref, session, !outcome) : undefined;
            const text = runSummaryText({ command, total, ms, results: ran, stop: outcome, ending: ending ?? openTransactionText(session) });
            this.messages.append(ref, { ...transactionMessage(ref.label, text), ...(outcome ? { tone: 'warning' as const } : {}) });
        };
        const noticeText = notices.count > 0 ? this.noticesText(ref, notices.count) : '';
        if (exported.length > 1) {
            this.messages.reveal(ref);
        }
        if (!stop) {
            await close(undefined);
            vscode.window.showInformationMessage(summarizeFileRun(label, total, opened, ms, exported) + noticeText);
            return;
        }
        const rolledBack = ownsTransaction ? ' Its transaction was rolled back, so none of them took effect.' : '';
        if (stop.reason === 'cancelled') {
            vscode.window.showInformationMessage(
                `${command} was cancelled after ${stop.index} of ${total} statements; the rest did not run.${rolledBack}${noticeText}`
            );
            await close(stop);
            return;
        }
        const failed = statements[stop.index];
        const line = document.positionAt(failed.start).line + 1;
        const before = stop.index === 0
            ? 'nothing before it ran'
            : stop.index === 1
                ? `the statement before it ${ownsTransaction ? 'was rolled back' : 'ran'}`
                : `the ${stop.index} statements before it ${ownsTransaction ? 'were rolled back' : 'ran'}`;
        const failedIn = stop.inViewer ? ', whose query failed in the Data Viewer' : '';
        this.reportFailure(
            editor,
            { sql: text.slice(failed.start, failed.end), start: failed.start },
            ref,
            stop.error,
            {
                prefix: `${command} stopped at statement ${stop.index + 1} of ${total} (line ${line})${failedIn}; ${before}`,
                revealStatement: true,
                filled: failed.sql !== undefined
            }
        );
        await close({ reason: 'failed', index: stop.index, line });
    }

    /**
     * Write the result of `sql` — the query starting on 0-based `line` — to
     * the file its instruction names, instead of showing it. With `dialog` the
     * export dialog of the Data Viewer chooses format, file and options first;
     * without `file=` a save dialog asks for the target, and an existing file
     * is only overwritten after asking. Every Cancel cancels the run. How far
     * the export has come is told to `report`, as one line of text;
     * `fileVariables` fill the `{:name}` of `file=`.
     */
    private async exportQuery(
        instruction: ExportInstruction,
        sql: string,
        line: number,
        document: vscode.TextDocument,
        ref: DbSessionRef,
        session: DbSession,
        runner: CancellableRun,
        notices: NoticeCount,
        report: (message: string) => void = () => undefined,
        fileVariables: Readonly<Record<string, string>> = {}
    ): Promise<{ status: 'exported'; query: ExportedQuery } | { status: 'cancelled' } | { status: 'failed'; error: unknown }> {
        const exporter = this.exporter;
        if (!exporter) {
            return { status: 'failed', error: new Error('Exporting is not available.') };
        }
        const values = { ...exportPlaceholders(new Date(), document.fileName), variables: fileVariables };
        const folder = this.documentFolder(document);
        const fallbackFolder = folder ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';

        let settings: ExportSettings;
        let target: string | undefined;
        if (instruction.dialog) {
            const format = instruction.format ?? 'csv';
            let fileName = defaultExportFileName(values, line, format);
            let dialogFolder = fallbackFolder;
            if (instruction.file) {
                const resolved = resolveExportTarget(instruction.file, format, folder, values);
                if ('error' in resolved) {
                    return { status: 'failed', error: new Error(resolved.error) };
                }
                fileName = path.basename(resolved.path);
                dialogFolder = path.dirname(resolved.path);
            }
            const choice = await exporter.chooseSettings({
                title: `Export: line ${line + 1} of ${ref.label}`,
                format,
                fileName,
                folder: dialogFolder,
                options: instruction.options,
                sql,
                sessionRef: ref,
                validate: exportChoiceProblem
            });
            if (!choice) {
                return { status: 'cancelled' };
            }
            settings = { ...choice.settings };
            if (settings.format === 'excel') {
                settings.excelSqlStatement = sql;
            }
            // As in the Data Viewer, the save dialog has the last word on the file.
            target = await this.askExportTarget(path.join(choice.folder || dialogFolder, choice.fileName), settings.format);
        } else {
            const format = instruction.format as ExportFormat;
            settings = exportSettingsFor(format, exporter.savedDefaults(format), instruction.options, sql);
            if (instruction.file) {
                const resolved = resolveExportTarget(instruction.file, format, folder, values);
                if ('error' in resolved) {
                    return { status: 'failed', error: new Error(resolved.error) };
                }
                target = fs.existsSync(resolved.path) && !await this.confirmOverwrite(resolved.path) ? undefined : resolved.path;
            } else {
                target = await this.askExportTarget(path.join(fallbackFolder, defaultExportFileName(values, line, format)), format);
            }
        }
        if (!target) {
            return { status: 'cancelled' };
        }

        const tracker = new ExportTracker({
            cancelBackend: (pid) => this.cancelBackend(pid),
            onChange: (state) => report(state.percent === null ? state.message : `${state.message} (${Math.floor(state.percent)}%)`)
        });
        void runner.whenCancelled.then(() => tracker.cancel());
        let result: { fields: FieldDef[]; rows: unknown[][] };
        try {
            if (runner.cancelled) {
                return { status: 'cancelled' };
            }
            // Only a query (isResultQuery) gets this far, so it can have a cursor:
            // counted and fetched in batches, so the progress can be shown.
            result = await session.run((client) => withNotices(client, notices, () => fetchRowsInBatches(client, sql, tracker)));
        } catch (err: unknown) {
            if (err instanceof ExportCancelledError || runner.cancelled) {
                return { status: 'cancelled' };
            }
            return { status: 'failed', error: err };
        }
        const fields = uniqueFieldNames(result.fields ?? [], sql);
        const types = await this.typeNames(fields.map((field) => field.dataTypeID));
        const columns = fields.map((field) => ({ name: field.name, dataType: types.get(field.dataTypeID) ?? '' }));
        const rows = ((result.rows ?? []) as unknown[][]).map((values) => {
            const row: Record<string, unknown> = {};
            fields.forEach((field, i) => { row[field.name] = values[i]; });
            return row;
        });
        try {
            await exporter.write(rows, columns, { ...settings, filePath: target }, tracker);
        } catch (err: unknown) {
            if (err instanceof ExportCancelledError) {
                return { status: 'cancelled' };
            }
            return { status: 'failed', error: new Error(`Writing ${target} failed: ${getErrorMessage(err)}`) };
        }
        this.messages.append(ref, exportMessage(ref.label, line, rows.length, target));
        return { status: 'exported', query: { rows: rows.length, path: target } };
    }

    /** Ask where an export goes, starting at `suggested`; undefined when cancelled. */
    private async askExportTarget(suggested: string, format: ExportFormat): Promise<string | undefined> {
        const extension = EXPORT_FILE_EXTENSIONS[format].slice(1);
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(suggested),
            filters: { [`${extension.toUpperCase()} Files`]: [extension] },
            title: 'Export Query Result'
        });
        return uri?.fsPath;
    }

    private async confirmOverwrite(filePath: string): Promise<boolean> {
        const overwrite = 'Overwrite';
        const answer = await vscode.window.showWarningMessage(
            `"${path.basename(filePath)}" already exists in ${path.dirname(filePath)}. Overwrite it?`,
            { modal: true },
            overwrite
        );
        return answer === overwrite;
    }

    /** The type names of the result columns, which decide how an export writes their values. */
    private async typeNames(oids: ReadonlyArray<number>): Promise<Map<number, string>> {
        const names = new Map<number, string>();
        const wanted = Array.from(new Set(oids.filter((oid) => oid > 0)));
        if (wanted.length === 0) {
            return names;
        }
        try {
            const result = await this.connectionManager.query('SELECT oid, typname FROM pg_catalog.pg_type WHERE oid = ANY($1::oid[])', [wanted]);
            for (const row of result.rows) {
                names.set(Number(row.oid), String(row.typname));
            }
        } catch (err: unknown) {
            // Without type names every value is written as text.
            Logger.error('SqlFileSessions.typeNames', err);
        }
        return names;
    }

    /**
     * Run `sql` in `session` — the session of a Data Viewer — the way Execute
     * Selection runs a selection: cancellable from its notification, the
     * messages of the server in the session's log of the "PostgreSQL Messages" panel, data changes
     * in the Modify History. It reports nothing itself; the outcome says how
     * the statement ended.
     */
    async executeOnSession(session: DbSession, label: string, sql: string): Promise<StatementOutcome> {
        const notices: NoticeCount = { count: 0 };
        const started = Date.now();
        let outcome: QueryResult | QueryResult[];
        try {
            outcome = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Running in the database session of "${label}"`,
                    cancellable: true
                },
                (progress, token) => {
                    const runner = new CancellableRun((pid) => this.cancelBackend(pid));
                    token.onCancellationRequested(() => runner.cancel());
                    const elapsed = new ElapsedProgress(progress, this.clock);
                    return runner.run(session, sql, notices).finally(() => elapsed.dispose());
                }
            );
        } catch (err: unknown) {
            if (err instanceof CancelledBeforeStart) {
                return { status: 'cancelled' };
            }
            this.logServerError(session, label, err);
            return { status: 'failed', message: statementErrorText(err) };
        }

        this.recordModifyHistory(sql);
        const results = Array.isArray(outcome) ? outcome : [outcome];
        let message = summarizeExecution(results, Date.now() - started);
        const value = resultValueText(results);
        if (value !== undefined) {
            message += ` Result: ${value}.`;
        }
        if (notices.count > 0) {
            message += this.noticesText(session, notices.count);
        }
        return { status: 'executed', message };
    }

    /** Throw away the session of the file in `editor`, after asking. */
    async reset(editor: vscode.TextEditor | undefined): Promise<void> {
        if (!editor) {
            vscode.window.showWarningMessage('Open the SQL file whose database session should be reset.');
            return;
        }
        const ref = fileSessionRef(editor.document.uri, editor.document.fileName);
        const session = this.sessions.get(ref.key);
        if (!session) {
            vscode.window.showInformationMessage(
                `No database session is open for "${ref.label}" yet; the next statement opens one.`
            );
            return;
        }
        await resetSessionWithConfirmation(session, Math.max(0, this.sessions.holderCount(ref.key) - 1));
    }

    dispose(): void {
        for (const subscription of this.subscriptions) {
            subscription.dispose();
        }
        for (const key of this.held.keys()) {
            this.sessions.release(key, FILE_HOLDER);
        }
        this.held.clear();
    }

    /** Ask the server, from another connection, to cancel what the process `pid` is running. */
    private async cancelBackend(pid: number): Promise<void> {
        try {
            await this.connectionManager.query('SELECT pg_cancel_backend($1)', [pid]);
        } catch (err: unknown) {
            Logger.error('SqlFileSessions.cancelBackend', err);
        }
    }

    /**
     * Add the entry `Started executing query at line 12` for `statement` to
     * the log of the run, leading to the whole statement; its timer runs until
     * the statement ends.
     */
    private logStatementStart(ref: DbSessionRef, document: vscode.TextDocument, statement: { start: number; end: number }, now: number): SessionMessage {
        const start = document.positionAt(statement.start);
        const end = document.positionAt(statement.end);
        const entry = statementStartedMessage(ref.label, {
            uri: document.uri.toString(),
            start: { line: start.line, character: start.character },
            end: { line: end.line, character: end.character }
        }, new Date(now));
        this.messages.append(ref, entry);
        return entry;
    }

    /** Text telling where the messages of the server are, which also shows them. */
    private noticesText(ref: DbSessionRef, count: number): string {
        this.messages.reveal(ref);
        return ` The server sent ${count} ${count === 1 ? 'message' : 'messages'}, shown in the "${MESSAGES_PANEL_NAME}" panel.`;
    }

    private reportFailure(
        editor: vscode.TextEditor,
        target: StatementTarget,
        ref: DbSessionRef,
        err: unknown,
        options: { prefix?: string; revealStatement?: boolean; filled?: boolean } = {}
    ): void {
        this.logServerError(ref, ref.label, err);
        // A syntax error points at its position: put the cursor there, or at
        // the start of the failed statement of a file. Once values went into
        // the placeholders, the position is one in the filled-in text, not in
        // the document, so the statement's start is shown instead.
        const position = options.filled ? null : errorOffset(err, target.start, target.sql.length);
        const offset = position ?? (options.revealStatement || options.filled ? target.start : null);
        if (offset !== null && !editor.document.isClosed) {
            const position = editor.document.positionAt(offset);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        vscode.window.showErrorMessage(`${options.prefix ?? 'Execute Selection failed'}: ${statementErrorText(err)}`);
    }

    /** Write a failed statement's error with its detail, hint and context to the log of its session. */
    private logServerError(ref: DbSessionRef, source: string, err: unknown): void {
        const details = (err ?? {}) as { detail?: string; hint?: string; where?: string };
        this.messages.append(ref, noticeMessage(source, {
            severity: 'ERROR',
            message: getErrorMessage(err),
            detail: details.detail,
            hint: details.hint,
            where: details.where
        }));
    }

    private recordModifyHistory(sql: string): void {
        if (!this.modifyHistoryStore) {
            return;
        }
        try {
            const entries = splitStatements(sql).filter(isModifyingSql).map((statement) => ({ sql: statement }));
            if (entries.length > 0) {
                this.modifyHistoryStore.addMany(entries);
            }
        } catch (err: unknown) {
            Logger.error('SqlFileSessions.recordModifyHistory', err);
        }
    }

    /**
     * Whether a run that starts now ends the transaction it works in: in
     * `run` mode, unless the session already has a transaction the user left
     * open — that one is joined and left to the user.
     */
    private ownsRunTransaction(session: DbSession): boolean {
        const state = session.transactionState;
        return session.commitMode === 'run' && state !== 'open' && state !== 'failed';
    }

    /**
     * End the transaction of a run in `run` mode: COMMIT when every statement
     * succeeded, ROLLBACK otherwise; the log of the session says which. What
     * happened, for the closing line of the run: `committed`, `rolled back`.
     */
    private async endRunTransaction(ref: DbSessionRef, session: DbSession, succeeded: boolean): Promise<string | undefined> {
        const state = session.transactionState;
        if (state !== 'open' && state !== 'failed') return undefined;
        const how = succeeded && state === 'open' ? 'commit' : 'rollback';
        if (await this.endTransaction(ref, session, how, 'the transaction of the run')) {
            return how === 'commit' ? 'committed' : 'rolled back';
        }
        return `${how === 'commit' ? 'committing' : 'rolling back'} the transaction failed`;
    }

    /**
     * End the open transaction of `session` — `what` it is, for the log — with
     * COMMIT or ROLLBACK. False, after saying why, when that failed.
     */
    private async endTransaction(ref: DbSessionRef, session: DbSession, how: 'commit' | 'rollback', what: string): Promise<boolean> {
        const commit = how === 'commit';
        try {
            if (commit) {
                await session.commit();
            } else {
                await session.rollback();
            }
            this.messages.append(ref, transactionMessage(ref.label, `${commit ? 'Committed' : 'Rolled back'} ${what}`));
            return true;
        } catch (err: unknown) {
            const text = `${commit ? 'Committing' : 'Rolling back'} ${what} failed: ${statementErrorText(err)}`;
            this.messages.append(ref, { ...transactionMessage(ref.label, text), severity: 'ERROR' });
            vscode.window.showErrorMessage(`${text} (database session of ${ref.label})`);
            return false;
        }
    }

    /** Release the session of every file no editor tab shows any more. */
    private releaseClosedFiles(): void {
        for (const [key, uri] of [...this.held]) {
            const shown = vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => tabShowsUri(tab.input, uri)));
            if (!shown) {
                this.held.delete(key);
                this.sessions.release(key, FILE_HOLDER);
            }
        }
    }
}
