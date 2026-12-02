import { stubWarningMessage, vscodeStub } from './helpers/vscodeMock';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PoolConfig } from 'pg';
import { Client, Pool } from 'pg';
import { EventEmitter } from 'events';
import { Logger } from '../logger';
import {
    ConnectionConfig,
    ConnectionManager,
    DEFAULT_APPLICATION_NAME,
    allowsPlainFallback,
    applicationNameOptions,
    buildSslOptions,
    connectionConfigFromForm,
    connectionFingerprint,
    connectionThemeColor,
    customApplicationName,
    decideStoredPassword,
    effectiveSslMode,
    findUserOnlySettings,
    runConnectionSql,
    sessionClientConfig,
    sslModeError
} from '../connectionManager';

const prod: ConnectionConfig = { name: 'prod', host: '127.0.0.1', port: 5432, database: 'app', user: 'alice' };

interface FakePool {
    config: PoolConfig;
    ended: boolean;
    listeners: Record<string, Array<(...args: any[]) => void>>;
    connect(): Promise<{ release(): void }>;
    end(): Promise<void>;
    on(event: string, listener: (...args: any[]) => void): void;
    query(): Promise<{ rows: Array<{ search_path: string }> }>;
}

/** A pool factory whose pools fail to connect with the next queued error, if any. */
function fakePoolFactory(failures: Array<Error | null> = []) {
    const pools: FakePool[] = [];
    const factory = (config: PoolConfig) => {
        const failure = failures.shift() ?? null;
        const pool: FakePool = {
            config,
            ended: false,
            listeners: {},
            async connect() {
                if (failure) throw failure;
                return { release() {} };
            },
            async end() { this.ended = true; },
            on(event, listener) { (this.listeners[event] ??= []).push(listener); },
            async query() { return { rows: [{ search_path: 'public' }] }; }
        };
        pools.push(pool);
        return pool as any;
    };
    return { factory, pools };
}

function createManager(factory: (config: PoolConfig) => any, secrets: Record<string, string> = {}, sessionFactory?: (config: any) => any): ConnectionManager {
    const context: any = {
        secrets: {
            get: async (key: string) => secrets[key],
            store: async (key: string, value: string) => { secrets[key] = value; },
            delete: async (key: string) => { delete secrets[key]; }
        },
        subscriptions: []
    };
    return new ConnectionManager(context, factory, sessionFactory);
}

function connect(cm: ConnectionManager, config: ConnectionConfig, password = 'pw'): Promise<void> {
    return (cm as any).connect(config, password);
}

// ===== connect: a failed attempt keeps the previous connection =====

test('a failed connect leaves the manager disconnected and ends the new pool', async () => {
    const { factory, pools } = fakePoolFactory([new Error('password authentication failed')]);
    const cm = createManager(factory);

    await assert.rejects(() => connect(cm, prod), /password authentication failed/);

    assert.equal(cm.isConnected(), false);
    assert.equal(cm.getActiveConnectionConfig(), null);
    assert.equal(pools[0].ended, true);
});

test('a failed connect keeps the previous connection intact', async () => {
    const { factory, pools } = fakePoolFactory([null, new Error('timeout expired')]);
    const cm = createManager(factory);
    await connect(cm, prod);
    const working = cm.getPool();

    await assert.rejects(() => connect(cm, { ...prod, name: 'other', host: '127.0.0.2' }), /timeout expired/);

    assert.equal(cm.isConnected(), true);
    assert.equal(cm.getPool(), working);
    assert.equal(cm.getActiveConnectionConfig()?.name, 'prod');
    assert.equal(pools[0].ended, false, 'the working pool must not be ended');
    assert.equal(pools[1].ended, true, 'the broken pool must be ended');
});

test('a successful connect replaces and ends the previous pool and announces the change', async () => {
    const { factory, pools } = fakePoolFactory();
    const cm = createManager(factory);
    let changes = 0;
    cm.onConnectionChanged(() => { changes++; });
    await connect(cm, prod);

    await connect(cm, { ...prod, name: 'other' });

    assert.equal(cm.getPool(), pools[1] as any);
    assert.equal(cm.getActiveConnectionConfig()?.name, 'other');
    assert.equal(pools[0].ended, true);
    assert.equal(changes, 2);
});

// ===== connect: a pooled connection that breaks while idle =====

/**
 * A real pg Pool whose clients are stand-ins: they connect at once, answer
 * every query (or fail those matching `failQuery`), and can be made to fail
 * like a connection the server dropped.
 */
function realPoolFactory(failQuery?: RegExp) {
    const clients: EventEmitter[] = [];
    const queries: string[] = [];
    class StandInClient extends EventEmitter {
        _queryable = true;
        _ending = false;
        connection = null;
        constructor() {
            super();
            clients.push(this);
        }
        connect(cb: (err: Error | null) => void) { process.nextTick(() => cb(null)); }
        query(text: string, values?: unknown, cb?: (err: Error | null, res: unknown) => void) {
            if (typeof values === 'function') cb = values as typeof cb;
            queries.push(text);
            const error = failQuery?.test(text) ? new Error('role "admin" does not exist') : null;
            const result = { rows: [{ search_path: 'public' }] };
            if (!cb) return error ? Promise.reject(error) : Promise.resolve(result);
            process.nextTick(() => error ? cb!(error, undefined) : cb!(null, result));
            return undefined;
        }
        end(cb?: () => void) {
            this._ending = true;
            this._queryable = false;
            if (cb) process.nextTick(cb);
            return Promise.resolve();
        }
        isConnected() { return !this._ending; }
    }
    const factory = (config: PoolConfig) => new Pool({ ...config, Client: StandInClient as any });
    return { factory, clients, queries };
}

test('a pooled connection that breaks while idle is discarded and logged instead of thrown', async () => {
    const { factory, clients } = realPoolFactory();
    const logged: string[] = [];
    Logger.init({ appendLine: (line: string) => logged.push(line) } as any);
    const cm = createManager(factory);
    try {
        await connect(cm, prod);
        const pool = cm.getPool()!;
        assert.equal(pool.idleCount, 1);

        assert.doesNotThrow(() => clients[0].emit('error', new Error('Connection terminated unexpectedly')));

        assert.equal(pool.totalCount, 0, 'the broken connection has left the pool');
        assert.equal(cm.getPool(), pool, 'the connection stays active');
        assert.match(
            logged.join('\n'),
            /An idle connection to the server failed and was discarded; the next query opens a new one\. Connection terminated unexpectedly/
        );
        const result = await cm.query('SHOW search_path');
        assert.equal(result.rows[0].search_path, 'public');
        assert.equal(clients.length, 2, 'the next query opens a new connection');
    } finally {
        (Logger as any).channel = undefined;
        await cm.disconnect();
    }
});

test('every pool the manager creates handles the errors of its idle connections', async () => {
    const { factory, pools } = fakePoolFactory([new Error('The server does not support SSL connections')]);
    const cm = createManager(factory);

    await connect(cm, prod);
    await cm.setSearchPath('payroll, public');

    assert.equal(pools.length, 3, 'the SSL attempt, the plain retry and the pool rebuilt for the search_path');
    for (const [i, pool] of pools.entries()) {
        assert.equal(pool.listeners.error?.length, 1, `pool ${i} has an error listener`);
    }
});

// ===== connect: SSL modes =====

test('a connection without sslMode keeps the old behaviour: unverified SSL, falling back to plain', async () => {
    const { factory, pools } = fakePoolFactory([new Error('The server does not support SSL connections')]);
    const cm = createManager(factory);

    await connect(cm, prod);

    assert.deepEqual(pools[0].config.ssl, { rejectUnauthorized: false });
    assert.equal(pools[0].ended, true);
    assert.equal(pools[1].config.ssl, undefined);
    assert.equal(cm.getPool(), pools[1] as any);
});

test('verify-full never falls back to an unencrypted connection', async () => {
    const { factory, pools } = fakePoolFactory([new Error('The server does not support SSL connections')]);
    const cm = createManager(factory);

    await assert.rejects(() => connect(cm, { ...prod, sslMode: 'verify-full' }), /does not support SSL/);

    assert.equal(pools.length, 1);
    assert.equal(cm.isConnected(), false);
});

test('verify-full verifies against the configured CA file', async () => {
    const dir = fs.mkdtempSync(path.join(__dirname, 'pgqb-ca-'));
    const caFile = path.join(dir, 'ca.pem');
    try {
        fs.writeFileSync(caFile, 'PEM DATA', 'utf8');
        const { factory, pools } = fakePoolFactory();
        const cm = createManager(factory);

        await connect(cm, { ...prod, host: 'db.example.com', sslMode: 'verify-full', caFile });

        assert.deepEqual(pools[0].config.ssl, { rejectUnauthorized: true, servername: 'db.example.com', ca: 'PEM DATA' });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('verify-full reports an unreadable CA file without connecting', async () => {
    const { factory, pools } = fakePoolFactory();
    const cm = createManager(factory);

    await assert.rejects(
        () => connect(cm, { ...prod, sslMode: 'verify-full', caFile: path.join(__dirname, 'pgqb-missing-ca.pem') }),
        /Could not read the CA certificate file/
    );
    assert.equal(pools.length, 0);
});

// ===== SSL option mapping =====

test('effectiveSslMode treats a missing sslMode as prefer and fails closed on an unknown one', () => {
    assert.equal(effectiveSslMode({}), 'prefer');
    assert.equal(effectiveSslMode({ sslMode: '' as any }), 'prefer');
    assert.equal(effectiveSslMode({ sslMode: 'verify-full' }), 'verify-full');
    assert.equal(effectiveSslMode({ sslMode: 'Verify-Full' as any }), 'verify-full');
    assert.equal(effectiveSslMode({ sslMode: 'bogus' as any }), 'verify-full');
    assert.equal(effectiveSslMode({ sslMode: 'verify-ca' as any }), 'verify-full');
});

test('sslModeError names an unknown sslMode and accepts the known ones', () => {
    assert.equal(sslModeError({ name: 'prod' }), null);
    assert.equal(sslModeError({ name: 'prod', sslMode: 'require' }), null);
    assert.equal(sslModeError({ name: 'prod', sslMode: 'DISABLE' as any }), null);
    assert.match(sslModeError({ name: 'prod', sslMode: 'verify-ca' as any }) || '', /Unknown SSL mode "verify-ca" in connection "prod"/);
});

test('a connection with an unknown sslMode is refused before any pool is created', async () => {
    const { factory, pools } = fakePoolFactory();
    const cm = createManager(factory);
    await assert.rejects(() => connect(cm, { ...prod, sslMode: 'verify-ca' as any }), /Unknown SSL mode/);
    assert.equal(pools.length, 0);
    assert.equal(cm.isConnected(), false);
});

test('buildSslOptions maps every SSL mode to the pg ssl option', () => {
    assert.equal(buildSslOptions('disable', 'db'), false);
    assert.deepEqual(buildSslOptions('prefer', 'db'), { rejectUnauthorized: false });
    assert.deepEqual(buildSslOptions('require', 'db'), { rejectUnauthorized: false });
    assert.deepEqual(buildSslOptions('verify-full', 'db.example.com'), { rejectUnauthorized: true, servername: 'db.example.com' });
    assert.deepEqual(buildSslOptions('verify-full', '10.0.0.5', 'CA'), { rejectUnauthorized: true, ca: 'CA' });
});

test('only prefer may fall back to an unencrypted connection', () => {
    assert.equal(allowsPlainFallback('prefer'), true);
    assert.equal(allowsPlainFallback('require'), false);
    assert.equal(allowsPlainFallback('verify-full'), false);
    assert.equal(allowsPlainFallback('disable'), false);
});

// ===== stored passwords are bound to host, port, database and user =====

test('decideStoredPassword returns the password for the target it was saved for', () => {
    const decision = decideStoredPassword('pw', connectionFingerprint(prod), prod);
    assert.deepEqual(decision, { password: 'pw', bindFingerprint: undefined });
});

test('decideStoredPassword withholds the password from a different host, port, database or user', () => {
    const saved = connectionFingerprint(prod);
    for (const target of [
        { ...prod, host: 'evil.example.com' },
        { ...prod, port: 6543 },
        { ...prod, database: 'other' },
        { ...prod, user: 'mallory' }
    ]) {
        assert.equal(decideStoredPassword('pw', saved, target).password, undefined, JSON.stringify(target));
    }
});

test('decideStoredPassword trusts a legacy secret for its own connection on first use and binds it', () => {
    const decision = decideStoredPassword('pw', undefined, prod);
    assert.deepEqual(decision, { password: 'pw', bindFingerprint: connectionFingerprint(prod) });
});

test('decideStoredPassword binds a legacy secret to its saved entry, not to an edited target', () => {
    const decision = decideStoredPassword('pw', undefined, { ...prod, host: 'evil.example.com' }, prod);
    assert.deepEqual(decision, { password: undefined, bindFingerprint: connectionFingerprint(prod) });
});

test('connectionFingerprint ignores the case of the host name only', () => {
    assert.equal(connectionFingerprint({ ...prod, host: 'DB.Example.com' }), connectionFingerprint({ ...prod, host: 'db.example.com' }));
    assert.notEqual(connectionFingerprint({ ...prod, user: 'Alice' }), connectionFingerprint(prod));
});

test('getStoredPassword migrates a legacy secret and then refuses it for another host', async () => {
    const secrets: Record<string, string> = { pgqb_password_prod: 'pw' };
    const cm = createManager(fakePoolFactory().factory, secrets);

    assert.equal(await cm.getStoredPassword(prod), 'pw');
    assert.equal(secrets.pgqb_target_prod, connectionFingerprint(prod));
    assert.equal(await cm.getStoredPassword({ ...prod, host: 'evil.example.com' }), undefined);
    assert.equal(await cm.getStoredPassword(prod), 'pw');
});

test('a saved password is stored together with its target', async () => {
    const secrets: Record<string, string> = {};
    const cm = createManager(fakePoolFactory().factory, secrets);

    await (cm as any).storePassword(prod, 'pw');

    assert.equal(secrets.pgqb_password_prod, 'pw');
    assert.equal(secrets.pgqb_target_prod, connectionFingerprint(prod));
    assert.equal(await cm.getStoredPassword({ ...prod, database: 'other' }), undefined);
});

// ===== settings a workspace can no longer set =====

test('findUserOnlySettings spots connections and a psql path in a workspace settings file', () => {
    const text = '{\n  // team settings\n  "postgresQueryBuilder.savedConnections": [],\n  "postgresQueryBuilder.psqlPath" : "C:/x/psql.exe",\n  "editor.tabSize": 4\n}';
    assert.deepEqual(findUserOnlySettings(text), ['postgresQueryBuilder.savedConnections', 'postgresQueryBuilder.psqlPath']);
    assert.deepEqual(findUserOnlySettings('{ "postgresQueryBuilder.thousandSeparator": "." }'), []);
});

test('warnAboutIgnoredWorkspaceSettings warns once per workspace', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pqb-ws-'));
    fs.mkdirSync(path.join(dir, '.vscode'));
    fs.writeFileSync(path.join(dir, '.vscode', 'settings.json'), '{ "postgresQueryBuilder.savedConnections": [{ "name": "prod" }] }');
    const originalFolders = vscodeStub.workspace.workspaceFolders;
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir } }] as any;
    t.after(() => {
        vscodeStub.workspace.workspaceFolders = originalFolders;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const calls = stubWarningMessage(t, () => undefined);
    const state: Record<string, unknown> = {};
    const context: any = {
        secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
        subscriptions: [],
        workspaceState: { get: (k: string) => state[k], update: async (k: string, v: unknown) => { state[k] = v; } }
    };
    const cm = new ConnectionManager(context, fakePoolFactory().factory);

    await cm.warnAboutIgnoredWorkspaceSettings();
    await cm.warnAboutIgnoredWorkspaceSettings();

    assert.equal(calls.length, 1, 'only one notice per workspace');
    assert.match(String(calls[0][0]), /postgresQueryBuilder\.savedConnections/);
});
// ===== 3.4.0: the dedicated client of a database session =====

/** A session client factory whose clients record what happens to them. */
function fakeSessionClients(failConnect?: Error) {
    const clients: any[] = [];
    const factory = (config: any) => {
        const client: any = {
            config,
            processID: 4242,
            connected: false,
            ended: false,
            queries: [] as Array<{ sql: string; params?: unknown[] }>,
            errorListeners: 0,
            async connect() { if (failConnect) throw failConnect; this.connected = true; },
            async query(sql: string, params?: unknown[]) { this.queries.push({ sql, params }); return { rows: [] }; },
            async end() { this.ended = true; },
            on(event: string) { if (event === 'error') this.errorListeners++; },
            removeListener(event: string) { if (event === 'error') this.errorListeners--; }
        };
        clients.push(client);
        return client;
    };
    return { factory, clients };
}

test('sessionClientConfig keeps the connection settings and drops the pool options', () => {
    const config = sessionClientConfig({
        host: 'db', port: 5432, database: 'app', user: 'alice', password: 'pw', ssl: false,
        max: 10, idleTimeoutMillis: 1000, connectionTimeoutMillis: 5000
    });
    assert.deepEqual(config, {
        host: 'db', port: 5432, database: 'app', user: 'alice', password: 'pw', ssl: false,
        connectionTimeoutMillis: 5000, keepAlive: true, keepAliveInitialDelayMillis: 30000
    });
});

test('a session client connects with the settings of the active connection', async () => {
    const { factory } = fakePoolFactory();
    const sessions = fakeSessionClients();
    const cm = createManager(factory, {}, sessions.factory);
    await connect(cm, prod);

    const client = await cm.openSessionClient();

    assert.equal(client, sessions.clients[0]);
    assert.equal(sessions.clients[0].connected, true);
    assert.equal(sessions.clients[0].config.database, 'app');
    assert.equal(sessions.clients[0].config.user, 'alice');
    assert.equal(sessions.clients[0].config.password, 'pw');
    assert.equal(sessions.clients[0].config.max, undefined);
    assert.deepEqual(sessions.clients[0].queries, []);
    assert.equal(sessions.clients[0].errorListeners, 0, 'the temporary error listener is removed again');
});

test('a session client gets the search_path chosen for the connection', async () => {
    const { factory } = fakePoolFactory();
    const sessions = fakeSessionClients();
    const cm = createManager(factory, {}, sessions.factory);
    await connect(cm, prod);
    await cm.setSearchPath('payroll, public');

    await cm.openSessionClient();

    assert.deepEqual(sessions.clients[0].queries, [
        { sql: "SELECT set_config('search_path', $1, false)", params: ['payroll, public'] }
    ]);
});

test('a session client that cannot connect is ended and the error passed on', async () => {
    const { factory } = fakePoolFactory();
    const sessions = fakeSessionClients(new Error('too many connections'));
    const cm = createManager(factory, {}, sessions.factory);
    await connect(cm, prod);

    await assert.rejects(() => cm.openSessionClient(), /too many connections/);
    assert.equal(sessions.clients[0].ended, true);
});

test('no session client is opened without a connection', async () => {
    const sessions = fakeSessionClients();
    const cm = createManager(fakePoolFactory().factory, {}, sessions.factory);

    await assert.rejects(() => cm.openSessionClient(), /Not connected/);
    assert.equal(sessions.clients.length, 0);
});

test('the connection generation moves on with every connect, search_path change and disconnect', async () => {
    const { factory } = fakePoolFactory([null, new Error('timeout expired')]);
    const cm = createManager(factory);
    const seen = [cm.getConnectionGeneration()];

    await connect(cm, prod);
    seen.push(cm.getConnectionGeneration());
    await assert.rejects(() => connect(cm, { ...prod, name: 'other' }), /timeout expired/);
    assert.equal(cm.getConnectionGeneration(), seen[1], 'a failed connect changes nothing');
    await cm.setSearchPath('public');
    seen.push(cm.getConnectionGeneration());
    await cm.disconnect();
    seen.push(cm.getConnectionGeneration());

    assert.deepEqual(seen, [0, 1, 2, 3]);
});

// ===== application_name =====

/** The `application_name` pg sends in the startup message for a client config. */
function startupApplicationName(config: PoolConfig): string | undefined {
    return (new Client(config) as any).getStartupConf().application_name;
}

test('customApplicationName trims the entered name and treats a blank one as none', () => {
    assert.equal(customApplicationName({}), undefined);
    assert.equal(customApplicationName({ applicationName: '' }), undefined);
    assert.equal(customApplicationName({ applicationName: '   ' }), undefined);
    assert.equal(customApplicationName({ applicationName: 42 as any }), undefined);
    assert.equal(customApplicationName({ applicationName: '  payroll import  ' }), 'payroll import');
});

test('applicationNameOptions sends the entered name and keeps the default as fallback', () => {
    assert.deepEqual(applicationNameOptions({}), { fallback_application_name: DEFAULT_APPLICATION_NAME });
    assert.deepEqual(applicationNameOptions({ applicationName: ' ' }), { fallback_application_name: DEFAULT_APPLICATION_NAME });
    assert.deepEqual(applicationNameOptions({ applicationName: ' reporting ' }), {
        application_name: 'reporting',
        fallback_application_name: DEFAULT_APPLICATION_NAME
    });
});

test('pg reports the default name, PGAPPNAME or the entered name in that order of precedence', () => {
    const saved = process.env.PGAPPNAME;
    try {
        delete process.env.PGAPPNAME;
        assert.equal(startupApplicationName(applicationNameOptions({})), 'PostgreSQL Query Booster');
        assert.equal(startupApplicationName(applicationNameOptions({ applicationName: 'reporting' })), 'reporting');
        process.env.PGAPPNAME = 'from environment';
        assert.equal(startupApplicationName(applicationNameOptions({})), 'from environment');
        assert.equal(startupApplicationName(applicationNameOptions({ applicationName: 'reporting' })), 'reporting');
    } finally {
        if (saved === undefined) delete process.env.PGAPPNAME;
        else process.env.PGAPPNAME = saved;
    }
});

test('a connection without an application name connects as PostgreSQL Query Booster', async () => {
    const { factory, pools } = fakePoolFactory();
    const cm = createManager(factory);

    await connect(cm, prod);

    assert.equal(pools[0].config.application_name, undefined);
    assert.equal(pools[0].config.fallback_application_name, 'PostgreSQL Query Booster');
});

test('a connection sends its application name, also after falling back to an unencrypted connection', async () => {
    const { factory, pools } = fakePoolFactory([new Error('The server does not support SSL connections')]);
    const cm = createManager(factory);

    await connect(cm, { ...prod, applicationName: ' nightly import ' });

    assert.equal(pools[0].config.application_name, 'nightly import');
    assert.equal(pools[1].config.application_name, 'nightly import');
    assert.equal(cm.getPool(), pools[1] as any);
});

test('a session client uses the application name of the connection', async () => {
    const { factory } = fakePoolFactory();
    const sessions = fakeSessionClients();
    const cm = createManager(factory, {}, sessions.factory);
    await connect(cm, { ...prod, applicationName: 'nightly import' });

    await cm.openSessionClient();

    assert.equal(sessions.clients[0].config.application_name, 'nightly import');
    assert.equal(sessions.clients[0].config.fallback_application_name, 'PostgreSQL Query Booster');
});

// ===== connection form =====

const formMessage = { name: 'prod', host: 'db', port: 5432, database: 'app', user: 'alice' };

test('connectionConfigFromForm stores the entered application name trimmed', () => {
    const config = connectionConfigFromForm({ ...formMessage, sslMode: 'require', applicationName: '  reporting ' });
    assert.equal(config.applicationName, 'reporting');
    assert.equal(config.sslMode, 'require');
});

test('connectionConfigFromForm stores no application name when the field is left empty', () => {
    assert.equal('applicationName' in connectionConfigFromForm({ ...formMessage, applicationName: '' }), false);
    assert.equal('applicationName' in connectionConfigFromForm({ ...formMessage, applicationName: '   ' }), false);
    assert.equal('applicationName' in connectionConfigFromForm(formMessage), false);
});

test('connectionConfigFromForm keeps reading schemas, SSL mode and CA file as before', () => {
    assert.deepEqual(
        connectionConfigFromForm({ ...formMessage, schemas: ' public, sales ,', sslMode: 'bogus', caFile: ' C:\\ca.pem ' }),
        { ...formMessage, schemas: ['public', 'sales'], sslMode: 'verify-full', caFile: 'C:\\ca.pem' }
    );
    assert.equal(connectionConfigFromForm({ ...formMessage, schemas: '' }).schemas, undefined);
    assert.equal('caFile' in connectionConfigFromForm({ ...formMessage, caFile: '  ' }), false);
});

test('the connection form has an application name field that is prefilled and posted', () => {
    const cm = createManager(fakePoolFactory().factory);
    const html: string = (cm as any).getConnectionFormHtml({ cspSource: 'vscode-webview:' });

    assert.match(html, /<label for="applicationName">Application name \(optional, shown in pg_stat_activity\)<\/label>/);
    assert.match(html, /<input type="text" id="applicationName" placeholder="PostgreSQL Query Booster" \/>/);
    assert.match(html, /if \(msg\.applicationName\) document\.getElementById\('applicationName'\)\.value = msg\.applicationName;/);
    assert.match(html, /sslMode, caFile, applicationName,\s*\n\s*commitMode, plpgsqlCheck\s*\n\s*\}\);/);
});

test('the connection form marks a connection for plpgsql_check with a checkbox, prefilled and posted', () => {
    const cm = createManager(fakePoolFactory().factory);
    const html: string = (cm as any).getConnectionFormHtml({ cspSource: 'vscode-webview:' });
    assert.match(html, /<input type="checkbox" id="plpgsqlCheck" \/> Check SQL files with plpgsql_check in this database/);
    assert.match(html, /document\.getElementById\('plpgsqlCheck'\)\.checked = msg\.plpgsqlCheck === true;/);
    assert.equal(connectionConfigFromForm({ ...formMessage, plpgsqlCheck: true }).plpgsqlCheck, true);
    assert.equal('plpgsqlCheck' in connectionConfigFromForm(formMessage), false, 'an unmarked connection stores nothing');
});

test('connectionConfigFromForm stores a commit mode other than auto-commit, and nothing for auto-commit', () => {
    assert.equal(connectionConfigFromForm({ ...formMessage, commitMode: 'statement' }).commitMode, 'statement');
    assert.equal(connectionConfigFromForm({ ...formMessage, commitMode: 'manual' }).commitMode, 'manual');
    assert.equal(connectionConfigFromForm({ ...formMessage, commitMode: 'run' }).commitMode, 'run');
    assert.equal('commitMode' in connectionConfigFromForm({ ...formMessage, commitMode: 'auto' }), false);
    assert.equal('commitMode' in connectionConfigFromForm({ ...formMessage, commitMode: 'bogus' }), false);
    assert.equal('commitMode' in connectionConfigFromForm(formMessage), false);
});

test('the connection form offers the commit behaviour of new sessions, prefilled and posted', () => {
    const cm = createManager(fakePoolFactory().factory);
    const html: string = (cm as any).getConnectionFormHtml({ cspSource: 'vscode-webview:' });

    assert.match(html, /<label for="commitMode">Commit behaviour of new sessions<\/label>\s*<select id="commitMode">\s*<option value="auto">Auto-commit<\/option>\s*<option value="statement">Commit per statement<\/option>\s*<option value="manual">Manual commit<\/option>\s*<option value="run">Commit per run<\/option>\s*<\/select>/);
    assert.match(html, /if \(msg\.commitMode\) document\.getElementById\('commitMode'\)\.value = msg\.commitMode;/);
    assert.match(html, /const commitMode = document\.getElementById\('commitMode'\)\.value;/);
});

test('connectionConfigFromForm stores only the AI access that differs from the defaults', () => {
    const none = { metadata: false, readData: false, writeData: false, ddl: false, confirmWrites: true };
    assert.equal('ai' in connectionConfigFromForm({ ...formMessage, ai: none }), false, 'nothing allowed and asking before writes is the default');
    assert.equal('ai' in connectionConfigFromForm(formMessage), false);
    assert.deepEqual(
        connectionConfigFromForm({ ...formMessage, ai: { ...none, metadata: true, readData: true, confirmWrites: false } }).ai,
        { metadata: true, readData: true, confirmWrites: false }
    );
    assert.deepEqual(connectionConfigFromForm({ ...formMessage, ai: { ddl: 'true', bogus: true } }).ai, undefined, 'only real checkbox values count');
});

test('the connection form has AI access checkboxes, none ticked but asking before writes, prefilled and posted', () => {
    const cm = createManager(fakePoolFactory().factory);
    const html: string = (cm as any).getConnectionFormHtml({ cspSource: 'vscode-webview:' });
    assert.match(html, /<h3>AI access \(Copilot \/ MCP\)<\/h3>/);
    assert.match(html, /Nothing is allowed until you tick it\./);
    for (const capability of ['metadata', 'readData', 'writeData', 'ddl']) {
        assert.match(html, new RegExp(`<input type="checkbox" id="ai_${capability}" data-ai="${capability}" />`), capability);
    }
    for (const shared of ['mappings', 'bookmarks']) {
        assert.ok(!html.includes(`id="ai_${shared}"`), `${shared} are shared by all connections and need no checkbox`);
    }
    assert.match(html, /<input type="checkbox" id="ai_confirmWrites" checked \/> Ask before AI writes/);
    assert.match(html, /box\.checked = ai\[box\.dataset\.ai\] === true;/);
    assert.match(html, /document\.getElementById\('ai_confirmWrites'\)\.checked = ai\.confirmWrites !== false;/);
    assert.match(html, /type: 'connect', ai,/);
});

// ===== a client for another connection =====

test('openClientFor connects to a saved connection that is not the active one, with its stored password', async () => {
    const sessions = fakeSessionClients();
    const secrets: Record<string, string> = {};
    const cm = createManager(fakePoolFactory().factory, secrets, sessions.factory);
    const check: ConnectionConfig = { name: 'check', host: '127.0.0.1', port: 5433, database: 'qa', user: 'bob', sslMode: 'disable', plpgsqlCheck: true };
    await (cm as any).storePassword(check, 'secret');
    const client = await cm.openClientFor(check);
    assert.equal(client, sessions.clients[0]);
    assert.deepEqual([sessions.clients[0].config.database, sessions.clients[0].config.port, sessions.clients[0].config.password], ['qa', 5433, 'secret']);
    assert.equal(cm.isConnected(), false, 'the active connection is not touched');
});

// ===== connection SQL =====

const withRole: ConnectionConfig = { ...prod, connectionSql: 'SET ROLE admin;\nSET statement_timeout = 0;' };

/** A client that records its queries and reports the given transaction status. */
function recordingClient(status = 'I', failure?: Error) {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    return {
        queries,
        async query(sql: string, params?: unknown[]) {
            queries.push(params === undefined ? { sql } : { sql, params });
            if (failure && sql !== 'ROLLBACK') throw failure;
            return { rows: [] };
        },
        getTransactionStatus: () => status
    };
}

test('runConnectionSql sends the connection SQL as one query and nothing when it is blank', async () => {
    const client = recordingClient();
    await runConnectionSql(client, withRole);
    await runConnectionSql(client, { ...prod, connectionSql: '  \n ' });
    await runConnectionSql(client, prod);
    assert.deepEqual(client.queries, [{ sql: 'SET ROLE admin;\nSET statement_timeout = 0;' }]);
});

test('runConnectionSql names the connection when its SQL fails', async () => {
    const client = recordingClient('I', new Error('role "admin" does not exist'));
    await assert.rejects(
        () => runConnectionSql(client, withRole),
        { message: 'The connection SQL of "prod" failed: role "admin" does not exist' }
    );
});

test('runConnectionSql rolls back a transaction the connection SQL left open and refuses the session', async () => {
    const client = recordingClient('T');
    await assert.rejects(
        () => runConnectionSql(client, { ...prod, connectionSql: 'BEGIN; SET LOCAL ROLE admin' }),
        /The connection SQL of "prod" left a transaction open; end it with COMMIT\./
    );
    assert.deepEqual(client.queries.map((q) => q.sql), ['BEGIN; SET LOCAL ROLE admin', 'ROLLBACK']);
});

test('a pool prepares every new connection with the connection SQL first, then the search_path override', async () => {
    const { factory, pools } = fakePoolFactory();
    const cm = createManager(factory);
    await connect(cm, withRole);
    await cm.setSearchPath('payroll, public');

    const client = recordingClient();
    await pools[0].config.onConnect!(client as any);
    await pools[1].config.onConnect!(client as any);

    assert.deepEqual(client.queries, [
        { sql: 'SET ROLE admin;\nSET statement_timeout = 0;' },
        { sql: 'SET ROLE admin;\nSET statement_timeout = 0;' },
        { sql: "SELECT set_config('search_path', $1, false)", params: ['payroll, public'] }
    ]);
});

test('a pool of a connection without connection SQL or search_path override prepares nothing', async () => {
    const { factory, pools } = fakePoolFactory();
    const cm = createManager(factory);
    await connect(cm, prod);
    assert.equal(pools[0].config.onConnect, undefined);
    assert.equal((cm as any).currentPoolConfig.onConnect, undefined, 'the hook is not kept in the stored pool settings');
});

test('a connection whose connection SQL fails is refused and never becomes active', async () => {
    const { factory, queries } = realPoolFactory(/^SET ROLE/);
    const cm = createManager(factory);

    await assert.rejects(() => connect(cm, withRole), /The connection SQL of "prod" failed: role "admin" does not exist/);
    assert.equal(cm.isConnected(), false);
    assert.deepEqual(queries, ['SET ROLE admin;\nSET statement_timeout = 0;']);
});

test('every pooled connection runs the connection SQL before the first query on it', async () => {
    const { factory, queries } = realPoolFactory();
    const cm = createManager(factory);
    try {
        await connect(cm, withRole);
        assert.deepEqual(queries.slice(0, 2), ['SET ROLE admin;\nSET statement_timeout = 0;', 'SHOW search_path']);
    } finally {
        await cm.disconnect();
    }
});

test('a session client runs the connection SQL before the search_path override', async () => {
    const { factory } = fakePoolFactory();
    const sessions = fakeSessionClients();
    const cm = createManager(factory, {}, sessions.factory);
    await connect(cm, withRole);
    await cm.setSearchPath('payroll, public');

    await cm.openSessionClient();

    assert.deepEqual(sessions.clients[0].queries, [
        { sql: 'SET ROLE admin;\nSET statement_timeout = 0;', params: undefined },
        { sql: "SELECT set_config('search_path', $1, false)", params: ['payroll, public'] }
    ]);
});

test('a session client whose connection SQL fails is ended and the error passed on', async () => {
    const { factory } = fakePoolFactory();
    const sessions = fakeSessionClients();
    const failing = (config: any) => {
        const client = sessions.factory(config);
        client.query = async () => { throw new Error('permission denied to set role "admin"'); };
        return client;
    };
    const cm = createManager(factory, {}, failing);
    await connect(cm, withRole);

    await assert.rejects(() => cm.openSessionClient(), /The connection SQL of "prod" failed: permission denied to set role "admin"/);
    assert.equal(sessions.clients[0].ended, true);
});

test('openClientFor runs the connection SQL of the connection it opens', async () => {
    const sessions = fakeSessionClients();
    const secrets: Record<string, string> = {};
    const cm = createManager(fakePoolFactory().factory, secrets, sessions.factory);
    const check: ConnectionConfig = { name: 'check', host: '127.0.0.1', port: 5433, database: 'qa', user: 'bob', sslMode: 'disable', connectionSql: 'SET ROLE checker' };
    await (cm as any).storePassword(check, 'secret');
    await cm.openClientFor(check);
    assert.deepEqual(sessions.clients[0].queries, [{ sql: 'SET ROLE checker', params: undefined }]);
});

test('connectionConfigFromForm stores the connection SQL trimmed and a known colour, nothing otherwise', () => {
    const config = connectionConfigFromForm({ ...formMessage, connectionSql: '\n SET ROLE admin; \n', color: 'Red' });
    assert.equal(config.connectionSql, 'SET ROLE admin;');
    assert.equal(config.color, 'red');
    const blank = connectionConfigFromForm({ ...formMessage, connectionSql: '   ', color: '' });
    assert.equal('connectionSql' in blank, false);
    assert.equal('color' in blank, false);
    assert.equal('color' in connectionConfigFromForm({ ...formMessage, color: 'magenta' }), false);
});

test('the connection form has a connection SQL field and a colour choice, prefilled and posted', () => {
    const cm = createManager(fakePoolFactory().factory);
    const html: string = (cm as any).getConnectionFormHtml({ cspSource: 'vscode-webview:' });
    assert.match(html, /<label for="connectionSql">Connection SQL \(optional\)<\/label>\s*<textarea id="connectionSql"/);
    assert.match(html, /Runs at the start of every database session of this connection/);
    assert.match(html, /<select id="color">\s*<option value="">None<\/option>\s*<option value="red">Red<\/option>[\s\S]*<option value="purple">Purple<\/option>\s*<\/select>/);
    assert.match(html, /document\.getElementById\('connectionSql'\)\.value = msg\.connectionSql \|\| '';/);
    assert.match(html, /document\.getElementById\('color'\)\.value = msg\.color \|\| '';/);
    assert.match(html, /type: 'connect', ai, connectionSql, color,/);
});

test('a connection colour becomes the theme chart colour of that name; anything else has none', () => {
    assert.equal(connectionThemeColor({ color: 'Green' })?.id, 'charts.green');
    for (const config of [{}, { color: 'magenta' }, null, undefined]) {
        assert.equal(connectionThemeColor(config), undefined, JSON.stringify(config));
    }
});
