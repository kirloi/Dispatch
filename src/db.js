// @ts-check
// Database connections for the «Database» view: MySQL / MariaDB (mysql2),
// PostgreSQL (pg) and SQLite (the runtime's own node:sqlite). Each driver
// offers the same few calls: the schemas, the tables of a schema, the columns
// of a table, and running one statement.
'use strict';

const os = require('os');
const path = require('path');

/**
 * @typedef {{ name: string, type: 'mysql' | 'postgres' | 'sqlite', host: string, port: number, user: string,
 *             database: string, file: string, readOnly: boolean }} Source
 * @typedef {{ columns: string[], rows: any[][], affected: number | null }} Result
 * @typedef {{ name: string, kind: 'table' | 'view' }} TableInfo
 * @typedef {{ name: string, type: string, nullable: boolean, key: boolean }} ColumnInfo
 */

const TYPES = ['mysql', 'postgres', 'sqlite'];
const DEFAULT_PORT = { mysql: 3306, postgres: 5432, sqlite: 0 };
const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

/** A statement that changes data or structure: asked about before it runs, refused on a read-only source. */
function isWrite(sql) {
    const text = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '');
    return !/^(select|show|describe|desc|explain|pragma|with|values|table)\b/i.test(text);
}

/** The SQL with its string literals, quoted names and comments blanked out, so «;» and keywords can be looked for safely. */
function bare(sql) {
    return sql
        .replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
        .replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`[^`]*`/g, "''");
}

/** More than one statement in one run: refused, because only the first one would be checked before it runs. */
function isMultiple(sql) {
    return /;\s*\S/.test(bare(sql).trim());
}

/**
 * What a statement that changes things will do, for the question asked before
 * it runs; null for a plain read.
 */
function describeWrite(sql) {
    if (!isWrite(sql)) {
        return null;
    }
    const text = bare(sql).trim().replace(/;$/, '');
    if (/^(update|delete)\b/i.test(text) && !/\bwhere\b/i.test(text)) {
        return 'It has no WHERE: it changes every row of the table.';
    }
    if (/^(drop|truncate)\b/i.test(text)) {
        return 'It removes the table or its data for good.';
    }
    if (/^alter\b/i.test(text)) {
        return 'It changes the structure of the table.';
    }
    return 'It changes the data.';
}

/** JSON-safe cell values: no Buffers, BigInts or Dates reach the page as objects. */
function cell(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (value instanceof Date) {
        return value.toISOString().replace('T', ' ').replace(/\.000Z$/, '');
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return '0x' + Buffer.from(value).toString('hex').slice(0, 64) + (value.length > 32 ? '…' : '');
    }
    if (typeof value === 'object') {
        return JSON.stringify(value);
    }
    return value;
}

class MysqlDriver {
    /** @param {Source} source @param {string} password */
    constructor(source, password) {
        this.source = source;
        this.password = password;
        /** @type {any} */
        this.connection = null;
    }

    quote(name) {
        return '`' + String(name).replace(/`/g, '``') + '`';
    }

    async connect() {
        const mysql = require('mysql2/promise');
        this.connection = await mysql.createConnection({
            host: this.source.host,
            port: this.source.port,
            user: this.source.user,
            password: this.password,
            database: this.source.database || undefined,
            rowsAsArray: true,
            dateStrings: true,
            connectTimeout: 15000,
        });
        if (this.source.readOnly) {
            await this.connection.query('SET SESSION TRANSACTION READ ONLY');
        }
    }

    /** @param {string} sql @param {any[]} [params] @returns {Promise<Result>} */
    async query(sql, params = []) {
        const [rows, fields] = await this.connection.query(sql, params);
        if (Array.isArray(rows)) {
            return { columns: (fields || []).map((f) => f.name), rows: rows.map((row) => row.map(cell)), affected: null };
        }
        return { columns: [], rows: [], affected: rows.affectedRows };
    }

    async schemas() {
        if (this.source.database) {
            return [this.source.database];
        }
        const hidden = ['information_schema', 'performance_schema', 'mysql', 'sys'];
        return (await this.query('SHOW DATABASES')).rows.map((r) => String(r[0])).filter((name) => !hidden.includes(name));
    }

    /** @param {string} schema @returns {Promise<TableInfo[]>} */
    async tables(schema) {
        const result = await this.query('SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [schema]);
        return result.rows.map((r) => ({ name: String(r[0]), kind: /VIEW/i.test(String(r[1])) ? 'view' : 'table' }));
    }

    /** @param {string} schema @param {string} table @returns {Promise<ColumnInfo[]>} */
    async columns(schema, table) {
        const result = await this.query('SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [schema, table]);
        return result.rows.map((r) => ({ name: String(r[0]), type: String(r[1]), nullable: r[2] === 'YES', key: r[3] === 'PRI' }));
    }

    async close() {
        if (this.connection) {
            await this.connection.end().catch(() => { /* already gone */ });
            this.connection = null;
        }
    }
}

class PostgresDriver {
    /** @param {Source} source @param {string} password */
    constructor(source, password) {
        this.source = source;
        this.password = password;
        /** @type {any} */
        this.client = null;
    }

    quote(name) {
        return '"' + String(name).replace(/"/g, '""') + '"';
    }

    async connect() {
        const { Client } = require('pg');
        this.client = new Client({
            host: this.source.host,
            port: this.source.port,
            user: this.source.user,
            password: this.password,
            database: this.source.database || 'postgres',
            connectionTimeoutMillis: 15000,
        });
        await this.client.connect();
        if (this.source.readOnly) {
            await this.client.query('SET default_transaction_read_only = on');
        }
    }

    /** @param {string} sql @param {any[]} [params] @returns {Promise<Result>} */
    async query(sql, params = []) {
        const result = await this.client.query({ text: sql, values: params, rowMode: 'array' });
        const last = Array.isArray(result) ? result[result.length - 1] : result;
        if (last.fields && last.fields.length) {
            return { columns: last.fields.map((f) => f.name), rows: last.rows.map((row) => row.map(cell)), affected: null };
        }
        return { columns: [], rows: [], affected: last.rowCount === null ? 0 : last.rowCount };
    }

    async schemas() {
        const result = await this.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg\\_%' AND schema_name <> 'information_schema' ORDER BY schema_name");
        return result.rows.map((r) => String(r[0]));
    }

    /** @param {string} schema @returns {Promise<TableInfo[]>} */
    async tables(schema) {
        const result = await this.query('SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name', [schema]);
        return result.rows.map((r) => ({ name: String(r[0]), kind: /VIEW/i.test(String(r[1])) ? 'view' : 'table' }));
    }

    /** @param {string} schema @param {string} table @returns {Promise<ColumnInfo[]>} */
    async columns(schema, table) {
        const result = await this.query(
            `SELECT c.column_name, c.data_type, c.is_nullable,
                    EXISTS (SELECT 1 FROM information_schema.table_constraints t
                            JOIN information_schema.key_column_usage k ON k.constraint_name = t.constraint_name AND k.table_schema = t.table_schema
                            WHERE t.constraint_type = 'PRIMARY KEY' AND t.table_schema = c.table_schema AND t.table_name = c.table_name AND k.column_name = c.column_name)
             FROM information_schema.columns c WHERE c.table_schema = $1 AND c.table_name = $2 ORDER BY c.ordinal_position`, [schema, table]);
        return result.rows.map((r) => ({ name: String(r[0]), type: String(r[1]), nullable: r[2] === 'YES', key: Boolean(r[3]) }));
    }

    async close() {
        if (this.client) {
            await this.client.end().catch(() => { /* already gone */ });
            this.client = null;
        }
    }
}

class SqliteDriver {
    /** @param {Source} source */
    constructor(source) {
        this.source = source;
        /** @type {any} */
        this.db = null;
    }

    quote(name) {
        return '"' + String(name).replace(/"/g, '""') + '"';
    }

    async connect() {
        const { DatabaseSync } = require('node:sqlite');
        const file = expandHome(this.source.file);
        // opening a missing file would quietly create an empty database
        if (!require('fs').existsSync(file)) {
            throw new Error('The database file ' + this.source.file + ' does not exist. Check the path in the data source properties.');
        }
        this.db = new DatabaseSync(file, { readOnly: this.source.readOnly });
    }

    /** @param {string} sql @param {any[]} [params] @returns {Promise<Result>} */
    async query(sql, params = []) {
        const statement = this.db.prepare(sql);
        const columns = statement.columns().map((c) => c.name);
        if (columns.length) {
            const rows = statement.all(...params);
            return { columns, rows: rows.map((row) => columns.map((name) => cell(row[name]))), affected: null };
        }
        return { columns: [], rows: [], affected: Number(statement.run(...params).changes) };
    }

    async schemas() {
        return ['main'];
    }

    /** @returns {Promise<TableInfo[]>} */
    async tables() {
        const result = await this.query("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name");
        return result.rows.map((r) => ({ name: String(r[0]), kind: r[1] === 'view' ? 'view' : 'table' }));
    }

    /** @param {string} _schema @param {string} table @returns {Promise<ColumnInfo[]>} */
    async columns(_schema, table) {
        const result = await this.query('PRAGMA table_info(' + this.quote(table) + ')');
        const at = (name) => result.columns.indexOf(name);
        return result.rows.map((r) => ({
            name: String(r[at('name')]), type: String(r[at('type')] || ''),
            // SQLite reports a primary key as nullable unless NOT NULL is written out
            nullable: !r[at('notnull')] && !r[at('pk')], key: Boolean(r[at('pk')]) }));
    }

    async close() {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }
}

/** @param {Source} source @param {string} password */
function createDriver(source, password) {
    if (source.type === 'postgres') {
        return new PostgresDriver(source, password);
    }
    return source.type === 'sqlite' ? new SqliteDriver(source) : new MysqlDriver(source, password);
}

/** A table's name the way its database wants it written, schema included where there is one. */
function tableName(driver, source, schema, table) {
    return source.type === 'sqlite' ? driver.quote(table) : driver.quote(schema) + '.' + driver.quote(table);
}

/** One open connection to one data source: calls wait their turn, and it closes after a quiet minute. */
class DbSession {
    /** @param {Source} source @param {string} password */
    constructor(source, password) {
        this.source = source;
        this.password = password;
        /** @type {MysqlDriver | PostgresDriver | SqliteDriver | null} */
        this.driver = null;
        /** @type {Promise<unknown>} */
        this.queue = Promise.resolve();
        /** @type {NodeJS.Timeout | null} */
        this.idle = null;
    }

    /**
     * @template T
     * @param {(driver: MysqlDriver | PostgresDriver | SqliteDriver) => Promise<T>} work
     * @returns {Promise<T>}
     */
    run(work) {
        const next = this.queue.then(async () => {
            if (this.idle) {
                clearTimeout(this.idle);
                this.idle = null;
            }
            try {
                if (!this.driver) {
                    const driver = createDriver(this.source, this.password);
                    await driver.connect();
                    this.driver = driver;
                }
                return await work(this.driver);
            } catch (error) {
                // a lost connection is not reused; a failed statement on a live one is the caller's to read
                if (error && /ECONN|EPIPE|PROTOCOL_CONNECTION_LOST|closed|terminat/i.test(String(error.code || error.message))) {
                    await this.close();
                }
                throw error;
            } finally {
                if (this.driver) {
                    this.idle = setTimeout(() => { this.close(); }, 60000);
                }
            }
        });
        this.queue = next.catch(() => { /* the caller gets the error */ });
        return next;
    }

    async close() {
        if (this.idle) {
            clearTimeout(this.idle);
            this.idle = null;
        }
        const driver = this.driver;
        this.driver = null;
        if (driver) {
            await driver.close();
        }
    }
}

/** @returns {Source} */
function normalizeSource(raw) {
    const type = TYPES.includes(raw && raw.type) ? raw.type : 'mysql';
    return {
        name: String((raw && raw.name) || 'Database'),
        type,
        host: String((raw && raw.host) || (type === 'sqlite' ? '' : 'localhost')),
        port: Number.isInteger(raw && raw.port) ? raw.port : DEFAULT_PORT[type],
        user: String((raw && raw.user) || ''),
        database: String((raw && raw.database) || ''),
        file: String((raw && raw.file) || ''),
        readOnly: Boolean(raw && raw.readOnly),
    };
}

module.exports = { DbSession, createDriver, normalizeSource, tableName, isWrite, isMultiple, describeWrite, bare, TYPES, DEFAULT_PORT };
