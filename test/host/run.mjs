// Runs test/host/index.js inside a hidden, throwaway instance of the editor:
// its own profile and extension folders, so the editor you use is untouched.
//   node test/host/run.mjs
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-host-'));
const work = path.join(tmp, 'project');
const remote = path.join(tmp, 'remote');
const result = path.join(tmp, 'result.json');
const port = 20000 + Math.floor(Math.random() * 20000);
const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' });

fs.mkdirSync(path.join(work, '.vscode'), { recursive: true });
fs.mkdirSync(path.join(work, 'sub'), { recursive: true });
fs.mkdirSync(path.join(remote, 'site'), { recursive: true });
fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
fs.writeFileSync(path.join(work, 'b.txt'), 'b\n');
fs.writeFileSync(path.join(work, '.gitignore'), '.vscode/\n');
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'test@example.test');
git('config', 'user.name', 'Dispatch Test');
git('config', 'commit.gpgsign', 'false');
git('add', '.');
git('commit', '-q', '-m', 'first');
fs.writeFileSync(path.join(work, 'a.txt'), 'a changed\n');
fs.writeFileSync(path.join(work, 'b.txt'), 'b changed\n');
fs.writeFileSync(path.join(work, 'sub', 'new.txt'), 'new file\n');
fs.writeFileSync(path.join(work, '.vscode', 'deployment.json'), JSON.stringify({
    default: 'TEST',
    uploadOnCommit: true,
    servers: [{ name: 'TEST', type: 'ftp', host: '127.0.0.1', port, user: 'tester', rootPath: '/site', excluded: ['.gitignore', '.vscode'] }],
}));

const app = process.env.DISPATCH_EDITOR || '/Applications/VSCodium.app';
const args = [
    '-g', '-j', '-n', '-W', '-a', app, '--args',
    work,
    '--extensionDevelopmentPath=' + project,
    '--extensionTestsPath=' + path.join(project, 'test', 'host', 'index.js'),
    '--user-data-dir=' + path.join(tmp, 'user-data'),
    '--extensions-dir=' + path.join(tmp, 'extensions'),
    '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates',
];
const child = spawn('open', args, {
    stdio: 'inherit',
    env: { ...process.env, DISPATCH_TEST_RESULT: result, DISPATCH_TEST_REMOTE: remote, DISPATCH_TEST_PORT: String(port) },
});
const watchdog = setTimeout(() => { console.error('timed out'); child.kill(); }, 120000);
child.on('exit', () => {
    clearTimeout(watchdog);
    if (!fs.existsSync(result)) {
        console.error('The editor wrote no result (it did not run the tests).');
        process.exitCode = 1;
    } else {
        const steps = JSON.parse(fs.readFileSync(result, 'utf8'));
        for (const s of steps) {
            console.log((s.ok ? '✔ ' : '✖ ') + s.name + (s.ok ? '' : '\n    ' + String(s.error).split('\n').slice(0, 6).join('\n    ')));
        }
        process.exitCode = steps.every((s) => s.ok) ? 0 : 1;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
});
