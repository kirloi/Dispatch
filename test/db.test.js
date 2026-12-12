// @ts-check
// The database layer without the editor: SQLite on a temporary file, and
// MySQL / MariaDB when DISPATCH_TEST_MYSQL=host:port:user:password points at a
// throwaway server (see README).
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DbSession, normalizeSource, tableName, isWrite, isMultiple, describeWrite } = require('../src/db');

test('which statements count as writes', () => {
    assert.equal(isWrite('select 1'), false);
    assert.equal(isWrite('  -- note\n  SELECT * FROM t'), false);
    assert.equal(isWrite('/* x */ with a as (select 1) select * from a'), false);
    assert.equal(isWrite('SHOW TABLES'), false);
    assert.equal(isWrite('update t set a = 1'), true);
    assert.equal(isWrite('DROP TABLE t'), true);
    assert.equal(isWrite('insert into t values (1)'), true);
});

/** The same walk for every kind of database. */
async function walk(source, password, schemaOf) {
    const session = new DbSession(normalizeSource(source), password);
    try {
        await session.run((d) => d.query('CREATE TABLE dispatch_people (id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL, note TEXT)'));
        const inserted = await session.run((d) => d.query("INSERT INTO dispatch_people (id, name, note) VALUES (1, 'Ana', NULL), (2, 'Rui', 'olá')"));
        assert.equal(inserted.affected, 2);

        const schemas = await session.run((d) => d.schemas());
        const schema = schemaOf(schemas);
        const tables = await session.run((d) => d.tables(schema));
        assert.ok(tables.some((t) => t.name === 'dispatch_people' && t.kind === 'table'));

        const columns = await session.run((d) => d.columns(schema, 'dispatch_people'));
        assert.deepEqual(columns.map((c) => [c.name, c.key, c.nullable]), [['id', true, false], ['name', false, false], ['note', false, true]]);

        const rows = await session.run((d) => d.query('SELECT * FROM ' + tableName(d, session.source, schema, 'dispatch_people') + ' ORDER BY ' + d.quote('id')));
        assert.deepEqual(rows.columns, ['id', 'name', 'note']);
        assert.deepEqual(rows.rows, [[1, 'Ana', null], [2, 'Rui', 'olá']]);

        await assert.rejects(session.run((d) => d.query('SELECT * FROM no_such_table')));
        // a failed statement does not cost the connection
        assert.equal((await session.run((d) => d.query('SELECT 1 AS one'))).rows[0][0], 1);
    } finally {
        await session.run((d) => d.query('DROP TABLE IF EXISTS dispatch_people')).catch(() => {});
        await session.close();
    }
}

test('SQLite: tables, columns, rows and a read-only source', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-db-'));
    const file = path.join(dir, 'test.sqlite');
    // Dispatch opens only a database that exists: make it, as a real project would have
    new (require('node:sqlite').DatabaseSync)(file).close();
    try {
        await walk({ name: 'S', type: 'sqlite', file }, '', () => 'main');
        const writer = new DbSession(normalizeSource({ name: 'S', type: 'sqlite', file }), '');
        await writer.run((d) => d.query('CREATE TABLE kept (a)'));
        await writer.close();
        const reader = new DbSession(normalizeSource({ name: 'S', type: 'sqlite', file, readOnly: true }), '');
        await assert.rejects(reader.run((d) => d.query('INSERT INTO kept VALUES (1)')));
        await reader.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('MySQL / MariaDB: tables, columns and rows', { skip: !process.env.DISPATCH_TEST_MYSQL }, async () => {
    const [host, port, user, password] = String(process.env.DISPATCH_TEST_MYSQL).split(':');
    await walk({ name: 'M', type: 'mysql', host, port: Number(port), user, database: 'dispatch_test' }, password, () => 'dispatch_test');
});

test('one statement at a time, and what a write does', () => {
    assert.equal(isMultiple('SELECT 1'), false);
    assert.equal(isMultiple('SELECT 1;'), false);
    assert.equal(isMultiple("SELECT 'a;b' FROM t -- x; y"), false);
    assert.equal(isMultiple('SELECT 1; DROP TABLE t'), true);
    assert.equal(isMultiple('select 1;\n\nselect 2'), true);
    assert.equal(describeWrite('SELECT * FROM t'), null);
    assert.match(describeWrite('DELETE FROM t'), /every row/);
    assert.match(describeWrite("UPDATE t SET a = 'where'"), /every row/);
    assert.match(describeWrite('UPDATE t SET a = 1 WHERE id = 2'), /changes the data/);
    assert.match(describeWrite('DROP TABLE t'), /for good/);
});

test('SQLite: a missing file is an error, not a new empty database', async () => {
    const file = path.join(os.tmpdir(), 'dispatch-missing-' + Date.now() + '.sqlite');
    const session = new DbSession(normalizeSource({ name: 'S', type: 'sqlite', file }), '');
    await assert.rejects(session.run((d) => d.query('SELECT 1')), /does not exist/);
    assert.equal(fs.existsSync(file), false);
});
