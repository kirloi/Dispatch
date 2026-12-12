// @ts-check
// The «Commit» view: the changed files with a checkbox each, Amend, the
// message, «Commit» and «Commit and Push…». A commit takes exactly the ticked
// files as they are on disk (`git commit --only`), whatever is staged, and can
// upload what it changed to a server. The message can be written by Claude
// Code, through its command-line tool and the login it already has.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, exec } = require('child_process');
const vscode = require('vscode');
const { git, message, prompts } = require('./deploy');
const config = require('./config');

// The built-in Git extension's Status enum, by position (extensions/git/src/api/git.d.ts).
const UNTRACKED = 7;
const IGNORED = 8;
const LETTER = ['M', 'A', 'D', 'R', 'A', 'M', 'D', 'U', '', 'A', 'R', 'M', 'C', 'C', 'C', 'C', 'C', 'C', 'C'];

const HISTORY_KEY = 'dispatch.messages';
const OPTIONS_KEY = 'dispatch.commitOptions';
const HISTORY_MAX = 20;
const AUTHOR = /^[^<>]+\s<[^<>\s@]+@[^<>\s]+>$/;
// Changelists are labels this extension keeps per project: git knows nothing of them.
const LISTS_KEY = 'dispatch.changelists';
const STAGING_KEY = 'dispatch.stagingArea';
// What goes to Claude: enough of a large change to describe it, not all of it.
const DIFF_MAX = 60000;

const SYSTEM_PROMPT = [
    'You write git commit messages.',
    'Output only the commit message: no preamble, no code fences, no quotes around it.',
    'First line: a Conventional Commits subject, `type(scope): summary`, in the imperative, at most 72 characters,',
    'in the style of the recent subjects you are given.',
    'Then, unless the change is trivial, a blank line and a short body of `- ` bullets that say what changed and why,',
    'wrapped at 72 characters.',
    'Write in English. Describe only what the diff shows.',
].join(' ');

class CommitView {
    /** @param {vscode.ExtensionContext} context @param {import('./deploy').Deployer} deployer */
    constructor(context, deployer) {
        this.context = context;
        this.deployer = deployer;
        /** @type {vscode.WebviewView | undefined} */
        this.view = undefined;
        /** @type {any} the Git extension API */
        this.api = undefined;
        /** @type {vscode.Disposable[]} */
        this.watching = [];
        this.busy = false;
        deployer.onDidChangeConfig(() => this.post());
        context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('dispatch.commitMessageModel') || e.affectsConfiguration('dispatch.commitMessagePrompt')) {
                this.post();
            }
        }));
    }

    /** Connects to the built-in Git extension, once. */
    async git() {
        if (this.api) {
            return this.api;
        }
        const extension = vscode.extensions.getExtension('vscode.git');
        if (!extension) {
            return undefined;
        }
        const exported = extension.isActive ? extension.exports : await extension.activate();
        this.api = exported.getAPI(1);
        const watch = (repo) => this.watching.push(repo.state.onDidChange(() => this.post()));
        this.api.repositories.forEach(watch);
        this.watching.push(
            this.api.onDidOpenRepository((repo) => { watch(repo); this.post(); }),
            this.api.onDidCloseRepository(() => this.post()),
        );
        return this.api;
    }

    /** The repository of the project Dispatch works on. */
    async repo() {
        const api = await this.git();
        const folder = this.deployer.folder();
        if (!api || !folder) {
            return undefined;
        }
        return api.getRepository(vscode.Uri.file(folder)) || api.repositories[0];
    }

    /** Author and sign-off, kept per project. @returns {{ author: string, signoff: boolean }} */
    /** Per project: author, sign-off, the TODO check and the command run before a commit. */
    options() {
        return { author: '', signoff: false, checkTodo: false, beforeCommit: '', ...this.context.workspaceState.get(OPTIONS_KEY, {}) };
    }

    /** The project's changelists: their names, and which list each changed file is in. */
    lists() {
        const stored = this.context.workspaceState.get(LISTS_KEY, { names: [], files: {} });
        return { names: [...(stored.names || [])], files: { ...(stored.files || {}) } };
    }

    /** @param {{ names: string[], files: Record<string, string> }} lists */
    async saveLists(lists) {
        await this.context.workspaceState.update(LISTS_KEY, lists);
        await this.post();
    }

    /** True when the panel works with git's staging area instead of checkboxes and changelists. */
    staging() {
        return Boolean(this.context.workspaceState.get(STAGING_KEY, false));
    }

    /** @param {vscode.WebviewView} view */
    resolveWebviewView(view) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const icons = vscode.Uri.joinPath(this.context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
        view.webview.options = { enableScripts: true, localResourceRoots: [media, icons] };
        view.webview.html = html(view.webview, media, icons, 'commit');
        view.webview.onDidReceiveMessage((msg) => this.receive(msg));
        view.onDidChangeVisibility(() => { if (view.visible) { this.post(); } });
        view.onDidDispose(() => { this.view = undefined; });
    }

    /** Sends the current changes and settings to the panel. */
    async post() {
        if (!this.view) {
            return;
        }
        const repo = await this.repo();
        const folder = this.deployer.folder();
        const cfg = folder ? this.deployer.config(folder) : undefined;
        const changes = repo ? changesOf(repo) : [];
        const lists = this.lists();
        // the server a commit uploads to, what stops it, and which files it would leave out
        const target = folder && cfg && cfg.uploadTo ? this.deployer.server(folder, cfg.uploadTo) : undefined;
        const skip = (rel) => {
            if (!target || !repo || !folder) {
                return '';
            }
            const inFolder = config.relative(folder, path.join(repo.rootUri.fsPath, rel));
            return inFolder === null ? 'outside the project' : (config.skipReason(target, inFolder) || '');
        };
        // a file that is no longer changed drops out of its list
        const present = new Set(changes.map((c) => c.path));
        for (const file of Object.keys(lists.files)) {
            if (!present.has(file) || !lists.names.includes(lists.files[file])) {
                delete lists.files[file];
            }
        }
        this.view.webview.postMessage({
            type: 'state',
            hasRepo: Boolean(repo),
            branch: repo && repo.state.HEAD ? repo.state.HEAD.name || '' : '',
            changes: changes.map((c) => ({ ...c, list: lists.files[c.path] || '', skip: skip(c.path) })),
            merge: Boolean(repo && repo.state.mergeChanges.length),
            targetProblems: target ? config.problems(target) : (cfg && cfg.uploadTo ? ['it is not in this project any more'] : []),
            lists: lists.names,
            staging: this.staging(),
            staged: repo ? rowsOf(repo, repo.state.indexChanges) : [],
            unstaged: repo ? rowsOf(repo, [...repo.state.workingTreeChanges, ...(repo.state.untrackedChanges || [])]) : [],
            servers: cfg ? cfg.servers.map((s) => s.name) : [],
            uploadTo: cfg ? cfg.uploadTo : '',
            uploadAlways: cfg ? cfg.uploadAlways : true,
            options: this.options(),
            model: String(vscode.workspace.getConfiguration('dispatch').get('commitMessageModel') || 'haiku'),
            prompt: String(vscode.workspace.getConfiguration('dispatch').get('commitMessagePrompt') || ''),
            history: this.context.workspaceState.get(HISTORY_KEY, []),
            busy: this.busy,
        });
    }

    /** @param {any} msg */
    async receive(msg) {
        try {
            if (msg.type === 'ready' || msg.type === 'refresh') {
                const repo = await this.repo();
                if (repo && msg.type === 'refresh') {
                    await repo.status();
                }
                await this.post();
            } else if (msg.type === 'open') {
                await this.open(msg.path);
            } else if (msg.type === 'lastMessage') {
                const repo = await this.repo();
                const head = repo ? await repo.getCommit('HEAD') : undefined;
                this.view && this.view.webview.postMessage({ type: 'message', message: head ? head.message : '', onlyIfEmpty: true });
            } else if (msg.type === 'commit') {
                await this.commit(msg);
            } else if (msg.type === 'rollback') {
                await this.rollback(msg.paths);
            } else if (msg.type === 'generate') {
                await this.generate(msg);
            } else if (msg.type === 'options') {
                const author = String(msg.author || '').trim();
                if (author && !AUTHOR.test(author)) {
                    vscode.window.showErrorMessage('Dispatch: the author is written «Name <email>», for example «Ana Silva <ana@example.com>». It was not kept.');
                    return;
                }
                await this.context.workspaceState.update(OPTIONS_KEY, {
                    author,
                    signoff: Boolean(msg.signoff),
                    checkTodo: Boolean(msg.checkTodo),
                    beforeCommit: String(msg.beforeCommit || '').trim(),
                });
            } else if (msg.type === 'prompt') {
                await vscode.workspace.getConfiguration('dispatch').update('commitMessagePrompt', String(msg.value || '').trim(), vscode.ConfigurationTarget.Global);
            } else if (msg.type === 'upload') {
                const folder = this.deployer.folder();
                if (folder) {
                    const cfg = this.deployer.config(folder);
                    cfg.uploadTo = cfg.servers.some((s) => s.name === msg.to) ? msg.to : '';
                    cfg.uploadAlways = Boolean(msg.always);
                    this.deployer.saveConfig(folder, cfg);
                }
            } else if (msg.type === 'add') {
                // «Add to Git»: from then on the files are changes like any other
                const repo = await this.repo();
                if (repo && msg.paths.length) {
                    await repo.add(msg.paths.map((p) => path.join(repo.rootUri.fsPath, p)));
                }
            } else if (msg.type === 'ignore') {
                await this.ignore(msg.paths);
            } else if (msg.type === 'uploadFiles') {
                const repo = await this.repo();
                const folder = this.deployer.folder();
                const server = folder ? this.deployer.server(folder, msg.server || undefined) : undefined;
                if (!repo || !folder || !server) {
                    vscode.window.showWarningMessage('Dispatch: this project has no server yet. Add one under Deployment.');
                    return;
                }
                const found = config.problems(server);
                if (found.length) {
                    vscode.window.showErrorMessage('Dispatch: nothing was uploaded. ' + server.name + ' cannot be used: ' + found.join('; ') + '. Open Deployment to fix it.');
                    return;
                }
                const absolute = msg.paths.map((p) => path.join(repo.rootUri.fsPath, p));
                const go = await prompts.confirm(
                    'Upload ' + msg.paths.length + (msg.paths.length === 1 ? ' file' : ' files') + ' to ' + server.name + ' without committing them?',
                    'They go up as they are on disk now. System files, excluded paths and files no mapping covers are left out, and listed at the end.',
                    'Upload');
                if (!go) {
                    return;
                }
                await this.deployer.upload(folder, server, absolute);
            } else if (msg.type === 'model') {
                // the same setting as «dispatch.commitMessageModel», for every project
                const model = String(msg.value || '').trim();
                if (!/^[a-z0-9.\-]+$/i.test(model)) {
                    vscode.window.showErrorMessage('Dispatch: «' + model + '» is not a model name. Use haiku, sonnet, opus, or a model\'s full name.');
                    return;
                }
                await vscode.workspace.getConfiguration('dispatch').update('commitMessageModel', model, vscode.ConfigurationTarget.Global);
                await this.post();
            } else if (msg.type === 'staging') {
                await this.context.workspaceState.update(STAGING_KEY, Boolean(msg.value));
                await this.post();
            } else if (msg.type === 'stage' || msg.type === 'unstage') {
                const repo = await this.repo();
                if (repo && msg.paths.length) {
                    const absolute = msg.paths.map((p) => path.join(repo.rootUri.fsPath, p));
                    await (msg.type === 'stage' ? repo.add(absolute) : repo.revert(absolute));
                }
            } else if (msg.type === 'list.new' || msg.type === 'list.rename') {
                const lists = this.lists();
                const name = await vscode.window.showInputBox({
                    title: msg.type === 'list.new' ? 'New Changelist' : 'Rename Changelist',
                    prompt: 'Name',
                    value: msg.type === 'list.rename' ? msg.list : '',
                    validateInput: (v) => {
                        const typed = v.trim();
                        if (!typed) { return 'Give the changelist a name.'; }
                        if (['Changes', 'Unversioned Files'].includes(typed) || (lists.names.includes(typed) && typed !== msg.list)) { return 'There is already a list with that name.'; }
                        return undefined;
                    },
                });
                if (name === undefined) {
                    return;
                }
                const typed = name.trim();
                if (msg.type === 'list.new') {
                    lists.names.push(typed);
                    (msg.paths || []).forEach((p) => { lists.files[p] = typed; });
                } else {
                    lists.names = lists.names.map((n) => (n === msg.list ? typed : n));
                    Object.keys(lists.files).forEach((p) => { if (lists.files[p] === msg.list) { lists.files[p] = typed; } });
                }
                await this.saveLists(lists);
            } else if (msg.type === 'list.move') {
                const lists = this.lists();
                msg.paths.forEach((p) => {
                    if (msg.list && lists.names.includes(msg.list)) { lists.files[p] = msg.list; } else { delete lists.files[p]; }
                });
                await this.saveLists(lists);
            } else if (msg.type === 'list.delete') {
                // its files go back to «Changes»; nothing happens to the files themselves
                const lists = this.lists();
                lists.names = lists.names.filter((n) => n !== msg.list);
                Object.keys(lists.files).forEach((p) => { if (lists.files[p] === msg.list) { delete lists.files[p]; } });
                await this.saveLists(lists);
            } else if (msg.type === 'settings') {
                await vscode.commands.executeCommand('dispatch.deployment.open');
            }
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + message(error));
            this.busy = false;
            this.view && this.view.webview.postMessage({ type: 'generated', ok: false });
            await this.post();
        }
    }

    /**
     * «Add to .gitignore»: one rule per file or folder (a folder ends in «/»).
     * A rule does not stop git tracking a file it already tracks, so those
     * files leave the index too, after asking. They stay on disk; the next
     * commit removes them from the repository.
     * @param {string[]} paths relative to the repository
     */
    async ignore(paths) {
        const repo = await this.repo();
        const api = await this.git();
        if (!repo || !api || !paths.length) {
            return;
        }
        const root = repo.rootUri.fsPath;
        const specs = paths.map((p) => p.replace(/\/$/, ''));
        // a folder can hold tracked files that have not changed, so they are not in the panel: git is asked
        const tracked = (await git(api.git.path, root, ['ls-files', '-z', '--', ...specs])).split('\0').filter(Boolean);
        if (tracked.length) {
            const go = await prompts.confirm(
                'Stop tracking ' + tracked.length + (tracked.length === 1 ? ' file' : ' files') + ' and add ' + (tracked.length === 1 ? 'it' : 'them') + ' to .gitignore?',
                'Git tracks ' + (tracked.length === 1 ? 'it' : 'them') + ', so a rule alone would not ignore ' + (tracked.length === 1 ? 'it' : 'them')
                    + '. They stay on disk. The next commit removes them from the repository, and pulling that commit deletes them from other people\'s copies.\n\n'
                    + tracked.slice(0, 8).join('\n') + (tracked.length > 8 ? '\n… and ' + (tracked.length - 8) + ' more' : ''),
                'Stop Tracking');
            if (!go) {
                return;
            }
            // before the rule is written: if git refuses (staged content it would lose), nothing has changed
            await git(api.git.path, root, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...specs]);
        }
        const file = path.join(root, '.gitignore');
        const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const known = new Set(before.split(/\r?\n/).map((line) => line.trim()));
        // a leading slash ties the rule to this exact place, not to every folder of that name
        const lines = paths.map((p) => '/' + p).filter((line) => !known.has(line));
        if (lines.length) {
            fs.writeFileSync(file, before + (before && !before.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n');
        }
        await repo.status();
    }

    /** Shows what changed in one file. @param {string} rel */
    async open(rel) {
        const repo = await this.repo();
        if (!repo) {
            return;
        }
        const uri = vscode.Uri.file(path.join(repo.rootUri.fsPath, rel));
        try {
            await vscode.commands.executeCommand('git.openChange', uri);
        } catch (error) {
            await vscode.commands.executeCommand('vscode.open', uri);
        }
    }

    /**
     * @param {{ paths: string[], untracked: string[], message: string, amend: boolean, push: boolean, staged?: boolean }} request
     *   `staged`: commit what is in git's staging area, not the ticked files
     */
    async commit(request) {
        const repo = await this.repo();
        if (!repo || this.busy) {
            return;
        }
        const api = await this.git();
        const root = repo.rootUri.fsPath;
        const text = request.message.trim();
        if (!text) {
            vscode.window.showWarningMessage('Dispatch: write a commit message first.');
            return;
        }
        if (request.staged ? (!repo.state.indexChanges.length && !request.amend) : (!request.paths.length && !request.amend)) {
            vscode.window.showWarningMessage(request.staged ? 'Dispatch: stage the files to commit.' : 'Dispatch: tick the files to commit.');
            return;
        }
        const committed = request.staged ? repo.state.indexChanges.length : request.paths.length;

        // Upload after commit is on: make sure it can run before anything is committed,
        // so a commit never goes in while its upload silently does not happen.
        const folder = this.deployer.folder();
        const cfg = folder ? this.deployer.config(folder) : undefined;
        const target = folder && cfg && cfg.uploadTo ? this.deployer.server(folder, cfg.uploadTo) : undefined;
        if (cfg && cfg.uploadTo) {
            if (!target) {
                vscode.window.showErrorMessage('Dispatch: nothing was committed. Upload after commit goes to ' + cfg.uploadTo + ', which is not in this project any more: choose another server, or «None», under the gear.');
                return;
            }
            const found = config.problems(target);
            if (found.length) {
                vscode.window.showErrorMessage('Dispatch: nothing was committed. Upload after commit goes to ' + target.name + ', but ' + found.join('; ') + '. Fix it under Deployment, or choose «None» under the gear.');
                return;
            }
            // asked now, if it is not stored yet: cancelling leaves nothing committed
            await this.deployer.password(String(folder), target);
        }
        if (repo.state.mergeChanges.length) {
            vscode.window.showWarningMessage('Dispatch: a merge is in progress. Finish it in the Source Control view, which commits the whole merge.');
            return;
        }

        const options = this.options();
        this.busy = true;
        await this.post();
        try {
            // «Run before commit»: a command that must succeed, or nothing is committed
            if (options.beforeCommit) {
                const before = await this.changedPaths(api.git.path, root);
                const outcome = await this.runBefore(options.beforeCommit, root);
                if (!outcome.ok) {
                    vscode.window.showErrorMessage('Dispatch: nothing was committed. «' + options.beforeCommit + '» failed' + outcome.why + '.', 'Show Log')
                        .then((choice) => { if (choice) { this.deployer.output.show(); } });
                    return;
                }
                const made = [...(await this.changedPaths(api.git.path, root))].filter((p) => !before.has(p) && !request.paths.includes(p));
                if (made.length && !request.staged) {
                    vscode.window.showWarningMessage('Dispatch: «' + options.beforeCommit + '» changed ' + made.slice(0, 4).join(', ')
                        + (made.length > 4 ? ' and ' + (made.length - 4) + ' more' : '') + ', which ' + (made.length === 1 ? 'is' : 'are') + ' not ticked: left out of this commit.');
                }
            }
            // «Check TODO»: a new TODO or FIXME is asked about
            if (options.checkTodo) {
                const found = await this.newTodos(api.git.path, root, request);
                if (found.length && !(await prompts.confirm(
                    found.length + (found.length === 1 ? ' new TODO or FIXME' : ' new TODOs or FIXMEs') + ' in this commit. Commit anyway?',
                    found.slice(0, 8).join('\n') + (found.length > 8 ? '\n…' : ''), 'Commit Anyway'))) {
                    return;
                }
            }
            // new files have to be known to git before a commit can name them
            if (request.untracked.length && !request.staged) {
                await git(api.git.path, root, ['add', '--', ...request.untracked]);
            }
            // --only: these paths as they are on disk, and nothing else that happens to be staged
            const args = ['commit', '-m', text];
            if (request.amend) {
                args.push('--amend');
            }
            if (options.signoff) {
                args.push('--signoff');
            }
            if (options.author) {
                args.push('--author=' + options.author);
            }
            const untrack = request.staged ? [] : await untracking(api.git.path, root, request.paths);
            if (untrack.length) {
                await commitUntracking(api.git.path, root, args, request.paths, untrack);
            } else {
                if (!request.staged) {
                    args.push('--only', '--', ...request.paths);
                }
                await git(api.git.path, root, args);
            }
            await repo.status();

            const history = [text, ...this.context.workspaceState.get(HISTORY_KEY, []).filter((m) => m !== text)].slice(0, HISTORY_MAX);
            await this.context.workspaceState.update(HISTORY_KEY, history);
            this.view && this.view.webview.postMessage({ type: 'committed' });
            vscode.window.setStatusBarMessage('$(check) Committed ' + committed + (committed === 1 ? ' file' : ' files'), 6000);

            if (request.push) {
                try {
                    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Dispatch: pushing…' }, () => repo.push());
                    vscode.window.setStatusBarMessage('$(repo-push) Pushed', 6000);
                } catch (error) {
                    vscode.window.showErrorMessage('Dispatch: the commit is in, but the push failed: ' + message(error) + ' Push again from the Git panel once it is fixed.');
                }
            }

            if (folder && cfg && target) {
                const hash = (await git(api.git.path, root, ['rev-parse', 'HEAD'])).trim();
                try {
                    await this.deployer.uploadCommit(folder, root, api.git.path, hash, target.name);
                } catch (error) {
                    vscode.window.showErrorMessage('Dispatch: committed ' + hash.slice(0, 8) + ', but the upload to ' + target.name + ' did not run: ' + message(error), 'Retry Upload')
                        .then((choice) => {
                            if (choice) {
                                this.deployer.uploadCommit(folder, root, api.git.path, hash, target.name)
                                    .catch((again) => vscode.window.showErrorMessage('Dispatch: ' + message(again)));
                            }
                        });
                }
                if (!cfg.uploadAlways) {
                    cfg.uploadTo = '';
                    this.deployer.saveConfig(folder, cfg);
                }
            }
        } finally {
            this.busy = false;
            await this.post();
        }
    }

    /** The paths git reports as changed or new, to see what a command touched. */
    async changedPaths(gitPath, root) {
        const out = await git(gitPath, root, ['-c', 'core.quotepath=off', 'status', '--porcelain', '--untracked-files=all']).catch(() => '');
        return new Set(out.split('\n').filter(Boolean).map((line) => line.slice(3).replace(/^.* -> /, '')));
    }

    /**
     * Runs the «before commit» command in the repository's folder, with its
     * output in Dispatch's log. Five minutes at most.
     * @returns {Thenable<{ ok: boolean, why: string }>}
     */
    runBefore(command, root) {
        this.deployer.log('$ ' + command);
        return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Dispatch: running «' + command + '» before the commit…' },
            () => new Promise((resolve) => {
                exec(command, { cwd: root, timeout: 300000, maxBuffer: 8 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
                    const output = (String(stdout) + String(stderr)).trim();
                    if (output) {
                        output.split('\n').forEach((line) => this.deployer.log('  ' + line));
                    }
                    if (!error) {
                        resolve({ ok: true, why: '' });
                        return;
                    }
                    const last = output.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200);
                    const why = error.killed ? ' (it ran for more than five minutes)' : ' (exit ' + (error.code === undefined ? '?' : error.code) + (last ? ': ' + last : '') + ')';
                    this.deployer.log('  failed' + why);
                    resolve({ ok: false, why });
                });
            }));
    }

    /** The added lines of this commit that hold TODO or FIXME, as «file: line». */
    async newTodos(gitPath, root, request) {
        const found = [];
        const pattern = /\b(TODO|FIXME)\b/;
        // git diffs what is staged, or the ticked tracked files: not the new ones (read below), nor
        // those leaving git, whose edits stay out of the commit. With no such file there is no diff
        // to run: an empty list of paths would make git diff every changed file
        const tracked = request.paths.filter((p) => !request.untracked.includes(p));
        const untrack = request.staged ? [] : await untracking(gitPath, root, tracked).catch(() => []);
        const kept = tracked.filter((p) => !untrack.includes(p));
        const diff = request.staged || kept.length
            ? await git(gitPath, root, ['-c', 'core.quotepath=off', 'diff', request.staged ? '--cached' : 'HEAD', '--unified=0', '--',
                ...(request.staged ? [] : kept)]).catch(() => '')
            : '';
        let file = '';
        for (const line of diff.split('\n')) {
            if (line.startsWith('+++ ')) {
                file = line.replace(/^\+\+\+ (b\/)?/, '');
            } else if (line.startsWith('+') && pattern.test(line)) {
                found.push(file + ': ' + line.slice(1).trim().slice(0, 100));
            }
        }
        for (const rel of request.staged ? [] : request.untracked) {
            const abs = path.join(root, rel);
            if (fs.existsSync(abs) && fs.statSync(abs).size < 500000) {
                fs.readFileSync(abs, 'utf8').split('\n').forEach((line) => { if (pattern.test(line)) { found.push(rel + ': ' + line.trim().slice(0, 100)); } });
            }
        }
        return found;
    }

    /** Puts tracked files back to their last committed state, after asking. @param {string[]} paths */
    async rollback(paths) {
        const repo = await this.repo();
        const api = await this.git();
        if (!repo || !paths.length) {
            return;
        }
        const answer = await vscode.window.showWarningMessage(
            'Roll back ' + paths.length + (paths.length === 1 ? ' file' : ' files') + ' to the last commit? Your changes to them are lost.',
            { modal: true }, 'Roll Back');
        if (answer !== 'Roll Back') {
            return;
        }
        await git(api.git.path, repo.rootUri.fsPath, ['checkout', 'HEAD', '--', ...paths]);
        await repo.status();
        await this.post();
    }

    /**
     * Asks Claude Code for a commit message for the ticked files (all the
     * changes when none is ticked) and puts it in the message box.
     * @param {{ paths: string[], untracked: string[], staged?: boolean }} request
     */
    async generate(request) {
        const repo = await this.repo();
        const api = await this.git();
        if (!repo || !api) {
            return;
        }
        const root = repo.rootUri.fsPath;
        const tracked = request.paths.filter((p) => !request.untracked.includes(p));
        // a file leaving git while it stays on disk is a removal for the commit, not an edit
        const untrack = request.staged ? [] : await untracking(api.git.path, root, tracked).catch(() => []);
        const kept = tracked.filter((p) => !untrack.includes(p));
        const parts = [];

        const subjects = await git(api.git.path, root, ['log', '-12', '--format=%s']).catch(() => '');
        parts.push('Recent commit subjects, for the style:\n' + (subjects.trim() || '(none yet)'));

        let diff = '';
        if (request.staged) {
            diff = await git(api.git.path, root, ['-c', 'core.quotepath=off', 'diff', '--cached']).catch(() => '');
        } else if (kept.length || !request.paths.length) {
            diff = await git(api.git.path, root, ['-c', 'core.quotepath=off', 'diff', 'HEAD', '--', ...kept]).catch(() => '');
        }
        if (untrack.length) {
            diff += await git(api.git.path, root, ['-c', 'core.quotepath=off', 'diff', '--cached', '--', ...untrack]).catch(() => '');
        }
        for (const rel of request.untracked) {
            const file = path.join(root, rel);
            const body = fs.existsSync(file) && fs.statSync(file).size < 20000 ? fs.readFileSync(file, 'utf8') : '(contents left out)';
            diff += '\nNew file: ' + rel + '\n' + body.split('\n').map((line) => '+' + line).join('\n') + '\n';
        }
        if (!diff.trim()) {
            vscode.window.showWarningMessage('Dispatch: there is no change to describe.');
            this.view && this.view.webview.postMessage({ type: 'generated', ok: false });
            return;
        }
        if (diff.length > DIFF_MAX) {
            diff = diff.slice(0, DIFF_MAX) + '\n[the diff goes on: ' + (diff.length - DIFF_MAX) + ' more characters left out]\n';
        }
        parts.push('Diff:\n' + diff);

        const settings = vscode.workspace.getConfiguration('dispatch');
        const branch = repo.state.HEAD && repo.state.HEAD.name ? repo.state.HEAD.name : '';
        const extra = String(settings.get('commitMessagePrompt') || '').trim().replace(/\$GIT_BRANCH_NAME/g, branch);
        const system = extra ? SYSTEM_PROMPT + '\n\nAlso follow these instructions from the person committing:\n' + extra : SYSTEM_PROMPT;
        const text = await claude(String(settings.get('claudePath') || ''), String(settings.get('commitMessageModel') || 'haiku'), parts.join('\n\n'), system);
        this.view && this.view.webview.postMessage({ type: 'message', message: clean(text) });
        this.view && this.view.webview.postMessage({ type: 'generated', ok: true });
    }

    dispose() {
        this.watching.forEach((d) => d.dispose());
    }
}

/** Where the Claude Code command-line tool usually is; an editor started from the Dock has a short PATH. */
function findClaude(configured) {
    const home = os.homedir();
    const candidates = [
        configured,
        path.join(home, '.local', 'bin', 'claude'),
        path.join(home, '.claude', 'local', 'claude'),
        '/opt/homebrew/bin/claude',
        '/usr/local/bin/claude',
    ].filter(Boolean);
    return candidates.find((file) => fs.existsSync(file)) || 'claude';
}

/**
 * One question to Claude Code in print mode, with no tools and no MCP servers,
 * from a neutral folder so no project instructions are loaded. It signs in
 * with the login the tool already has: no API key.
 * @param {string} configured @param {string} model @param {string} input @param {string} [system]
 * @returns {Promise<string>}
 */
function claude(configured, model, input, system = SYSTEM_PROMPT) {
    return new Promise((resolve, reject) => {
        const args = ['-p', '--model', model, '--tools', '', '--strict-mcp-config', '--no-session-persistence',
            '--disable-slash-commands', '--system-prompt', system, 'Write the commit message for the change on stdin.'];
        const child = spawn(findClaude(configured), args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const timer = setTimeout(() => { child.kill(); reject(new Error('Claude Code took more than two minutes to answer.')); }, 120000);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(new Error('Claude Code could not be started (' + error.message + '). Install it, or set its path in the setting «dispatch.claudePath».'));
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0 && out.trim()) {
                resolve(out);
            } else {
                reject(new Error('Claude Code gave no message' + ((err || out).trim() ? ': ' + (err || out).trim().slice(0, 300) : '.') + ' Run «claude» once in a terminal to check that it is signed in.'));
            }
        });
        child.stdin.end(input);
    });
}

/**
 * The files among these that git no longer tracks but that are still on
 * disk: taken out of the index by «Add to .gitignore» (or `git rm --cached`),
 * for the next commit to remove them from the repository.
 * @param {string} gitPath @param {string} root @param {string[]} paths
 * @returns {Promise<string[]>}
 */
async function untracking(gitPath, root, paths) {
    // no paths would mean every path to git
    if (!paths.length) {
        return [];
    }
    const out = await git(gitPath, root, ['diff', '--cached', '--name-only', '--diff-filter=D', '-z', '--', ...paths]);
    return out.split('\0').filter((p) => p && fs.existsSync(path.join(root, p)));
}

/**
 * Commits the ticked files as `git commit --only` does (a scratch index that
 * starts from HEAD, with those paths as they are on disk), except the files to
 * untrack, which leave it: --only would add them back from disk. The real
 * index then takes the committed state of those paths, as after --only.
 * @param {string} gitPath @param {string} root @param {string[]} args the commit and its options, no paths
 * @param {string[]} paths every ticked path @param {string[]} untrack those to take out of git
 */
async function commitUntracking(gitPath, root, args, paths, untrack) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-index-'));
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    const rest = paths.filter((p) => !untrack.includes(p));
    try {
        await git(gitPath, root, ['read-tree', 'HEAD'], env);
        if (rest.length) {
            // -f: a ticked file goes in even when a rule matches it, as with --only
            await git(gitPath, root, ['add', '-A', '-f', '--', ...rest], env);
        }
        await git(gitPath, root, ['rm', '--cached', '-q', '--', ...untrack], env);
        await git(gitPath, root, args, env);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    await git(gitPath, root, ['reset', '-q', '--', ...paths]);
}

/** A model sometimes wraps its answer in a code fence all the same. */
function clean(text) {
    return text.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
}

/**
 * A removal git knows of whose file is still on disk: the file leaves the
 * repository (ignored, or `git rm --cached`) but is not deleted anywhere. The
 * panel shows it apart from a file deleted from disk, which is struck through.
 * @param {string} letter the status letter @param {string} file absolute path
 */
function leavesGitOnly(letter, file) {
    return letter === 'D' && fs.existsSync(file);
}

/**
 * One row per changed file, whether staged or not: the panel decides by its
 * own checkboxes, not by the index.
 * @param {any} repo
 */
function changesOf(repo) {
    const root = repo.rootUri.fsPath;
    const state = repo.state;
    /** @type {Map<string, { path: string, name: string, dir: string, status: string, group: string, from: string, kept: boolean }>} */
    const rows = new Map();
    const all = [...state.indexChanges, ...state.workingTreeChanges, ...(state.untrackedChanges || []), ...state.mergeChanges];
    for (const change of all) {
        if (change.status === IGNORED) {
            continue;
        }
        const uri = change.renameUri || change.uri;
        const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
        const letter = LETTER[change.status] || 'M';
        const from = letter === 'R' ? path.relative(root, change.originalUri.fsPath).split(path.sep).join('/') : '';
        const existing = rows.get(rel);
        // a file added or renamed in the index and edited again stays «added» / «renamed»
        if (existing && existing.status !== 'M') {
            continue;
        }
        rows.set(rel, {
            path: rel,
            name: path.posix.basename(rel),
            dir: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
            status: letter,
            group: change.status === UNTRACKED ? 'unversioned' : 'changes',
            from,
            kept: leavesGitOnly(letter, uri.fsPath),
        });
    }
    return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The rows of one side of the staging area (the index, or the working tree).
 * @param {any} repo @param {any[]} changes
 */
function rowsOf(repo, changes) {
    const root = repo.rootUri.fsPath;
    return changes
        .filter((change) => change.status !== IGNORED)
        .map((change) => {
            const uri = change.renameUri || change.uri;
            const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
            const letter = LETTER[change.status] || 'M';
            return {
                path: rel,
                name: path.posix.basename(rel),
                dir: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
                status: letter,
                group: change.status === UNTRACKED ? 'unversioned' : 'changes',
                from: '',
                list: '',
                kept: leavesGitOnly(letter, uri.fsPath),
            };
        })
        .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The page of a panel: its stylesheet and script from media/, under a content
 * policy that only lets this extension's own files run.
 * @param {vscode.Webview} webview @param {vscode.Uri} media @param {vscode.Uri} icons @param {string} name
 */
function html(webview, media, icons, name) {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const uri = (base, file) => webview.asWebviewUri(vscode.Uri.joinPath(base, file));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri(icons, 'codicon.css')}">
<link rel="stylesheet" href="${uri(media, 'panels.css')}">
</head>
<body class="${name}">
<div id="app"></div>
<script nonce="${nonce}" src="${uri(media, 'ui.js')}"></script>
<script nonce="${nonce}" src="${uri(media, name + '.js')}"></script>
</body>
</html>`;
}

module.exports = { CommitView, html, clean, AUTHOR, changesOf };
