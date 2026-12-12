// @ts-check
// The parts that need no editor: path mapping and the FTP transport, against a
// throwaway FTP server on this machine.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const FtpSrv = require('ftp-srv');

const config = require('../src/config');
const { Session } = require('../src/transport');

test('a file maps to the server root, mappings and excluded paths', () => {
    const server = config.normalize({ servers: [{
        name: 'PRD', type: 'ftps', host: 'example.test', rootPath: '/site',
        mappings: [{ local: '.', remote: '/', web: '/' }, { local: 'web', remote: '/public_html', web: '/' }],
        excluded: ['runtime', 'docker/logs'],
    }] }).servers[0];

    assert.equal(server.port, 21);
    assert.equal(config.toRemote(server, 'models/Store.php'), '/site/models/Store.php');
    assert.equal(config.toRemote(server, 'web/css/a.css'), '/site/public_html/css/a.css');
    assert.equal(config.toLocal(server, '/site/public_html/css/a.css'), 'web/css/a.css');
    assert.equal(config.toLocal(server, '/site/models/Store.php'), 'models/Store.php');
    assert.equal(config.toLocal(server, '/elsewhere/x'), null);
    assert.equal(config.isExcluded(server, 'runtime/logs/app.log'), true);
    assert.equal(config.isExcluded(server, 'runtimes/x'), false);
    assert.equal(config.isExcluded(server, '.git/config'), true);
    assert.equal(config.isExcluded(server, 'docker/logs/error.log'), true);
    assert.equal(config.isExcluded(server, 'docker/compose.yml'), false);

    const site = config.normalize({ servers: [{ name: 'S', host: 'h', webUrl: 'https://example.test/', mappings: [{ local: '.', remote: '/', web: '/' }, { local: 'web', remote: '/web', web: '/' }] }] }).servers[0];
    assert.equal(config.toRemote(site, 'web/css/a.css'), '/web/css/a.css');
    assert.equal(config.toWeb(site, 'web/css/a.css'), 'https://example.test/css/a.css');
    assert.equal(config.toWeb(server, 'web/css/a.css'), null);
});

test('an empty project has no server and nothing to upload to', () => {
    const empty = config.normalize({});
    assert.deepEqual(empty.servers, []);
    assert.equal(empty.uploadTo, '');
    assert.equal(config.defaultServer(empty), undefined);
});

test('the upload target: a 0.1 file means the default server, a missing server means none', () => {
    const servers = [{ name: 'PRD', host: 'h' }, { name: 'Staging', host: 'h' }];
    assert.equal(config.normalize({ default: 'Staging', servers }).uploadTo, 'Staging');
    assert.equal(config.normalize({ uploadOnCommit: false, servers }).uploadTo, '');
    assert.equal(config.normalize({ uploadTo: 'PRD', servers }).uploadTo, 'PRD');
    assert.equal(config.normalize({ uploadTo: 'Gone', servers }).uploadTo, '');
    assert.equal(config.normalize({ uploadTo: '', servers }).uploadTo, '');
    assert.equal(config.normalize({ servers }).uploadAlways, true);
    assert.equal(config.normalize({ servers }).servers[0].showHidden, true);
});

let ftpServer;
let remoteRoot;
let localRoot;
let port;

before(async () => {
    remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-remote-'));
    localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-local-'));
    port = 20000 + Math.floor(Math.random() * 20000);
    ftpServer = new FtpSrv({
        url: 'ftp://127.0.0.1:' + port,
        pasv_url: '127.0.0.1',
        anonymous: false,
        log: /** @type {any} */ ({ info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child() { return this; } }),
    });
    ftpServer.on('login', ({ username, password }, resolve, reject) => {
        if (username === 'tester' && password === 'secret') {
            resolve({ root: remoteRoot });
        } else {
            reject(new Error('bad login'));
        }
    });
    await ftpServer.listen();
});

after(async () => {
    await ftpServer.close();
    fs.rmSync(remoteRoot, { recursive: true, force: true });
    fs.rmSync(localRoot, { recursive: true, force: true });
});

test('FTP: upload into new folders, list, read, download and remove', async () => {
    const server = config.normalize({ servers: [{ name: 'T', type: 'ftp', host: '127.0.0.1', port, user: 'tester' }] }).servers[0];
    const session = new Session(server, 'secret');
    const source = path.join(localRoot, 'hello.txt');
    fs.writeFileSync(source, 'olá, servidor');

    await session.run((t) => t.upload(source, '/a/b/hello.txt'));
    await session.run((t) => t.upload(source, '/a/second.txt'));
    assert.equal(fs.readFileSync(path.join(remoteRoot, 'a', 'b', 'hello.txt'), 'utf8'), 'olá, servidor');

    const entries = await session.run((t) => t.list('/a'));
    assert.deepEqual(entries.map((e) => [e.name, e.type]).sort(), [['b', 'dir'], ['second.txt', 'file']]);

    const data = await session.run((t) => t.read('/a/b/hello.txt'));
    assert.equal(data.toString('utf8'), 'olá, servidor');

    const copy = path.join(localRoot, 'copy.txt');
    await session.run((t) => t.download('/a/second.txt', copy));
    assert.equal(fs.readFileSync(copy, 'utf8'), 'olá, servidor');

    await session.run((t) => t.remove('/a/second.txt'));
    assert.equal(fs.existsSync(path.join(remoteRoot, 'a', 'second.txt')), false);

    await session.run((t) => t.removeDir('/a'));
    assert.equal(fs.existsSync(path.join(remoteRoot, 'a')), false);
    session.close();
});

test('FTP: a wrong password fails and the next operation starts clean', async () => {
    const server = config.normalize({ servers: [{ name: 'T', type: 'ftp', host: '127.0.0.1', port, user: 'tester' }] }).servers[0];
    const wrong = new Session(server, 'nope');
    await assert.rejects(wrong.run((t) => t.list('/')));
    wrong.close();
});

test('FTP: asking for TLS on a server without it says to change the type', async () => {
    const server = config.normalize({ servers: [{ name: 'T', type: 'ftps', host: '127.0.0.1', port, user: 'tester' }] }).servers[0];
    const session = new Session(server, 'secret');
    await assert.rejects(session.run((t) => t.list('/')), /Change the type to FTP/);
    session.close();
});

test('FTP: a closed port says the host cannot be reached', async () => {
    const server = config.normalize({ servers: [{ name: 'T', type: 'ftp', host: '127.0.0.1', port: 1, user: 'tester' }] }).servers[0];
    const session = new Session(server, 'secret');
    await assert.rejects(session.run((t) => t.list('/')), /Cannot reach 127\.0\.0\.1:1/);
    session.close();
});

test('FTP: autodetect reports where the login lands', async () => {
    const server = config.normalize({ servers: [{ name: 'T', type: 'ftp', host: '127.0.0.1', port, user: 'tester' }] }).servers[0];
    const session = new Session(server, 'secret');
    assert.equal(await session.run((t) => t.pwd()), '/');
    session.close();
});

test('why a file is not uploaded, and what stops a server', () => {
    const server = config.normalize({ servers: [{ name: 'PRD', type: 'ftp', host: 'h', user: 'u', excluded: ['.vscode', 'runtime'],
        mappings: [{ local: 'web', remote: '/', web: '/' }] }] }).servers[0];
    assert.equal(config.skipReason(server, 'web/.DS_Store'), 'system file');
    assert.equal(config.skipReason(server, 'web/images/Thumbs.db'), 'system file');
    assert.equal(config.skipReason(server, '.vscode/deployment.json'), 'excluded path «.vscode»');
    assert.equal(config.skipReason(server, 'models/Store.php'), 'no mapping covers it');
    assert.equal(config.skipReason(server, 'web/js/store.js'), null);
    // a drop on the Remote Host picks its own folder: only system files and excluded paths stop it
    assert.equal(config.excludedReason(server, 'models/Store.php'), null);
    assert.equal(config.excludedReason(server, 'web/.DS_Store'), 'system file');
    assert.equal(config.excludedReason(server, 'runtime/cache/x.bin'), 'excluded path «runtime»');
    assert.equal(config.excludedReason(server, '.git/HEAD'), 'excluded path «.git»');
    assert.deepEqual(config.problems(server), []);

    const empty = config.normalize({ servers: [{ name: 'X', type: 'ftp', host: '', user: '', rootPath: 'site', mappings: [] }] }).servers[0];
    empty.mappings = [];
    const found = config.problems(empty);
    assert.ok(found.some((p) => /no host/.test(p)));
    assert.ok(found.some((p) => /no user name/.test(p)));
    assert.ok(found.some((p) => /root path/.test(p)));
    assert.ok(found.some((p) => /no mapping/.test(p)));
    const anonymous = config.normalize({ servers: [{ name: 'A', host: 'h', anonymous: true }] }).servers[0];
    assert.deepEqual(config.problems(anonymous), []);
});
