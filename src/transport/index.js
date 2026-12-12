// @ts-check
// One connection to one server, whatever its protocol. An FTP control channel
// does one thing at a time, so every operation waits its turn; the connection
// opens on first use and closes itself after a quiet spell.
'use strict';

const { FtpTransport } = require('./ftp');
const { SftpTransport } = require('./sftp');

const IDLE_MS = 45000;

/**
 * @typedef {{ name: string, type: 'file' | 'dir' | 'link', size: number, modified?: Date }} RemoteEntry
 * @typedef {FtpTransport | SftpTransport} Transport
 */

/** @param {import('../config').Server} server @param {string} password @returns {Transport} */
function createTransport(server, password) {
    return server.type === 'sftp' ? new SftpTransport(server, password) : new FtpTransport(server, password);
}

class Session {
    /** @param {import('../config').Server} server @param {string} password */
    constructor(server, password) {
        this.server = server;
        this.password = password;
        /** @type {Transport | null} */
        this.transport = null;
        /** @type {Promise<unknown>} */
        this.queue = Promise.resolve();
        /** @type {NodeJS.Timeout | null} */
        this.idle = null;
    }

    /**
     * Runs one operation on the connection, after the ones already waiting.
     * @template T
     * @param {(transport: Transport) => Promise<T>} work
     * @returns {Promise<T>}
     */
    run(work) {
        const next = this.queue.then(async () => {
            if (this.idle) {
                clearTimeout(this.idle);
                this.idle = null;
            }
            try {
                if (!this.transport || this.transport.closed) {
                    this.transport = createTransport(this.server, this.password);
                    await this.transport.connect();
                }
                return await work(this.transport);
            } catch (error) {
                // a broken connection is not reused: the next operation opens a new one
                this.close();
                throw error;
            } finally {
                if (this.transport) {
                    this.idle = setTimeout(() => this.close(), IDLE_MS);
                }
            }
        });
        this.queue = next.catch(() => { /* the caller gets the error; the queue goes on */ });
        return next;
    }

    close() {
        if (this.idle) {
            clearTimeout(this.idle);
            this.idle = null;
        }
        if (this.transport) {
            this.transport.close();
            this.transport = null;
        }
    }
}

module.exports = { Session, createTransport };
