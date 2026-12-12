// @ts-check
// The «Database» view: the project's data sources as a tree (schemas, tables,
// views, columns), a data grid for a table, and query consoles: SQL documents
// attached to a data source, run with «Run Statement».
// Sources live in `.vscode/database.json`; passwords in the keychain.
'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const db = require('./db');
const { html } = require('./commitView');
const { message, prompts } = require('./deploy');

const CONFIG_FILE = path.join('.vscode', 'database.json');
const PAGE = 200;
const LABEL = { mysql: 'MySQL / MariaDB', postgres: 'PostgreSQL', sqlite: 'SQLite' };

/**
 * @typedef {{ kind: 'source' | 'schema' | 'group' | 'table' | 'column', source: string, schema?: string,
 *             group?: 'table' | 'view', table?: string, label: string, detail?: string, key?: boolean }} Node
 */

class DatabaseView {
    /** @param {vscode.ExtensionContext} context @param {import('./deploy').Deployer} deployer */
    constructor(context, deployer) {
        this.context = context;
        this.deployer = deployer;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.emitter.event;
        /** @type {Map<string, db.DbSession>} */
        this.sessions = new Map();
        /** @type {Map<string, string>} which data source a console document runs on, by document URI */
        this.consoles = new Map();
        /** @type {Map<string, vscode.WebviewPanel>} */
        this.grids = new Map();
        /** @type {vscode.WebviewPanel | undefined} */
        this.resultPanel = undefined;
    }

    // ── Sources ──────────────────────────────────────────────────────────
    /** @returns {db.Source[]} */
    sources() {
        const folder = this.deployer.folder();
        const file = folder ? path.join(folder, CONFIG_FILE) : '';
        if (!file || !fs.existsSync(file)) {
            return [];
        }
        try {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            return Array.isArray(raw.sources) ? raw.sources.map(db.normalizeSource) : [];
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + CONFIG_FILE + ' cannot be read: ' + message(error));
            return [];
        }
    }

    /** @param {db.Source[]} sources */
    async saveSources(sources) {
        const folder = this.deployer.folder();
        if (!folder) {
            return;
        }
        const file = path.join(folder, CONFIG_FILE);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ sources: sources.map(db.normalizeSource) }, null, 2) + '\n');
        await this.disconnect();
    }

    secretKey(name) {
        return 'dispatch:db:' + this.deployer.folder() + ':' + name;
    }

    /** @param {string} name */
    source(name) {
        const found = this.sources().find((s) => s.name === name);
        if (!found) {
            throw new Error('The data source ' + name + ' is not in this project any more.');
        }
        return found;
    }

    /** The open connection of a source, asking for the password once when none is stored. @param {string} name */
    async session(name) {
        let session = this.sessions.get(name);
        if (session) {
            return session;
        }
        const source = this.source(name);
        let password = '';
        if (source.type !== 'sqlite') {
            const stored = await this.context.secrets.get(this.secretKey(name));
            if (stored === undefined) {
                const typed = await vscode.window.showInputBox({
                    title: 'Dispatch: ' + name,
                    prompt: 'Password for ' + source.user + '@' + source.host + ' (kept in the system keychain; leave empty for none)',
                    password: true,
                    ignoreFocusOut: true,
                });
                if (typed === undefined) {
                    throw new Error('No password given for ' + name);
                }
                await this.context.secrets.store(this.secretKey(name), typed);
                password = typed;
            } else {
                password = stored;
            }
        }
        session = new db.DbSession(source, password);
        this.sessions.set(name, session);
        return session;
    }

    async disconnect() {
        for (const session of this.sessions.values()) {
            await session.close();
        }
        this.sessions.clear();
        this.emitter.fire(undefined);
    }

    // ── The tree ─────────────────────────────────────────────────────────
    /** @param {Node} node */
    getTreeItem(node) {
        const leaf = node.kind === 'column';
        const item = new vscode.TreeItem(node.label, leaf ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed);
        item.description = node.detail;
        item.contextValue = 'dispatchDb.' + node.kind;
        const icons = { source: 'database', schema: 'symbol-namespace', group: 'folder', table: node.group === 'view' ? 'eye' : 'table', column: node.key ? 'key' : 'symbol-field' };
        item.iconPath = new vscode.ThemeIcon(icons[node.kind]);
        if (node.kind === 'table') {
            item.command = { command: 'dispatch.db.open', title: 'Open', arguments: [node] };
            item.tooltip = 'Click to open the data';
        }
        return item;
    }

    /** @param {Node} [node] @returns {Promise<Node[]>} */
    async getChildren(node) {
        try {
            if (!node) {
                return this.sources().map((s) => ({
                    kind: 'source', source: s.name, label: s.name,
                    detail: LABEL[s.type] + (s.readOnly ? ' · read-only' : ''),
                }));
            }
            const session = await this.session(node.source);
            if (node.kind === 'source') {
                const schemas = await session.run((d) => d.schemas());
                return schemas.map((schema) => ({ kind: 'schema', source: node.source, schema, label: schema }));
            }
            if (node.kind === 'schema') {
                const tables = await session.run((d) => d.tables(String(node.schema)));
                /** @type {Node[]} */
                const groups = [];
                for (const [group, label] of /** @type {const} */ ([['table', 'tables'], ['view', 'views']])) {
                    const count = tables.filter((t) => t.kind === group).length;
                    if (count) {
                        groups.push({ kind: 'group', source: node.source, schema: node.schema, group, label, detail: String(count) });
                    }
                }
                return groups;
            }
            if (node.kind === 'group') {
                const tables = await session.run((d) => d.tables(String(node.schema)));
                return tables.filter((t) => t.kind === node.group).map((t) => ({
                    kind: 'table', source: node.source, schema: node.schema, group: node.group, table: t.name, label: t.name,
                }));
            }
            if (node.kind === 'table') {
                const columns = await session.run((d) => d.columns(String(node.schema), String(node.table)));
                return columns.map((c) => ({
                    kind: 'column', source: node.source, schema: node.schema, table: node.table, label: c.name,
                    detail: c.type + (c.nullable ? '' : ' not null'), key: c.key,
                }));
            }
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + (node ? node.source + ': ' : '') + message(error));
        }
        return [];
    }

    // ── Adding and editing a source ──────────────────────────────────────
    /** A few questions, one after the other; Escape at any of them leaves things as they were. @param {db.Source} [existing] */
    async edit(existing) {
        if (!this.deployer.folder()) {
            vscode.window.showWarningMessage('Dispatch: open a project folder first.');
            return;
        }
        const title = existing ? 'Data Source Properties: ' + existing.name : 'New Data Source';
        const picked = await vscode.window.showQuickPick(
            db.TYPES.map((type) => ({ label: LABEL[type], type, picked: existing && existing.type === type })),
            { title, placeHolder: 'Database type' });
        if (!picked) {
            return;
        }
        const type = /** @type {'mysql' | 'postgres' | 'sqlite'} */ (picked.type);
        const others = this.sources().filter((s) => !existing || s.name !== existing.name);
        const ask = (prompt, value, extra = {}) => vscode.window.showInputBox({ title, prompt, value, ignoreFocusOut: true, ...extra });

        const source = db.normalizeSource({ ...(existing && existing.type === type ? existing : {}), type });
        if (type === 'sqlite') {
            const file = await vscode.window.showOpenDialog({ title, openLabel: 'Use this database file', canSelectMany: false,
                defaultUri: vscode.Uri.file(existing && existing.file ? existing.file : String(this.deployer.folder())) });
            if (!file) {
                return;
            }
            source.file = file[0].fsPath;
        } else {
            const required = (what) => ({ validateInput: (v) => (v.trim() ? undefined : 'Give the ' + what + '.') });
            const host = await ask('Host', source.host, required('host'));
            if (host === undefined) { return; }
            const port = await ask('Port', String(existing && existing.type === type ? source.port : db.DEFAULT_PORT[type]),
                { validateInput: (v) => (/^\d{1,5}$/.test(v.trim()) ? undefined : 'A port is a number, for example ' + db.DEFAULT_PORT[type]) });
            if (port === undefined) { return; }
            const user = await ask('User', source.user, required('user name'));
            if (user === undefined) { return; }
            const password = await ask(existing ? 'Password (leave empty to keep the saved one)' : 'Password (kept in the system keychain)', '', { password: true });
            if (password === undefined) { return; }
            const database = await ask(type === 'mysql' ? 'Database (leave empty to list them all)' : 'Database', source.database,
                type === 'postgres' ? required('database (PostgreSQL connects to one)') : {});
            if (database === undefined) { return; }
            Object.assign(source, { host: host.trim(), port: Number(port), user: user.trim(), database: database.trim() });
            source.name = existing ? existing.name : (source.database || source.user || type) + '@' + source.host;
            if (password || !existing) {
                await this.context.secrets.store('dispatch:db:' + this.deployer.folder() + ':' + source.name, password);
            }
        }
        if (type === 'sqlite' && !existing) {
            source.name = path.basename(source.file);
        }
        const name = await ask('Name', source.name, {
            validateInput: (v) => (!v.trim() ? 'Give the data source a name.' : (others.some((s) => s.name === v.trim()) ? 'There is already a data source with that name.' : undefined)),
        });
        if (name === undefined) {
            return;
        }
        // the password was stored under the name suggested above: move it if the name changed
        if (type !== 'sqlite' && name.trim() !== source.name) {
            const kept = await this.context.secrets.get(this.secretKey(source.name));
            if (kept !== undefined) {
                await this.context.secrets.store(this.secretKey(name.trim()), kept);
                await this.context.secrets.delete(this.secretKey(source.name));
            }
        }
        source.name = name.trim();
        const mode = await vscode.window.showQuickPick(
            [{ label: 'Read and write', readOnly: false }, { label: 'Read-only', description: 'Statements that change data are refused', readOnly: true }],
            { title, placeHolder: 'Access' });
        if (!mode) {
            return;
        }
        source.readOnly = mode.readOnly;

        await this.saveSources([...others, source].sort((a, b) => a.name.localeCompare(b.name)));
        try {
            const session = await this.session(source.name);
            const schemas = await session.run((d) => d.schemas());
            vscode.window.setStatusBarMessage('$(database) ' + source.name + ': connected, ' + schemas.length + (schemas.length === 1 ? ' schema' : ' schemas'), 6000);
        } catch (error) {
            this.sessions.delete(source.name);
            vscode.window.showErrorMessage('Dispatch: ' + source.name + ' was saved but does not connect: ' + message(error));
        }
        this.emitter.fire(undefined);
    }

    /** @param {Node} node */
    async remove(node) {
        const answer = await vscode.window.showWarningMessage('Remove the data source ' + node.source + ' from this project? The database itself is not touched.', { modal: true }, 'Remove');
        if (answer !== 'Remove') {
            return;
        }
        await this.context.secrets.delete(this.secretKey(node.source));
        await this.saveSources(this.sources().filter((s) => s.name !== node.source));
    }

    // ── Running a statement ──────────────────────────────────────────────
    /**
     * Runs one statement on a source. One that changes data is asked about
     * first, and refused outright on a read-only source.
     * @param {string} name @param {string} sql @param {boolean} [trusted] true for the grid's own SELECTs
     */
    async run(name, sql, trusted = false) {
        const source = this.source(name);
        if (db.isMultiple(sql)) {
            throw new Error('Run one statement at a time: select it, or put the cursor in it. Nothing was run.');
        }
        const write = trusted ? null : db.describeWrite(sql);
        if (write) {
            if (source.readOnly) {
                throw new Error(name + ' is read-only, so nothing was run. Change its access in the data source properties to run this statement.');
            }
            if (!(await prompts.confirm('Run this statement on ' + name + '? ' + write, sql.trim().slice(0, 400), 'Run'))) {
                return null;
            }
        }
        const session = await this.session(name);
        const started = Date.now();
        const result = await session.run((d) => d.query(sql));
        return { ...result, ms: Date.now() - started };
    }

    /** A page that shows rows: a table's data, or the result of a console statement. */
    page(title) {
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const icons = vscode.Uri.joinPath(this.context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
        const panel = vscode.window.createWebviewPanel('dispatch.grid', title, { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, icons] });
        panel.iconPath = vscode.Uri.joinPath(media, 'database.svg');
        panel.webview.html = html(panel.webview, media, icons, 'grid');
        return panel;
    }

    /** Opens the rows of a table, a page at a time, with a filter and a sort order. @param {Node} node */
    async openTable(node) {
        const id = node.source + '\n' + node.schema + '\n' + node.table;
        const open = this.grids.get(id);
        if (open) {
            open.reveal();
            return;
        }
        const panel = this.page(node.table + ' [' + node.source + ']');
        this.grids.set(id, panel);
        panel.onDidDispose(() => this.grids.delete(id));
        const view = { offset: 0, where: '', order: '', descending: false };

        const load = async () => {
            const session = await this.session(node.source);
            const name = await session.run(async (d) => db.tableName(d, session.source, node.schema, node.table));
            const order = view.order ? await session.run(async (d) => ' ORDER BY ' + d.quote(view.order) + (view.descending ? ' DESC' : '')) : '';
            // one row more than a page tells whether there is a next page
            const sql = 'SELECT * FROM ' + name + (view.where ? ' WHERE ' + view.where : '') + order + ' LIMIT ' + (PAGE + 1) + ' OFFSET ' + view.offset;
            try {
                const result = await this.run(node.source, sql, true);
                panel.webview.postMessage({
                    type: 'rows', mode: 'table', title: node.table, source: node.source, sql,
                    columns: result.columns, rows: result.rows.slice(0, PAGE), more: result.rows.length > PAGE,
                    offset: view.offset, where: view.where, order: view.order, descending: view.descending, ms: result.ms,
                });
            } catch (error) {
                panel.webview.postMessage({ type: 'error', text: message(error), sql, where: view.where });
            }
        };
        panel.webview.onDidReceiveMessage(async (msg) => {
            try {
                if (msg.type === 'page') {
                    view.offset = Math.max(0, view.offset + (msg.forward ? PAGE : -PAGE));
                } else if (msg.type === 'sort') {
                    view.descending = view.order === msg.column ? !view.descending : false;
                    view.order = msg.column;
                    view.offset = 0;
                } else if (msg.type === 'filter') {
                    const where = String(msg.where || '').trim();
                    // a filter is one condition: a «;» would start a second statement
                    if (/;/.test(db.bare(where))) {
                        panel.webview.postMessage({ type: 'error', text: 'A filter is one condition, without «;». Nothing was run.', sql: '', where });
                        return;
                    }
                    view.where = where;
                    view.offset = 0;
                } else if (msg.type === 'console') {
                    await this.console(node.source, msg.sql);
                    return;
                } else if (msg.type !== 'ready' && msg.type !== 'refresh') {
                    return;
                }
                await load();
            } catch (error) {
                vscode.window.showErrorMessage('Dispatch: ' + message(error));
            }
        });
    }

    /** A new SQL document attached to a data source. @param {string} name @param {string} [sql] */
    async console(name, sql = '') {
        const document = await vscode.workspace.openTextDocument({ language: 'sql', content: sql || '-- ' + name + ': write a statement and run it with «Dispatch: Run Statement» (Cmd+Enter)\n\n' });
        this.consoles.set(document.uri.toString(), name);
        await vscode.window.showTextDocument(document);
    }

    /** Runs the selection, or the statement the cursor is in, of the active SQL document. */
    async runActive() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        const sql = statementAt(editor.document.getText(), editor.document.offsetAt(editor.selection.active),
            editor.selection.isEmpty ? '' : editor.document.getText(editor.selection));
        if (sql && db.isMultiple(sql)) {
            vscode.window.showErrorMessage('Dispatch: the selection holds more than one statement. Run one at a time: nothing was run.');
            return;
        }
        if (!sql) {
            vscode.window.showWarningMessage('Dispatch: there is no statement at the cursor.');
            return;
        }
        let name = this.consoles.get(editor.document.uri.toString());
        if (!name || !this.sources().some((s) => s.name === name)) {
            const pick = await vscode.window.showQuickPick(this.sources().map((s) => ({ label: s.name, description: LABEL[s.type] })), { title: 'Run on which data source?' });
            if (!pick) {
                return;
            }
            name = pick.label;
            this.consoles.set(editor.document.uri.toString(), name);
        }
        const source = name;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Dispatch: running on ' + source + '…' }, async () => {
            let outcome;
            try {
                const result = await this.run(source, sql);
                if (!result) {
                    return;
                }
                outcome = { type: 'rows', mode: 'result', title: 'Result', source, sql, columns: result.columns, rows: result.rows.slice(0, 2000),
                    clipped: result.rows.length > 2000, affected: result.affected, ms: result.ms };
                if (db.isWrite(sql)) {
                    this.emitter.fire(undefined);
                }
            } catch (error) {
                outcome = { type: 'error', text: message(error), sql, mode: 'result', source };
            }
            if (!this.resultPanel) {
                const panel = vscode.window.createWebviewPanel('dispatch.grid', 'Result', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
                    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media'), vscode.Uri.joinPath(this.context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist')] });
                panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'database.svg');
                panel.webview.html = html(panel.webview, vscode.Uri.joinPath(this.context.extensionUri, 'media'), vscode.Uri.joinPath(this.context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist'), 'grid');
                panel.onDidDispose(() => { this.resultPanel = undefined; });
                // the page says «ready» once; results that come before that would be lost
                await new Promise((resolve) => {
                    const wait = panel.webview.onDidReceiveMessage((msg) => { if (msg.type === 'ready') { wait.dispose(); resolve(undefined); } });
                    setTimeout(resolve, 3000);
                });
                this.resultPanel = panel;
            }
            this.resultPanel.webview.postMessage(outcome);
            this.resultPanel.reveal(undefined, true);
        });
    }

    /** @param {vscode.ExtensionContext} context */
    register(context) {
        const guard = (work) => async (...args) => {
            try {
                await work(...args);
            } catch (error) {
                vscode.window.showErrorMessage('Dispatch: ' + message(error));
            }
        };
        const view = vscode.window.createTreeView('dispatch.database', { treeDataProvider: this, showCollapseAll: true });
        const hint = () => { view.message = this.sources().length ? undefined : 'No data sources yet. Use «New Data Source…» above.'; };
        hint();
        this.onDidChangeTreeData(hint);
        context.subscriptions.push(
            view,
            { dispose: () => { this.disconnect(); } },
            vscode.commands.registerCommand('dispatch.db.add', guard(() => this.edit())),
            vscode.commands.registerCommand('dispatch.db.edit', guard((node) => this.edit(this.source(node.source)))),
            vscode.commands.registerCommand('dispatch.db.remove', guard((node) => this.remove(node))),
            vscode.commands.registerCommand('dispatch.db.refresh', guard(() => this.disconnect())),
            vscode.commands.registerCommand('dispatch.db.open', guard((node) => this.openTable(node))),
            vscode.commands.registerCommand('dispatch.db.console', guard(async (node) => {
                const names = this.sources().map((s) => s.name);
                const name = node ? node.source : (names.length === 1 ? names[0] : (await vscode.window.showQuickPick(names, { title: 'Query console for which data source?' })));
                if (name) {
                    await this.console(name);
                }
            })),
            vscode.commands.registerCommand('dispatch.db.run', guard(() => this.runActive())),
            vscode.commands.registerCommand('dispatch.db.copyName', guard((node) => vscode.env.clipboard.writeText(node.label))),
        );
    }
}

/**
 * The statement to run: the selection when there is one, else the statement
 * around the cursor, statements being separated by «;» at the end of a line.
 * @param {string} text @param {number} offset @param {string} selection
 */
function statementAt(text, offset, selection) {
    if (selection.trim()) {
        return selection.trim().replace(/;\s*$/, '');
    }
    let start = 0;
    for (const match of text.matchAll(/;[ \t]*(\r?\n|$)/g)) {
        const end = Number(match.index) + match[0].length;
        if (offset <= Number(match.index) + 1) {
            return clean(text.slice(start, Number(match.index)));
        }
        start = end;
    }
    return clean(text.slice(start));
}

/** Without the comment lines above it, which are notes, not SQL to send. */
function clean(sql) {
    return sql.split('\n').filter((line) => !/^\s*--/.test(line)).join('\n').trim();
}

module.exports = { DatabaseView, statementAt, CONFIG_FILE };
