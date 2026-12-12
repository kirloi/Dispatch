// @ts-check
// FTP and FTP with explicit TLS, through basic-ftp.
'use strict';

const { Writable } = require('stream');
const path = require('path');
const ftp = require('basic-ftp');

const TYPE = { 1: 'file', 2: 'dir', 3: 'link' };

class FtpTransport {
    /** @param {import('../config').Server} server @param {string} password */
    constructor(server, password) {
        this.server = server;
        this.password = password;
        this.client = new ftp.Client(30000);
        /** @type {Set<string>} folders known to exist, so each is only created once */
        this.ensured = new Set();
    }

    get closed() {
        return this.client.closed;
    }

    async connect() {
        try {
            await this.client.access({
                host: this.server.host,
                port: this.server.port,
                user: this.server.anonymous ? 'anonymous' : (this.server.user || 'anonymous'),
                password: this.server.anonymous ? 'anonymous@' : this.password,
                secure: this.server.type === 'ftps',
                // `insecure` is for servers reached by IP, whose certificate names a host
                secureOptions: { rejectUnauthorized: !this.server.insecure },
            });
        } catch (error) {
            throw explain(error, this.server);
        }
    }

    /** The folder the server puts this login in: «Autodetect» for the root path. */
    async pwd() {
        return this.client.pwd();
    }

    /** @param {string} dir */
    async list(dir) {
        const items = await this.client.list(dir);
        return items
            .filter((item) => item.name !== '.' && item.name !== '..')
            .map((item) => ({
                name: item.name,
                type: TYPE[item.type] || 'file',
                size: item.size,
                modified: item.modifiedAt,
            }));
    }

    /** @param {string} dir */
    async mkdirp(dir) {
        if (this.ensured.has(dir)) {
            return;
        }
        // ensureDir walks into the folder: go back, so relative paths stay predictable
        await this.client.ensureDir(dir);
        await this.client.cd('/');
        this.ensured.add(dir);
    }

    /** @param {string} localPath @param {string} remotePath */
    async upload(localPath, remotePath) {
        await this.mkdirp(path.posix.dirname(remotePath));
        await this.client.uploadFrom(localPath, remotePath);
    }

    /** @param {string} remotePath @param {string} localPath */
    async download(remotePath, localPath) {
        await this.client.downloadTo(localPath, remotePath);
    }

    /** @param {string} remotePath @returns {Promise<Buffer>} */
    async read(remotePath) {
        /** @type {Buffer[]} */
        const chunks = [];
        const sink = new Writable({
            write(chunk, _encoding, done) {
                chunks.push(Buffer.from(chunk));
                done();
            },
        });
        await this.client.downloadTo(sink, remotePath);
        return Buffer.concat(chunks);
    }

    /** @param {string} remotePath */
    async remove(remotePath) {
        await this.client.remove(remotePath);
    }

    /** @param {string} remoteDir */
    async removeDir(remoteDir) {
        await this.client.removeDir(remoteDir);
        await this.client.cd('/');
        this.ensured.clear();
    }

    close() {
        this.client.close();
    }
}

const CERTIFICATE = ['ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED'];
const UNREACHABLE = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'];

/**
 * A connection error with what to do about it, where the cause is one of the
 * usual ones. The server's own words stay in the message.
 * @param {any} error @param {import('../config').Server} server
 */
function explain(error, server) {
    const text = error instanceof Error ? error.message : String(error);
    const code = error && error.code;
    // servers turn AUTH TLS down in different words: «500 AUTH not understood», «502 Command not supported»
    if (server.type === 'ftps' && ([500, 502, 504, 534].includes(code) || /\bAUTH\b/i.test(text))) {
        return new Error('This server does not offer TLS (it answered «' + text + '»). Change the type to FTP.');
    }
    if (CERTIFICATE.includes(code)) {
        return new Error('The server\'s certificate cannot be verified (' + text + '). If you trust this server, tick «Trust any certificate».');
    }
    if (code === 530) {
        return new Error('The server refused the user name or the password (' + text + ').');
    }
    if (UNREACHABLE.includes(code)) {
        return new Error('Cannot reach ' + server.host + ':' + server.port + ' (' + text + '). Check the host and the port.');
    }
    return error instanceof Error ? error : new Error(text);
}

module.exports = { FtpTransport, explain };
