import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

const {
    cellFormatProjection,
    cellFormatStyle,
    cellFormatQuery,
    stripTrailingLimitOffset,
    parseSqlForWhere,
    findTopLevelKeywordIndex,
    splitWhereByAnd,
    whereClauseTargetsColumn,
    mergeWhereClauses,
    parseSqlForOrder,
    endsInLineComment,
    appendSql,
    assembleWhereQuery,
    assembleOrderQuery,
    keepsQueryPlaceholders,
    queryTextChange,
    normalizeQueryBoxHeight,
    queryBoxHeightForKey,
    replaceHistoryQuery,
    formatSql,
    buildNullConstraintClause,
    constraintIsUnary,
    constraintIsBetween,
    formatConstraintOperand,
    formatConstraintCondition,
    buildConstraintWhere,
    CONSTRAINT_SORT_DIRECTIONS,
    formatConstraintSort,
    buildConstraintOrderBy,
    isFreshRowLoad,
    dataLoadingLabel,
    appendMustWait,
    appendedSelection,
    expectsRelationMetadata,
    exportProgressView,
    recordFieldReadonlyAttr,
    isRecordFieldEdited,
    multilineCellInfo,
    multilineCellHint,
    multilineButtonHtml,
    toggledRowContentHeight,
    isBackdropDismissClick,
    AUTO_REFRESH_PRESETS,
    autoRefreshOptions,
    autoRefreshLoadPlan,
    autoRefreshPauseReason,
    editHistoryHasGridEdits,
    recordScrollTailHeight,
    cellEditorTargetState,
    buildConnectionBadge,
    buildSessionBadge,
    canApplyQueryFilters,
    canManageTableMetadata,
    defaultInsertTableName,
    parseTableRefAlias,
    unqualifiedTableName,
    findTopLevelOn,
    parseGroupEditQuery,
    buildGroupEditWhere,
    buildGroupEditSql
} = require(path.join(__dirname, '../../../src/webview/tableView.js'));

// ===== SQL conditional formatting =====

test('timestamp formatting compares the source, preserving the alias, CTE, parameter and trailing comment', () => {
    const column = { name: 'Start Date', dataType: 'timestamp with time zone' };
    const prefix = 'WITH q AS (SELECT * FROM appointments WHERE tenant = :tenant) SELECT q.starts_at AS "Start Date", '
        + "(SELECT 'from, when') AS note";
    const suffix = ' -- keep this\nFROM q ORDER BY 1;';
    const result = cellFormatQuery(prefix + suffix, column, [column, { name: 'note' }], { op: 'past', background: 'orange' });
    assert.equal(result.sql, prefix + ', CASE WHEN q.starts_at < CURRENT_TIMESTAMP THEN \'background-color: color-mix(in srgb, var(--vscode-charts-orange) 25%, transparent)\' END AS "format_Start Date"' + suffix);
});

test('adding a formatting rule to a wildcard result keeps the old SQL rule as the fallback', () => {
    const deadline = { name: 'deadline', dataType: 'timestamptz' };
    const old = "CASE WHEN a.deadline IS NULL THEN 'font-style: italic' END";
    const result = cellFormatQuery(`SELECT a.*, ${old} AS format_deadline FROM appointments a`,
        deadline, [deadline, { name: 'format_deadline' }], { op: 'past', background: 'red', bold: true });
    assert.equal(result.sql, `SELECT a.*, CASE WHEN a.deadline < CURRENT_TIMESTAMP THEN 'background-color: color-mix(in srgb, var(--vscode-charts-red) 25%, transparent); font-weight: bold' ELSE (${old}) END AS format_deadline FROM appointments a`);
});

test('the formatting dialog quotes comparison text and declines ambiguous or unsafe rewrites', () => {
    const column = { name: 'label', dataType: 'text' };
    const build = (sql: string, raw = [column]) => cellFormatQuery(sql, column, raw, { op: 'eq', value: "O'Brien", text: 'blue' });
    assert.equal(build('SELECT label FROM t').sql, "SELECT label, CASE WHEN label = 'O''Brien' THEN 'color: var(--vscode-charts-blue)' END AS format_label FROM t");
    for (const sql of ['SELECT label FROM a UNION SELECT label FROM b', 'SELECT label FROM a; SELECT label FROM b',
        'SELECT random() AS label FROM a']) {
        assert.ok(build(sql).error);
    }
    assert.ok(build('SELECT * FROM a', [column, column]).error);
    assert.ok(cellFormatQuery('SELECT label FROM a', column, [column], { op: 'past', background: 'red' }).error);
});

test('the formatting dialog writes only theme colours, so a colour outside the palette adds no rule', () => {
    const column = { name: 'label', dataType: 'text' };
    for (const colour of ['black', '#ff0000', 'red; position: fixed']) {
        assert.ok(cellFormatQuery('SELECT label FROM t', column, [column], { op: 'null', background: colour, text: colour }).error);
    }
});

test('the grid hides only unique companions and applies the CSS of the same row as written', () => {
    const raw = ['format_deadline', 'format_orphan', 'deadline', 'x', 'x_2', 'format_x', 'format_format_deadline']
        .map(name => name === 'x_2' ? { name, originalName: 'x' } : { name });
    const { columns, helpers } = cellFormatProjection(raw);
    assert.deepEqual(columns.map((c: { name: string }) => c.name),
        ['format_orphan', 'deadline', 'x', 'x_2', 'format_x', 'format_format_deadline']);
    const rows = [
        { deadline: '2000-01-01', format_deadline: ' background-color: orange; COLOR: red ' },
        { deadline: '2001-01-01', format_deadline: 'background-color: orange; font-weight: bold' },
        { deadline: '2100-01-01', format_deadline: null },
        { deadline: null, format_deadline: '  ' },
        { deadline: null, format_deadline: 42 }
    ];
    const helper: 'format_deadline' = helpers.get('deadline');
    assert.deepEqual(rows.map(row => cellFormatStyle(row[helper])), [
        { css: 'background-color: orange; COLOR: red', color: true },
        { css: 'background-color: orange; font-weight: bold', color: false },
        null, null, null
    ]);
    assert.equal(raw[0].name, 'format_deadline');
});

// ===== 0.2.0: "Load More" for custom queries (stripTrailingLimitOffset) =====

test('stripTrailingLimitOffset reports no limit for a plain SELECT', () => {
    assert.deepEqual(
        stripTrailingLimitOffset('SELECT * FROM t'),
        { base: 'SELECT * FROM t', hadLimit: false }
    );
});

test('stripTrailingLimitOffset strips a trailing LIMIT', () => {
    assert.deepEqual(
        stripTrailingLimitOffset('SELECT * FROM t LIMIT 50'),
        { base: 'SELECT * FROM t', hadLimit: true }
    );
});

test('stripTrailingLimitOffset strips a trailing LIMIT/OFFSET pair', () => {
    assert.deepEqual(
        stripTrailingLimitOffset('SELECT * FROM t LIMIT 50 OFFSET 100'),
        { base: 'SELECT * FROM t', hadLimit: true }
    );
});

test('stripTrailingLimitOffset strips an OFFSET-before-LIMIT pair', () => {
    assert.deepEqual(
        stripTrailingLimitOffset('SELECT * FROM t OFFSET 100 LIMIT 50'),
        { base: 'SELECT * FROM t', hadLimit: true }
    );
});

test('stripTrailingLimitOffset ignores a trailing semicolon and whitespace', () => {
    assert.deepEqual(
        stripTrailingLimitOffset('SELECT * FROM t LIMIT 50;  '),
        { base: 'SELECT * FROM t', hadLimit: true }
    );
});

test('stripTrailingLimitOffset does not treat LIMIT inside a string literal as a clause', () => {
    assert.deepEqual(
        stripTrailingLimitOffset("SELECT * FROM t WHERE name = 'LIMIT 5'"),
        { base: "SELECT * FROM t WHERE name = 'LIMIT 5'", hadLimit: false }
    );
});

test('stripTrailingLimitOffset does not strip LIMIT inside a subquery (parenthesized)', () => {
    const sql = 'SELECT * FROM (SELECT * FROM t LIMIT 5) sub';
    assert.deepEqual(
        stripTrailingLimitOffset(sql),
        { base: sql, hadLimit: false }
    );
});

test('stripTrailingLimitOffset strips the outer LIMIT but keeps a subquery LIMIT', () => {
    assert.deepEqual(
        stripTrailingLimitOffset('SELECT * FROM (SELECT * FROM t LIMIT 5) sub LIMIT 50'),
        { base: 'SELECT * FROM (SELECT * FROM t LIMIT 5) sub', hadLimit: true }
    );
});

// ===== 0.2.0: WHERE preservation when filtering / exact match =====

test('parseSqlForWhere splits base and WHERE clause', () => {
    assert.deepEqual(
        parseSqlForWhere('SELECT * FROM t WHERE a = 1'),
        { base: 'SELECT * FROM t', where: 'a = 1', orderBy: '' }
    );
});

test('parseSqlForWhere returns empty WHERE when none is present', () => {
    assert.deepEqual(
        parseSqlForWhere('SELECT * FROM t'),
        { base: 'SELECT * FROM t', where: '', orderBy: '' }
    );
});

test('parseSqlForWhere separates a trailing ORDER BY from the WHERE', () => {
    assert.deepEqual(
        parseSqlForWhere('SELECT * FROM t WHERE a = 1 ORDER BY b DESC'),
        { base: 'SELECT * FROM t', where: 'a = 1', orderBy: 'b DESC' }
    );
});

test('parseSqlForWhere strips a previously appended LIMIT/OFFSET', () => {
    assert.deepEqual(
        parseSqlForWhere('SELECT * FROM t WHERE a = 1 LIMIT 50 OFFSET 0'),
        { base: 'SELECT * FROM t', where: 'a = 1', orderBy: '' }
    );
});

test('parseSqlForWhere ignores a WHERE that appears inside a string literal', () => {
    const parsed = parseSqlForWhere("SELECT * FROM t WHERE name = 'WHERE x'");
    assert.equal(parsed.base, 'SELECT * FROM t');
    assert.equal(parsed.where, "name = 'WHERE x'");
});

test('findTopLevelKeywordIndex ignores keywords inside parentheses', () => {
    const sql = 'SELECT * FROM (SELECT 1 WHERE x) s WHERE y = 1';
    const idx = findTopLevelKeywordIndex(sql, 'WHERE');
    assert.equal(sql.substring(idx), 'WHERE y = 1');
});

test('findTopLevelKeywordIndex returns -1 when keyword is absent', () => {
    assert.equal(findTopLevelKeywordIndex('SELECT * FROM t', 'WHERE'), -1);
});

test('splitWhereByAnd splits top-level AND conditions', () => {
    assert.deepEqual(
        splitWhereByAnd('a = 1 AND b = 2 AND c = 3'),
        ['a = 1', 'b = 2', 'c = 3']
    );
});

test('splitWhereByAnd keeps AND inside parentheses intact', () => {
    assert.deepEqual(
        splitWhereByAnd('a = 1 AND (b = 2 AND c = 3)'),
        ['a = 1', '(b = 2 AND c = 3)']
    );
});

test('splitWhereByAnd does not split on AND inside a string literal', () => {
    assert.deepEqual(
        splitWhereByAnd("note = 'x AND y' AND b = 2"),
        ["note = 'x AND y'", 'b = 2']
    );
});

test('whereClauseTargetsColumn matches a bare column', () => {
    assert.equal(whereClauseTargetsColumn('amount = 5', 'amount'), true);
    assert.equal(whereClauseTargetsColumn('amount = 5', 'name'), false);
});

test('whereClauseTargetsColumn matches a qualified column', () => {
    assert.equal(whereClauseTargetsColumn('t.amount = 5', 'amount'), true);
    assert.equal(whereClauseTargetsColumn('public.t.amount = 5', 'amount'), true);
});

test('whereClauseTargetsColumn matches a quoted column case-insensitively', () => {
    assert.equal(whereClauseTargetsColumn('"Amount" = 5', 'amount'), true);
});

// ===== 2.2.2: applying and clearing column filters =====

test('mergeWhereClauses adds a clause for a newly filtered column', () => {
    assert.deepEqual(
        mergeWhereClauses(['"other" = 1'], { status: `"status" = 'open'` }),
        ['"other" = 1', `"status" = 'open'`]
    );
});

test('mergeWhereClauses replaces the existing clause of the same column', () => {
    assert.deepEqual(
        mergeWhereClauses([`"status" = 'open'`, '"other" = 1'], { status: `"status" = 'done'` }),
        ['"other" = 1', `"status" = 'done'`]
    );
});

test('mergeWhereClauses removes the clause when a filter was cleared', () => {
    assert.deepEqual(
        mergeWhereClauses([`"status" = 'open'`, '"other" = 1'], { status: '' }),
        ['"other" = 1']
    );
});

test('mergeWhereClauses can clear the last remaining clause', () => {
    assert.deepEqual(mergeWhereClauses([`"status" = 'open'`], { status: '' }), []);
});

test('mergeWhereClauses leaves clauses of untouched columns alone', () => {
    assert.deepEqual(
        mergeWhereClauses(['"a" = 1', '"b" = 2'], {}),
        ['"a" = 1', '"b" = 2']
    );
});

test('mergeWhereClauses adds and removes several columns at once', () => {
    assert.deepEqual(
        mergeWhereClauses(['"a" = 1', '"b" = 2'], { a: '', b: '"b" = 9', c: '"c" = 3' }),
        ['"b" = 9', '"c" = 3']
    );
});

// ===== 0.2.0: ORDER BY context menu (parseSqlForOrder) =====

test('parseSqlForOrder extracts a trailing ORDER BY', () => {
    assert.deepEqual(
        parseSqlForOrder('SELECT * FROM t ORDER BY a ASC'),
        { base: 'SELECT * FROM t', orderBy: 'a ASC' }
    );
});

test('parseSqlForOrder returns empty orderBy when absent', () => {
    assert.deepEqual(
        parseSqlForOrder('SELECT * FROM t'),
        { base: 'SELECT * FROM t', orderBy: '' }
    );
});

test('parseSqlForOrder strips a generated LIMIT before extracting ORDER BY', () => {
    assert.deepEqual(
        parseSqlForOrder('SELECT * FROM t ORDER BY a, b DESC LIMIT 50 OFFSET 0'),
        { base: 'SELECT * FROM t', orderBy: 'a, b DESC' }
    );
});

// ===== 3.5.4: comments in the query bar =====

const COMMENTED_ACTIVITY_QUERY = [
    'SELECT',
    'psa.pid,',
    'psa.state',
    'FROM pg_stat_activity AS psa',
    '--WHERE cardinality(pg_blocking_pids(psa.pid)) > 0',
    'ORDER BY query_start ASC'
].join('\n');

test('a column filter on a query with a commented-out WHERE line is not swallowed by the comment', () => {
    const parsed = parseSqlForWhere(COMMENTED_ACTIVITY_QUERY);
    assert.equal(parsed.where, '');
    assert.equal(parsed.orderBy, 'query_start ASC');
    assert.equal(
        assembleWhereQuery(parsed, [`"state" = 'active'`]),
        [
            'SELECT',
            'psa.pid,',
            'psa.state',
            'FROM pg_stat_activity AS psa',
            '--WHERE cardinality(pg_blocking_pids(psa.pid)) > 0',
            `WHERE "state" = 'active' ORDER BY query_start ASC`
        ].join('\n')
    );
});

test('a second filter round trip keeps the comment and replaces only the generated WHERE', () => {
    const once = assembleWhereQuery(parseSqlForWhere(COMMENTED_ACTIVITY_QUERY), [`"state" = 'active'`]);
    const parsed = parseSqlForWhere(once);
    assert.equal(parsed.where, `"state" = 'active'`);
    assert.equal(
        assembleWhereQuery(parsed, mergeWhereClauses(splitWhereByAnd(parsed.where), { state: `"state" = 'idle'` })),
        once.replace(`'active'`, `'idle'`)
    );
});

test('parseSqlForWhere ignores WHERE and ORDER BY inside comments', () => {
    const parsed = parseSqlForWhere('SELECT * FROM t -- WHERE a = 1 ORDER BY x\n/* WHERE b = 2 */');
    assert.deepEqual(parsed, {
        base: 'SELECT * FROM t -- WHERE a = 1 ORDER BY x\n/* WHERE b = 2 */',
        where: '',
        orderBy: ''
    });
});

test('parseSqlForOrder keeps a comment that stands right before ORDER BY in the base', () => {
    assert.deepEqual(
        parseSqlForOrder('SELECT * FROM t -- all rows\nORDER BY a'),
        { base: 'SELECT * FROM t -- all rows', orderBy: 'a' }
    );
});

test('an apostrophe in a comment inside the WHERE does not hide the following conditions', () => {
    const parsed = parseSqlForWhere("SELECT * FROM t WHERE a = 1 -- don't touch\nAND b = 2 ORDER BY c");
    assert.equal(parsed.orderBy, 'c');
    assert.deepEqual(splitWhereByAnd(parsed.where), ["a = 1 -- don't touch", 'b = 2']);
});

test('assembleWhereQuery starts a new line after a condition that ends in a comment', () => {
    assert.equal(
        assembleWhereQuery({ base: 'SELECT * FROM t', where: '', orderBy: 'c' }, ['a = 1 -- keep', 'b = 2']),
        'SELECT * FROM t WHERE a = 1 -- keep\nAND b = 2 ORDER BY c'
    );
});

test('whereClauseTargetsColumn looks past a leading comment', () => {
    assert.equal(whereClauseTargetsColumn('-- only open ones\n"status" = 1', 'status'), true);
    assert.equal(whereClauseTargetsColumn('/* x */ status = 1', 'status'), true);
});

test('assembleOrderQuery adds ORDER BY on a new line after a trailing comment', () => {
    assert.equal(assembleOrderQuery('SELECT * FROM t -- note', ['a ASC']), 'SELECT * FROM t -- note\nORDER BY a ASC');
    assert.equal(assembleOrderQuery('SELECT * FROM t', ['a ASC', 'b DESC']), 'SELECT * FROM t ORDER BY a ASC, b DESC');
    assert.equal(assembleOrderQuery('SELECT * FROM t', []), 'SELECT * FROM t');
});

test('endsInLineComment only reports a -- comment that runs to the end', () => {
    assert.equal(endsInLineComment('SELECT 1 -- note'), true);
    assert.equal(endsInLineComment('SELECT 1 -- note\nFROM t'), false);
    assert.equal(endsInLineComment("SELECT '--' AS x"), false);
    assert.equal(endsInLineComment('SELECT 1 /* -- */'), false);
});

test('appendSql glues with a space normally and with a line break after a comment', () => {
    assert.equal(appendSql('SELECT 1', ' LIMIT ', '50'), 'SELECT 1 LIMIT 50');
    assert.equal(appendSql('SELECT 1 -- note', ' LIMIT ', '50'), 'SELECT 1 -- note\nLIMIT 50');
});

// ===== 3.5.4: generated queries are laid out by the extension's formatter =====

test('keepsQueryPlaceholders accepts a layout only when it asks for the same :name placeholders', () => {
    assert.equal(keepsQueryPlaceholders('select * from t where b=:other', 'SELECT *\nFROM t\nWHERE b = :other'), true);
    assert.equal(keepsQueryPlaceholders('select * from t where b=:other', 'SELECT *\nFROM t\nWHERE b =: other'), false);
    assert.equal(keepsQueryPlaceholders('select ARRAY[:n] from t', 'SELECT ARRAY[: n]\nFROM t'), false);
    assert.equal(keepsQueryPlaceholders('select a[1:n] from t', 'SELECT a[1 : n]\nFROM t'), true, 'a slice bound is no placeholder');
});

test('replaceHistoryQuery puts the formatted text into the steps that showed the generated one', () => {
    const grid = { modified: { a: 1 } };
    const history = [
        { query: 'SELECT 1', ...grid },
        { query: 'SELECT a FROM t WHERE x = 1', ...grid }
    ];
    const replaced = replaceHistoryQuery(history, 'SELECT a FROM t WHERE x = 1', 'SELECT a\nFROM t\nWHERE x = 1');
    assert.deepEqual(replaced.map((s: any) => s.query), ['SELECT 1', 'SELECT a\nFROM t\nWHERE x = 1']);
    assert.deepEqual(replaced[1].modified, { a: 1 });
    assert.equal(history[1].query, 'SELECT a FROM t WHERE x = 1', 'the old history is not changed in place');
});

test('every query the Data Viewer writes and runs waits for the formatter first', () => {
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    assert.doesNotMatch(js, /setQueryText\([^;]*\);\s*runQuery\(\);/, 'run through setQueryTextAndRun instead');
    assert.doesNotMatch(js, /mergeWhereClausesIntoQuery\([^;]*\);\s*runQuery\(\);/, 'mergeWhereClausesIntoQuery runs the query itself');
    const setText = js.slice(js.indexOf('function setQueryText('), js.indexOf('function setQueryTextAndRun('));
    assert.match(setText, /queryEditor\.formatQuietly\(text\)/);
    assert.match(setText, /queryInput\.value === shown/, 'text typed in the meantime is kept');
    const editor = fs.readFileSync(path.join(__dirname, '../../../src/webview/queryEditor.js'), 'utf8');
    assert.match(editor, /request\('format', \{ sql, quiet: true \}/);
});

// ===== 1.1.0: multi-line formatted SELECT in the data viewer (formatSql) =====

test('formatSql puts the FROM clause on its own line', () => {
    assert.equal(
        formatSql('SELECT * FROM public.foo'),
        'SELECT *\nFROM public.foo'
    );
});

test('formatSql lists each top-level column on its own indented line', () => {
    assert.equal(
        formatSql('SELECT a, b, c FROM t'),
        'SELECT\n    a,\n    b,\n    c\nFROM t'
    );
});

test('formatSql splits WHERE conditions on top-level AND', () => {
    assert.equal(
        formatSql('SELECT * FROM t WHERE a = 1 AND b = 2'),
        'SELECT *\nFROM t\nWHERE a = 1\n    AND b = 2'
    );
});

test('formatSql places JOIN, GROUP BY, ORDER BY and LIMIT on separate lines', () => {
    const input = 'SELECT a FROM t JOIN u ON t.id = u.tid GROUP BY a ORDER BY a LIMIT 50';
    assert.equal(
        formatSql(input),
        'SELECT a\nFROM t\nJOIN u ON t.id = u.tid\nGROUP BY a\nORDER BY a\nLIMIT 50'
    );
});

test('formatSql collapses pre-existing whitespace and re-formats', () => {
    const input = 'SELECT   a,\n   b\n  FROM    t   WHERE   a=1';
    assert.equal(
        formatSql(input),
        'SELECT\n    a,\n    b\nFROM t\nWHERE a=1'
    );
});

test('formatSql does not split commas inside a function call', () => {
    assert.equal(
        formatSql('SELECT coalesce(a, b) AS x, c FROM t'),
        'SELECT\n    coalesce(a, b) AS x,\n    c\nFROM t'
    );
});

test('formatSql does not treat keywords inside string literals as clauses', () => {
    assert.equal(
        formatSql("SELECT * FROM t WHERE name = 'from where'"),
        "SELECT *\nFROM t\nWHERE name = 'from where'"
    );
});

test('formatSql keeps DISTINCT on the SELECT line', () => {
    assert.equal(
        formatSql('SELECT DISTINCT a, b FROM t'),
        'SELECT DISTINCT\n    a,\n    b\nFROM t'
    );
});

test('formatSql leaves statements with comments untouched', () => {
    const input = 'SELECT a FROM t -- comment';
    assert.equal(formatSql(input), 'SELECT a FROM t -- comment');
});

test('formatSql leaves non-SELECT statements untouched (trimmed)', () => {
    assert.equal(formatSql('  UPDATE t SET a = 1;  '), 'UPDATE t SET a = 1');
});

test('formatSql strips a trailing semicolon', () => {
    assert.equal(formatSql('SELECT * FROM t;'), 'SELECT *\nFROM t');
});

test('formatSql is idempotent', () => {
    const once = formatSql('SELECT a, b FROM t WHERE a = 1 AND b = 2');
    assert.equal(formatSql(once), once);
});

// ===== 1.3.0: IS (NOT) NULL constraint from the column header menu =====

test('buildNullConstraintClause builds an IS NULL clause', () => {
    assert.equal(buildNullConstraintClause('"status"', true), '"status" IS NULL');
});

test('buildNullConstraintClause builds an IS NOT NULL clause', () => {
    assert.equal(buildNullConstraintClause('"status"', false), '"status" IS NOT NULL');
});

test('IS NULL clause merges into a query without an existing WHERE', () => {
    const parsed = parseSqlForWhere('SELECT * FROM t');
    const clauses = parsed.where ? splitWhereByAnd(parsed.where) : [];
    clauses.push(buildNullConstraintClause('"status"', true));
    assert.equal(`${parsed.base} WHERE ${clauses.join(' AND ')}`, 'SELECT * FROM t WHERE "status" IS NULL');
});

test('IS NOT NULL clause replaces an existing constraint on the same column', () => {
    const parsed = parseSqlForWhere(`SELECT * FROM t WHERE "status" IS NULL AND "other" = 1`);
    let clauses = parsed.where ? splitWhereByAnd(parsed.where) : [];
    clauses = clauses.filter((c: string) => !whereClauseTargetsColumn(c, 'status'));
    clauses.push(buildNullConstraintClause('"status"', false));
    assert.equal(
        `${parsed.base} WHERE ${clauses.join(' AND ')}`,
        `SELECT * FROM t WHERE "other" = 1 AND "status" IS NOT NULL`
    );
});

// ===== 1.3.0: permanent per-table constraints (fixed-condition design) =====

// Quote-everything column formatter, matching the webview's alwaysQuote mode.
const fmtCol = (c: string) => `"${String(c).replace(/"/g, '""')}"`;

test('constraintIsUnary recognises IS NULL / IS NOT NULL', () => {
    assert.equal(constraintIsUnary('IS NULL'), true);
    assert.equal(constraintIsUnary('is not null'), true);
    assert.equal(constraintIsUnary('='), false);
});

test('constraintIsBetween recognises BETWEEN', () => {
    assert.equal(constraintIsBetween('BETWEEN'), true);
    assert.equal(constraintIsBetween('between'), true);
    assert.equal(constraintIsBetween('='), false);
});

test('formatConstraintOperand quotes a column operand via the formatter', () => {
    assert.equal(formatConstraintOperand({ kind: 'column', column: 'valid_from' }, fmtCol), '"valid_from"');
});

test('formatConstraintOperand emits a raw operand verbatim', () => {
    assert.equal(formatConstraintOperand({ kind: 'raw', text: 'CURRENT_TIMESTAMP' }, fmtCol), 'CURRENT_TIMESTAMP');
});

test('formatConstraintCondition builds a binary condition', () => {
    const cond = { operator: '=', left: { kind: 'column', column: 'status' }, right: { kind: 'raw', text: "'active'" } };
    assert.equal(formatConstraintCondition(cond, fmtCol), `"status" = 'active'`);
});

test('formatConstraintCondition builds an IS NOT NULL condition', () => {
    const cond = { operator: 'IS NOT NULL', left: { kind: 'column', column: 'deleted_at' } };
    assert.equal(formatConstraintCondition(cond, fmtCol), '"deleted_at" IS NOT NULL');
});

test('formatConstraintCondition builds a BETWEEN condition', () => {
    const cond = {
        operator: 'BETWEEN',
        left: { kind: 'raw', text: 'CURRENT_TIMESTAMP' },
        right: { kind: 'column', column: 'valid_from' },
        right2: { kind: 'column', column: 'valid_to' }
    };
    assert.equal(formatConstraintCondition(cond, fmtCol), 'CURRENT_TIMESTAMP BETWEEN "valid_from" AND "valid_to"');
});

test('formatConstraintCondition returns empty string when an operand is missing', () => {
    assert.equal(formatConstraintCondition({ operator: '=', left: { kind: 'column', column: 'a' } }, fmtCol), '');
    assert.equal(formatConstraintCondition({ operator: 'BETWEEN', left: { kind: 'column', column: 'a' }, right: { kind: 'raw', text: '1' } }, fmtCol), '');
});

test('buildConstraintWhere joins multiple conditions with AND and skips incomplete rows', () => {
    const conditions = [
        { operator: '=', left: { kind: 'column', column: 'status' }, right: { kind: 'raw', text: "'active'" } },
        { operator: '=', left: { kind: 'column', column: 'incomplete' } },
        {
            operator: 'BETWEEN',
            left: { kind: 'raw', text: 'CURRENT_TIMESTAMP' },
            right: { kind: 'column', column: 'valid_from' },
            right2: { kind: 'column', column: 'valid_to' }
        }
    ];
    assert.equal(
        buildConstraintWhere(conditions, fmtCol),
        `"status" = 'active' AND CURRENT_TIMESTAMP BETWEEN "valid_from" AND "valid_to"`
    );
});

test('buildConstraintWhere returns empty string for no conditions', () => {
    assert.equal(buildConstraintWhere([], fmtCol), '');
    assert.equal(buildConstraintWhere(undefined, fmtCol), '');
});

// ===== 2.2.3: permanent per-table sort orders =====

test('CONSTRAINT_SORT_DIRECTIONS offers ASC and DESC', () => {
    assert.deepEqual(CONSTRAINT_SORT_DIRECTIONS, ['ASC', 'DESC']);
});

test('formatConstraintSort quotes the column and appends the direction', () => {
    assert.equal(formatConstraintSort({ column: 'created_at', direction: 'DESC' }, fmtCol), '"created_at" DESC');
});

test('formatConstraintSort defaults a missing or unknown direction to ASC', () => {
    assert.equal(formatConstraintSort({ column: 'name' }, fmtCol), '"name" ASC');
    assert.equal(formatConstraintSort({ column: 'name', direction: 'sideways' }, fmtCol), '"name" ASC');
});

test('formatConstraintSort accepts a lowercase direction', () => {
    assert.equal(formatConstraintSort({ column: 'name', direction: 'desc' }, fmtCol), '"name" DESC');
});

test('formatConstraintSort returns empty string without a column', () => {
    assert.equal(formatConstraintSort({ column: '', direction: 'ASC' }, fmtCol), '');
    assert.equal(formatConstraintSort({ column: '   ' }, fmtCol), '');
    assert.equal(formatConstraintSort(undefined, fmtCol), '');
});

test('buildConstraintOrderBy joins entries with commas and skips incomplete rows', () => {
    const sorts = [
        { column: 'created_at', direction: 'DESC' },
        { column: '' },
        { column: 'name', direction: 'ASC' }
    ];
    assert.equal(buildConstraintOrderBy(sorts, fmtCol), '"created_at" DESC, "name" ASC');
});

test('buildConstraintOrderBy returns empty string for no sorts', () => {
    assert.equal(buildConstraintOrderBy([], fmtCol), '');
    assert.equal(buildConstraintOrderBy(undefined, fmtCol), '');
});

test('a default query with constraints and sorts puts WHERE before ORDER BY', () => {
    const where = buildConstraintWhere(
        [{ operator: '=', left: { kind: 'column', column: 'status' }, right: { kind: 'raw', text: "'active'" } }],
        fmtCol
    );
    const orderBy = buildConstraintOrderBy([{ column: 'created_at', direction: 'DESC' }], fmtCol);
    const sql = `SELECT * FROM "t"` + (where ? ` WHERE ${where}` : '') + (orderBy ? ` ORDER BY ${orderBy}` : '');
    assert.equal(sql, `SELECT * FROM "t" WHERE "status" = 'active' ORDER BY "created_at" DESC`);
});

test('a permanent ORDER BY survives parseSqlForOrder round-tripping', () => {
    const orderBy = buildConstraintOrderBy([{ column: 'created_at', direction: 'DESC' }], fmtCol);
    assert.deepEqual(
        parseSqlForOrder(`SELECT * FROM "t" ORDER BY ${orderBy} LIMIT 50 OFFSET 0`),
        { base: 'SELECT * FROM "t"', orderBy: '"created_at" DESC' }
    );
});

// ===== 2.1.5: pending edits are discarded when rows are reloaded =====

test('isFreshRowLoad is true for the initial page (offset 0)', () => {
    assert.equal(isFreshRowLoad(0, false), true);
    assert.equal(isFreshRowLoad(undefined, false), true);
    assert.equal(isFreshRowLoad(null, false), true);
});

test('isFreshRowLoad is false for paged "Load More" requests', () => {
    assert.equal(isFreshRowLoad(50, false), false);
    assert.equal(isFreshRowLoad(100, false), false);
});

test('isFreshRowLoad is false when appending custom-query pages', () => {
    assert.equal(isFreshRowLoad(0, true), false);
    assert.equal(isFreshRowLoad(undefined, true), false);
});

test('isFreshRowLoad is true when a custom query is re-run (not appending)', () => {
    assert.equal(isFreshRowLoad(0, false), true);
});

// ===== 3.5.0: "Loading relations..." only while relations are on the way =====

test('expectsRelationMetadata: only a fresh result of a table is followed by its relations', () => {
    assert.equal(expectsRelationMetadata({ command: 'rowsLoaded' }, 'orders'), true);
    assert.equal(expectsRelationMetadata({ command: 'rowsLoaded', autoRefresh: true }, 'orders'), false, 'an auto refresh loads no relations');
    assert.equal(expectsRelationMetadata({ command: 'rowsLoaded', append: true }, 'orders'), false, 'Load More loads no relations');
    assert.equal(expectsRelationMetadata({ command: 'rowsLoaded' }, ''), false, 'a result without a source table has none');
    assert.equal(expectsRelationMetadata(undefined, 'orders'), false);
});

test('the relations indicator is hidden until a load that brings relations shows it', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.html'), 'utf8');
    assert.match(html, /<span class="loading-indicator hidden" id="metaLoading">/);
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    const shows = js.match(/metaLoading\.classList\.remove\('hidden'\)/g) || [];
    assert.equal(shows.length, 1, 'only handleRowsLoaded may show the indicator');
    const handler = js.slice(js.indexOf('    function handleRowsLoaded(msg) {'), js.indexOf('    let fkLoaded = false;'));
    assert.match(handler, /if \(expectsRelationMetadata\(msg, caps\.table\)\) \{\s*fkLoaded = false;\s*refsLoaded = false;\s*metaLoading\.classList\.remove\('hidden'\);/);
});

// ===== 3.5.0: progress bar of an export =====

test('exportProgressView: the bar shows whole percents, or runs without a value while unknown', () => {
    assert.deepEqual(exportProgressView({ percent: 37.8, message: 'Fetching rows: 12,000 of 30,000' }), { value: 37, text: 'Fetching rows: 12,000 of 30,000 · 37%' });
    assert.deepEqual(exportProgressView({ percent: null, message: 'Counting rows…' }), { value: null, text: 'Counting rows…' });
    assert.deepEqual(exportProgressView({ percent: 140, message: 'x' }), { value: 100, text: 'x · 100%' });
    assert.deepEqual(exportProgressView({}), { value: null, text: 'Exporting…' });
    assert.deepEqual(exportProgressView(undefined), { value: null, text: 'Exporting…' });
});

test('the toolbar has a hidden export progress with a Cancel the host understands', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.html'), 'utf8');
    assert.match(html, /<span class="export-progress hidden" id="exportProgress" role="status" aria-live="polite">\s*<progress id="exportProgressBar" max="100"><\/progress>/);
    assert.match(html, /<button class="btn btn-ghost btn-icon" id="exportProgressCancel" title="Cancel the export"><svg class="ico" aria-hidden="true"><use href="#icon-close"\/><\/svg><\/button>/);
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    assert.match(js, /case 'exportProgress':\s*showExportProgress\(msg\);/);
    assert.match(js, /case 'exportFinished':\s*hideExportProgress\(\);/);
    assert.ok(js.includes("vscode.postMessage({ command: 'cancelExport' })"));
    const host = fs.readFileSync(path.join(__dirname, '../../../src/tableWebView.ts'), 'utf8');
    assert.ok(host.includes('cancelExport: this.handleCancelExport'));
    assert.ok(host.includes("command: 'exportProgress'") && host.includes("command: 'exportFinished'"));
    const css = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.css'), 'utf8');
    assert.match(css, /\.export-progress progress \{[^}]*accent-color: var\(--c-accent\);/);
});

// ===== 2.1.5: Single Record View respects read-only views =====

test('recordFieldReadonlyAttr makes fields editable in a normal editable view', () => {
    assert.equal(recordFieldReadonlyAttr(false, false), '');
});

test('recordFieldReadonlyAttr marks fields readonly when the view is read-only', () => {
    assert.equal(recordFieldReadonlyAttr(false, true), 'readonly');
});

test('recordFieldReadonlyAttr marks fields readonly for rows pending deletion', () => {
    assert.equal(recordFieldReadonlyAttr(true, false), 'readonly');
    assert.equal(recordFieldReadonlyAttr(true, true), 'readonly');
});

// ===== 3.5.1: Clicking or resizing a Single Record View field is no edit =====

test('isRecordFieldEdited is false while the text is the one the field showed', () => {
    assert.equal(isRecordFieldEdited('hello', 'hello'), false);
    assert.equal(isRecordFieldEdited('', ''), false);
    assert.equal(isRecordFieldEdited('line 1\nline 2', 'line 1\nline 2'), false);
    assert.equal(isRecordFieldEdited('1 234,5', '1 234,5'), false);
});

test('isRecordFieldEdited treats a missing text as an empty one', () => {
    assert.equal(isRecordFieldEdited(null, ''), false);
    assert.equal(isRecordFieldEdited(undefined, ''), false);
    assert.equal(isRecordFieldEdited('', null), false);
});

test('isRecordFieldEdited is true once the text differs, including only by whitespace', () => {
    assert.equal(isRecordFieldEdited('hello', 'hello!'), true);
    assert.equal(isRecordFieldEdited('', 'x'), true);
    assert.equal(isRecordFieldEdited('x', ''), true);
    assert.equal(isRecordFieldEdited('a', 'a '), true);
});

test('the Single Record View writes a field back on blur only when its text changed', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    const start = src.indexOf('function wireRecordDialogListeners(');
    assert.ok(start > 0, 'wireRecordDialogListeners not found');
    const body = src.slice(start, src.indexOf("const resetBtn = rowEl.querySelector('.record-reset-btn')", start));
    const blur = body.slice(body.indexOf("textarea.addEventListener('blur'"));
    const guard = blur.indexOf('isRecordFieldEdited(shownText, textarea.value)');
    const apply = blur.indexOf('applyRecordEdit(');
    assert.ok(guard > 0, 'blur handler must compare against the shown text');
    assert.ok(apply > guard, 'the comparison must come before applyRecordEdit');
    assert.match(body, /const shownText = textarea\.value;/);
});

// ===== 3.5.1: A cell holding a multi-line value is marked =====

test('multilineCellInfo marks nothing for one line, NULL or an empty value', () => {
    assert.equal(multilineCellInfo('some text'), null);
    assert.equal(multilineCellInfo(''), null);
    assert.equal(multilineCellInfo(null), null);
    assert.equal(multilineCellInfo(undefined), null);
});

test('multilineCellInfo counts the lines of a value that starts with a line break', () => {
    const info = multilineCellInfo('\nsome text');
    assert.ok(info);
    assert.equal(info.lines, 2);
    assert.equal(info.hint, multilineCellHint(2));
});

test('multilineCellInfo counts LF, CRLF and CR line breaks and a trailing one', () => {
    assert.equal(multilineCellInfo('a\nb\nc')!.lines, 3);
    assert.equal(multilineCellInfo('a\r\nb')!.lines, 2);
    assert.equal(multilineCellInfo('a\rb')!.lines, 2);
    assert.equal(multilineCellInfo('a\n')!.lines, 2);
});

test('multilineCellHint names the line count and what a click does', () => {
    const hint = multilineCellHint(3);
    assert.match(hint, /3 lines/);
    assert.match(hint, /Click to show all of them/);
    assert.match(hint, /click again to show one line/);
});

test('multilineButtonHtml is a button with the line count and its hint', () => {
    const html = multilineButtonHtml(3);
    assert.match(html, /^<button class="lines-btn" data-lines="3" title="[^"]*3 lines[^"]*">&#8629;3<\/button>$/);
    assert.ok(!/onclick/i.test(html), 'events are wired by delegation, the CSP blocks inline handlers');
    assert.match(multilineButtonHtml('7'), /data-lines="7"/);
    assert.match(multilineButtonHtml('x'), /data-lines="2"/, 'never anything but a number in the markup');
});

test('toggledRowContentHeight opens a one-line row to the full value', () => {
    assert.equal(toggledRowContentHeight(20, 60, 20, 600), 60);
    assert.equal(toggledRowContentHeight(20, 59.2, 20, 600), 60, 'rounded up so the last line is not cut');
});

test('toggledRowContentHeight opens a row dragged only part way to the full value', () => {
    assert.equal(toggledRowContentHeight(40, 80, 20, 600), 80);
});

test('toggledRowContentHeight folds a row back to one line when the value already shows in full', () => {
    assert.equal(toggledRowContentHeight(80, 80, 20, 600), 20);
    assert.equal(toggledRowContentHeight(200, 80, 20, 600), 20);
});

test('toggledRowContentHeight stays within the limit a row can be dragged to', () => {
    assert.equal(toggledRowContentHeight(20, 5000, 20, 600), 600);
    assert.equal(toggledRowContentHeight(600, 5000, 20, 600), 20);
});

test('toggledRowContentHeight keeps one line when there is nothing more to show', () => {
    assert.equal(toggledRowContentHeight(20, 18, 20, 600), 20);
    assert.equal(toggledRowContentHeight(undefined, NaN, 20, 600), 20);
});

test('loaded grid cells carry the line button and keep it current after an edit', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    const rowHtml = src.slice(src.indexOf('function loadedRowHtml('), src.indexOf('function applyCharBudget('));
    assert.match(rowHtml, /multilineCellInfo\(cellToString\(currentVal\)\)/);
    assert.match(rowHtml, /cell-multiline/);
    assert.match(rowHtml, /<\/span>\$\{linesBtn\}\$\{fkBtn\}<\/td>/, 'the button sits outside the editable text');

    const edit = src.slice(src.indexOf('function handleCellEdit('), src.indexOf('updateChangeIndicator();', src.indexOf('function handleCellEdit(')));
    assert.match(edit, /applyMultilineMarker\(td, /);
    const marker = src.slice(src.indexOf('function applyMultilineMarker('), src.indexOf('function toggleRowLines('));
    assert.match(marker, /multilineButtonHtml\(multiline\.lines\)/);
    assert.match(marker, /\.lines-btn'\)/);
});

test('pressing the line button opens the row through the per-row height of the row handle', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    const toggle = src.slice(src.indexOf('function toggleRowLines('), src.indexOf('function handleValidationResult('));
    assert.match(toggle, /toggledRowContentHeight\(/);
    assert.match(toggle, /span\.scrollHeight/);
    assert.match(toggle, /rowContentHeights\.set\(key, h\)/);
    assert.match(toggle, /rowContentHeights\.delete\(key\)/);
    assert.match(toggle, /renderWindow\(true\)/);

    assert.match(src, /closest\('\.lines-btn'\)[\s\S]{0,120}toggleRowLines\(linesBtn\)/, 'click is wired by delegation');
    assert.match(src, /closest\('\.fk-btn, \.exec-btn, \.lines-btn'\)\) return;/, 'a double-click on it does not edit the cell');
    assert.match(src, /closest\('\.lines-btn'\)\) \{\s*e\.preventDefault\(\);\s*return;/, 'pressing it neither selects the cell nor takes the focus');
    assert.match(src, /!node\.classList\.contains\('lines-btn'\)/, 'its text is never copied with the cell');
});

test('the line button is styled from tokens and makes room for itself', () => {
    const css = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.css'), 'utf8');
    const rule = css.match(/\n\.lines-btn \{([^}]*)\}/);
    assert.ok(rule, 'button rule missing');
    assert.match(rule[1], /position: absolute;/);
    assert.match(rule[1], /cursor: pointer;/);
    assert.match(rule[1], /color: var\(--c-info\);/);
    assert.match(css, /\.lines-btn:hover \{/);
    assert.match(css, /td\.cell-multiline \{[^}]*position: relative;[^}]*padding-right: var\(--sp-6\);/);
    assert.match(css, /td\.cell-multiline\.has-fk-btn > \.lines-btn \{[^}]*right: var\(--sp-6\);/);
});

test('isBackdropDismissClick closes a dialog when press and release are both on the backdrop', () => {
    const overlay = { id: 'overlay' };
    assert.equal(isBackdropDismissClick(overlay, overlay, overlay), true);
});

test('isBackdropDismissClick keeps the dialog open when a drag inside it is released over the backdrop', () => {
    const overlay = { id: 'overlay' };
    const textarea = { id: 'textarea' };
    // Resizing a text box or selecting text and letting go outside the dialog.
    assert.equal(isBackdropDismissClick(overlay, textarea, overlay), false);
});

test('isBackdropDismissClick ignores clicks inside the dialog and clicks without a recorded press', () => {
    const overlay = { id: 'overlay' };
    const button = { id: 'button' };
    assert.equal(isBackdropDismissClick(overlay, overlay, button), false);
    assert.equal(isBackdropDismissClick(overlay, button, button), false);
    assert.equal(isBackdropDismissClick(overlay, null, overlay), false);
    assert.equal(isBackdropDismissClick(null, null, null), false);
});

// ===== Auto refresh =====

test('autoRefreshOptions offers Off, the presets and a custom interval', () => {
    const options = autoRefreshOptions(0);
    assert.deepEqual(options.map((o: any) => o.value), [...AUTO_REFRESH_PRESETS.map(String), 'custom']);
    assert.deepEqual(options.map((o: any) => o.label), [
        'Off', 'Every 1 s', 'Every 5 s', 'Every 10 s', 'Every 30 s', 'Every 1 min', 'Every 5 min', 'Custom interval'
    ]);
});

test('autoRefreshOptions lists a custom interval in use in order of length', () => {
    const options = autoRefreshOptions(90);
    assert.deepEqual(options.map((o: any) => o.value), ['0', '1', '5', '10', '30', '60', '90', '300', 'custom']);
    assert.equal(options[6].label, 'Every 1 min 30 s');
    assert.equal(autoRefreshOptions(30).length, AUTO_REFRESH_PRESETS.length + 1, 'a preset is not listed twice');
});

test('autoRefreshLoadPlan reloads at least one page of the last query', () => {
    assert.deepEqual(
        autoRefreshLoadPlan({ currentSql: 'SELECT * FROM t', loadedRows: 12, pageSize: 50 }),
        { sql: 'SELECT * FROM t LIMIT 50 OFFSET 0', limit: 50 }
    );
});

test('autoRefreshLoadPlan keeps the rows fetched with More', () => {
    assert.deepEqual(
        autoRefreshLoadPlan({ currentSql: 'SELECT * FROM t', loadedRows: 150, pageSize: 50 }),
        { sql: 'SELECT * FROM t LIMIT 150 OFFSET 0', limit: 150 }
    );
});

test('autoRefreshLoadPlan reloads every row after All', () => {
    assert.deepEqual(
        autoRefreshLoadPlan({ currentSql: 'SELECT * FROM t', loadedRows: 1234, allLoaded: true, pageSize: 50 }),
        { sql: 'SELECT * FROM t', limit: null }
    );
});

test('autoRefreshLoadPlan runs a query with its own LIMIT exactly as written', () => {
    assert.deepEqual(
        autoRefreshLoadPlan({ currentSql: 'SELECT * FROM t', userPaged: true, lastRawSql: 'SELECT * FROM t LIMIT 10', loadedRows: 10, pageSize: 50 }),
        { sql: 'SELECT * FROM t LIMIT 10', limit: null }
    );
});

test('autoRefreshPauseReason lets a due refresh run when nothing is in the way', () => {
    assert.equal(autoRefreshPauseReason({ hasQuery: true, visible: true, pendingChanges: false, busy: false }), '');
});

test('autoRefreshPauseReason pauses for a hidden tab, unsaved edits and a busy grid', () => {
    assert.equal(autoRefreshPauseReason({ hasQuery: false, visible: true }), 'noQuery');
    assert.equal(autoRefreshPauseReason({ hasQuery: true, visible: false, pendingChanges: true, busy: true }), 'hidden');
    assert.equal(autoRefreshPauseReason({ hasQuery: true, visible: true, pendingChanges: true, busy: true }), 'pendingChanges');
    assert.equal(autoRefreshPauseReason({ hasQuery: true, visible: true, pendingChanges: false, busy: true }), 'busy');
});

test('editHistoryHasGridEdits tells grid edits from query-text changes', () => {
    const clean = { modified: new Map(), deleted: new Set(), inserted: [], duplicated: [], invalid: new Map(), query: 'SELECT 1' };
    assert.equal(editHistoryHasGridEdits([clean, { ...clean, query: 'SELECT 2' }]), false);
    assert.equal(editHistoryHasGridEdits([clean, { ...clean, modified: new Map([['0:name', 'x']]) }]), true);
    assert.equal(editHistoryHasGridEdits([{ ...clean, deleted: new Set([3]) }]), true);
    assert.equal(editHistoryHasGridEdits([{ ...clean, inserted: [{ row: {}, anchor: null }] }]), true);
    assert.equal(editHistoryHasGridEdits([{ ...clean, duplicated: [{ row: {}, anchor: 0 }] }]), true);
    assert.equal(editHistoryHasGridEdits([]), false);
    assert.equal(editHistoryHasGridEdits(undefined), false);
});

test('recordScrollTailHeight leaves room to scroll the last field up to where the first one starts', () => {
    // 600px body with 8px padding top and bottom, last field 60px tall.
    assert.equal(recordScrollTailHeight(600, 8, 8, 60), 524);
});

test('recordScrollTailHeight lets the last field reach the top: max scrollTop equals its offset', () => {
    const clientHeight = 500, padTop = 8, padBottom = 8, rowHeights = [40, 40, 120, 52];
    const tail = recordScrollTailHeight(clientHeight, padTop, padBottom, rowHeights[rowHeights.length - 1]);
    const rowsTotal = rowHeights.reduce((a, b) => a + b, 0);
    const scrollHeight = padTop + rowsTotal + tail + padBottom;
    const lastRowOffset = rowsTotal - rowHeights[rowHeights.length - 1];
    assert.equal(scrollHeight - clientHeight, lastRowOffset);
});

test('recordScrollTailHeight adds no space when the last field fills the visible area', () => {
    assert.equal(recordScrollTailHeight(300, 8, 8, 284), 0);
    assert.equal(recordScrollTailHeight(300, 8, 8, 500), 0);
});

test('recordScrollTailHeight adds no space while the dialog is hidden or measures are missing', () => {
    assert.equal(recordScrollTailHeight(0, 8, 8, 40), 0);
    assert.equal(recordScrollTailHeight(400, NaN, NaN, undefined), 400);
});

test('recordScrollTailHeight returns whole pixels', () => {
    assert.equal(recordScrollTailHeight(600.6, 8, 8, 60.2), 524);
});

// ===== 2.1.5: clickable connection badge =====

test('buildConnectionBadge prompts to select when no connection is known', () => {
    const badge = buildConnectionBadge('', '');
    assert.equal(badge.text, 'Select Connection');
    assert.equal(badge.warn, false);
    assert.match(badge.title, /choose a database connection/i);
});

test('buildConnectionBadge shows the active connection and a switch hint', () => {
    const badge = buildConnectionBadge('prod', 'prod');
    assert.equal(badge.text, 'prod');
    assert.equal(badge.warn, false);
    assert.match(badge.title, /click to switch connection/i);
});

test('buildConnectionBadge warns when the active connection differs from the loaded one', () => {
    const badge = buildConnectionBadge('prod', 'staging');
    assert.match(badge.text, /prod/);
    assert.match(badge.text, /staging/);
    assert.equal(badge.warn, true);
    assert.match(badge.title, /click to switch connection/i);
});

test('buildConnectionBadge falls back to the current connection when no load is recorded', () => {
    const badge = buildConnectionBadge('', 'prod');
    assert.equal(badge.text, '(none)');
    assert.equal(badge.warn, false);
});

// ===== 3.4.0: the database session of a Data Viewer =====

test('buildSessionBadge names a session of its own and when it connects', () => {
    const badge = buildSessionBadge({ label: 'public.orders', own: true, sharedWith: 0, open: false, pid: null });
    assert.equal(badge.text, 'Own session');
    assert.equal(badge.open, false);
    assert.match(badge.title, /^Queries of this Data Viewer run on its own database session\. It connects with the next query\./);
    assert.match(badge.title, /Click to reset the session\.$/);
});

test('buildSessionBadge names the SQL file whose session is shared and the server process', () => {
    const badge = buildSessionBadge({ label: 'payroll.sql', own: false, sharedWith: 2, open: true, pid: 4711 });
    assert.equal(badge.text, 'Session: payroll.sql');
    assert.equal(badge.open, true);
    assert.match(badge.title, /session of "payroll\.sql", shared with 2 other tabs\. Connected as server process 4711\./);
    assert.match(badge.title, /SET or set_config stay until the session ends/);
});

test('buildSessionBadge speaks of one other tab in the singular', () => {
    const badge = buildSessionBadge({ label: 'public.orders', own: true, sharedWith: 1, open: true, pid: null });
    assert.match(badge.title, /own database session, shared with 1 other tab\. Connected\./);
});

test('buildSessionBadge shows nothing without a session', () => {
    assert.equal(buildSessionBadge(null), null);
    assert.equal(buildSessionBadge(undefined), null);
});

// ===== 2.1.5: filters can refine a custom query =====

test('canApplyQueryFilters is true whenever a query is shown in the query bar', () => {
    assert.equal(canApplyQueryFilters('SELECT * FROM public.users'), true);
    assert.equal(canApplyQueryFilters('SELECT 1'), true);
});

test('canApplyQueryFilters is false without a query', () => {
    assert.equal(canApplyQueryFilters(''), false);
    assert.equal(canApplyQueryFilters('   '), false);
    assert.equal(canApplyQueryFilters(undefined), false);
});

// ===== 2.2.2: table-bound actions are hidden in the custom-query view =====

test('canManageTableMetadata is true for an editable standard table view', () => {
    assert.equal(canManageTableMetadata('public', 'users', false), true);
});

test('canManageTableMetadata is false for a read-only custom-query result', () => {
    assert.equal(canManageTableMetadata('', '', true), false);
    assert.equal(canManageTableMetadata('public', 'users', true), false);
});

test('canManageTableMetadata is false when schema or table is unknown', () => {
    assert.equal(canManageTableMetadata('', '', false), false);
    assert.equal(canManageTableMetadata('public', '', false), false);
    assert.equal(canManageTableMetadata('', 'users', false), false);
});

test('defaultInsertTableName keeps a known table reference', () => {
    assert.equal(defaultInsertTableName('public.users'), 'public.users');
    assert.equal(defaultInsertTableName('"Public"."Users"'), '"Public"."Users"');
});

test('defaultInsertTableName falls back when there is no source table', () => {
    assert.equal(defaultInsertTableName(''), 'exported_data');
    assert.equal(defaultInsertTableName(undefined), 'exported_data');
});

// ===== a cell value edited in an editor tab =====

test('cellEditorTargetState applies a saved value to an editable cell', () => {
    assert.equal(cellEditorTargetState(true, true, true), 'apply');
});

test('cellEditorTargetState reports a cell that is gone as stale', () => {
    assert.equal(cellEditorTargetState(false, true, true), 'stale');
    assert.equal(cellEditorTargetState(true, false, true), 'stale');
    assert.equal(cellEditorTargetState(false, false, false), 'stale');
});

test('cellEditorTargetState refuses to write back into a read-only cell', () => {
    assert.equal(cellEditorTargetState(true, true, false), 'readonly');
});

// ===== 3.2.0: Group Edit — generate UPDATE/DELETE from the current query =====

test('parseTableRefAlias splits a schema-qualified table and its alias', () => {
    assert.deepEqual(
        parseTableRefAlias('public.orders o'),
        { ref: 'public.orders', alias: 'o', tableName: 'orders' }
    );
});

test('parseTableRefAlias understands the AS keyword', () => {
    assert.deepEqual(
        parseTableRefAlias('public.orders AS o'),
        { ref: 'public.orders', alias: 'o', tableName: 'orders' }
    );
});

test('parseTableRefAlias leaves the alias empty when there is none', () => {
    assert.deepEqual(
        parseTableRefAlias('orders'),
        { ref: 'orders', alias: '', tableName: 'orders' }
    );
});

test('unqualifiedTableName strips the schema and the surrounding quotes', () => {
    assert.equal(unqualifiedTableName('public.orders'), 'orders');
    assert.equal(unqualifiedTableName('"My Schema"."My Table"'), 'My Table');
    assert.equal(unqualifiedTableName('orders'), 'orders');
});

test('findTopLevelOn locates the join ON and ignores an ON inside a subquery', () => {
    const body = 'customers c ON o.cust_id = c.id';
    assert.equal(body.slice(findTopLevelOn(body) + 2).trim(), 'o.cust_id = c.id');
    assert.equal(findTopLevelOn('customers c'), -1);
    // An ON inside a parenthesized sub-select is not the join's own ON.
    const nested = '(SELECT 1 FROM x JOIN y ON x.a = y.a) s ON s.a = t.a';
    assert.equal(nested.slice(findTopLevelOn(nested) + 2).trim(), 's.a = t.a');
});

test('parseGroupEditQuery returns null for a non-SELECT or a set operation', () => {
    assert.equal(parseGroupEditQuery('UPDATE t SET a = 1'), null);
    assert.equal(parseGroupEditQuery('SELECT 1'), null);
    assert.equal(parseGroupEditQuery('SELECT * FROM a UNION SELECT * FROM b'), null);
    assert.equal(parseGroupEditQuery('SELECT * FROM t -- comment'), null);
});

test('parseGroupEditQuery extracts base table, alias and WHERE', () => {
    const parsed = parseGroupEditQuery('SELECT o.id FROM public.orders o WHERE o.status = 1');
    assert.equal(parsed.base.ref, 'public.orders');
    assert.equal(parsed.base.alias, 'o');
    assert.equal(parsed.base.tableName, 'orders');
    assert.deepEqual(parsed.joins, []);
    assert.equal(parsed.where, 'o.status = 1');
    assert.equal(parsed.outerJoin, false);
});

test('parseGroupEditQuery captures joins with their ON conditions', () => {
    const parsed = parseGroupEditQuery(
        'SELECT o.id FROM orders o JOIN customers c ON o.cust_id = c.id WHERE c.region = 1'
    );
    assert.equal(parsed.joins.length, 1);
    assert.deepEqual(parsed.joins[0], { ref: 'customers', alias: 'c', on: 'o.cust_id = c.id' });
    assert.equal(parsed.where, 'c.region = 1');
});

test('parseGroupEditQuery flags an outer join', () => {
    const parsed = parseGroupEditQuery('SELECT o.id FROM orders o LEFT JOIN customers c ON o.cust_id = c.id');
    assert.equal(parsed.outerJoin, true);
});

test('buildGroupEditWhere combines join conditions and the original WHERE', () => {
    const parsed = parseGroupEditQuery(
        'SELECT o.id FROM orders o JOIN customers c ON o.cust_id = c.id WHERE c.region = 1'
    );
    assert.equal(buildGroupEditWhere(parsed), '(o.cust_id = c.id) AND (c.region = 1)');
});

test('buildGroupEditWhere leaves a single condition unwrapped', () => {
    const parsed = parseGroupEditQuery('SELECT o.id FROM orders o WHERE o.status = 1');
    assert.equal(buildGroupEditWhere(parsed), 'o.status = 1');
});

test('buildGroupEditSql builds a single-table UPDATE with the given SET columns', () => {
    const parsed = parseGroupEditQuery('SELECT id FROM orders o WHERE o.status = 1');
    assert.equal(
        buildGroupEditSql('update', parsed, ['status', 'total'], (c: string) => c),
        'UPDATE orders o\nSET\n    status = NULL,\n    total = NULL\nWHERE o.status = 1;'
    );
});

test('buildGroupEditSql builds a single-table DELETE reflecting the WHERE', () => {
    const parsed = parseGroupEditQuery('SELECT id FROM orders o WHERE o.status = 1');
    assert.equal(
        buildGroupEditSql('delete', parsed, [], (c: string) => c),
        'DELETE FROM orders o\nWHERE o.status = 1;'
    );
});

test('buildGroupEditSql moves a join into FROM and the ON into WHERE for an UPDATE', () => {
    const parsed = parseGroupEditQuery(
        'SELECT o.id FROM orders o JOIN customers c ON o.cust_id = c.id WHERE c.region = 1'
    );
    assert.equal(
        buildGroupEditSql('update', parsed, ['status'], (c: string) => c),
        'UPDATE orders o\nSET\n    status = NULL\nFROM customers c\nWHERE (o.cust_id = c.id) AND (c.region = 1);'
    );
});

test('buildGroupEditSql moves a join into USING for a DELETE', () => {
    const parsed = parseGroupEditQuery(
        'SELECT o.id FROM orders o JOIN customers c ON o.cust_id = c.id WHERE c.region = 1'
    );
    assert.equal(
        buildGroupEditSql('delete', parsed, [], (c: string) => c),
        'DELETE FROM orders o\nUSING customers c\nWHERE (o.cust_id = c.id) AND (c.region = 1);'
    );
});

test('buildGroupEditSql seeds an empty SET list with a placeholder comment', () => {
    const parsed = parseGroupEditQuery('SELECT id FROM orders o');
    assert.equal(
        buildGroupEditSql('update', parsed, [], (c: string) => c),
        'UPDATE orders o\nSET\n    -- add columns to update, e.g. <column> = NULL;'
    );
});

test('buildGroupEditSql warns when an outer join was flattened', () => {
    const parsed = parseGroupEditQuery('SELECT o.id FROM orders o LEFT JOIN customers c ON o.cust_id = c.id');
    const sql = buildGroupEditSql('delete', parsed, [], (c: string) => c);
    assert.ok(sql.startsWith('-- Note: an outer join was flattened into USING/WHERE'), sql);
});




// ===== 3.5.3: More and All leave the loaded rows usable =====

test('dataLoadingLabel names what is being loaded', () => {
    assert.equal(dataLoadingLabel(null), 'Loading data...');
    assert.equal(dataLoadingLabel(undefined), 'Loading data...');
    assert.equal(dataLoadingLabel(false), 'Loading data...');
    assert.equal(dataLoadingLabel('more'), 'Loading more rows...');
    assert.equal(dataLoadingLabel('all'), 'Loading all rows...');
});

test('appendMustWait holds new rows back while a cell is edited or the mouse is busy', () => {
    assert.equal(appendMustWait({}), false, 'an idle grid takes the rows at once');
    assert.equal(appendMustWait(undefined), false);
    for (const busy of ['editingCell', 'multiEdit', 'pointerHeld', 'rangeDragging', 'fillDragging', 'lineDrag', 'columnDrag']) {
        assert.equal(appendMustWait({ [busy]: true }), true, busy);
    }
});

test('appendedSelection keeps the selection on the rows it was on', () => {
    const positions = new Map([['row:2', 2], ['row:4', 7], ['insert:0', 0]]);
    const at = (key: string) => positions.get(key);
    assert.deepEqual(appendedSelection({ key: 'row:2', c: 0 }, { key: 'row:4', c: 1 }, at), {
        anchor: { r: 2, c: 0 },
        focus: { r: 7, c: 1 }
    }, 'a sort can move a row further down');
    assert.deepEqual(appendedSelection({ key: 'insert:0', c: 1 }, { key: 'insert:0', c: 1 }, at), {
        anchor: { r: 0, c: 1 },
        focus: { r: 0, c: 1 }
    });
});

test('appendedSelection drops a selection without corners or whose row is gone', () => {
    const at = (key: string) => (key === 'row:1' ? 1 : undefined);
    assert.equal(appendedSelection(null, null, at), null);
    assert.equal(appendedSelection({ key: 'row:1', c: 0 }, { key: 'row:9', c: 0 }, at), null);
});

test('More and All show the small indicator and veil nothing; a new run still veils the rows', () => {
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    const loading = js.slice(js.indexOf('function setDataLoading('), js.indexOf('// Show data loading spinner.'));
    assert.match(loading, /const veil = !!active && !append;/);
    assert.match(loading, /dataLoadingOverlay\.classList\.toggle\('visible', veil\)/);
    assert.match(loading, /dataLoadingText\.textContent = dataLoadingLabel\(active \? append : null\)/);
    const post = js.slice(js.indexOf('function postLoadRows('), js.indexOf('function endAppendWithoutRows('));
    assert.match(post, /setDataLoading\(true, appendRequest\.kind\)/);
    assert.match(post, /loadMoreBtn\.disabled = true;\s*loadAllBtn\.disabled = true;/, 'More and All wait for the page');
    const html = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.html'), 'utf8');
    assert.match(html, /<span class="loading-indicator" id="dataLoading"><span class="spinner"><\/span> <span id="dataLoadingText">Loading data\.\.\.<\/span><\/span>/);
});

test('a page of More or All keeps the header, the selection and an edit in progress', () => {
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    assert.match(js, /if \(msg\.append && !msg\.autoRefresh\) \{\s*receiveAppendedRows\(msg\);/);
    const loaded = js.slice(js.indexOf('function handleRowsLoaded('), js.indexOf('let fkLoaded = false;'));
    assert.match(loaded, /if \(appendView\) \{[\s\S]*?renderBody\(\);\s*restoreAppendView\(appendView\);\s*\} else \{\s*renderTable\(\);/);
    assert.match(js, /tableBody\.addEventListener\('focusout', \(\) => setTimeout\(flushPendingAppend, 0\)\)/);
    assert.match(js, /document\.addEventListener\('mouseup', \(\) => setTimeout\(flushPendingAppend, 0\)\)/);
});

test('a More or All that fails or brings nothing can be tried again from where it was', () => {
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    const end = js.slice(js.indexOf('function endAppendWithoutRows('), js.indexOf('// ===== Auto refresh'));
    assert.match(end, /currentOffset = appendRequest\.offset;\s*allLoaded = appendRequest\.allLoaded;/);
    assert.match(end, /updateRowCount\(\);/);
    assert.match(js, /case 'loadingFinished':[\s\S]{0,120}endAppendWithoutRows\(\);/);
    assert.match(js, /endAppendWithoutRows\(\);\s*showError\(msg\.text\);/);
    const run = js.slice(js.indexOf('function runQuery('), js.indexOf('function isDefaultQueryText('));
    assert.match(run, /appendRequest = null;\s*pendingAppendMessage = null;/, 'a new run forgets a page still on its way');
});
// ===== 3.5.4: the query box can be resized =====

test('normalizeQueryBoxHeight keeps a chosen height within one line and the limit, or follows the query', () => {
    assert.equal(normalizeQueryBoxHeight(100.6, 500), 101);
    assert.equal(normalizeQueryBoxHeight(5, 500), 24);
    assert.equal(normalizeQueryBoxHeight(900, 500), 500);
    for (const v of [null, undefined, '', 0, -1, 'abc']) assert.equal(normalizeQueryBoxHeight(v, 500), null);
});

test('queryBoxHeightForKey moves the height with the arrow keys and hands it back with Enter', () => {
    assert.equal(queryBoxHeightForKey('ArrowDown', 100, 500), 120);
    assert.equal(queryBoxHeightForKey('ArrowUp', 100, 500), 80);
    assert.equal(queryBoxHeightForKey('ArrowUp', 30, 500), 24);
    assert.equal(queryBoxHeightForKey('ArrowDown', 495, 500), 500);
    assert.equal(queryBoxHeightForKey('Enter', 100, 500), null);
    assert.equal(queryBoxHeightForKey('a', 100, 500), undefined);
});

test('the query bar has a drag handle whose height both the textarea and the editor follow', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.html'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.css'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    assert.match(html, /<div class="query-bar" id="queryBar">[\s\S]*?<div class="query-bar-resize" id="queryBarResize" role="separator"[^>]*tabindex="0"[^>]*title="[^"]+"><\/div>\s*<\/div>/);
    assert.match(css, /\.query-editor \{[^}]*height: calc\(var\(--query-box-height, var\(--query-editor-height, 24px\)\) \+ 2px\)/);
    assert.match(css, /\.query-bar-resize \{[^}]*cursor: row-resize;[^}]*z-index: var\(--z-sticky\);/);
    const size = js.slice(js.indexOf('function autoSizeQueryInput('), js.indexOf('// ===== Height of the query box'));
    assert.match(size, /if \(queryBoxHeight !== null\) \{\s*queryInput\.style\.height = \(queryBoxHeight \+ 2\) \+ 'px';/);
    assert.match(js, /queryBarResize\.addEventListener\('dblclick', \(\) => \{\s*applyQueryBoxHeight\(null\);\s*saveQueryBoxHeight\(\);/);
    assert.match(js, /function handleInit\(msg\) \{\s*applyQueryBoxHeight\(normalizeQueryBoxHeight\(msg\.queryBarHeight/);
    assert.match(js, /case 'queryBarHeightChanged':\s*applyQueryBoxHeight\(/);
});

// ===== 3.5.4: the query box shows what a filter or a sort changed =====

const ACTIVITY_BEFORE = [
    'SELECT',
    '  psa.pid,',
    '  psa.state',
    'FROM pg_stat_activity AS psa',
    '  --WHERE cardinality(pg_blocking_pids(psa.pid)) > 0',
    'ORDER BY query_start ASC'
].join('\n');

const litText = (after: string, change: any) => change.ranges.map((r: any) => after.slice(r.start, r.end));

test('queryTextChange lights up a new WHERE condition and nothing that only moved', () => {
    const after = ACTIVITY_BEFORE.replace('ORDER BY', "WHERE state::TEXT ILIKE '%active%'\nORDER BY");
    const change = queryTextChange(ACTIVITY_BEFORE, after);
    assert.deepEqual(litText(after, change), ["WHERE state::TEXT ILIKE '%active%'"]);
    assert.equal(change.focus, after.indexOf('WHERE state'));
});

test('queryTextChange lights up only the value of a changed filter', () => {
    const before = "SELECT *\nFROM t\nWHERE state ILIKE '%active%'\n  AND pid > 5";
    const after = "SELECT *\nFROM t\nWHERE state ILIKE '%idle%'\n  AND pid > 5";
    assert.deepEqual(litText(after, queryTextChange(before, after)), ["'%idle%'"]);
});

test('queryTextChange ignores a change of layout and lights up the added sort', () => {
    const before = 'SELECT a, b FROM t WHERE a = 1';
    const after = 'SELECT\n  a,\n  b\nFROM t\nWHERE a = 1\nORDER BY b DESC';
    assert.deepEqual(litText(after, queryTextChange(before, after)), ['ORDER BY b DESC']);
});

test('queryTextChange scrolls to where a removed filter was and lights nothing up', () => {
    const before = 'SELECT *\nFROM t\nWHERE a = 1\n  AND b = 2\nORDER BY a';
    const after = 'SELECT *\nFROM t\nWHERE a = 1\nORDER BY a';
    const change = queryTextChange(before, after);
    assert.deepEqual(change.ranges, []);
    assert.equal(change.focus, after.indexOf('ORDER BY'));
    assert.equal(queryTextChange(after, after), null);
});

test('the grid filters and sorts ask the query box to show their change', () => {
    const js = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.js'), 'utf8');
    assert.match(js, /setQueryTextAndRun\(assembleWhereQuery\(parsed, existing\), \{ highlight: true \}\)/);
    assert.match(js, /setQueryTextAndRun\(assembleWhereQuery\(parsed, clauses\), \{ highlight: true \}\)/);
    assert.match(js, /setQueryTextAndRun\(assembleOrderQuery\(parsed\.base, parts\), \{ highlight: true \}\)/);
    assert.match(js, /setQueryTextAndRun\(assembleOrderQuery\(parsed\.base, newOrder\), \{ highlight: true \}\)/);
    assert.match(js, /setQueryTextAndRun\(parsed\.base, \{ highlight: true \}\)/);
    const editor = fs.readFileSync(path.join(__dirname, '../../../src/webview/queryEditor.js'), 'utf8');
    assert.match(editor, /editor\.revealRangeInCenterIfOutsideViewport\(/);
    assert.match(editor, /inlineClassName: 'query-change-flash'/);
    const css = fs.readFileSync(path.join(__dirname, '../../../src/webview/tableView.css'), 'utf8');
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.query-editor \.query-change-flash \{\s*animation: none;/);
});
