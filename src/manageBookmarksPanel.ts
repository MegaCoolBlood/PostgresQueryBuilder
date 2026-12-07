import * as vscode from 'vscode';
import { SavedQueryStore, SavedQueryParameter, SavedQueryScope, PARAMETER_KINDS, isParameterKind, mergeParameters, normalizeTags, collectTags } from './savedQueryStore';
import { buildHtmlDocument, followActiveConnectionColor, WEBVIEW_ESCAPE_HTML_JS } from './webviewUtils';
import { getDateTimePickerAssets, icon } from './webviewAssets';
import { getErrorMessage } from './logger';
import { editSavedQueryTags } from './savedQueryTags';
import { confirmBulkAction } from './bulkActionConfirmation';

const QUERY_NOUN = { singular: 'query', plural: 'queries' };

/** Read a parameter list back from the webview's edit dialog. */
export function toParameters(raw: unknown): SavedQueryParameter[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const result: SavedQueryParameter[] = [];
    for (const p of raw) {
        const name = typeof p?.name === 'string' ? p.name.trim() : '';
        if (!name) {
            continue;
        }
        const param: SavedQueryParameter = {
            name,
            kind: isParameterKind(p?.kind) ? p.kind : 'text'
        };
        const label = typeof p?.label === 'string' ? p.label.trim() : '';
        if (label) {
            param.label = label;
        }
        // A NULL default replaces the default value; an identifier cannot be NULL.
        if (p?.defaultNull === true && param.kind !== 'identifier') {
            param.defaultNull = true;
        } else {
            const defaultValue = typeof p?.defaultValue === 'string' ? p.defaultValue : '';
            if (defaultValue !== '') {
                param.defaultValue = defaultValue;
            }
        }
        result.push(param);
    }
    return result;
}

/**
 * The existing tags offered while a tag is typed into the bookmark dialog:
 * tags the query does not carry yet that contain the typed text, ranked by how
 * they match — the whole tag starts with it, then one of its levels does
 * (`Monthly` finds `Reports/Monthly`), then it appears anywhere. Ties keep the
 * order of `allTags`. Nothing typed offers every remaining tag.
 *
 * Self-contained on purpose: its source is inlined into the webview script.
 */
export function rankTagSuggestions(allTags: string[], chosen: string[], typed: string, limit: number): string[] {
    const needle = String(typed || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const taken = new Set((chosen || []).map(t => String(t).toLowerCase()));
    const ranked: Array<{ tag: string; rank: number; index: number }> = [];
    (allTags || []).forEach((tag, index) => {
        const lower = String(tag).toLowerCase();
        if (taken.has(lower)) return;
        let rank = 0;
        if (needle) {
            if (lower.startsWith(needle)) rank = 0;
            else if (lower.split('/').some(level => level.startsWith(needle))) rank = 1;
            else if (lower.includes(needle)) rank = 2;
            else return;
        }
        ranked.push({ tag, rank, index });
    });
    ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
    return ranked.slice(0, limit).map(r => r.tag);
}

/** Statement a new bookmark starts from, handed over by the surface it came from. */
export interface BookmarkDraft {
    name: string;
    sql: string;
    schema?: string;
    table?: string;
}

export interface BookmarkDialogRequest {
    /** Open the dialog on this existing query. */
    id?: string;
    /** Edited Data Viewer SQL to preview without changing the bookmark until Save. */
    editSql?: string;
    /** Open the dialog on a new query seeded with this draft. */
    draft?: BookmarkDraft;
    /** Called once with the id of the query that was created or updated. */
    onSaved?: (id: string) => void;
}

/**
 * Edits the metadata of every bookmarked query in one place: where it is
 * stored, its name, the statement itself and the description, type and default
 * value of each of its `:name` placeholders. The same dialog creates a new
 * bookmark, so every surface that stores a query shows the same fields.
 */
export class ManageBookmarksPanel {
    public static readonly viewType = 'postgresManageBookmarks';
    private static current: ManageBookmarksPanel | undefined;

    static show(store: SavedQueryStore, request?: BookmarkDialogRequest): void {
        const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
        if (ManageBookmarksPanel.current) {
            ManageBookmarksPanel.current.panel.reveal(column);
            ManageBookmarksPanel.current.refresh();
        } else {
            const panel = vscode.window.createWebviewPanel(
                ManageBookmarksPanel.viewType,
                'Bookmarked Queries',
                column,
                { enableScripts: true, retainContextWhenHidden: true }
            );
            ManageBookmarksPanel.current = new ManageBookmarksPanel(panel, store);
        }
        if (request) {
            ManageBookmarksPanel.current.requestDialog(request);
        }
    }

    private readonly disposables: vscode.Disposable[] = [];
    private ready = false;
    private pendingDialog: Record<string, unknown> | undefined;
    private onSaved: ((id: string) => void) | undefined;
    private draftScope: { schema?: string; table?: string } = {};

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private readonly store: SavedQueryStore
    ) {
        this.panel.webview.html = this.getHtml(this.panel.webview);
        followActiveConnectionColor(this.panel);
        this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

        this.panel.webview.onDidReceiveMessage(async (msg) => {
            try {
                switch (msg.command) {
                    case 'ready':
                        this.ready = true;
                        this.refresh();
                        break;
                    case 'setScope': {
                        const ids: string[] = Array.isArray(msg.ids) ? msg.ids : [];
                        const scope: SavedQueryScope = msg.scope === 'workspace' ? 'workspace' : 'global';
                        if (!await confirmBulkAction(scope === 'workspace' ? 'toWorkspace' : 'toPersonal', ids.length, QUERY_NOUN)) break;
                        let blocked = 0;
                        for (const id of ids) {
                            if (!await this.store.move(id, scope) && this.store.get(id)?.scope !== scope) {
                                blocked++;
                            }
                        }
                        if (blocked) {
                            vscode.window.showWarningMessage(
                                `${blocked} quer${blocked === 1 ? 'y' : 'ies'} could not be shared: no workspace folder is open.`
                            );
                        }
                        break;
                    }
                    case 'delete': {
                        const ids: string[] = Array.isArray(msg.ids) ? msg.ids : [];
                        if (!await confirmBulkAction('delete', ids.length, QUERY_NOUN)) break;
                        for (const id of ids) {
                            await this.store.delete(id);
                        }
                        break;
                    }
                    case 'editTags': {
                        const ids: string[] = Array.isArray(msg.ids) ? msg.ids.map(String) : [];
                        await editSavedQueryTags(this.store, ids);
                        break;
                    }
                    case 'updateQuery': {
                        const id: string = msg.id;
                        const updates = msg.updates || {};
                        const scope: SavedQueryScope = updates.scope === 'workspace' ? 'workspace' : 'global';
                        const parameters = toParameters(updates.parameters);
                        const patch: { name?: string; sql?: string; parameters: SavedQueryParameter[]; tags?: string[] } = { parameters };
                        if (updates.tags !== undefined) {
                            patch.tags = normalizeTags(updates.tags);
                        }
                        const sql = typeof updates.sql === 'string' ? updates.sql.trim() : '';
                        if (sql && sql !== this.store.get(id)?.sql) {
                            patch.sql = sql;
                            // The placeholders may have changed with the statement.
                            patch.parameters = mergeParameters(sql, parameters);
                        }
                        if (typeof updates.name === 'string' && updates.name.trim()) {
                            patch.name = updates.name.trim();
                        }
                        await this.store.update(id, patch);
                        if (this.store.get(id)?.scope !== scope && !await this.store.move(id, scope)) {
                            vscode.window.showWarningMessage(
                                'The query could not be shared with the workspace: no workspace folder is open.'
                            );
                        }
                        this.reportSaved(id);
                        break;
                    }
                    case 'createQuery': {
                        const updates = msg.updates || {};
                        const name = typeof updates.name === 'string' ? updates.name.trim() : '';
                        const sql = typeof updates.sql === 'string' ? updates.sql.trim() : '';
                        if (!name || !sql) {
                            vscode.window.showErrorMessage('A bookmarked query needs a name and a statement.');
                            break;
                        }
                        const scope: SavedQueryScope = updates.scope === 'workspace' ? 'workspace' : 'global';
                        const created = await this.store.add({
                            name,
                            sql,
                            parameters: mergeParameters(sql, toParameters(updates.parameters)),
                            schema: this.draftScope.schema,
                            table: this.draftScope.table,
                            tags: normalizeTags(updates.tags)
                        }, scope);
                        if (this.store.get(created.id)?.scope !== scope) {
                            vscode.window.showWarningMessage(
                                `"${name}" was bookmarked personally: no workspace folder is open to share it with.`
                            );
                        }
                        this.reportSaved(created.id);
                        break;
                    }
                    case 'editInEditor':
                        await vscode.commands.executeCommand('postgresQueryBuilder.editSavedQuerySql', msg.id);
                        break;
                    case 'openFile': {
                        const uri = this.store.getWorkspaceFileUri();
                        if (!uri || !this.store.hasWorkspaceFile()) {
                            vscode.window.showInformationMessage(
                                'No workspace file yet. Move a query to the workspace scope to create it.'
                            );
                            break;
                        }
                        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
                        break;
                    }
                }
            } catch (err: unknown) {
                vscode.window.showErrorMessage(`Bookmarked Queries: ${getErrorMessage(err)}`);
            }
        }, null, this.disposables);

        this.disposables.push(this.store.onDidChange(() => this.refresh()));
    }

    /** Queue the dialog; the webview can only open it once it has the query list. */
    private requestDialog(request: BookmarkDialogRequest): void {
        this.onSaved = request.onSaved;
        this.draftScope = { schema: request.draft?.schema, table: request.draft?.table };
        const sql = request.draft?.sql ?? '';
        // A new bookmark defaults to the workspace when the user configured it,
        // so it can be committed to git without changing the scope every time.
        const defaultWorkspace = vscode.workspace.getConfiguration('postgresQueryBuilder')
            .get<boolean>('newBookmarksToWorkspace', false);
        this.pendingDialog = request.id
            ? { command: 'openDialog', mode: 'edit', id: request.id, ...(request.editSql ? { sql: request.editSql } : {}) }
            : {
                command: 'openDialog',
                mode: 'create',
                draft: {
                    name: request.draft?.name ?? '',
                    sql,
                    parameters: mergeParameters(sql, []),
                    scope: defaultWorkspace ? 'workspace' : 'global'
                }
            };
        if (this.ready) {
            this.flushDialog();
        }
    }

    private flushDialog(): void {
        const message = this.pendingDialog;
        this.pendingDialog = undefined;
        if (message) {
            this.panel.webview.postMessage(message);
        }
    }

    /** Hand the id of the stored query to whoever asked for the dialog, once. */
    private reportSaved(id: string): void {
        const notify = this.onSaved;
        this.onSaved = undefined;
        this.draftScope = {};
        notify?.(id);
    }

    private refresh(): void {
        const all = this.store.getAll();
        const queries = all.map(q => ({
            id: q.id,
            name: q.name,
            scope: q.scope,
            schema: q.schema,
            table: q.table,
            tags: q.tags ?? [],
            parameters: Array.isArray(q.parameters) ? q.parameters : [],
            sql: q.sql,
            preview: q.sql.replace(/\s+/g, ' ').trim()
        }));
        const fileUri = this.store.getWorkspaceFileUri();
        const filePath = fileUri ? vscode.workspace.asRelativePath(fileUri) : '';
        this.panel.webview.postMessage({ command: 'queriesLoaded', queries, filePath, allTags: collectTags(all) });
        this.flushDialog();
    }

    private dispose(): void {
        ManageBookmarksPanel.current = undefined;
        this.panel.dispose();
        while (this.disposables.length) {
            try { this.disposables.pop()?.dispose(); } catch { /* ignore */ }
        }
    }

    private getHtml(webview: vscode.Webview): string {
        const styles = `
        body { padding: var(--sp-3) var(--sp-4); }
        h2 { margin: 0 0 var(--sp-2) 0; font-size: var(--fs-lg); }
        .hint { margin-bottom: var(--sp-3); }
        .file-info { font-size: var(--fs-xs); color: var(--c-muted); margin-bottom: var(--sp-3); }
        .file-info code { background: var(--c-code-bg); padding: 1px var(--sp-1); border-radius: var(--radius); }
        .toolbar { margin-bottom: var(--sp-2); padding-bottom: var(--sp-2); border-bottom: 1px solid var(--c-border); }
        .toolbar input[type="text"] { flex: 1 1 200px; min-width: 160px; }
        .selection-info { font-size: var(--fs-sm); color: var(--c-muted); margin-left: auto; }
        thead th { position: sticky; top: 0; z-index: var(--z-sticky); }
        tbody td { vertical-align: top; }
        tbody tr:hover { background: var(--c-hover); }
        tbody tr.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
        .badge { margin-left: var(--sp-1); }
        .badge-workspace { background: var(--vscode-gitDecoration-addedResourceForeground, var(--c-success)); color: var(--c-bg); }
        .badge-personal { background: var(--c-muted); color: var(--c-bg); }
        .empty { padding: var(--sp-6); text-align: center; color: var(--c-muted); }
        .sub { font-size: var(--fs-xs); color: var(--c-muted); margin-top: 2px; }
        .sub em { font-style: italic; }
        .muted { color: var(--c-muted); }
        .push-right { margin-left: auto; }
        /* Edit dialog */
        .dlg { width: 640px; }
        .dlg fieldset { border: 1px solid var(--c-border); border-radius: var(--radius); margin: 0 0 var(--sp-3) 0; padding: var(--sp-2) var(--sp-3); }
        .dlg legend { padding: 0 var(--sp-1); font-size: var(--fs-xs); color: var(--c-muted); }
        .dlg-grid { display: grid; grid-template-columns: 90px 1fr; gap: var(--sp-2); align-items: center; }
        .dlg-grid label { font-size: var(--fs-sm); color: var(--c-muted); }
        .dlg input[type="text"], .dlg select { width: 100%; }
        .dlg-row { display: flex; gap: var(--sp-2); align-items: center; margin-top: var(--sp-2); }
        .dlg-row label { font-size: var(--fs-sm); }
        .param-head, .param-row { display: grid; grid-template-columns: 110px 100px minmax(120px, 1.4fr) minmax(100px, 1fr) auto; gap: var(--sp-1); align-items: center; }
        .param-head { font-size: var(--fs-xs); color: var(--c-muted); margin-bottom: var(--sp-1); }
        .param-row { margin-top: var(--sp-1); }
        .param-name { font-size: var(--fs-sm); overflow: hidden; text-overflow: ellipsis; }
        .param-default { display: flex; min-width: 0; }
        .param-default input[type="text"] { flex: 1; min-width: 0; }
        .param-null { display: inline-flex; align-items: center; gap: 2px; font-size: var(--fs-sm); }
        .dlg textarea { width: 100%; min-height: 140px; resize: vertical; }
        .legend-row { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: var(--sp-1); }
        .legend-row span { font-size: var(--fs-xs); color: var(--c-muted); }
        /* Tags: chips in the table and in the dialog's tag field */
        .tag-chip { display: inline-flex; align-items: center; gap: 2px; margin: 0 var(--sp-1) 2px 0; }
        .tag-chip .tag-remove { padding: 0; border: none; background: none; color: inherit; cursor: pointer; line-height: 1; }
        .tag-field { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-1); }
        .tag-field input[type="text"] { flex: 1 1 140px; width: auto; min-width: 120px; }
        /* Suggestions for the tag being typed; in the flow, so the scrolling dialog body cannot clip it. */
        .tag-suggest { grid-column: 2; list-style: none; margin: 0; padding: 2px 0; max-height: 168px; overflow-y: auto; border: 1px solid var(--c-border); border-radius: var(--radius); background: var(--c-surface); }
        .tag-suggest[hidden] { display: none; }
        .tag-suggest li { padding: 2px var(--sp-2); font-size: var(--fs-sm); cursor: pointer; }
        .tag-suggest li.active { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
        .tag-suggest li .muted { margin-left: var(--sp-1); }
        .tag-hint { grid-column: 2; font-size: var(--fs-xs); color: var(--c-muted); }
        /* Validation message of the dialog; webviews have no modal dialogs. */
        .dlg-error { margin-right: auto; align-self: center; font-size: var(--fs-sm); color: var(--c-danger); }`;
        const body = `
    <h2>Bookmarked Queries</h2>
    <div class="hint">Manage where a query is stored and what its placeholders mean. Select entries and change their scope to share them with the team (Workspace) or keep them private (Personal). The statement itself is edited with "Edit Bookmarked Query SQL".</div>
    <div class="file-info" id="fileInfo"></div>

    <div class="toolbar">
        <input type="text" id="filter" placeholder="Filter: name, tag, table, placeholder..." />
        <button class="btn btn-sm" id="selectAll">Select all</button>
        <button class="btn btn-sm" id="selectNone">Clear</button>
        <button class="btn btn-sm" id="invert">Invert</button>
        <button class="btn btn-sm" id="selectPersonal">Personal</button>
        <button class="btn btn-sm" id="selectWorkspace">Workspace</button>
        <span class="selection-info" id="selInfo">0 selected</span>
    </div>
    <div class="toolbar">
        <button class="btn btn-primary" id="moveWorkspace" title="Move the selected queries to the workspace file (will be committed to git)">${icon('goto')}To Workspace</button>
        <button class="btn" id="movePersonal" title="Move the selected queries to your personal store (not shared)">${icon('goto')}To Personal</button>
        <button class="btn" id="editTagsSel" title="Add or remove tags of the selected queries">${icon('tag')}Edit Tags</button>
        <button class="btn btn-danger" id="deleteSel" title="Delete the selected queries">${icon('trash')}Delete</button>
        <button class="btn push-right" id="openFile" title="Open the workspace file the shared queries live in">${icon('edit')}Open workspace file</button>
    </div>

    <table id="tbl">
        <thead>
            <tr>
                <th style="width:24px;"><input type="checkbox" id="headerCheckbox" /></th>
                <th>Scope</th>
                <th>Name</th>
                <th>Tags</th>
                <th>Source</th>
                <th>Placeholders</th>
                <th style="width:60px;"></th>
            </tr>
        </thead>
        <tbody id="tbody"></tbody>
    </table>
    <div class="empty" id="emptyMsg" style="display:none;">No bookmarked queries yet.</div>

    <!-- Bookmark dialog, used for a new query as well as for an existing one -->
    <div class="dlg-overlay" id="editOverlay">
        <div class="dlg">
            <div class="dlg-header">
                <span id="editTitle">Edit Bookmarked Query</span>
                <button class="btn btn-ghost btn-icon" id="editClose" title="Close">${icon('close')}</button>
            </div>
            <div class="dlg-body">
                <fieldset>
                    <legend>Query</legend>
                    <div class="dlg-grid">
                        <label for="editName">Name</label><input type="text" id="editName" />
                        <label for="editTagInput">Tags</label>
                        <div class="tag-field" id="editTags">
                            <input type="text" id="editTagInput" autocomplete="off" role="combobox" aria-autocomplete="list" aria-controls="tagSuggest" aria-expanded="false" placeholder="Add a tag (use / to nest)" />
                        </div>
                        <ul class="tag-suggest" id="tagSuggest" role="listbox" hidden></ul>
                        <div class="tag-hint">Enter or Tab takes the highlighted tag, ↑ ↓ choose, a comma keeps exactly what you typed.</div>
                    </div>
                    <div class="dlg-row">
                        <input type="checkbox" id="editShare" />
                        <label for="editShare" title="Store this query in the workspace file so it can be committed to git">Share with workspace (commit to git)</label>
                    </div>
                </fieldset>
                <fieldset>
                    <legend>Statement</legend>
                    <div class="legend-row">
                        <span>Placeholders are written as :name and are reconciled when you save.</span>
                        <button class="btn btn-sm push-right" id="editInEditor" title="Open this statement in an editor tab with syntax highlighting and formatting">${icon('goto')}Edit in editor</button>
                    </div>
                    <textarea id="editSql" class="mono" spellcheck="false"></textarea>
                </fieldset>
                <fieldset>
                    <legend>Placeholders</legend>
                    <div class="param-head">
                        <span>Placeholder</span>
                        <span>Type</span>
                        <span>Description</span>
                        <span>Default value</span>
                        <span></span>
                    </div>
                    <div id="editParams"></div>
                    <div class="sub" id="noParams" style="display:none;">This query takes no placeholders. Write <em>:name</em> in the statement to add one.</div>
                </fieldset>
            </div>
            <div class="dlg-footer">
                <span class="dlg-error" id="editError" role="alert" hidden></span>
                <button class="btn btn-primary" id="editSave">${icon('check')}<span id="editSaveLabel">Save</span></button>
                <button class="btn" id="editCancel">Cancel</button>
            </div>
        </div>
    </div>

`;
        const picker = getDateTimePickerAssets();
        const script = `${picker.script}
        ${WEBVIEW_ESCAPE_HTML_JS}

        const KINDS = ${JSON.stringify(PARAMETER_KINDS)};
        const rankTagSuggestions = ${rankTagSuggestions.toString()};
        const vscode = acquireVsCodeApi();
        let queries = [];
        let filtered = [];
        let selected = new Set();
        let allTags = [];

        function tagChips(tags, removable) {
            return (tags || []).map(t =>
                '<span class="badge tag-chip" data-tag="' + escapeHtml(t) + '">' + escapeHtml(t)
                + (removable ? '<button class="tag-remove" title="Remove this tag">\\u00d7</button>' : '')
                + '</span>'
            ).join('');
        }

        const tbody = document.getElementById('tbody');
        const emptyMsg = document.getElementById('emptyMsg');
        const filterInput = document.getElementById('filter');
        const selInfo = document.getElementById('selInfo');
        const headerCheckbox = document.getElementById('headerCheckbox');
        const fileInfo = document.getElementById('fileInfo');

        function describeParam(p) {
            let text = ':' + escapeHtml(p.name) + ' <span class="muted">(' + escapeHtml(p.kind || 'text') + ')</span>';
            if (p.label) text += ' — ' + escapeHtml(p.label);
            if (p.defaultNull) text += ' <span class="muted">= NULL</span>';
            else if (p.defaultValue) text += ' <span class="muted">= ' + escapeHtml(p.defaultValue) + '</span>';
            return text;
        }

        function render() {
            const q = filterInput.value.trim().toLowerCase();
            filtered = q ? queries.filter(item => {
                const hay = [item.name, item.schema || '', item.table || '']
                    .concat(item.tags || [])
                    .concat(item.parameters.map(p => p.name + ' ' + (p.label || '')))
                    .join(' ').toLowerCase();
                return hay.includes(q);
            }) : queries.slice();
            if (filtered.length === 0) {
                tbody.innerHTML = '';
                emptyMsg.style.display = 'block';
                emptyMsg.textContent = queries.length === 0 ? 'No bookmarked queries yet.' : 'No queries match the filter.';
            } else {
                emptyMsg.style.display = 'none';
                tbody.innerHTML = filtered.map(item => {
                    const isSel = selected.has(item.id);
                    const scopeBadge = item.scope === 'workspace'
                        ? '<span class="badge badge-workspace">Workspace</span>'
                        : '<span class="badge badge-personal">Personal</span>';
                    const source = (item.schema && item.table)
                        ? escapeHtml(item.schema) + '.' + escapeHtml(item.table)
                        : '<span class="muted">—</span>';
                    const params = item.parameters.length
                        ? item.parameters.map(p => '<div class="sub">' + describeParam(p) + '</div>').join('')
                        : '<span class="muted">—</span>';
                    return '<tr class="' + (isSel ? 'selected' : '') + '" data-id="' + escapeHtml(item.id) + '">'
                        + '<td><input type="checkbox" class="row-cb"' + (isSel ? ' checked' : '') + ' /></td>'
                        + '<td>' + scopeBadge + '</td>'
                        + '<td>' + escapeHtml(item.name) + '<div class="sub mono">' + escapeHtml(item.preview.slice(0, 80)) + '</div></td>'
                        + '<td>' + ((item.tags || []).length ? tagChips(item.tags, false) : '<span class="muted">—</span>') + '</td>'
                        + '<td class="mono">' + source + '</td>'
                        + '<td>' + params + '</td>'
                        + '<td><button class="btn btn-sm edit-btn" title="Edit this query">${icon('edit')}Edit</button></td>'
                        + '</tr>';
                }).join('');
            }
            updateSelInfo();
        }

        function updateSelInfo() {
            const visIds = filtered.map(item => item.id);
            const visSel = visIds.filter(id => selected.has(id)).length;
            selInfo.textContent = visSel + ' selected (of ' + filtered.length + ' shown, ' + queries.length + ' total)';
            headerCheckbox.checked = filtered.length > 0 && visSel === filtered.length;
            headerCheckbox.indeterminate = visSel > 0 && visSel < filtered.length;
            const hasSel = selected.size > 0;
            document.getElementById('moveWorkspace').disabled = !hasSel;
            document.getElementById('movePersonal').disabled = !hasSel;
            document.getElementById('editTagsSel').disabled = !hasSel;
            document.getElementById('deleteSel').disabled = !hasSel;
        }

        tbody.addEventListener('click', (e) => {
            const tr = e.target.closest('tr[data-id]');
            if (!tr) return;
            const id = tr.getAttribute('data-id');
            if (e.target.classList.contains('edit-btn')) {
                openEditDialog(id);
                return;
            }
            if (e.target.classList.contains('row-cb')) {
                if (e.target.checked) selected.add(id); else selected.delete(id);
            } else {
                if (selected.has(id)) selected.delete(id); else selected.add(id);
            }
            render();
        });

        headerCheckbox.addEventListener('change', () => {
            const visIds = filtered.map(item => item.id);
            if (headerCheckbox.checked) {
                visIds.forEach(id => selected.add(id));
            } else {
                visIds.forEach(id => selected.delete(id));
            }
            render();
        });

        filterInput.addEventListener('input', render);

        document.getElementById('selectAll').addEventListener('click', () => {
            queries.forEach(item => selected.add(item.id));
            render();
        });
        document.getElementById('selectNone').addEventListener('click', () => {
            selected.clear();
            render();
        });
        document.getElementById('invert').addEventListener('click', () => {
            filtered.map(item => item.id).forEach(id => {
                if (selected.has(id)) selected.delete(id); else selected.add(id);
            });
            render();
        });
        document.getElementById('selectPersonal').addEventListener('click', () => {
            filtered.filter(item => item.scope !== 'workspace').forEach(item => selected.add(item.id));
            render();
        });
        document.getElementById('selectWorkspace').addEventListener('click', () => {
            filtered.filter(item => item.scope === 'workspace').forEach(item => selected.add(item.id));
            render();
        });

        function selectedIds() { return Array.from(selected); }

        // The host asks for confirmation: a webview has no modal dialogs.
        document.getElementById('moveWorkspace').addEventListener('click', () => {
            const ids = selectedIds();
            if (!ids.length) return;
            vscode.postMessage({ command: 'setScope', ids, scope: 'workspace' });
        });
        document.getElementById('movePersonal').addEventListener('click', () => {
            const ids = selectedIds();
            if (!ids.length) return;
            vscode.postMessage({ command: 'setScope', ids, scope: 'global' });
        });
        document.getElementById('deleteSel').addEventListener('click', () => {
            const ids = selectedIds();
            if (!ids.length) return;
            vscode.postMessage({ command: 'delete', ids });
        });
        document.getElementById('editTagsSel').addEventListener('click', () => {
            const ids = selectedIds();
            if (!ids.length) return;
            vscode.postMessage({ command: 'editTags', ids });
        });
        document.getElementById('openFile').addEventListener('click', () => {
            vscode.postMessage({ command: 'openFile' });
        });

        // ===== Bookmark dialog =====
        let editingId = null;
        const editOverlay = document.getElementById('editOverlay');
        const editParams = document.getElementById('editParams');
        const noParams = document.getElementById('noParams');
        const editInEditorBtn = document.getElementById('editInEditor');

        function openEditDialog(id, sql) {
            const item = queries.find(x => x.id === id);
            if (item) openDialog(sql ? { ...item, sql } : item, false);
        }

        function openCreateDialog(draft) {
            openDialog({
                name: draft.name || '',
                sql: draft.sql || '',
                scope: draft.scope === 'workspace' ? 'workspace' : 'global',
                parameters: draft.parameters || [],
                tags: draft.tags || []
            }, true);
        }

        // ===== Tag field of the dialog =====
        let dialogTags = [];
        const editTags = document.getElementById('editTags');
        const editTagInput = document.getElementById('editTagInput');
        const tagSuggest = document.getElementById('tagSuggest');
        let suggestItems = [];
        let suggestActive = -1;

        // Same tidying as the host: trimmed levels, no empty ones, single spaces.
        function cleanTag(raw) {
            return String(raw || '').split('/').map(p => p.replace(/\\s+/g, ' ').trim()).filter(Boolean).join('/');
        }

        function renderDialogTags() {
            editTags.querySelectorAll('.tag-chip').forEach(chip => chip.remove());
            editTagInput.insertAdjacentHTML('beforebegin', tagChips(dialogTags, true));
        }

        function addDialogTags(text) {
            String(text || '').split(',').map(cleanTag).filter(Boolean).forEach(tag => {
                if (!dialogTags.some(t => t.toLowerCase() === tag.toLowerCase())) dialogTags.push(tag);
            });
            renderDialogTags();
        }

        editTagInput.addEventListener('keydown', (e) => {
            const open = !tagSuggest.hidden && suggestItems.length > 0;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!open) { showTagSuggestions(true); return; }
                const n = suggestItems.length;
                suggestActive = (suggestActive + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
                renderTagSuggestions();
            } else if ((e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) && open && suggestActive >= 0) {
                e.preventDefault();
                acceptTagSuggestion(suggestActive);
            } else if (e.key === 'Enter' || e.key === ',') {
                // Without a suggestion list, or with a comma, the typed text is taken as it is.
                e.preventDefault();
                addDialogTags(editTagInput.value);
                editTagInput.value = '';
                hideTagSuggestions();
            } else if (e.key === 'Escape' && open) {
                e.preventDefault();
                e.stopPropagation();
                hideTagSuggestions();
            } else if (e.key === 'Backspace' && editTagInput.value === '' && dialogTags.length) {
                dialogTags.pop();
                renderDialogTags();
            }
        });
        editTagInput.addEventListener('input', () => showTagSuggestions(false));
        editTagInput.addEventListener('blur', hideTagSuggestions);
        tagSuggest.addEventListener('mousedown', (e) => {
            const li = e.target.closest('li[data-index]');
            if (!li) return;
            e.preventDefault(); // keep the focus in the input
            acceptTagSuggestion(Number(li.getAttribute('data-index')));
        });
        editTags.addEventListener('click', (e) => {
            const btn = e.target.closest('.tag-remove');
            if (!btn) { editTagInput.focus(); return; }
            const tag = btn.closest('.tag-chip').getAttribute('data-tag');
            dialogTags = dialogTags.filter(t => t !== tag);
            renderDialogTags();
        });

        // ===== Tag suggestions: existing tags matching what is typed, plus the
        // typed text itself as a new tag; the first entry is highlighted.
        function hideTagSuggestions() {
            suggestItems = [];
            suggestActive = -1;
            tagSuggest.hidden = true;
            tagSuggest.innerHTML = '';
            editTagInput.setAttribute('aria-expanded', 'false');
            editTagInput.removeAttribute('aria-activedescendant');
        }

        function showTagSuggestions(showAll) {
            const typed = cleanTag(editTagInput.value);
            if (!typed && !showAll) { hideTagSuggestions(); return; }
            const items = rankTagSuggestions(allTags, dialogTags, typed, 8).map(tag => ({ tag, isNew: false }));
            const known = allTags.concat(dialogTags).some(t => t.toLowerCase() === typed.toLowerCase());
            if (typed && !known) items.push({ tag: typed, isNew: true });
            if (!items.length) { hideTagSuggestions(); return; }
            suggestItems = items;
            suggestActive = 0;
            renderTagSuggestions();
        }

        function renderTagSuggestions() {
            tagSuggest.innerHTML = suggestItems.map((item, i) =>
                '<li role="option" id="tagSuggest' + i + '" data-index="' + i + '"'
                + (i === suggestActive ? ' class="active" aria-selected="true"' : ' aria-selected="false"') + '>'
                + escapeHtml(item.tag) + (item.isNew ? '<span class="muted">new tag</span>' : '') + '</li>'
            ).join('');
            tagSuggest.hidden = false;
            editTagInput.setAttribute('aria-expanded', 'true');
            editTagInput.setAttribute('aria-activedescendant', 'tagSuggest' + suggestActive);
            const active = tagSuggest.children[suggestActive];
            if (active) active.scrollIntoView({ block: 'nearest' });
        }

        function acceptTagSuggestion(index) {
            const item = suggestItems[index];
            if (!item) return;
            addDialogTags(item.tag);
            editTagInput.value = '';
            hideTagSuggestions();
            editTagInput.focus();
        }

        function openDialog(item, isNew) {
            editingId = isNew ? null : item.id;
            document.getElementById('editTitle').textContent = isNew ? 'Bookmark Query' : 'Edit Bookmarked Query';
            document.getElementById('editSaveLabel').textContent = isNew ? 'Bookmark' : 'Save';
            editInEditorBtn.style.display = isNew ? 'none' : '';
            document.getElementById('editName').value = item.name || '';
            document.getElementById('editShare').checked = item.scope === 'workspace';
            dialogTags = (item.tags || []).slice();
            editTagInput.value = '';
            hideTagSuggestions();
            renderDialogTags();
            document.getElementById('editSql').value = item.sql;
            destroyParamPickers();
            editParams.innerHTML = '';
            item.parameters.forEach(p => addParamRow(p));
            noParams.style.display = item.parameters.length ? 'none' : 'block';
            clearDialogError();
            editOverlay.classList.add('open');
            document.getElementById('editName').focus();
        }

        function closeEditDialog() {
            destroyParamPickers();
            editOverlay.classList.remove('open');
            editingId = null;
            clearDialogError();
        }

        // ===== Validation message (webviews have no modal dialogs) =====
        const editError = document.getElementById('editError');

        function showDialogError(text, focusId) {
            editError.textContent = text;
            editError.hidden = false;
            if (focusId) document.getElementById(focusId).focus();
        }

        function clearDialogError() {
            editError.textContent = '';
            editError.hidden = true;
        }

        document.getElementById('editName').addEventListener('input', clearDialogError);
        document.getElementById('editSql').addEventListener('input', clearDialogError);

        const NULL_TITLE = 'Default is NULL: the placeholder is NULL unless a value is given when the query runs';
        const IDENTIFIER_NULL_TITLE = 'An identifier names a column or table, so it cannot be NULL';
        // Date pickers of the default fields, by row; a row of another kind has none.
        const paramPickers = new Map();

        function destroyParamPickers() {
            paramPickers.forEach(entry => entry.handle.destroy());
            paramPickers.clear();
        }

        function addParamRow(p) {
            const row = document.createElement('div');
            row.className = 'param-row';
            const kindOptions = KINDS.map(k =>
                '<option value="' + k + '"' + ((p.kind || 'text') === k ? ' selected' : '') + '>' + k + '</option>'
            ).join('');
            row.innerHTML =
                '<span class="param-name mono" title="' + escapeHtml(':' + p.name) + '">:' + escapeHtml(p.name) + '</span>' +
                '<select class="p-kind" title="How the value is written into the statement">' + kindOptions + '</select>' +
                '<input type="text" class="p-label" placeholder="what this value means" value="' + escapeHtml(p.label || '') + '" />' +
                '<div class="param-default"><input type="text" class="p-default" placeholder="optional" value="' + escapeHtml(p.defaultValue || '') + '" /></div>' +
                '<label class="param-null"><input type="checkbox" class="p-null"' + (p.defaultNull ? ' checked' : '') + ' />NULL</label>';
            row.setAttribute('data-name', p.name);
            editParams.appendChild(row);
            row.querySelector('.p-kind').addEventListener('change', () => syncParamRow(row));
            row.querySelector('.p-null').addEventListener('change', () => syncParamRow(row));
            syncParamRow(row);
        }

        // The kind decides whether the default gets the date picker and whether
        // it can be NULL; a ticked NULL box disables the default value.
        function syncParamRow(row) {
            const kind = row.querySelector('.p-kind').value;
            const nullBox = row.querySelector('.p-null');
            const input = row.querySelector('.p-default');
            const identifier = kind === 'identifier';
            if (identifier) nullBox.checked = false;
            nullBox.disabled = identifier;
            row.querySelector('.param-null').title = identifier ? IDENTIFIER_NULL_TITLE : NULL_TITLE;
            const pickerKind = kind === 'date' || kind === 'timestamp' ? kind : '';
            const existing = paramPickers.get(row);
            if (existing && existing.kind !== pickerKind) {
                existing.handle.destroy();
                paramPickers.delete(row);
                input.placeholder = 'optional';
                input.removeAttribute('inputmode');
                input.title = '';
            }
            if (pickerKind && !paramPickers.has(row) && window.DateTimePicker) {
                paramPickers.set(row, {
                    kind: pickerKind,
                    handle: window.DateTimePicker.attachDateTimePicker(input, { kind: pickerKind, allowEmpty: true })
                });
            }
            input.disabled = nullBox.checked;
            const current = paramPickers.get(row);
            if (current) {
                if (nullBox.checked) current.handle.close(false);
                current.handle.button.disabled = nullBox.checked;
            }
        }

        function gatherParameters() {
            const out = [];
            editParams.querySelectorAll('.param-row').forEach(row => {
                const nullBox = row.querySelector('.p-null');
                out.push({
                    name: row.getAttribute('data-name'),
                    kind: row.querySelector('.p-kind').value,
                    label: row.querySelector('.p-label').value,
                    defaultValue: row.querySelector('.p-default').value,
                    defaultNull: nullBox.checked && !nullBox.disabled
                });
            });
            return out;
        }

        document.getElementById('editClose').addEventListener('click', closeEditDialog);
        document.getElementById('editCancel').addEventListener('click', closeEditDialog);
        document.getElementById('editInEditor').addEventListener('click', () => {
            if (!editingId) return;
            vscode.postMessage({ command: 'editInEditor', id: editingId });
            closeEditDialog();
        });
        editOverlay.addEventListener('click', (e) => {
            if (e.target === editOverlay) closeEditDialog();
        });

        document.getElementById('editSave').addEventListener('click', () => {
            const name = document.getElementById('editName').value.trim();
            if (!name) {
                showDialogError('The name must not be empty.', 'editName');
                return;
            }
            const sql = document.getElementById('editSql').value.trim();
            if (!sql) {
                showDialogError('The statement must not be empty.', 'editSql');
                return;
            }
            // A tag still typed in the field counts, even without pressing Enter.
            addDialogTags(editTagInput.value);
            editTagInput.value = '';
            const updates = {
                name,
                sql,
                parameters: gatherParameters(),
                tags: dialogTags.slice(),
                scope: document.getElementById('editShare').checked ? 'workspace' : 'global'
            };
            vscode.postMessage(editingId
                ? { command: 'updateQuery', id: editingId, updates }
                : { command: 'createQuery', updates });
            closeEditDialog();
        });

        window.addEventListener('message', (e) => {
            const msg = e.data;
            if (msg.command === 'queriesLoaded') {
                queries = msg.queries || [];
                allTags = msg.allTags || [];
                const existing = new Set(queries.map(item => item.id));
                selected = new Set(Array.from(selected).filter(id => existing.has(id)));
                if (msg.filePath) {
                    fileInfo.innerHTML = 'Workspace file: <code>' + escapeHtml(msg.filePath) + '</code>';
                } else {
                    fileInfo.textContent = 'No workspace folder open — only personal queries are available.';
                }
                render();
            }
            if (msg.command === 'openDialog') {
                if (msg.mode === 'create') {
                    openCreateDialog(msg.draft || {});
                } else {
                    openEditDialog(msg.id, msg.sql);
                }
            }
        });

        vscode.postMessage({ command: 'ready' });`;
        return buildHtmlDocument({ webview, title: 'Bookmarked Queries', styles: `${styles}\n${picker.css}`, body, script });
    }
}
