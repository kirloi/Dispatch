// @ts-check
// Runs inside the editor (see run.mjs): activates Dispatch in a throwaway
// project with a Git repository and a local FTP server, then commits through
// the Commit panel's own code and checks what reached the server.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');
const FtpSrv = require('ftp-srv');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = /** @type {any} */ ({ info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child() { return this; } });

async function run() {
    const resultFile = String(process.env.DISPATCH_TEST_RESULT);
    const remoteRoot = String(process.env.DISPATCH_TEST_REMOTE);
    const port = Number(process.env.DISPATCH_TEST_PORT);
    /** @type {{ name: string, ok: boolean, error?: string }[]} */
    const results = [];
    const step = async (name, work) => {
        try {
            await work();
            results.push({ name, ok: true });
        } catch (error) {
            results.push({ name, ok: false, error: error instanceof Error ? (error.stack || error.message) : String(error) });
        }
    };

    const ftpServer = new FtpSrv({ url: 'ftp://127.0.0.1:' + port, pasv_url: '127.0.0.1', anonymous: false, log: quiet });
    ftpServer.on('login', ({ username, password }, resolve, reject) => {
        username === 'tester' && password === 'secret' ? resolve({ root: remoteRoot }) : reject(new Error('bad login'));
    });
    await ftpServer.listen();

    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    let api;
    const asked = [];
    require('../../src/deploy').prompts.confirm = async (text) => { asked.push(text); return true; };

    try {
        await step('the extension activates and exposes its parts', async () => {
            const extension = vscode.extensions.getExtension('local.dispatch');
            assert.ok(extension, 'extension local.dispatch is not installed in this run');
            api = await extension.activate();
            assert.ok(api.deployer && api.commitView);
        });

        await step('every contributed command is registered', async () => {
            const have = new Set(await vscode.commands.getCommands(true));
            const want = require('../../package.json').contributes.commands.map((c) => c.command);
            const missing = want.filter((c) => !have.has(c));
            assert.deepEqual(missing, []);
        });

        await step('the project settings load and the stored password connects', async () => {
            const server = api.deployer.server(folder);
            assert.equal(server.name, 'TEST');
            await api.deployer.context.secrets.store(require('../../src/config').secretKey(folder, 'TEST'), 'secret');
            assert.equal(await api.deployer.test(server, 'secret'), 0);
        });

        await step('the Commit view opens and lists the changes', async () => {
            await vscode.commands.executeCommand('dispatch.commit.focus');
            for (let i = 0; i < 40 && !(await api.commitView.repo()); i++) { await sleep(250); }
            const repo = await api.commitView.repo();
            assert.ok(repo, 'the Git extension did not open the repository');
            await repo.status();
            assert.ok(api.commitView.view, 'the webview view was not resolved');
        });

        await step('a commit takes only the ticked files and uploads them', async () => {
            await api.commitView.commit({ paths: ['a.txt', 'sub/new.txt'], untracked: ['sub/new.txt'], message: 'ticked files only', amend: false, push: false });
            const committed = execFileSync('git', ['show', '--name-only', '--format=%s', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
            assert.deepEqual(committed, ['ticked files only', 'a.txt', 'sub/new.txt']);
            const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: folder, encoding: 'utf8' });
            assert.match(dirty, /M\s+b\.txt/);
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'a.txt'), 'utf8'), 'a changed\n');
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'sub', 'new.txt'), 'utf8'), 'new file\n');
            assert.equal(fs.existsSync(path.join(remoteRoot, 'site', 'b.txt')), false, 'an unticked file was uploaded');
        });

        await step('amend rewrites the last commit without adding files', async () => {
            await api.commitView.commit({ paths: [], untracked: [], message: 'ticked files only, amended', amend: true, push: false });
            const log = execFileSync('git', ['log', '--format=%s'], { cwd: folder, encoding: 'utf8' }).trim().split('\n');
            assert.deepEqual(log, ['ticked files only, amended', 'first']);
        });

        await step('author and sign-off from the commit options reach git', async () => {
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b changed again\n');
            await api.commitView.receive({ type: 'options', author: 'Someone Else <someone@example.test>', signoff: true });
            await api.commitView.commit({ paths: ['b.txt'], untracked: [], message: 'with options', amend: false, push: false });
            const shown = execFileSync('git', ['log', '-1', '--format=%an|%b'], { cwd: folder, encoding: 'utf8' });
            assert.match(shown, /^Someone Else\|/);
            assert.match(shown, /Signed-off-by: Dispatch Test/);
            await api.commitView.receive({ type: 'options', author: '', signoff: false });
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'b.txt'), 'utf8'), 'b changed again\n');
        });

        await step('«this commit only» uploads once and then goes back to none', async () => {
            await api.commitView.receive({ type: 'upload', to: 'TEST', always: false });
            fs.writeFileSync(path.join(folder, 'a.txt'), 'a once more\n');
            await api.commitView.commit({ paths: ['a.txt'], untracked: [], message: 'once', amend: false, push: false });
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'a.txt'), 'utf8'), 'a once more\n');
            assert.equal(api.deployer.config(folder).uploadTo, '');
            fs.writeFileSync(path.join(folder, 'a.txt'), 'a not uploaded\n');
            await api.commitView.commit({ paths: ['a.txt'], untracked: [], message: 'not uploaded', amend: false, push: false });
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'a.txt'), 'utf8'), 'a once more\n');
            await api.commitView.receive({ type: 'upload', to: 'TEST', always: true });
        });

        await step('the Claude button sends the diff to the tool and takes its answer', async () => {
            // a stand-in for the Claude Code tool: it echoes what it was given, so the test spends nothing
            const fake = path.join(path.dirname(resultFile), 'fake-claude.sh');
            fs.writeFileSync(fake, ["#!/bin/sh", "echo '```'", "echo 'feat(test): generated subject'", "echo", "grep -c '^+b for claude' || true", "echo '```'", ""].join('\n'), { mode: 0o755 });
            await vscode.workspace.getConfiguration('dispatch').update('claudePath', fake, vscode.ConfigurationTarget.Global);
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b for claude\n');
            const real = api.commitView.view;
            const sent = [];
            api.commitView.view = { webview: { postMessage: (m) => { sent.push(m); return Promise.resolve(true); } } };
            try {
                await api.commitView.generate({ paths: ['b.txt'], untracked: [] });
            } finally {
                api.commitView.view = real;
            }
            const answer = sent.find((m) => m.type === 'message');
            assert.ok(answer, 'no message came back');
            assert.equal(answer.message, 'feat(test): generated subject\n\n1');
            assert.ok(sent.some((m) => m.type === 'generated' && m.ok));

            // the model picked in the panel is the one the tool is asked for
            fs.writeFileSync(fake, ['#!/bin/sh', 'echo "model $3"', ''].join('\n'), { mode: 0o755 });
            await api.commitView.receive({ type: 'model', value: 'sonnet' });
            assert.equal(vscode.workspace.getConfiguration('dispatch').get('commitMessageModel'), 'sonnet');
            const again = [];
            api.commitView.view = { webview: { postMessage: (m) => { again.push(m); return Promise.resolve(true); } } };
            try {
                await api.commitView.generate({ paths: ['b.txt'], untracked: [] });
            } finally {
                api.commitView.view = real;
            }
            assert.equal(again.find((m) => m.type === 'message').message, 'model sonnet');
            await api.commitView.receive({ type: 'model', value: 'not a model!' });
            assert.equal(vscode.workspace.getConfiguration('dispatch').get('commitMessageModel'), 'sonnet');
            await api.commitView.receive({ type: 'model', value: 'haiku' });
            fs.writeFileSync(fake, ['#!/bin/sh', 'printf "%s" "${10}" | tail -1', ''].join('\n'), { mode: 0o755 });
            await api.commitView.receive({ type: 'prompt', value: 'Mention the branch $GIT_BRANCH_NAME.' });
            const third = [];
            api.commitView.view = { webview: { postMessage: (m) => { third.push(m); return Promise.resolve(true); } } };
            try {
                await api.commitView.generate({ paths: ['b.txt'], untracked: [] });
            } finally {
                api.commitView.view = real;
            }
            assert.equal(third.find((m) => m.type === 'message').message, 'Mention the branch main.');
            await api.commitView.receive({ type: 'prompt', value: '' });
            execFileSync('git', ['checkout', 'HEAD', '--', 'b.txt'], { cwd: folder });
        });

        await step('from the Commit panel: add to Git, add to .gitignore, upload the chosen files', async () => {
            const repo = await api.commitView.repo();
            fs.writeFileSync(path.join(folder, 'fresh.txt'), 'fresh\n');
            fs.writeFileSync(path.join(folder, 'scratch.log'), 'noise\n');
            fs.mkdirSync(path.join(folder, 'tmp'), { recursive: true });
            fs.writeFileSync(path.join(folder, 'tmp', 'cache.bin'), 'x');
            await repo.status();

            await api.commitView.receive({ type: 'add', paths: ['fresh.txt'] });
            await repo.status();
            assert.match(execFileSync('git', ['status', '--porcelain'], { cwd: folder, encoding: 'utf8' }), /^A\s+fresh\.txt$/m);

            await api.commitView.receive({ type: 'ignore', paths: ['scratch.log', 'tmp/'] });
            await api.commitView.receive({ type: 'ignore', paths: ['scratch.log'] });
            const ignore = fs.readFileSync(path.join(folder, '.gitignore'), 'utf8');
            assert.equal(ignore, '.vscode/\n/scratch.log\n/tmp/\n');
            assert.doesNotMatch(execFileSync('git', ['status', '--porcelain'], { cwd: folder, encoding: 'utf8' }), /scratch\.log|tmp\//);

            await api.commitView.receive({ type: 'uploadFiles', paths: ['fresh.txt'], server: 'TEST' });
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'fresh.txt'), 'utf8'), 'fresh\n');

            await api.commitView.commit({ paths: ['fresh.txt', '.gitignore'], untracked: [], message: 'add fresh', amend: false, push: false });
            assert.ok(!asked.some((t) => /^Stop tracking/.test(t)), 'ignoring untracked files asked to stop tracking');
        });

        await step('add to .gitignore: tracked files stop being tracked after asking, and stay on disk and on the server', async () => {
            const repo = await api.commitView.repo();
            const run = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' });
            fs.mkdirSync(path.join(folder, 'logs'), { recursive: true });
            fs.writeFileSync(path.join(folder, 'logs', 'access.log'), 'one\n');
            fs.writeFileSync(path.join(folder, 'logs', 'error.log'), 'one\n');
            await api.commitView.commit({ paths: ['logs/access.log', 'logs/error.log'], untracked: ['logs/access.log', 'logs/error.log'], message: 'add logs', amend: false, push: false });
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'logs', 'access.log'), 'utf8'), 'one\n');
            fs.writeFileSync(path.join(folder, 'logs', 'access.log'), 'two\n');
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b not ticked\n');
            await repo.status();

            await api.commitView.receive({ type: 'ignore', paths: ['logs/'] });
            assert.ok(asked.some((t) => /^Stop tracking 2 files/.test(t)), 'tracked files were untracked without asking');
            assert.match(fs.readFileSync(path.join(folder, '.gitignore'), 'utf8'), /^\/logs\/$/m);
            assert.equal(run('ls-files', 'logs'), '');
            // the panel tells a file that only leaves git from one deleted from disk
            await repo.status();
            const leaving = require('../../src/commitView').changesOf(repo).filter((c) => c.path.startsWith('logs/'));
            assert.deepEqual(leaving.map((c) => [c.path, c.status, c.kept]), [['logs/access.log', 'D', true], ['logs/error.log', 'D', true]]);

            // with «delete on the server» on, an untracked file must still not be deleted there
            const file = path.join(folder, '.vscode', 'deployment.json');
            const saved = fs.readFileSync(file, 'utf8');
            const deleting = JSON.parse(saved);
            deleting.servers[0].deleteRemoved = true;
            fs.writeFileSync(file, JSON.stringify(deleting));
            try {
                await api.commitView.commit({ paths: ['.gitignore', 'logs/access.log', 'logs/error.log'], untracked: [], message: 'ignore the logs', amend: false, push: false });
            } finally {
                fs.writeFileSync(file, saved);
            }
            assert.deepEqual(run('show', '--name-status', '--format=%s', 'HEAD').trim().split('\n').filter(Boolean),
                ['ignore the logs', 'M\t.gitignore', 'D\tlogs/access.log', 'D\tlogs/error.log']);
            assert.equal(fs.readFileSync(path.join(folder, 'logs', 'access.log'), 'utf8'), 'two\n');
            assert.ok(fs.existsSync(path.join(remoteRoot, 'site', 'logs', 'access.log')), 'the server copy of an untracked file was deleted');
            const status = run('status', '--porcelain');
            assert.doesNotMatch(status, /logs|\.gitignore/);
            assert.match(status, /^ M b\.txt$/m, 'an unticked file went into the commit');
            run('checkout', 'HEAD', '--', 'b.txt');
            // the folder upload step lists every file of the project
            fs.rmSync(path.join(folder, 'logs'), { recursive: true, force: true });
        });

        await step('a file deleted from disk is a deletion, not «kept on disk»', async () => {
            const repo = await api.commitView.repo();
            const run = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' });
            fs.writeFileSync(path.join(folder, 'gone.txt'), 'x\n');
            run('add', 'gone.txt');
            run('commit', '-q', '-m', 'gone');
            try {
                fs.rmSync(path.join(folder, 'gone.txt'));
                await repo.status();
                const row = require('../../src/commitView').changesOf(repo).find((c) => c.path === 'gone.txt');
                assert.ok(row, 'the deleted file is not listed');
                assert.deepEqual([row.status, row.kept], ['D', false]);
            } finally {
                run('reset', '-q', '--hard', 'HEAD~1');
            }
        });

        await step('guards: no commit without a message, or when its upload cannot run', async () => {
            const count = () => execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim();
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b guarded\n');
            const before = count();
            await api.commitView.commit({ paths: ['b.txt'], untracked: [], message: '   ', amend: false, push: false });
            assert.equal(count(), before, 'a commit went in without a message');

            const file = path.join(folder, '.vscode', 'deployment.json');
            const saved = fs.readFileSync(file, 'utf8');
            const broken = JSON.parse(saved);
            broken.servers[0].user = '';
            fs.writeFileSync(file, JSON.stringify(broken));
            await api.commitView.commit({ paths: ['b.txt'], untracked: [], message: 'should not go in', amend: false, push: false });
            assert.equal(count(), before, 'a commit went in although its upload could not run');
            await assert.rejects(api.deployer.upload(folder, api.deployer.server(folder), [path.join(folder, 'b.txt')]), /no user name/);
            fs.writeFileSync(file, saved);
            execFileSync('git', ['checkout', 'HEAD', '--', 'b.txt'], { cwd: folder });
        });

        await step('guards: an upload says what it left out, and never sends system files', async () => {
            fs.writeFileSync(path.join(folder, '.DS_Store'), 'junk');
            const result = await api.deployer.upload(folder, api.deployer.server(folder),
                [path.join(folder, 'a.txt'), path.join(folder, '.DS_Store'), path.join(folder, '.vscode', 'deployment.json'), path.join(folder, 'gone.txt')]);
            assert.equal(result.uploaded, 1);
            assert.deepEqual(result.skipped, ['.DS_Store: system file', '.vscode/deployment.json: excluded path «.vscode»', 'gone.txt: it no longer exists on disk']);
            assert.equal(fs.existsSync(path.join(remoteRoot, 'site', '.DS_Store')), false);
            fs.rmSync(path.join(folder, '.DS_Store'));
        });

        await step('commit checks: a failing «run before commit» stops it, «Check TODO» asks', async () => {
            const count = () => execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim();
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b checked\n');
            const before = count();
            await api.commitView.receive({ type: 'options', author: '', signoff: false, checkTodo: false, beforeCommit: 'echo building; exit 3' });
            await api.commitView.commit({ paths: ['b.txt'], untracked: [], message: 'should not go in', amend: false, push: false });
            assert.equal(count(), before, 'a commit went in although the command before it failed');

            await api.commitView.receive({ type: 'options', author: '', signoff: false, checkTodo: true, beforeCommit: 'echo built > built.txt' });
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b checked\n// TODO: finish this\n');
            const mod = require('../../src/deploy');
            const yes = mod.prompts.confirm;
            mod.prompts.confirm = async (text) => { asked.push(text); return false; };
            await api.commitView.commit({ paths: ['b.txt'], untracked: [], message: 'has a todo', amend: false, push: false });
            mod.prompts.confirm = yes;
            assert.equal(count(), before, 'a commit with a new TODO went in although the answer was no');
            assert.ok(asked.some((t) => /1 new TODO or FIXME/.test(t)));
            assert.equal(fs.readFileSync(path.join(folder, 'built.txt'), 'utf8').trim(), 'built');

            await api.commitView.commit({ paths: ['b.txt'], untracked: [], message: 'has a todo, kept', amend: false, push: false });
            assert.equal(Number(count()), Number(before) + 1);
            fs.rmSync(path.join(folder, 'built.txt'));
            await api.commitView.receive({ type: 'options', author: '', signoff: false, checkTodo: false, beforeCommit: '' });
        });

        await step('«Check TODO» reads only what goes into the commit', async () => {
            const run = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' });
            const mod = require('../../src/deploy');
            const yes = mod.prompts.confirm;
            const todos = [];
            // yes to «stop tracking», no to a TODO question: a question that should not come blocks the commit
            mod.prompts.confirm = async (text) => { if (/TODO|FIXME/.test(text)) { todos.push(text); return false; } return true; };
            await api.commitView.receive({ type: 'options', author: '', signoff: false, checkTodo: true, beforeCommit: '' });
            try {
                fs.writeFileSync(path.join(folder, 'b.txt'), 'b checked\n// TODO: finish this\n// TODO: not ticked\n');
                fs.writeFileSync(path.join(folder, 'clean.txt'), 'nothing left\n');
                await api.commitView.commit({ paths: ['clean.txt'], untracked: ['clean.txt'], message: 'only a new file', amend: false, push: false });
                await api.commitView.commit({ paths: [], untracked: [], message: 'only a new file, reworded', amend: true, push: false });
                assert.deepEqual(todos, [], 'a TODO in an unticked file was asked about');
                assert.deepEqual(run('show', '--name-only', '--format=%s', 'HEAD').trim().split('\n').filter(Boolean), ['only a new file, reworded', 'clean.txt']);
                run('rm', '-q', 'clean.txt');
                run('commit', '-q', '-m', 'drop clean.txt');

                // a file leaving git: its edits are not lines this commit adds
                fs.writeFileSync(path.join(folder, 'notes.txt'), 'notes\n');
                run('add', 'notes.txt');
                run('commit', '-q', '-m', 'notes');
                fs.writeFileSync(path.join(folder, 'notes.txt'), 'notes\nTODO: private\n');
                await api.commitView.receive({ type: 'ignore', paths: ['notes.txt'] });
                await api.commitView.commit({ paths: ['.gitignore', 'notes.txt'], untracked: [], message: 'ignore notes', amend: false, push: false });
                assert.deepEqual(todos, [], 'a TODO in a file leaving git was asked about');
                assert.equal(run('log', '-1', '--format=%s').trim(), 'ignore notes');
            } finally {
                mod.prompts.confirm = yes;
                await api.commitView.receive({ type: 'options', author: '', signoff: false, checkTodo: false, beforeCommit: '' });
                fs.rmSync(path.join(folder, 'clean.txt'), { force: true });
                fs.rmSync(path.join(folder, 'notes.txt'), { force: true });
                run('checkout', 'HEAD', '--', 'b.txt');
            }
        });

        await step('changelists label files and a deleted list gives them back to Changes', async () => {
            fs.writeFileSync(path.join(folder, 'a.txt'), 'a in a list\n');
            fs.writeFileSync(path.join(folder, 'b.txt'), 'b in a list\n');
            const repo = await api.commitView.repo();
            await repo.status();
            await api.commitView.saveLists({ names: ['local'], files: {} });
            await api.commitView.receive({ type: 'list.move', paths: ['a.txt'], list: 'local' });
            assert.deepEqual(api.commitView.lists(), { names: ['local'], files: { 'a.txt': 'local' } });
            await api.commitView.receive({ type: 'list.move', paths: ['b.txt'], list: 'no such list' });
            assert.equal(api.commitView.lists().files['b.txt'], undefined);
            await api.commitView.receive({ type: 'list.delete', list: 'local' });
            assert.deepEqual(api.commitView.lists(), { names: [], files: {} });
        });

        await step('with the staging area on, a commit takes what is staged and nothing else', async () => {
            await api.commitView.receive({ type: 'staging', value: true });
            assert.equal(api.commitView.staging(), true);
            await api.commitView.receive({ type: 'stage', paths: ['a.txt'] });
            const repo = await api.commitView.repo();
            await repo.status();
            assert.deepEqual(repo.state.indexChanges.map((c) => path.basename(c.uri.fsPath)), ['a.txt']);
            await api.commitView.commit({ paths: [], untracked: [], message: 'staged only', amend: false, push: false, staged: true });
            const committed = execFileSync('git', ['show', '--name-only', '--format=%s', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
            assert.deepEqual(committed, ['staged only', 'a.txt']);
            await api.commitView.receive({ type: 'stage', paths: ['b.txt'] });
            await api.commitView.receive({ type: 'unstage', paths: ['b.txt'] });
            await repo.status();
            assert.equal(repo.state.indexChanges.length, 0);
            execFileSync('git', ['checkout', 'HEAD', '--', 'b.txt'], { cwd: folder });
            await api.commitView.receive({ type: 'staging', value: false });
        });

        await step('the Git log lists branches, commits and what a commit changed', async () => {
            await vscode.commands.executeCommand('dispatch.log.focus');
            const refs = await api.logView.refs();
            assert.equal(refs.current, 'main');
            assert.deepEqual(refs.local.map((b) => b.name), ['main']);
            const page = await api.logView.commits({}, 0);
            assert.equal(page.more, false);
            assert.equal(page.items[page.items.length - 1].subject, 'first');
            assert.equal(page.items[0].subject, 'staged only');
            assert.ok(page.items[0].refs.some((r) => r.includes('main')));
            assert.equal((await api.logView.commits({ text: 'ticked files' }, 0)).items.length, 1);
            assert.equal((await api.logView.commits({ author: 'Someone Else' }, 0)).items.length, 1);
            assert.equal((await api.logView.commits({ path: 'sub/new.txt' }, 0)).items.length, 1);
            assert.equal((await api.logView.commits({ text: page.items[0].hash.slice(0, 10) }, 0)).items[0].hash, page.items[0].hash);
            const first = page.items.find((c) => c.subject.startsWith('ticked files only'));
            const details = await api.logView.details(first.hash);
            assert.deepEqual(details.files.map((f) => f.status + ' ' + f.path).sort(), ['A sub/new.txt', 'M a.txt']);
            assert.match(details.message, /^ticked files only, amended/);
        });

        await step('from the log: several files of a commit go to the server at once', async () => {
            fs.writeFileSync(path.join(folder, 'a.txt'), 'a from the log\n');
            await api.logView.receive({ type: 'uploadFiles', paths: ['a.txt', 'sub/new.txt'] });
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'a.txt'), 'utf8'), 'a from the log\n');
            assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'sub', 'new.txt'), 'utf8'), 'new file\n');
            execFileSync('git', ['checkout', 'HEAD', '--', 'a.txt'], { cwd: folder });
        });

        await step('a new branch from the log is created and checked out', async () => {
            const page = await api.logView.commits({}, 0);
            const root = page.items[page.items.length - 1].hash;
            execFileSync('git', ['checkout', '-q', '-b', 'side', root], { cwd: folder });
            execFileSync('git', ['checkout', '-q', 'main'], { cwd: folder });
            await api.logView.receive({ type: 'checkout', ref: 'side' });
            assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim(), 'side');
            await api.logView.receive({ type: 'checkout', ref: 'main' });
            assert.equal((await api.logView.refs()).current, 'main');
        });

        await step('the clone page opens and a GitLab server lists the projects of the token', async () => {
            const http = require('node:http');
            const clone = require('../../src/clonePanel');
            assert.equal(clone.normalizeHost('git.example.test/'), 'https://git.example.test');
            assert.equal(clone.normalizeHost('http://localhost:1/'), 'http://localhost:1');
            const seen = [];
            const server = http.createServer((req, res) => {
                seen.push([req.url, req.headers['private-token']]);
                if (req.headers['private-token'] !== 'good') { res.writeHead(401); res.end('{}'); return; }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([{ path_with_namespace: 'personal/site', description: null, http_url_to_repo: 'https://x/personal/site.git', ssh_url_to_repo: 'git@x:personal/site.git', last_activity_at: '2026-11-30T10:00:00Z' }]));
            });
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const host = 'http://127.0.0.1:' + server.address().port;
            try {
                const list = await clone.projects(host, 'good', 'si te');
                assert.deepEqual(list.map((p) => [p.name, p.http, p.ssh]), [['personal/site', 'https://x/personal/site.git', 'git@x:personal/site.git']]);
                assert.match(seen[0][0], /\/api\/v4\/projects\?membership=true.*search=si%20te$/);
                await assert.rejects(clone.projects(host, 'bad', ''), /refused the token/);
            } finally {
                server.close();
            }
            await vscode.commands.executeCommand('dispatch.clone');
            await sleep(400);
        });

        await step('Remote Host and Database are registered as their own views', async () => {
            const have = new Set(await vscode.commands.getCommands(true));
            for (const id of ['dispatch.commit.focus', 'dispatch.log.focus', 'dispatch.remoteHost.focus', 'dispatch.database.focus']) {
                assert.ok(have.has(id), id + ' is missing: the view did not register');
            }
        });

        await step('the Database view walks a SQLite source and shows its rows', async () => {
            const { DatabaseSync } = require('node:sqlite');
            const file = path.join(path.dirname(resultFile), 'people.sqlite');
            const seed = new DatabaseSync(file);
            seed.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO people (name) VALUES ('Ana'), ('Rui'); CREATE VIEW names AS SELECT name FROM people;");
            seed.close();
            const view = api.databaseView;
            await view.saveSources([{ name: 'local', type: 'sqlite', file }]);
            const [source] = await view.getChildren();
            assert.equal(source.label, 'local');
            const [schema] = await view.getChildren(source);
            assert.equal(schema.label, 'main');
            const groups = await view.getChildren(schema);
            assert.deepEqual(groups.map((g) => g.label + ' ' + g.detail), ['tables 1', 'views 1']);
            const [table] = await view.getChildren(groups[0]);
            assert.equal(table.label, 'people');
            const columns = await view.getChildren(table);
            assert.deepEqual(columns.map((c) => [c.label, c.detail, Boolean(c.key)]), [['id', 'INTEGER not null', true], ['name', 'TEXT not null', false]]);
            const rows = await view.run('local', 'SELECT * FROM people ORDER BY id', true);
            assert.deepEqual(rows.rows, [[1, 'Ana'], [2, 'Rui']]);
            await vscode.commands.executeCommand('dispatch.db.open', table);
            await sleep(600);
            assert.equal(view.grids.size, 1);
        });

        await step('a read-only source refuses a statement that changes data', async () => {
            const view = api.databaseView;
            const [first] = view.sources();
            await view.saveSources([{ ...first, readOnly: true }]);
            await assert.rejects(view.run('local', "DELETE FROM people"), /read-only/);
            await assert.rejects(view.run('local', 'SELECT 1; DELETE FROM people'), /one statement at a time/);
            assert.equal((await view.run('local', 'SELECT count(*) FROM people')).rows[0][0], 2);
        });

        await step('a console runs the statement the cursor is in', async () => {
            const { statementAt } = require('../../src/databaseView');
            const text = '-- note\nSELECT 1;\n\nSELECT name\nFROM people;\nSELECT 3';
            assert.equal(statementAt(text, 10, ''), 'SELECT 1');
            assert.equal(statementAt(text, text.indexOf('FROM'), ''), 'SELECT name\nFROM people');
            assert.equal(statementAt(text, text.length, ''), 'SELECT 3');
            assert.equal(statementAt(text, 0, ' SELECT 9; '), 'SELECT 9');
        });

        await step('an excluded file is not uploaded and a folder upload walks its files', async () => {
            const server = api.deployer.server(folder);
            const files = api.deployer.expand(folder, server, [folder]);
            const names = files.map((f) => path.relative(folder, f)).sort();
            assert.deepEqual(names, ['a.txt', 'b.txt', 'fresh.txt', 'scratch.log', path.join('sub', 'new.txt'), path.join('tmp', 'cache.bin')]);
        });

        await step('a remote file opens as a read-only document', async () => {
            const { toUri } = require('../../src/remoteHost');
            const uri = toUri({ folder, server: 'TEST', path: '/site/a.txt', type: 'file', name: 'a.txt' });
            const data = await vscode.workspace.fs.readFile(uri);
            assert.equal(Buffer.from(data).toString('utf8'), 'a from the log\n');
        });

        await step('a drop on the Remote Host uploads files and folders into the folder dropped on', async () => {
            const { toUri } = require('../../src/remoteHost');
            const dropped = path.join(folder, 'drop');
            fs.mkdirSync(path.join(dropped, 'inner'), { recursive: true });
            fs.mkdirSync(path.join(dropped, 'empty'), { recursive: true });
            fs.writeFileSync(path.join(dropped, 'one.txt'), 'one\n');
            fs.writeFileSync(path.join(dropped, 'inner', 'two.txt'), 'two\n');
            fs.writeFileSync(path.join(dropped, '.DS_Store'), 'junk');
            const outside = path.join(path.dirname(resultFile), 'outside.txt');
            fs.writeFileSync(outside, 'from elsewhere\n');
            const uriList = (...uris) => {
                const transfer = new vscode.DataTransfer();
                transfer.set('text/uri-list', new vscode.DataTransferItem(uris.map((u) => u.toString()).join('\r\n')));
                return transfer;
            };
            const sub = { folder, server: 'TEST', path: '/site/sub', type: 'dir', name: 'sub' };
            const there = path.join(remoteRoot, 'site', 'sub');
            try {
                const before = asked.length;
                await api.remoteHost.drop.handleDrop(sub, uriList(vscode.Uri.file(dropped), vscode.Uri.file(outside)));
                assert.equal(fs.readFileSync(path.join(there, 'drop', 'one.txt'), 'utf8'), 'one\n');
                assert.equal(fs.readFileSync(path.join(there, 'drop', 'inner', 'two.txt'), 'utf8'), 'two\n');
                assert.ok(fs.statSync(path.join(there, 'drop', 'empty')).isDirectory(), 'an empty folder was not created');
                assert.equal(fs.existsSync(path.join(there, 'drop', '.DS_Store')), false, 'a system file went up');
                assert.equal(fs.readFileSync(path.join(there, 'outside.txt'), 'utf8'), 'from elsewhere\n');
                assert.equal(asked.length, before, 'it asked to replace although nothing was there');

                // both are there now: it asks first, then replaces
                fs.writeFileSync(path.join(dropped, 'one.txt'), 'one again\n');
                await api.remoteHost.drop.handleDrop(sub, uriList(vscode.Uri.file(dropped), vscode.Uri.file(outside)));
                assert.equal(asked[asked.length - 1], 'Replace 2 items in /site/sub on TEST?');
                assert.equal(fs.readFileSync(path.join(there, 'drop', 'one.txt'), 'utf8'), 'one again\n');

                // a drop on a file goes into its folder
                await api.remoteHost.drop.handleDrop({ folder, server: 'TEST', path: '/site/a.txt', type: 'file', name: 'a.txt' }, uriList(vscode.Uri.file(outside)));
                assert.equal(fs.readFileSync(path.join(remoteRoot, 'site', 'outside.txt'), 'utf8'), 'from elsewhere\n');

                // the tree's own items are not moved on the server
                await api.remoteHost.drop.handleDrop(sub, uriList(toUri({ folder, server: 'TEST', path: '/site/b.txt', type: 'file', name: 'b.txt' })));
                assert.equal(fs.existsSync(path.join(there, 'b.txt')), false, 'a remote file was copied on the server');

                // excluded paths of the project and system files stay behind, and are named
                const result = await api.deployer.uploadInto(folder, api.deployer.server(folder),
                    [path.join(folder, '.vscode', 'deployment.json'), path.join(dropped, '.DS_Store')], '/site/sub');
                assert.equal(result.uploaded, 0);
                assert.deepEqual(result.skipped, ['.vscode/deployment.json: excluded path «.vscode»', 'drop/.DS_Store: system file']);
            } finally {
                fs.rmSync(dropped, { recursive: true, force: true });
            }
        });

        await step('files and folders on the Remote Host come down into a chosen local folder', async () => {
            const server = api.deployer.server(folder);
            const into = path.join(folder, 'got');
            fs.mkdirSync(into);
            const mod = require('../../src/deploy');
            const yes = mod.prompts.confirm;
            try {
                const before = asked.length;
                const result = await api.deployer.downloadInto(folder, server, [{ path: '/site/sub', type: 'dir' }, { path: '/site/a.txt', type: 'file' }], into);
                assert.equal(asked.length, before, 'it asked to replace although nothing was there');
                assert.deepEqual(result.failed, []);
                assert.equal(fs.readFileSync(path.join(into, 'a.txt'), 'utf8'), 'a from the log\n');
                assert.equal(fs.readFileSync(path.join(into, 'sub', 'new.txt'), 'utf8'), 'new file\n');
                assert.equal(fs.readFileSync(path.join(into, 'sub', 'drop', 'inner', 'two.txt'), 'utf8'), 'two\n');
                assert.ok(fs.statSync(path.join(into, 'sub', 'drop', 'empty')).isDirectory(), 'an empty folder did not come down');

                // what is already there is asked about, and a no leaves it alone
                fs.writeFileSync(path.join(into, 'a.txt'), 'local edit\n');
                mod.prompts.confirm = async (text) => { asked.push(text); return false; };
                assert.equal(await api.deployer.downloadInto(folder, server, [{ path: '/site/a.txt', type: 'file' }], into), null);
                assert.equal(asked[asked.length - 1], 'Replace 1 item in got with the copies on TEST?');
                assert.equal(fs.readFileSync(path.join(into, 'a.txt'), 'utf8'), 'local edit\n');
            } finally {
                mod.prompts.confirm = yes;
                fs.rmSync(into, { recursive: true, force: true });
            }
        });

        await step('the Deployment page opens', async () => {
            await vscode.commands.executeCommand('dispatch.deployment.open');
            await sleep(500);
        });
    } finally {
        await ftpServer.close();
        fs.writeFileSync(resultFile, JSON.stringify(results, null, 2));
    }
}

module.exports = { run };
