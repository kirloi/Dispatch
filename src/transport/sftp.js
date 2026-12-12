// @ts-check
// SFTP (files over SSH), through ssh2-sftp-client. Signs in with a private key
// when the server names one, with the password otherwise; with both, the
// password is the key's passphrase.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const SftpClient = require('ssh2-sftp-client');

const TYPE = { d: 'dir', l: 'link' };
const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

class SftpTransport {
    /** @param {import('../config').Server} server @param {string} password */
    constructor(server, password) {
        this.server = server;
        this.password = password;
        this.client = new SftpClient('dispatch');
        this.open = false;
        /** @type {Set<string>} */
        this.ensured = new Set();
    }

    get closed() {
        return !this.open;
    }

    async connect() {
        /** @type {Record<string, unknown>} */
        const options = {
            host: this.server.host,
            port: this.server.port,
            username: this.server.user,
            readyTimeout: 30000,
        };
        if (this.server.privateKey) {
            options.privateKey = fs.readFileSync(expandHome(this.server.privateKey));
            if (this.password) {
                options.passphrase = this.password;
            }
        } else {
            options.password = this.password;
        }
        await this.client.connect(options);
        this.open = true;
        this.client.on('end', () => { this.open = false; });
        this.client.on('close', () => { this.open = false; });
    }

    /** The folder the server puts this login in: «Autodetect» for the root path. */
    async pwd() {
        return this.client.cwd();
    }

    /** @param {string} dir */
    async list(dir) {
        const items = await this.client.list(dir);
        return items.map((item) => ({
            name: item.name,
            type: TYPE[item.type] || 'file',
            size: item.size,
            modified: item.modifyTime ? new Date(item.modifyTime) : undefined,
        }));
    }

    /** @param {string} dir */
    async mkdirp(dir) {
        if (this.ensured.has(dir)) {
            return;
        }
        if (!(await this.client.exists(dir))) {
            await this.client.mkdir(dir, true);
        }
        this.ensured.add(dir);
    }

    /** @param {string} localPath @param {string} remotePath */
    async upload(localPath, remotePath) {
        await this.mkdirp(path.posix.dirname(remotePath));
        await this.client.put(localPath, remotePath);
    }

    /** @param {string} remotePath @param {string} localPath */
    async download(remotePath, localPath) {
        await this.client.get(remotePath, localPath);
    }

    /** @param {string} remotePath @returns {Promise<Buffer>} */
    async read(remotePath) {
        const data = await this.client.get(remotePath);
        return Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    }

    /** @param {string} remotePath */
    async remove(remotePath) {
        await this.client.delete(remotePath);
    }

    /** @param {string} remoteDir */
    async removeDir(remoteDir) {
        await this.client.rmdir(remoteDir, true);
        this.ensured.clear();
    }

    close() {
        this.open = false;
        this.client.end().catch(() => { /* already closed */ });
    }
}

module.exports = { SftpTransport };
