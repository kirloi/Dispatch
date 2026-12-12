// @ts-check
// The «Git» panel's Log: branches on the left, the commits in the middle (with
// text, branch, user, date and path filters), and on the right what the
// selected commit changed. It reads through the git command line, and acts
// through the editor's own Git extension where that asks for credentials
// (fetch, pull, push).
'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { git, message, prompts } = require('./deploy');
const { html } = require('./commitView');

const PAGE = 200;
const FIELD = '\x1f';
const RECORD = '\x1e';
const FORMAT = ['%H', '%P', '%an', '%at', '%D', '%s'].join('%x1f') + '%x1e';

class LogView {
    /**
     * @param {vscode.ExtensionContext} context
     * @param {import('./deploy').Deployer} deployer
     * @param {import('./commitView').CommitView} commitView for the repository it already tracks
     */
    constructor(context, deployer, commitView) {
        this.context = context;
        this.deployer = deployer;
        this.commitView = commitView;
        /** @type {vscode.WebviewView | undefined} */
        this.view = undefined;
        /** @type {vscode.Disposable | undefined} */
        this.watch = undefined;
        /** @type {NodeJS.Timeout | undefined} */
        this.timer = undefined;
        deployer.onDidChangeConfig(() => this.send({ type: 'changed' }));
    }

    /** @param {vscode.WebviewView} view */
    resolveWebviewView(view) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const icons = vscode.Uri.joinPath(this.context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
        view.webview.options = { enableScripts: true, localResourceRoots: [media, icons] };
        view.webview.html = html(view.webview, media, icons, 'log');
        view.webview.onDidReceiveMessage((msg) => this.receive(msg));
        view.onDidDispose(() => { this.view = undefined; });
    }

    /** @param {any} msg */
    send(msg) {
        this.view && this.view.webview.postMessage(msg);
    }

    /** The repository, its folder and the git program, or undefined outside a repository. */
    async where() {
        const repo = await this.commitView.repo();
        const api = await this.commitView.git();
        if (!repo || !api) {
            return undefined;
        }
        if (!this.watch) {
            // a commit, a checkout or a fetch changes the log: tell the page, once things settle
            this.watch = repo.state.onDidChange(() => {
                clearTimeout(this.timer);
                this.timer = setTimeout(() => this.send({ type: 'changed' }), 800);
            });
        }
        return { repo, root: repo.rootUri.fsPath, gitPath: api.git.path, api };
    }

    /** Local branches, remote branches by remote, and tags. */
    async refs() {
        const at = await this.where();
        if (!at) {
            return null;
        }
        const out = await git(at.gitPath, at.root, ['for-each-ref', '--format=%(refname)%1f%(upstream:short)%1f%(HEAD)', 'refs/heads', 'refs/remotes', 'refs/tags']);
        const refs = { current: '', local: [], remotes: {}, tags: [] };
        for (const line of out.split('\n')) {
            const [name, upstream, head] = line.split(FIELD);
            if (!name) {
                continue;
            }
            if (name.startsWith('refs/heads/')) {
                const branch = name.slice('refs/heads/'.length);
                refs.local.push({ name: branch, upstream: upstream || '' });
                if (head === '*') {
                    refs.current = branch;
                }
            } else if (name.startsWith('refs/remotes/')) {
                const [remote, ...rest] = name.slice('refs/remotes/'.length).split('/');
                if (rest.join('/') !== 'HEAD') {
                    (refs.remotes[remote] = refs.remotes[remote] || []).push(rest.join('/'));
                }
            } else if (name.startsWith('refs/tags/')) {
                refs.tags.push(name.slice('refs/tags/'.length));
            }
        }
        const folder = this.deployer.folder();
        const server = folder ? this.deployer.server(folder) : undefined;
        return { ...refs, server: server ? server.name : '' };
    }

    /**
     * One page of commits, newest first.
     * @param {{ text?: string, branch?: string, author?: string, since?: string, path?: string }} filters
     * @param {number} skip
     */
    async commits(filters, skip) {
        const at = await this.where();
        if (!at) {
            return { items: [], more: false };
        }
        const text = (filters.text || '').trim();
        const args = ['-c', 'core.quotepath=off', 'log', '--date-order', '--format=' + FORMAT];
        if (/^[0-9a-f]{7,40}$/i.test(text)) {
            // a hash: that commit alone
            args.push('-n', '1', text);
        } else {
            args.push('-n', String(PAGE + 1), '--skip', String(skip));
            if (text) {
                args.push('--grep=' + text, '--fixed-strings', '--regexp-ignore-case');
            }
            if (filters.author) {
                args.push('--author=' + filters.author, '--regexp-ignore-case');
            }
            if (filters.since) {
                args.push('--since=' + filters.since);
            }
            args.push(filters.branch || '--all');
            if (filters.path) {
                args.push('--', filters.path);
            }
        }
        const out = await git(at.gitPath, at.root, args).catch((error) => {
            // an empty repository has no commits to list
            if (/does not have any commits|bad default revision|unknown revision/i.test(message(error))) {
                return '';
            }
            throw error;
        });
        const items = out.split(RECORD).map((record) => record.replace(/^\n/, '')).filter(Boolean).map((record) => {
            const [hash, parents, author, time, refs, subject] = record.split(FIELD);
            return {
                hash,
                parents: parents ? parents.split(' ') : [],
                author,
                time: Number(time) * 1000,
                refs: refs ? refs.split(', ').filter(Boolean) : [],
                subject,
            };
        });
        return { items: items.slice(0, PAGE), more: items.length > PAGE };
    }

    /** The full message of a commit and the files it changed. @param {string} hash */
    async details(hash) {
        const at = await this.where();
        if (!at) {
            return null;
        }
        const head = await git(at.gitPath, at.root, ['show', '--no-patch', '--format=%an%x1f%ae%x1f%at%x1f%P%x1f%B', hash]);
        const [author, email, time, parents, body] = head.split(FIELD);
        // against the first parent, so a merge shows what it brought in
        const names = await git(at.gitPath, at.root, ['-c', 'core.quotepath=off', 'show', '--format=', '--name-status', '-M', '-m', '--first-parent', hash]);
        const files = names.split('\n').filter(Boolean).map((line) => {
            const [status, first, second] = line.split('\t');
            const rel = second || first;
            return {
                path: rel,
                name: path.posix.basename(rel),
                dir: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
                status: status[0] === 'T' ? 'M' : status[0],
                from: second ? first : '',
                // removed from git by this commit, yet a file of that name is on disk now
                kept: status[0] === 'D' && fs.existsSync(path.join(at.root, rel)),
            };
        });
        return { hash, author, email, time: Number(time) * 1000, parents: parents ? parents.split(' ') : [], message: (body || '').trim(), files };
    }

    /** @param {any} msg */
    async receive(msg) {
        try {
            const at = await this.where();
            if (msg.type === 'ready' || msg.type === 'refs') {
                this.send({ type: 'refs', refs: await this.refs() });
            } else if (msg.type === 'load') {
                this.send({ type: 'commits', request: msg.request, skip: msg.skip, ...(await this.commits(msg.filters || {}, msg.skip || 0)) });
            } else if (msg.type === 'show') {
                this.send({ type: 'details', details: await this.details(msg.hash) });
            } else if (msg.type === 'clone') {
                await vscode.commands.executeCommand('dispatch.clone');
            } else if (msg.type === 'copy') {
                await vscode.env.clipboard.writeText(String(msg.text));
                vscode.window.setStatusBarMessage('$(clippy) Copied', 3000);
            } else if (!at) {
                return;
            } else if (msg.type === 'diff') {
                // the file before and after that commit, side by side
                const before = at.api.toGitUri(vscode.Uri.file(path.join(at.root, msg.from || msg.path)), msg.hash + '^');
                const after = at.api.toGitUri(vscode.Uri.file(path.join(at.root, msg.path)), msg.hash);
                await vscode.commands.executeCommand('vscode.diff', before, after, path.posix.basename(msg.path) + ' (' + msg.hash.slice(0, 8) + ')');
            } else if (msg.type === 'checkout') {
                const ref = String(msg.ref);
                const isBranch = (await git(at.gitPath, at.root, ['show-ref', '--verify', '--quiet', 'refs/heads/' + ref]).then(() => true, () => false))
                    || (await git(at.gitPath, at.root, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/' + ref]).then(() => true, () => false));
                const dirty = at.repo.state.workingTreeChanges.length + at.repo.state.indexChanges.length;
                const notes = [];
                if (!isBranch) {
                    notes.push('This is a single commit, not a branch: you end up on no branch (detached HEAD), and new commits there belong to no branch until you create one.');
                }
                if (dirty) {
                    notes.push('You have ' + dirty + (dirty === 1 ? ' uncommitted change' : ' uncommitted changes') + ': they come along, or the checkout stops if they clash.');
                }
                if (notes.length) {
                    if (!(await prompts.confirm('Check out ' + (isBranch ? ref : ref.slice(0, 8)) + '?', notes.join('\n\n'), 'Check Out'))) {
                        return;
                    }
                }
                await git(at.gitPath, at.root, ['checkout', ref]);
                await at.repo.status();
            } else if (msg.type === 'branch') {
                const name = await vscode.window.showInputBox({
                    title: 'New Branch from ' + (msg.label || msg.from.slice(0, 8)),
                    prompt: 'Branch name',
                    validateInput: (v) => (/^[^\s~^:?*[\\]+$/.test(v.trim()) ? undefined : 'A branch name has no spaces and none of ~ ^ : ? * [ \\'),
                });
                if (name) {
                    await git(at.gitPath, at.root, ['checkout', '-b', name.trim(), msg.from]);
                    await at.repo.status();
                }
            } else if (msg.type === 'fetch' || msg.type === 'pull' || msg.type === 'push') {
                const title = { fetch: 'fetching…', pull: 'pulling…', push: 'pushing…' }[msg.type];
                await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Dispatch: ' + title },
                    () => (msg.type === 'fetch' ? at.repo.fetch() : (msg.type === 'pull' ? at.repo.pull() : at.repo.push())));
                this.send({ type: 'changed' });
            } else if (msg.type === 'uploadFiles') {
                // the files as they are on disk now, which may be newer than that commit
                const folder = this.deployer.folder();
                const server = folder ? this.deployer.server(folder) : undefined;
                if (folder && server && Array.isArray(msg.paths) && msg.paths.length) {
                    const absolute = msg.paths.map((p) => path.join(at.root, String(p)));
                    await this.deployer.upload(folder, server, this.deployer.expand(folder, server, absolute));
                }
            } else if (msg.type === 'upload') {
                const folder = this.deployer.folder();
                if (folder) {
                    await this.deployer.uploadCommit(folder, at.root, at.gitPath, msg.hash);
                }
            }
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + message(error));
            this.send({ type: 'failed' });
        }
    }

    dispose() {
        clearTimeout(this.timer);
        this.watch && this.watch.dispose();
    }
}

module.exports = { LogView };
