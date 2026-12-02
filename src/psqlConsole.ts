import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { ConnectionConfig, ConnectionManager, connectionSqlOf, connectionThemeColor, customApplicationName, effectiveSslMode } from './connectionManager';
import { Logger, getErrorMessage } from './logger';
import { escapeSqlLiteral } from './sqlUtils';

/**
 * Shown to the server as `application_name` when the connection has no name of
 * its own, so the session is recognisable in `pg_stat_activity`.
 */
export const PSQL_APPLICATION_NAME = 'PostgreSQL Query Booster console';

/**
 * Escape a value for `PGOPTIONS`, which libpq splits at unescaped whitespace;
 * a backslash escapes the next character.
 */
export function escapePgOption(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/\s/g, m => `\\${m}`);
}

/**
 * The libpq environment that connects `psql` to the given connection. The
 * password travels as `PGPASSWORD`, so it never appears on the command line or
 * in the terminal; a `search_path` override of the active connection is applied
 * through `PGOPTIONS` so the console resolves names like the rest of the
 * extension does. The connection's SSL mode is passed on as `PGSSLMODE`, so
 * psql never sends the password over a connection the extension would refuse.
 * An application name entered for the connection is used by psql as well.
 * `psqlrc` points psql at the generated startup file that applies the
 * connection SQL (see {@link buildPsqlrc}).
 */
export function buildPsqlEnvironment(
    config: ConnectionConfig,
    password: string | undefined,
    searchPath?: string | null,
    psqlrc?: string
): Record<string, string> {
    const env: Record<string, string> = {
        PGHOST: config.host,
        PGPORT: String(config.port),
        PGDATABASE: config.database,
        PGUSER: config.user,
        PGAPPNAME: customApplicationName(config) ?? PSQL_APPLICATION_NAME
    };
    if (password) {
        env.PGPASSWORD = password;
    }
    if (psqlrc) {
        env.PSQLRC = psqlrc;
    }
    if (searchPath && searchPath.trim() !== '') {
        env.PGOPTIONS = `-c search_path=${escapePgOption(searchPath.trim())}`;
    }
    // Without an sslMode the connection keeps the old behaviour, which is
    // libpq's own default (`prefer`), so nothing is set then.
    if (config.sslMode !== undefined) {
        const sslMode = effectiveSslMode(config);
        env.PGSSLMODE = sslMode;
        if (sslMode === 'verify-full') {
            // `system` (libpq 16+) means the operating system's trusted CAs, as
            // the extension uses; an older psql cannot read it and refuses to
            // connect rather than skipping the check.
            env.PGSSLROOTCERT = config.caFile && config.caFile.trim() !== '' ? config.caFile.trim() : 'system';
        }
    }
    return env;
}

/** The title of the terminal tab, naming the connection it talks to. */
export function psqlTerminalName(config: ConnectionConfig): string {
    return `psql: ${config.name}`;
}

/**
 * Quote a value as one argument of a psql meta-command: inside single quotes a
 * backslash escapes the next character and `''` stands for a quote.
 */
export function psqlMetaArgument(value: string): string {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** The file next to the generated psqlrc that holds the connection SQL. */
export const PSQL_CONNECTION_SQL_FILE = 'connection.sql';

/**
 * The connection SQL as psql runs it. The marker at the end is only reached
 * when psql read the whole file as intended: an unterminated quote or comment
 * swallows it, which the psqlrc treats as a failure.
 */
export function buildPsqlConnectionSqlFile(connectionSql: string): string {
    return `${connectionSql}\n\\set pqb_connection_sql_done true\n`;
}

export interface PsqlrcOptions {
    platform: NodeJS.Platform;
    /** A search_path override, re-applied after the connection SQL like in the extension's own sessions. */
    searchPath?: string | null;
    /** The user's own psqlrc, loaded afterwards; relative paths are taken from the generated file's folder. */
    userRc?: string;
}

const PSQL_DISCONNECT = "\\connect 'pqb_connection_sql_failed=1'";

/**
 * The startup file psql runs instead of the user's psqlrc when the connection
 * has a connection SQL. psql cannot be told to quit from a startup file (`\q`
 * only ends the file), so a failure fails closed by disconnecting: a
 * `\connect` that cannot succeed drops the current connection when it runs
 * outside interactive input, psql stops reading the file, and every later
 * statement is refused with "You are currently not connected to a database".
 * Success is only assumed when psql reports no error (`LAST_ERROR_SQLSTATE`,
 * psql 11+), the marker at the end of the SQL file was reached and no
 * transaction was left open; only then the file ends early with `\q` before
 * the closing `\connect`. A psql older than 11 ignores or fails the checks and
 * is disconnected as well. Statement output of the connection SQL is
 * discarded, errors and notices still show.
 */
export function buildPsqlrc(options: PsqlrcOptions): string {
    const nullDevice = options.platform === 'win32' ? 'NUL' : '/dev/null';
    const searchPath = options.searchPath?.trim();
    const restore = ['\\set ON_ERROR_STOP :pqb_on_error_stop', '\\set AUTOCOMMIT :pqb_autocommit'];
    const unsetHelpers = ['on_error_stop', 'autocommit', 'encoding', 'failed', 'open_transaction', 'connection_sql_done']
        .map(name => `\\unset pqb_${name}`);
    const lines = [
        '-- Written by PostgreSQL Query Booster for one psql console: applies the connection SQL',
        '-- of the connection, then loads your own psqlrc. Deleted when the console closes.',
        '\\set pqb_on_error_stop :ON_ERROR_STOP',
        '\\set pqb_autocommit :AUTOCOMMIT',
        '\\set pqb_encoding :ENCODING',
        '\\set ON_ERROR_STOP off',
        '\\set AUTOCOMMIT on',
        '\\set pqb_failed true',
        '\\set pqb_open_transaction false',
        '\\unset pqb_connection_sql_done',
        '\\if :{?LAST_ERROR_SQLSTATE}',
        '\\set LAST_ERROR_SQLSTATE 00000',
        '\\encoding UTF8',
        `\\o ${nullDevice}`,
        `\\ir ${psqlMetaArgument(PSQL_CONNECTION_SQL_FILE)}`,
        "SELECT :'LAST_ERROR_SQLSTATE' <> '00000' OR NOT :{?pqb_connection_sql_done} AS pqb_failed, now() <> statement_timestamp() AS pqb_open_transaction \\gset",
        '\\o',
        '\\else',
        "\\echo 'psql 11 or newer is needed to apply the connection SQL, so this console was disconnected and runs no statements.'",
        PSQL_DISCONNECT,
        '\\endif',
        '\\if :pqb_failed',
        "\\echo 'The connection SQL could not be applied, so this console was disconnected and runs no statements.'",
        "\\echo 'Check the error above, fix the connection SQL in the connection settings and open the console again.'",
        '\\elif :pqb_open_transaction',
        "\\echo 'The connection SQL left a transaction open, so this console was disconnected and runs no statements.'",
        "\\echo 'End the connection SQL with COMMIT and open the console again.'",
        '\\else'
    ];
    if (searchPath) {
        lines.push(
            `SELECT set_config('search_path', ${escapeSqlLiteral(searchPath)}, false) AS pqb_search_path \\gset`,
            '\\unset pqb_search_path'
        );
    }
    lines.push('\\encoding :pqb_encoding', ...restore, ...unsetHelpers);
    if (options.userRc) {
        lines.push(`\\ir ${psqlMetaArgument(options.userRc)}`);
    }
    lines.push('\\q', '\\endif', ...restore, ...unsetHelpers, PSQL_DISCONNECT);
    return lines.join('\n') + '\n';
}

/**
 * The psqlrc psql would load by itself: `PSQLRC`, else
 * `%APPDATA%\postgresql\psqlrc.conf` on Windows and `~/.psqlrc` elsewhere.
 * Returns `undefined` when that file does not exist.
 */
export function userPsqlrcPath(host: PsqlHost): string | undefined {
    const win = host.platform === 'win32';
    const pathApi = win ? path.win32 : path.posix;
    let candidate: string | undefined;
    const fromEnv = host.env.PSQLRC;
    if (fromEnv && fromEnv.trim() !== '') {
        candidate = !win && (fromEnv === '~' || fromEnv.startsWith('~/'))
            ? pathApi.join(host.homeDir(), fromEnv.slice(1))
            : fromEnv;
    } else if (win) {
        candidate = host.env.APPDATA ? pathApi.join(host.env.APPDATA, 'postgresql', 'psqlrc.conf') : undefined;
    } else {
        candidate = pathApi.join(host.homeDir(), '.psqlrc');
    }
    return candidate && host.isFile(candidate) ? candidate : undefined;
}

/**
 * The characters a Windows program can use in a file name through the ANSI
 * API of the given code page. Only single-byte code pages are known; UTF-8
 * (65001) covers everything.
 */
function ansiCodePageCovers(text: string, codePage: number): boolean {
    if (codePage === 65001) return true;
    let chars: Set<string>;
    try {
        chars = new Set(new TextDecoder(`windows-${codePage}`).decode(Uint8Array.from({ length: 256 }, (_, i) => i)));
    } catch {
        return false;
    }
    return [...text].every(c => chars.has(c));
}

/**
 * Whether psql can open the file: on Windows it reads `PSQLRC` and file names
 * in the ANSI code page, so a folder name outside it would make psql skip the
 * startup file silently — and with it the connection SQL.
 */
export function psqlCanReadPath(filePath: string, platform: NodeJS.Platform, codePage: number | null): boolean {
    if (platform !== 'win32' || /^[\x20-\x7e]*$/.test(filePath)) return true;
    return codePage !== null && ansiCodePageCovers(filePath, codePage);
}

/** Operating-system access the console needs, injectable for tests. */
export interface PsqlHost {
    platform: NodeJS.Platform;
    env: Record<string, string | undefined>;
    isFile(p: string): boolean;
    listDirectory(p: string): string[];
    /** The Windows ANSI code page (e.g. 1252), or `null` when it cannot be determined. */
    ansiCodePage(): number | null;
    homeDir(): string;
    /** Create a new folder only the current user can read and return its path. */
    makePrivateTempDir(): string;
    writePrivateFile(p: string, content: string): void;
    removeDirectory(p: string): void;
}

/**
 * Read the ANSI code page from the output of
 * `reg query HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage /v ACP`.
 */
export function parseAnsiCodePage(regOutput: string): number | null {
    const m = /^\s*ACP\s+REG_SZ\s+(\d+)\s*$/im.exec(regOutput || '');
    if (!m) return null;
    const cp = Number(m[1]);
    return cp > 0 ? cp : null;
}

/** How the terminal starts psql: the executable and, if needed, its arguments. */
export interface PsqlLaunch {
    shellPath: string;
    shellArgs?: string;
}

/**
 * On Windows psql prints its messages in the ANSI code page (e.g. 1252), while a
 * new console starts with the OEM code page (e.g. 850), so umlauts and quotes
 * come out garbled and psql warns "Console code page differs from Windows code
 * page". As the PostgreSQL docs recommend, the console is switched to the ANSI
 * code page with `chcp` first; `cmd /s /c "…"` strips exactly the outer quotes,
 * so a psql path containing spaces stays quoted. The arguments are one string,
 * which VS Code passes to the command line verbatim on Windows. Elsewhere — or
 * when the code page is unknown — psql is started directly.
 */
export function buildPsqlLaunch(
    psqlPath: string,
    platform: NodeJS.Platform,
    codePage: number | null,
    comSpec: string | undefined
): PsqlLaunch {
    if (platform !== 'win32' || !codePage) {
        return { shellPath: psqlPath };
    }
    return {
        shellPath: comSpec || 'cmd.exe',
        shellArgs: `/d /s /c "chcp ${codePage}>nul & "${psqlPath}""`
    };
}

/** Sort PostgreSQL installation folders (`17`, `9.6`, `16beta1`) newest first. */
export function sortVersionsDescending(names: string[]): string[] {
    const key = (n: string) => n.split(/[^0-9]+/).filter(Boolean).map(Number);
    return [...names].sort((a, b) => {
        const ka = key(a), kb = key(b);
        for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
            const d = (kb[i] ?? -1) - (ka[i] ?? -1);
            if (d !== 0) return d;
        }
        return b.localeCompare(a);
    });
}

/**
 * Find the psql executable. A configured path wins (a folder is completed with
 * the executable name); otherwise every `PATH` entry is searched, and on Windows
 * the default installer locations `%ProgramFiles%\PostgreSQL\<version>\bin`,
 * newest version first. Returns `null` when psql cannot be found.
 */
export function locatePsql(configuredPath: string, host: PsqlHost): string | null {
    const win = host.platform === 'win32';
    const pathApi = win ? path.win32 : path.posix;
    const exe = win ? 'psql.exe' : 'psql';
    const configured = (configuredPath || '').trim().replace(/^"(.*)"$/, '$1');
    if (configured) {
        if (host.isFile(configured)) return configured;
        const inFolder = pathApi.join(configured, exe);
        return host.isFile(inFolder) ? inFolder : null;
    }
    const pathVar = host.env.PATH ?? host.env.Path ?? '';
    for (const dir of pathVar.split(win ? ';' : ':')) {
        const clean = dir.trim().replace(/^"(.*)"$/, '$1');
        if (!clean) continue;
        const candidate = pathApi.join(clean, exe);
        if (host.isFile(candidate)) return candidate;
    }
    if (win) {
        const roots = [host.env.ProgramFiles, host.env['ProgramFiles(x86)']].filter((r): r is string => !!r);
        for (const root of roots) {
            const base = pathApi.join(root, 'PostgreSQL');
            for (const version of sortVersionsDescending(host.listDirectory(base))) {
                const candidate = pathApi.join(base, version, 'bin', exe);
                if (host.isFile(candidate)) return candidate;
            }
        }
    }
    return null;
}

const nodeHost: PsqlHost = {
    platform: process.platform,
    env: process.env,
    isFile: (p) => {
        try { return fs.statSync(p).isFile(); } catch { return false; }
    },
    listDirectory: (p) => {
        try { return fs.readdirSync(p); } catch { return []; }
    },
    ansiCodePage: () => {
        if (process.platform !== 'win32') return null;
        try {
            const out = execFileSync(
                'reg',
                ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
                { encoding: 'utf8', timeout: 3000, windowsHide: true }
            );
            return parseAnsiCodePage(out);
        } catch (err: unknown) {
            Logger.error('PsqlConsole.ansiCodePage', err);
            return null;
        }
    },
    homeDir: () => os.homedir(),
    makePrivateTempDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'pqb-psql-')),
    writePrivateFile: (p, content) => fs.writeFileSync(p, content, { encoding: 'utf8', mode: 0o600 }),
    removeDirectory: (p) => fs.rmSync(p, { recursive: true, force: true })
};

/** Temporary psqlrc folders of open consoles, removed when VS Code shuts down. */
const pendingCleanups = new Set<() => void>();

/** Remove the startup files of every console still open; called on deactivation. */
export function removePsqlConsoleFiles(): void {
    for (const cleanup of [...pendingCleanups]) {
        cleanup();
    }
}

/** The startup files written for one console and how to remove them again. */
interface PsqlStartupFiles {
    psqlrc: string;
    cleanup(): void;
}

/** Opens `psql` for the active connection in a VS Code terminal. */
export class PsqlConsole {
    constructor(
        private readonly connectionManager: ConnectionManager,
        private readonly host: PsqlHost = nodeHost
    ) {}

    async open(): Promise<vscode.Terminal | undefined> {
        if (!(await this.connectionManager.ensureConnected())) return undefined;
        const config = this.connectionManager.getActiveConnectionConfig();
        if (!config) return undefined;

        const configured = vscode.workspace.getConfiguration('postgresQueryBuilder').get<string>('psqlPath', '');
        const psqlPath = locatePsql(configured, this.host);
        if (!psqlPath) {
            const message = configured
                ? `psql was not found at "${configured}". Check the setting postgresQueryBuilder.psqlPath.`
                : 'psql was not found on PATH or in the default PostgreSQL installation folders. Install the PostgreSQL client tools or set postgresQueryBuilder.psqlPath.';
            const choice = await vscode.window.showErrorMessage(message, 'Open Settings');
            if (choice === 'Open Settings') {
                await vscode.commands.executeCommand('workbench.action.openSettings', 'postgresQueryBuilder.psqlPath');
            }
            return undefined;
        }

        let password: string | undefined;
        try {
            password = await this.connectionManager.getStoredPassword(config);
        } catch (err: unknown) {
            Logger.error('PsqlConsole.open', err);
            vscode.window.showWarningMessage(`The stored password could not be read, psql will ask for it: ${getErrorMessage(err)}`);
        }

        const codePage = this.host.platform === 'win32' ? this.host.ansiCodePage() : null;
        const launch = buildPsqlLaunch(psqlPath, this.host.platform, codePage, this.host.env.ComSpec);
        const searchPath = this.connectionManager.getSearchPathOverride();
        const connectionSql = connectionSqlOf(config);
        let startup: PsqlStartupFiles | undefined;
        if (connectionSql) {
            startup = this.writeStartupFiles(connectionSql, searchPath, codePage);
            if (!startup) return undefined;
        }
        Logger.log('psqlConsole', `Opening ${psqlPath} for connection "${config.name}"`
            + (launch.shellArgs ? ` (console code page switched with: ${launch.shellArgs})` : '')
            + (startup ? ` with the connection SQL through ${startup.psqlrc}` : ''));
        const color = connectionThemeColor(config);
        let terminal: vscode.Terminal;
        try {
            terminal = vscode.window.createTerminal({
                name: psqlTerminalName(config),
                shellPath: launch.shellPath,
                shellArgs: launch.shellArgs,
                env: buildPsqlEnvironment(config, password, searchPath, startup?.psqlrc),
                iconPath: new vscode.ThemeIcon('terminal', color),
                color,
                // Never restore the session after a reload: its environment holds the password.
                isTransient: true
            });
        } catch (err: unknown) {
            startup?.cleanup();
            throw err;
        }
        if (startup) {
            const files = startup;
            const subscription = vscode.window.onDidCloseTerminal((closed) => {
                if (closed !== terminal) return;
                subscription.dispose();
                files.cleanup();
            });
        }
        terminal.show();
        return terminal;
    }

    /**
     * Write the psqlrc that applies the connection SQL, plus the SQL itself,
     * into a private temporary folder. Returns `undefined` after telling the
     * user when the console cannot be opened safely.
     */
    private writeStartupFiles(connectionSql: string, searchPath: string | null, codePage: number | null): PsqlStartupFiles | undefined {
        const platform = this.host.platform;
        const pathApi = platform === 'win32' ? path.win32 : path.posix;
        const refuse = (reason: string) => {
            vscode.window.showErrorMessage(`The psql console was not opened, because the connection SQL could not be prepared for it: ${reason}`);
            return undefined;
        };
        let dir: string;
        try {
            dir = this.host.makePrivateTempDir();
        } catch (err: unknown) {
            Logger.error('PsqlConsole.writeStartupFiles', err);
            return refuse(getErrorMessage(err));
        }
        const cleanup = () => {
            if (!pendingCleanups.delete(cleanup)) return;
            try {
                this.host.removeDirectory(dir);
            } catch (err: unknown) {
                Logger.error('PsqlConsole.cleanup', err);
            }
        };
        pendingCleanups.add(cleanup);
        const psqlrc = pathApi.join(dir, 'psqlrc');
        if (!psqlCanReadPath(psqlrc, platform, codePage)) {
            cleanup();
            return refuse(`psql cannot read the temporary file "${psqlrc}", because its path contains characters outside the Windows code page. Point the TEMP environment variable to a folder with a plain path.`);
        }
        // A path inside the UTF-8 psqlrc reaches the file system in the ANSI code
        // page on Windows, so a non-ASCII path is written relative to the psqlrc.
        const plain = (p: string) => platform !== 'win32' || codePage === 65001 || /^[\x20-\x7e]*$/.test(p);
        let userRc = userPsqlrcPath(this.host);
        if (userRc && !plain(userRc)) {
            const relative = pathApi.relative(dir, userRc);
            if (!pathApi.isAbsolute(relative) && plain(relative)) userRc = relative;
        }
        try {
            this.host.writePrivateFile(pathApi.join(dir, PSQL_CONNECTION_SQL_FILE), buildPsqlConnectionSqlFile(connectionSql));
            this.host.writePrivateFile(psqlrc, buildPsqlrc({ platform, searchPath, userRc }));
        } catch (err: unknown) {
            Logger.error('PsqlConsole.writeStartupFiles', err);
            cleanup();
            return refuse(getErrorMessage(err));
        }
        return { psqlrc, cleanup };
    }
}
