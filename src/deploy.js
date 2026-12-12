// @ts-check
// Everything that talks to a server on behalf of the panels: which project and
// server, the password, uploads (files, folders, a commit), downloads, and the
// log of what was sent.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const vscode = require('vscode');
const config = require('./config');
const { Session } = require('./transport');

/**
 * @typedef {{ abs: string, label: string, remote: string, dir: boolean }} Upload a local file, or an empty folder, and its place on the server
 * @typedef {{ remote: string, local: string, dir: boolean }} Download a file or folder on the server and its place on disk
 */

const MERGE = 'In a folder that is already there, files with the same name are replaced and the others stay.';
/** @param {number} n @param {string} one @param {string} many */
const count = (n, one, many) => n + ' ' + (n === 1 ? one : many);
/** @param {string[]} lines @param {number} most @param {string} joiner */
const listed = (lines, most, joiner) => lines.slice(0, most).join(joiner) + (lines.length > most ? joiner + 'and ' + (lines.length - most) + ' more' : '');

class Deployer {
    /** @param {vscode.ExtensionContext} context */
    constructor(context) {
        this.context = context;
        this.output = vscode.window.createOutputChannel('Dispatch');
        /** @type {Map<string, Session>} */
        this.sessions = new Map();
        this.changed = new vscode.EventEmitter();
        /** Fires when a project's deployment settings were saved. */
        this.onDidChangeConfig = this.changed.event;
    }

    /** The workspace folder Dispatch works on: the first with settings, else the first. */
    folder() {
        const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
        return folders.find((f) => fs.existsSync(path.join(f, config.CONFIG_FILE))) || folders[0];
    }

    /** @param {string} folder */
    config(folder) {
        try {
            return config.load(folder);
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + config.CONFIG_FILE + ' cannot be read: ' + message(error));
            return config.normalize({});
        }
    }

    /** @param {string} folder @param {config.Config} cfg */
    saveConfig(folder, cfg) {
        config.save(folder, cfg);
        this.dropSessions();
        this.changed.fire();
    }

    /** @param {string} folder @param {string} [name] the default server when omitted */
    server(folder, name) {
        const cfg = this.config(folder);
        return name ? cfg.servers.find((s) => s.name === name) : config.defaultServer(cfg);
    }

    /**
     * The stored password, or one asked for now and stored.
     * A key-only SFTP server needs none.
     * @param {string} folder @param {config.Server} server
     */
    async password(folder, server) {
        const key = config.secretKey(folder, server.name);
        const stored = await this.context.secrets.get(key);
        if (stored !== undefined || server.anonymous || (server.type === 'sftp' && server.privateKey)) {
            return stored || '';
        }
        const typed = await vscode.window.showInputBox({
            title: 'Dispatch: ' + server.name,
            prompt: 'Password for ' + (server.user || 'anonymous') + '@' + server.host + ' (kept in the system keychain)',
            password: true,
            ignoreFocusOut: true,
        });
        if (typed === undefined) {
            throw new Error('No password given for ' + server.name);
        }
        await this.context.secrets.store(key, typed);
        return typed;
    }

    /** @param {string} folder @param {config.Server} server */
    async session(folder, server) {
        this.check(server);
        const id = folder + '\n' + server.name;
        let session = this.sessions.get(id);
        if (!session) {
            session = new Session(server, await this.password(folder, server));
            this.sessions.set(id, session);
        }
        return session;
    }

    dropSessions() {
        for (const session of this.sessions.values()) {
            session.close();
        }
        this.sessions.clear();
    }

    /** @param {string} line */
    log(line) {
        this.output.appendLine('[' + new Date().toLocaleTimeString() + '] ' + line);
    }

    /** Opens a connection with these settings and lists the root: the «Test Connection» button. */
    async test(server, password) {
        const session = new Session(server, password);
        try {
            const entries = await session.run((t) => t.list(path.posix.join('/', server.rootPath)));
            return entries.length;
        } finally {
            session.close();
        }
    }

    /** Signs in with these settings and asks where the login lands: the «Autodetect» button. */
    async autodetect(server, password) {
        const session = new Session(server, password);
        try {
            return await session.run((t) => t.pwd());
        } finally {
            session.close();
        }
    }

    /** Every file under the given files and folders, minus excluded paths. */
    expand(folder, server, absPaths) {
        /** @type {string[]} */
        const files = [];
        const walk = (abs) => {
            const rel = config.relative(folder, abs);
            if (rel === null || config.isExcluded(server, rel) || !fs.existsSync(abs)) {
                return;
            }
            if (fs.statSync(abs).isDirectory()) {
                fs.readdirSync(abs).forEach((name) => walk(path.join(abs, name)));
            } else {
                files.push(abs);
            }
        };
        absPaths.forEach(walk);
        return files;
    }

    /**
     * Stops here, with a message that says what to fix, when a server cannot be used.
     * @param {config.Server} server
     */
    check(server) {
        const found = config.problems(server);
        if (found.length) {
            throw new Error(server.name + ' cannot be used: ' + found.join('; ') + '. Open Deployment to fix it.');
        }
    }

    /**
     * Uploads files to their mapped places, one after the other. Nothing is
     * left out silently: what is skipped, and why, and what failed, is said at
     * the end, with a way to try the failed ones again.
     * @param {string} folder @param {config.Server} server @param {string[]} files absolute paths
     * @param {string[]} [removed] absolute paths of files deleted locally
     * @param {{ quiet?: boolean }} [options] quiet: no message when everything went up (the caller reports)
     */
    async upload(folder, server, files, removed = [], options = {}) {
        this.check(server);
        const result = { uploaded: 0, deleted: 0, skipped: /** @type {string[]} */ ([]), failed: /** @type {string[]} */ ([]), cancelled: false };
        /** @type {{ abs: string, rel: string, remote: string }[]} */
        const work = [];
        for (const abs of files) {
            const rel = config.relative(folder, abs);
            const why = rel === null ? 'outside the project' : config.skipReason(server, rel);
            if (why) {
                result.skipped.push((rel || abs) + ': ' + why);
            } else if (!fs.existsSync(abs)) {
                result.skipped.push(rel + ': it no longer exists on disk');
            } else if (!fs.statSync(abs).isFile()) {
                result.skipped.push(rel + ': not a file');
            } else {
                work.push({ abs, rel: String(rel), remote: String(config.toRemote(server, String(rel))) });
            }
        }
        const gone = server.deleteRemoved
            ? removed.map((abs) => config.relative(folder, abs)).filter((rel) => rel !== null && !config.skipReason(server, String(rel)))
            : [];
        const total = work.length + gone.length;
        if (total) {
            const session = await this.session(folder, server);
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'Dispatch: uploading to ' + server.name,
                cancellable: true,
            }, async (progress, token) => {
                for (const item of work) {
                    if (token.isCancellationRequested) {
                        result.cancelled = true;
                        break;
                    }
                    progress.report({ message: item.rel, increment: 100 / total });
                    try {
                        await session.run((t) => t.upload(item.abs, item.remote));
                        this.log('↑ ' + item.rel + '  →  ' + server.name + ':' + item.remote);
                        result.uploaded += 1;
                    } catch (error) {
                        this.log('✗ ' + item.rel + ': ' + message(error));
                        result.failed.push(item.abs);
                    }
                }
                for (const rel of gone) {
                    if (token.isCancellationRequested) {
                        result.cancelled = true;
                        break;
                    }
                    const remote = String(config.toRemote(server, String(rel)));
                    progress.report({ message: String(rel), increment: 100 / total });
                    try {
                        await session.run((t) => t.remove(remote));
                        this.log('− ' + server.name + ':' + remote);
                        result.deleted += 1;
                    } catch (error) {
                        this.log('✗ delete ' + remote + ': ' + message(error));
                        result.failed.push(path.join(folder, String(rel)));
                    }
                }
            });
        }
        this.report(folder, server, result, options);
        return result;
    }

    /** Says how an upload went: an error when anything failed, a warning when something was left out. */
    report(folder, server, result, options = {}) {
        const n = (count, one, many) => count + ' ' + (count === 1 ? one : many);
        let summary = n(result.uploaded, 'file', 'files') + ' uploaded to ' + server.name;
        if (result.deleted) {
            summary += ', ' + n(result.deleted, 'file', 'files') + ' deleted there';
        }
        this.log(summary + (result.failed.length ? ', ' + result.failed.length + ' failed' : '') + (result.cancelled ? ' (cancelled)' : ''));
        result.skipped.forEach((line) => this.log('  not uploaded: ' + line));
        const list = (lines) => lines.slice(0, 4).join('; ') + (lines.length > 4 ? '; and ' + (lines.length - 4) + ' more (see the log)' : '');

        if (result.failed.length) {
            const names = result.failed.map((abs) => config.relative(folder, abs) || abs);
            vscode.window.showErrorMessage('Dispatch: ' + n(result.failed.length, 'file', 'files') + ' did not reach ' + server.name + ': ' + list(names) + '. ' + summary + '.', 'Retry', 'Show Log')
                .then((choice) => {
                    if (choice === 'Retry') {
                        // files sent to a folder the person chose retry there, not at their mapped place
                        const again = options.retry ? options.retry() : this.upload(folder, server, result.failed);
                        again.catch((error) => vscode.window.showErrorMessage('Dispatch: ' + message(error)));
                    } else if (choice === 'Show Log') {
                        this.output.show();
                    }
                });
        } else if (result.cancelled) {
            vscode.window.showWarningMessage('Dispatch: upload cancelled. ' + summary + '; the rest was not sent.', 'Show Log')
                .then((choice) => { if (choice) { this.output.show(); } });
        } else if (result.skipped.length) {
            vscode.window.showWarningMessage('Dispatch: ' + summary + '. Not uploaded: ' + list(result.skipped) + '.', 'Show Log')
                .then((choice) => { if (choice) { this.output.show(); } });
        } else if (!options.quiet) {
            vscode.window.showInformationMessage('Dispatch: ' + summary + '.');
        }
    }

    /**
     * Uploads what one commit changed: added and modified files go up, and
     * deleted ones are removed when the server allows it.
     * @param {string} folder @param {string} repoRoot @param {string} gitPath @param {string} [ref]
     * @param {string} [serverName] the default server when omitted
     */
    async uploadCommit(folder, repoRoot, gitPath, ref = 'HEAD', serverName = undefined, options = {}) {
        const server = this.server(folder, serverName);
        if (!server) {
            return null;
        }
        // --root lists the files of a first commit too; quotepath off keeps accents readable
        const out = await git(gitPath, repoRoot, ['-c', 'core.quotepath=off', 'diff-tree', '--no-commit-id', '--name-status', '-r', '--root', ref]);
        /** @type {string[]} */
        const files = [];
        /** @type {string[]} */
        const removed = [];
        for (const line of out.split('\n')) {
            const [status, first, second] = line.split('\t');
            if (!status || !first) {
                continue;
            }
            if (status[0] === 'D') {
                removed.push(path.join(repoRoot, first));
            } else if (status[0] === 'R') {
                removed.push(path.join(repoRoot, first));
                files.push(path.join(repoRoot, second));
            } else {
                files.push(path.join(repoRoot, second || first));
            }
        }
        // a file the commit removes but that is still on disk was only untracked
        // («Add to .gitignore»): the server keeps its copy, whatever deleteRemoved says
        const untracked = removed.filter((abs) => fs.existsSync(abs));
        const gone = removed.filter((abs) => !untracked.includes(abs));
        this.log('Commit ' + ref + ': ' + files.length + ' changed, ' + gone.length + ' removed'
            + (untracked.length ? ', ' + untracked.length + ' no longer tracked but still on disk, kept on the server' : ''));
        return this.upload(folder, server, files, gone, options);
    }

    /**
     * Uploads files and folders into one folder on the server, whatever the
     * mappings say: the person chose the place by dropping them on it. A folder
     * goes up with everything in it, empty folders included. System files never
     * go up, nor a file of this project in one of the server's excluded paths.
     * Asks before replacing what that folder already holds.
     * @param {string} folder @param {config.Server} server @param {string[]} absPaths @param {string} remoteDir
     * @returns {Promise<Awaited<ReturnType<Deployer['sendTo']>> | null>} null when the person said no
     */
    async uploadInto(folder, server, absPaths, remoteDir) {
        this.check(server);
        /** @type {Upload[]} */
        const work = [];
        /** @type {string[]} */
        const skipped = [];
        const walk = (abs, remote) => {
            const rel = config.relative(folder, abs);
            const label = rel === null ? abs : (rel || path.basename(abs));
            // excluded paths belong to the project: a file from elsewhere stops only at system files
            const why = rel === null
                ? (config.SYSTEM_FILES.includes(path.basename(abs)) ? 'system file' : null)
                : config.excludedReason(server, rel);
            if (why) {
                skipped.push(label + ': ' + why);
            } else if (!fs.existsSync(abs)) {
                skipped.push(label + ': it no longer exists on disk');
            } else if (fs.statSync(abs).isDirectory()) {
                const names = fs.readdirSync(abs);
                if (!names.length) {
                    work.push({ abs, label, remote, dir: true });
                }
                names.forEach((name) => walk(path.join(abs, name), path.posix.join(remote, name)));
            } else {
                work.push({ abs, label, remote, dir: false });
            }
        };
        absPaths.forEach((abs) => walk(abs, path.posix.join(remoteDir, path.basename(abs))));

        if (work.length) {
            const session = await this.session(folder, server);
            const tops = new Set(work.map((item) => path.posix.relative(remoteDir, item.remote).split('/')[0]));
            const clashes = (await session.run((t) => t.list(remoteDir)))
                .filter((entry) => tops.has(entry.name))
                .map((entry) => entry.name + (entry.type === 'dir' ? '/' : ''));
            if (clashes.length && !(await prompts.confirm(
                'Replace ' + count(clashes.length, 'item', 'items') + ' in ' + remoteDir + ' on ' + server.name + '?',
                listed(clashes, 8, '\n') + (clashes.some((name) => name.endsWith('/')) ? '\n\n' + MERGE : ''),
                'Replace'))) {
                return null;
            }
        }
        return this.sendTo(folder, server, work, skipped);
    }

    /**
     * Sends files to the remote paths already chosen for them and says how it
     * went; «Retry» sends the failed ones again to the same places.
     * @param {string} folder @param {config.Server} server @param {Upload[]} work @param {string[]} [skipped]
     */
    async sendTo(folder, server, work, skipped = []) {
        const result = { uploaded: 0, deleted: 0, skipped: [...skipped], failed: /** @type {string[]} */ ([]), cancelled: false };
        /** @type {Upload[]} */
        const failed = [];
        if (work.length) {
            const session = await this.session(folder, server);
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'Dispatch: uploading to ' + server.name,
                cancellable: true,
            }, async (progress, token) => {
                for (const item of work) {
                    if (token.isCancellationRequested) {
                        result.cancelled = true;
                        break;
                    }
                    progress.report({ message: item.label, increment: 100 / work.length });
                    try {
                        if (item.dir) {
                            await session.run((t) => t.mkdirp(item.remote));
                            this.log('+ ' + server.name + ':' + item.remote + '/');
                        } else {
                            await session.run((t) => t.upload(item.abs, item.remote));
                            this.log('↑ ' + item.label + '  →  ' + server.name + ':' + item.remote);
                            result.uploaded += 1;
                        }
                    } catch (error) {
                        this.log('✗ ' + item.label + ': ' + message(error));
                        failed.push(item);
                    }
                }
            });
        }
        result.failed = failed.map((item) => item.abs);
        this.report(folder, server, result, { retry: () => this.sendTo(folder, server, failed) });
        return result;
    }

    /**
     * Downloads files and folders from the server into one local folder,
     * whatever the mappings say: the person chose the place. A folder comes
     * down with everything in it. Asks before replacing what is already there.
     * @param {string} folder @param {config.Server} server
     * @param {{ path: string, type: string }[]} remotes @param {string} localDir absolute path
     * @returns {Promise<Awaited<ReturnType<Deployer['fetch']>> | null>} null when the person said no
     */
    async downloadInto(folder, server, remotes, localDir) {
        this.check(server);
        /** @type {Download[]} */
        const items = remotes.map((r) => ({ remote: r.path, local: path.join(localDir, path.posix.basename(r.path)), dir: r.type === 'dir' }));
        const clashes = items.filter((item) => fs.existsSync(item.local)).map((item) => path.basename(item.local) + (item.dir ? '/' : ''));
        const where = config.relative(folder, localDir);
        if (clashes.length && !(await prompts.confirm(
            'Replace ' + count(clashes.length, 'item', 'items') + ' in ' + (where === null ? localDir : (where || path.basename(folder))) + ' with the copies on ' + server.name + '?',
            listed(clashes, 8, '\n') + (clashes.some((name) => name.endsWith('/')) ? '\n\n' + MERGE : ''),
            'Replace'))) {
            return null;
        }
        return this.fetch(folder, server, items);
    }

    /**
     * Downloads files, and folders with everything in them, to the local paths
     * already chosen for them and says how it went; «Retry» fetches the failed
     * ones again.
     * @param {string} folder @param {config.Server} server @param {Download[]} items
     */
    async fetch(folder, server, items) {
        const result = { downloaded: 0, skipped: /** @type {string[]} */ ([]), failed: /** @type {string[]} */ ([]), cancelled: false };
        /** @type {Download[]} */
        const failed = [];
        const session = await this.session(folder, server);
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Dispatch: downloading from ' + server.name,
            cancellable: true,
        }, async (progress, token) => {
            const queue = [...items];
            while (queue.length) {
                if (token.isCancellationRequested) {
                    result.cancelled = true;
                    break;
                }
                const item = /** @type {Download} */ (queue.shift());
                progress.report({ message: item.remote });
                try {
                    if (item.dir) {
                        const entries = await session.run((t) => t.list(item.remote));
                        fs.mkdirSync(item.local, { recursive: true });
                        /** @type {Download[]} */
                        const inside = [];
                        for (const entry of entries) {
                            const remote = path.posix.join(item.remote, entry.name);
                            // the name comes from the server: one with a separator or «..» would land outside the chosen folder
                            if (entry.name === '' || entry.name === '.' || entry.name === '..' || entry.name.includes('/') || entry.name.includes(path.sep)) {
                                result.skipped.push(remote + ': not a plain file name');
                            } else {
                                inside.push({ remote, local: path.join(item.local, entry.name), dir: entry.type === 'dir' });
                            }
                        }
                        // depth first, so the files of one folder come down together
                        queue.unshift(...inside);
                    } else {
                        fs.mkdirSync(path.dirname(item.local), { recursive: true });
                        await session.run((t) => t.download(item.remote, item.local));
                        this.log('↓ ' + server.name + ':' + item.remote + '  →  ' + (config.relative(folder, item.local) ?? item.local));
                        result.downloaded += 1;
                    }
                } catch (error) {
                    this.log('✗ ' + server.name + ':' + item.remote + ': ' + message(error));
                    failed.push(item);
                }
            }
        });
        result.failed = failed.map((item) => item.remote);

        const summary = count(result.downloaded, 'file', 'files') + ' downloaded from ' + server.name;
        this.log(summary + (result.failed.length ? ', ' + result.failed.length + ' failed' : '') + (result.cancelled ? ' (cancelled)' : ''));
        result.skipped.forEach((line) => this.log('  not downloaded: ' + line));
        const showLog = (choice) => { if (choice) { this.output.show(); } };
        if (result.failed.length) {
            vscode.window.showErrorMessage('Dispatch: ' + count(result.failed.length, 'item', 'items') + ' did not come down from ' + server.name + ': ' + listed(result.failed, 4, '; ') + '. ' + summary + '.', 'Retry', 'Show Log')
                .then((choice) => {
                    if (choice === 'Retry') {
                        this.fetch(folder, server, failed).catch((error) => vscode.window.showErrorMessage('Dispatch: ' + message(error)));
                    } else if (choice === 'Show Log') {
                        this.output.show();
                    }
                });
        } else if (result.cancelled) {
            vscode.window.showWarningMessage('Dispatch: download cancelled. ' + summary + '; the rest was not fetched.', 'Show Log').then(showLog);
        } else if (result.skipped.length) {
            vscode.window.showWarningMessage('Dispatch: ' + summary + '. Not downloaded: ' + listed(result.skipped, 4, '; ') + '.', 'Show Log').then(showLog);
        } else {
            vscode.window.showInformationMessage('Dispatch: ' + summary + '.');
        }
        return result;
    }

    /** @param {string} folder @param {config.Server} server @param {string} dir */
    async list(folder, server, dir) {
        const session = await this.session(folder, server);
        return session.run((t) => t.list(dir));
    }

    /** @param {string} folder @param {config.Server} server @param {string} remotePath */
    async read(folder, server, remotePath) {
        const session = await this.session(folder, server);
        return session.run((t) => t.read(remotePath));
    }

    /** @param {string} folder @param {config.Server} server @param {string} remotePath @param {string} localAbs */
    async download(folder, server, remotePath, localAbs) {
        const session = await this.session(folder, server);
        fs.mkdirSync(path.dirname(localAbs), { recursive: true });
        await session.run((t) => t.download(remotePath, localAbs));
        this.log('↓ ' + server.name + ':' + remotePath + '  →  ' + config.relative(folder, localAbs));
    }

    /** @param {string} folder @param {config.Server} server @param {string} remotePath @param {boolean} isDir */
    async remove(folder, server, remotePath, isDir) {
        const session = await this.session(folder, server);
        await session.run((t) => (isDir ? t.removeDir(remotePath) : t.remove(remotePath)));
        this.log('− ' + server.name + ':' + remotePath);
    }

    dispose() {
        this.dropSessions();
        this.output.dispose();
        this.changed.dispose();
    }
}

/**
 * Asks before something that cannot be taken back, in a modal: true only when
 * the person picked the action. One function, so the tests can answer it.
 */
const prompts = {
    /** @param {string} text @param {string} detail @param {string} action @returns {Promise<boolean>} */
    async confirm(text, detail, action) {
        return (await vscode.window.showWarningMessage(text, { modal: true, detail }, action)) === action;
    },
};

/**
 * @param {string} gitPath @param {string} cwd @param {string[]} args
 * @param {Record<string, string>} [env] added to the editor's environment (a scratch GIT_INDEX_FILE)
 * @returns {Promise<string>}
 */
function git(gitPath, cwd, args, env) {
    return new Promise((resolve, reject) => {
        execFile(gitPath, args, { cwd, maxBuffer: 16 * 1024 * 1024, env: env ? { ...process.env, ...env } : undefined }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error((stderr || stdout || error.message).trim()));
            } else {
                resolve(stdout);
            }
        });
    });
}

/** @param {unknown} error */
function message(error) {
    return error instanceof Error ? error.message : String(error);
}

module.exports = { Deployer, git, message, prompts };
