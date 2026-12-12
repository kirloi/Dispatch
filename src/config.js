// @ts-check
// The deployment settings of one project: `.vscode/deployment.json` in the
// workspace folder. Passwords never go in that file: they live in the editor's
// secret storage (the macOS Keychain), keyed by folder and server name.
'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join('.vscode', 'deployment.json');
const TYPES = ['ftp', 'ftps', 'sftp'];
const DEFAULT_PORT = { ftp: 21, ftps: 21, sftp: 22 };

/**
 * @typedef {{ local: string, remote: string, web: string }} Mapping
 * @typedef {{
 *   name: string, type: 'ftp' | 'ftps' | 'sftp', host: string, port: number, user: string,
 *   rootPath: string, webUrl: string, insecure: boolean, privateKey: string,
 *   deleteRemoved: boolean, anonymous: boolean, showHidden: boolean, mappings: Mapping[], excluded: string[]
 * }} Server
 * @typedef {{ default: string, uploadTo: string, uploadAlways: boolean, servers: Server[] }} Config
 */

/** @returns {Server} */
function newServer(name = 'Server') {
    return {
        name,
        type: 'ftp',
        host: '',
        port: 21,
        user: '',
        rootPath: '/',
        webUrl: '',
        insecure: false,
        privateKey: '',
        deleteRemoved: false,
        anonymous: false,
        showHidden: true,
        mappings: [{ local: '.', remote: '/', web: '/' }],
        excluded: ['.git', '.idea', '.vscode', 'node_modules'],
    };
}

/** Fills in whatever a hand-edited or older file leaves out. @returns {Server} */
function normalizeServer(raw) {
    const base = newServer();
    const type = TYPES.includes(raw && raw.type) ? raw.type : 'ftp';
    const mappings = Array.isArray(raw && raw.mappings) && raw.mappings.length
        ? raw.mappings.map((m) => ({ local: String(m.local || '.'), remote: String(m.remote || '/'), web: String(m.web || '/') }))
        : base.mappings;
    return {
        name: String((raw && raw.name) || base.name),
        type,
        host: String((raw && raw.host) || ''),
        port: Number.isInteger(raw && raw.port) ? raw.port : DEFAULT_PORT[type],
        user: String((raw && raw.user) || ''),
        rootPath: String((raw && raw.rootPath) || '/'),
        webUrl: String((raw && raw.webUrl) || ''),
        insecure: Boolean(raw && raw.insecure),
        privateKey: String((raw && raw.privateKey) || ''),
        deleteRemoved: Boolean(raw && raw.deleteRemoved),
        anonymous: Boolean(raw && raw.anonymous),
        showHidden: raw && raw.showHidden !== undefined ? Boolean(raw.showHidden) : true,
        mappings,
        excluded: Array.isArray(raw && raw.excluded) ? raw.excluded.map(String).filter(Boolean) : base.excluded,
    };
}

/** @returns {Config} */
function normalize(raw) {
    const servers = Array.isArray(raw && raw.servers) ? raw.servers.map(normalizeServer) : [];
    const named = servers.find((s) => s.name === (raw && raw.default));
    const fallback = named ? named.name : (servers[0] ? servers[0].name : '');
    // uploadTo is the server a commit uploads to ('' = none). Files from 0.1 only
    // said uploadOnCommit: that meant «to the default server».
    let uploadTo = '';
    if (raw && typeof raw.uploadTo === 'string') {
        uploadTo = servers.some((s) => s.name === raw.uploadTo) ? raw.uploadTo : '';
    } else if (!raw || raw.uploadOnCommit !== false) {
        uploadTo = fallback;
    }
    return {
        default: fallback,
        uploadTo,
        // false: the choice holds for the next commit only, then goes back to none
        uploadAlways: raw && raw.uploadAlways !== undefined ? Boolean(raw.uploadAlways) : true,
        servers,
    };
}

/** @param {string} folder absolute path of the workspace folder @returns {Config} */
function load(folder) {
    const file = path.join(folder, CONFIG_FILE);
    if (!fs.existsSync(file)) {
        return normalize({});
    }
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** @param {string} folder @param {Config} config */
function save(folder, config) {
    const file = path.join(folder, CONFIG_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(normalize(config), null, 2) + '\n');
}

/** @param {Config} config @returns {Server | undefined} */
function defaultServer(config) {
    return config.servers.find((s) => s.name === config.default) || config.servers[0];
}

/** The key a server's password is stored under. */
function secretKey(folder, serverName) {
    return 'dispatch:' + folder + ':' + serverName;
}

// ── Paths ────────────────────────────────────────────────────────────────

const posix = path.posix;
const toPosix = (p) => p.split(path.sep).join('/');
const trim = (p) => p.replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '');

/** A path relative to the workspace folder, with forward slashes, or null when outside it. */
function relative(folder, absolute) {
    const rel = path.relative(folder, absolute);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }
    return toPosix(rel);
}

// Files the operating system leaves in folders: never uploaded, whatever the settings say.
const SYSTEM_FILES = ['.DS_Store', 'Thumbs.db', 'desktop.ini'];

/** Excluded paths are whole files or folders, relative to the workspace folder. `.git` never uploads. */
function isExcluded(server, rel) {
    return skipReason(server, rel) !== null;
}

/**
 * Why a file is not uploaded to a server, or null when it is: a system file,
 * one of the server's excluded paths, or a file no mapping covers.
 * @param {Server} server @param {string} rel path relative to the workspace folder
 */
function skipReason(server, rel) {
    return excludedReason(server, rel) || (toRemote(server, trim(rel)) === null ? 'no mapping covers it' : null);
}

/**
 * Why a file never goes to a server, wherever it is sent: a system file or one
 * of the server's excluded paths. Unlike skipReason, a file no mapping covers
 * passes: a drop on the Remote Host picks its own folder.
 * @param {Server} server @param {string} rel path relative to the workspace folder
 */
function excludedReason(server, rel) {
    const target = trim(rel);
    if (SYSTEM_FILES.includes(posix.basename(target))) {
        return 'system file';
    }
    const hit = ['.git', ...server.excluded].find((entry) => {
        const ex = trim(entry);
        return ex !== '' && (target === ex || target.startsWith(ex + '/'));
    });
    return hit ? 'excluded path «' + trim(hit) + '»' : null;
}

/**
 * What stops a server from being used, in words the person can act on; an
 * empty list when it is ready.
 * @param {Server} server
 */
function problems(server) {
    const found = [];
    if (!server.host.trim()) {
        found.push('it has no host');
    }
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
        found.push('its port is not between 1 and 65535');
    }
    if (!server.anonymous && !server.user.trim()) {
        found.push(server.type === 'sftp' ? 'it has no user name' : 'it has no user name (or tick «Login as anonymous»)');
    }
    if (!server.rootPath.startsWith('/')) {
        found.push('its root path does not start with «/»');
    }
    if (!server.mappings.length) {
        found.push('it has no mapping, so no file has a place on it');
    }
    if (server.mappings.some((m) => !m.local.trim())) {
        found.push('a mapping has no local path');
    }
    return found;
}

/**
 * Where a local file goes on the server: the mapping whose local folder holds
 * it (the deepest one wins), under the server's root path.
 * @param {Server} server @param {string} rel path relative to the workspace folder
 * @returns {string | null} absolute remote path, or null when no mapping covers it
 */
function toRemote(server, rel) {
    const target = trim(rel);
    let best = null;
    for (const mapping of server.mappings) {
        const local = trim(mapping.local === '.' ? '' : mapping.local);
        if (local === '' || target === local || target.startsWith(local + '/')) {
            if (!best || local.length > best.local.length) {
                best = { local, remote: mapping.remote };
            }
        }
    }
    if (!best) {
        return null;
    }
    const rest = best.local === '' ? target : target.slice(best.local.length).replace(/^\/+/, '');
    return posix.join('/', server.rootPath, best.remote, rest);
}

/**
 * The local file a remote path corresponds to (the reverse of toRemote).
 * @param {Server} server @param {string} remotePath absolute remote path
 * @returns {string | null} path relative to the workspace folder
 */
function toLocal(server, remotePath) {
    const target = posix.join('/', remotePath);
    let best = null;
    for (const mapping of server.mappings) {
        // join keeps a trailing slash («/site/»): drop it, except for the root itself
        const base = posix.join('/', server.rootPath, mapping.remote).replace(/(.)\/+$/, '$1');
        if (target === base || target.startsWith(base === '/' ? '/' : base + '/')) {
            if (!best || base.length > best.base.length) {
                best = { base, local: trim(mapping.local === '.' ? '' : mapping.local) };
            }
        }
    }
    if (!best) {
        return null;
    }
    const rest = target.slice(best.base.length).replace(/^\/+/, '');
    return posix.join(best.local, rest) || '.';
}

/** The address of a local file on the web server, when the server has a web URL. */
function toWeb(server, rel) {
    if (!server.webUrl) {
        return null;
    }
    const target = trim(rel);
    let best = null;
    // the deepest mapping wins, as in toRemote: «web» → «/» beats «.» → «/»
    for (const mapping of server.mappings) {
        const local = trim(mapping.local === '.' ? '' : mapping.local);
        if (local === '' || target === local || target.startsWith(local + '/')) {
            if (!best || local.length > best.local.length) {
                best = { local, web: mapping.web };
            }
        }
    }
    if (!best) {
        return null;
    }
    const rest = best.local === '' ? target : target.slice(best.local.length).replace(/^\/+/, '');
    return server.webUrl.replace(/\/+$/, '') + posix.join('/', best.web, rest);
}

module.exports = {
    CONFIG_FILE, TYPES, DEFAULT_PORT,
    newServer, normalize, load, save, defaultServer, secretKey,
    relative, isExcluded, skipReason, excludedReason, problems, toRemote, toLocal, toWeb, SYSTEM_FILES,
};
