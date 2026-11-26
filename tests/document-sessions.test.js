const assert = require('node:assert/strict');
const test = require('node:test');
const { DocumentSessions, SessionExpiredError } = require('../out/documentSessions');
const { neverCancelled, SessionUnavailableError } = require('../out/querySession');
const { isSessionReadOnly } = require('../out/sessionSql');

test('read-only classification handles comments, quotes, CTEs and ordinary plans', () => {
  for (const sql of [
    '\n-- heading\r\n# notes\n/* comment */ SELECT COUNT(*) FROM items;',
    "SELECT 'a; INTO @v := 1', `into`, @existing_var FROM items /* ignored */;",
    'WITH RECURSIVE items(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM items WHERE id < 2), tail AS (SELECT id FROM items) SELECT id FROM tail;',
    'EXPLAIN FORMATTED\nWITH items(id) AS (SELECT 1) SELECT * FROM items',
    'SHOW CREATE TABLE items', 'DESCRIBE EXTENDED items', 'DESC items',
  ]) assert.equal(isSessionReadOnly(sql), true, sql);
});

test('warehouse SELECT supports common functions, parameterized types, SQL escapes and optimizer hints', () => {
  for (const sql of [
    'SELECT /*+ BROADCAST(b) */ DATE_SUB(CURRENT_DATE(), 1), FROM_UNIXTIME(ts), TO_DATE(ds), NVL(a.id, b.id) FROM a JOIN b ON a.id = b.id',
    'SELECT /*+ COALESCE(1) */ DENSE_RANK() OVER (PARTITION BY ds ORDER BY id), GET_JSON_OBJECT(body, \'$.id\'), CONCAT_WS(\'-\', ds, id) FROM t',
    'SELECT CAST(a AS DECIMAL(10, 2)), CAST(b AS VARCHAR(50)), ABS(1), db.ABS(1), db.`normalize`(a) FROM t',
    "SELECT transform(array(1, 2), n -> n + 1), 'GET_LOCK(' AS demo",
    String.raw`SELECT REGEXP_EXTRACT(url, '\\d+'), '\'', "quote: \"", 'x\'; INTO @n := 1' FROM t`,
    'EXPLAIN FORMAT=JSON WITH items(id) AS (SELECT DATE_SUB(CURRENT_DATE(), 1)) SELECT id FROM items',
    'SELECT LAST_INSERT_ID(), IS_FREE_LOCK(\'foo\')',
  ]) assert.equal(isSessionReadOnly(sql), true, sql);
});

test('read-only classification rejects writes, side effects and ambiguous SQL', () => {
  for (const sql of [
    '', '-- SELECT 1', 'SELECT', 'SELECT 1; SET @n = 1',
    'USE sales', 'SET @n = 1', 'CREATE TABLE t (n INT)', 'DROP TABLE t', 'ALTER TABLE t ADD n INT',
    'INSERT INTO t VALUES (1)', 'UPDATE t SET n = 1', 'DELETE FROM t', 'CACHE TABLE t', 'RESET',
    'ADD JAR example.jar', 'LOAD DATA INPATH \'x\' INTO TABLE t', 'CALL prepare()',
    'WITH items AS (SELECT 1) DELETE FROM items', 'WITH items AS (SELECT 1) INSERT INTO t SELECT * FROM items',
    'SELECT n INTO @n FROM t', "SELECT * FROM t INTO OUTFILE '/example'", 'SELECT IF(1, @n := 1, 0)',
    'SELECT LAST_INSERT_ID(99)', "SELECT GET_LOCK('key', 1)", "SELECT db.`release_lock`('key')",
    'SELECT RELEASE_ALL_LOCKS()', 'SELECT SET_CONFIG(\'app.setting\', \'value\', false)',
    'SELECT NEXT VALUE FOR sequence', 'SELECT NEXTVAL(sequence)', 'SELECT n FROM t FOR UPDATE',
    "SELECT TRANSFORM(id) USING 'filter.py' AS (id) FROM t",
    'SELECT * FROM t FOR SHARE', 'SELECT * FROM t LOCK IN SHARE MODE', 'EXPLAIN ANALYZE SELECT 1',
    'DESC ANALYZE SELECT 1', 'SELECT SQL_CALC_FOUND_ROWS * FROM t LIMIT 1',
    'EXPLAIN WITH items AS (SELECT 1) DELETE FROM items',
    'EXPLAIN FORMAT=JSON WITH items AS (SELECT 1) UPDATE items SET id = 2',
    'SELECT 1 /*! INTO @n */', '/*M! SET @n=1 */ SELECT 1', '/* outer /* inner */ outer */ SELECT 1',
    'SELECT /*+ BKA(t) set_var(sort_buffer_size=16) */ 1 FROM t',
    "SELECT /*+ COALESCE(1) */ 1 INTO OUTFILE '/example'",
    String.raw`SELECT '\'', REGEXP_EXTRACT(url, '\\d+') FROM t; SET @n = 1`,
    String.raw`SELECT '\'', col INTO @n FROM t`,
    "SELECT 'unterminated", 'SELECT 1 /* unterminated', 'SELECT (1',
  ]) assert.equal(isSessionReadOnly(sql), false, sql);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function session() {
  return {
    broken: false, closed: 0,
    async close() { this.closed += 1; },
    async execute(_sql, _signal, _sink, submitted) {
      if (this.broken) throw new SessionUnavailableError();
      submitted();
    },
  };
}

async function opened(registry, document, profile, connection = session()) {
  const operation = registry.begin(document, () => {});
  const entry = await registry.open(operation, profile, async () => connection);
  operation.finish();
  return entry;
}

test('A → B → A reuses each source, while another document gets its own session', async () => {
  const registry = new DocumentSessions();
  const a = await opened(registry, 'file1', 'A');
  const b = await opened(registry, 'file1', 'B');
  const other = await opened(registry, 'file2', 'A');
  const op = registry.begin('file1', () => {});
  assert.equal(await registry.open(op, 'A', async () => { throw new Error('must not reconnect'); }), a);
  op.finish();
  assert.notEqual(other.session, a.session);
  assert.equal(a.session.closed, 0);
  assert.equal(b.session.closed, 0);
  await registry.closeAll();
});

test('only one operation per document, including preparation; unrelated documents remain independent', () => {
  const registry = new DocumentSessions();
  const op = registry.begin('file1', () => {});
  assert.equal(registry.begin('file1', () => {}), undefined);
  const other = registry.begin('file2', () => {});
  assert.ok(other);
  op.finish();
  assert.ok(registry.begin('file1', () => {}));
  other.finish();
});

test('a snapshot expires on the next statement, including failed or explain requests', async () => {
  const registry = new DocumentSessions();
  const entry = await opened(registry, 'file1', 'A');
  const op = registry.begin('file1', () => {});
  op.profileId = 'A';
  await registry.execute(op, entry, 'SELECT 1', neverCancelled, {});
  const snapshot = registry.snapshot(entry);
  assert.equal(registry.validate(snapshot), entry);
  await registry.execute(op, entry, 'EXPLAIN SELECT 1', neverCancelled, {});
  assert.throws(() => registry.validate(snapshot), SessionExpiredError);
  op.finish();
});

test('executing on another source does not change the original source snapshot', async () => {
  const registry = new DocumentSessions();
  const a = await opened(registry, 'file1', 'A');
  const snapshot = registry.snapshot(a);
  const b = await opened(registry, 'file1', 'B');
  const op = registry.begin('file1', () => {});
  op.profileId = 'B';
  await registry.execute(op, b, 'SELECT 1', neverCancelled, {});
  assert.equal(registry.validate(snapshot), a);
  op.finish();
});

test('closing a file invalidates snapshots immediately, cancels and waits for draining, then closes all its sources', async () => {
  const registry = new DocumentSessions();
  const a = await opened(registry, 'file1', 'A');
  const b = await opened(registry, 'file1', 'B');
  const other = await opened(registry, 'file2', 'A');
  const snapshot = registry.snapshot(a);
  let cancelled = 0;
  const op = registry.begin('file1', () => { cancelled += 1; });
  op.profileId = 'A';
  const closing = registry.closeDocument('file1');
  assert.equal(cancelled, 1);
  assert.equal(a.session.closed, 0);
  assert.equal(registry.begin('file1', () => {}), undefined);
  assert.throws(() => registry.validate(snapshot), SessionExpiredError);
  op.finish();
  await closing;
  assert.equal(a.session.closed, 1);
  assert.equal(b.session.closed, 1);
  assert.equal(other.session.closed, 0);
});

test('changing a connection invalidates it across files, preserving other sources and their running operations', async () => {
  const registry = new DocumentSessions();
  const a = await opened(registry, 'file1', 'A');
  const a2 = await opened(registry, 'file2', 'A');
  const b = await opened(registry, 'file1', 'B');
  let cancelled = false;
  const op = registry.begin('file1', () => { cancelled = true; });
  op.profileId = 'B';
  await registry.closeProfile('A');
  assert.equal(cancelled, false);
  assert.equal(a.session.closed, 1);
  assert.equal(a2.session.closed, 1);
  assert.equal(b.session.closed, 0);
  op.finish();
});

test('closing a connection during handshake closes the late arrival and never installs it', async () => {
  const registry = new DocumentSessions();
  const gate = deferred();
  const connection = session();
  const op = registry.begin('file1', () => {});
  const pending = registry.open(op, 'A', () => gate.promise);
  const rejected = assert.rejects(pending, /已取消/);
  const closing = registry.closeProfile('A');
  gate.resolve(connection);
  await rejected;
  op.finish();
  await closing;
  assert.equal(connection.closed, 1);
  assert.equal(registry.hasProfile('A'), false);
});

test('resetting and reopening never makes an old result valid again', async () => {
  const registry = new DocumentSessions();
  const old = await opened(registry, 'file1', 'A');
  const snapshot = registry.snapshot(old);
  await registry.closeDocument('file1');
  const current = await opened(registry, 'file1', 'A');
  assert.notEqual(current, old);
  assert.throws(() => registry.validate(snapshot), SessionExpiredError);
});

test('broken connections are discarded without silently executing on a new connection', async () => {
  const registry = new DocumentSessions();
  const old = await opened(registry, 'file1', 'A');
  old.session.broken = true;
  const op = registry.begin('file1', () => {});
  await assert.rejects(registry.open(op, 'A', async () => { throw new Error('must not reconnect'); }), /状态已丢失/);
  op.finish();
  assert.equal(old.session.closed, 1);
});

test('shutdown cancels preparation and prevents new operations; overlapping releases close each connection once', async () => {
  const registry = new DocumentSessions();
  const entry = await opened(registry, 'file1', 'A');
  const op = registry.begin('file1', () => {});
  op.profileId = 'A';
  const profileClose = registry.closeProfile('A');
  const allClose = registry.closeAll();
  assert.equal(op.cancelled, true);
  assert.equal(registry.begin('file2', () => {}), undefined);
  op.finish();
  await Promise.all([profileClose, allClose]);
  assert.equal(entry.session.closed, 1);
});
