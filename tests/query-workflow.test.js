const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const os = require('node:os');
const { DocumentSessions } = require('../out/documentSessions');
const { SessionUnavailableError } = require('../out/querySession');

// Exercise the real runner with fake database sessions: no network or VS Code
// host is needed, and a mistakenly executed original SQL is observable here.
function harness(sql, options = {}) {
  const calls = { executed: [], opened: [], closed: [], forms: [], plans: [], results: [], errors: [], notices: [], writes: [], scripts: [], progress: [] };
  const profiles = [
    { id: 'spark', name: 'Spark数仓', type: 'Spark' },
    { id: 'mysql', name: 'MySQL业务库', type: 'MySQL' },
  ];
  const disposable = () => ({ dispose() {} });
  class CancellationTokenSource {
    listeners = new Set();
    token = { isCancellationRequested: false, onCancellationRequested: (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    } };
    cancel() {
      if (this.token.isCancellationRequested) return;
      this.token.isCancellationRequested = true;
      for (const listener of [...this.listeners]) listener();
    }
    dispose() { this.listeners.clear(); }
  }
  const editor = {
    document: {
      version: 1, isDirty: false, isClosed: false,
      languageId: 'sql', fileName: options.sourceFile ?? path.resolve('queries.sql'),
      uri: { scheme: 'file', fsPath: options.sourceFile ?? path.resolve('queries.sql'), toString: () => 'file:///queries.sql' },
      getText: () => sql, offsetAt: (position) => position,
    },
    selection: { isEmpty: true, start: options.offset ?? 0, end: options.offset ?? 0 },
  };
  const vscode = {
    TreeItem: class {}, CancellationTokenSource,
    ProgressLocation: { Notification: 15 },
    env: { clipboard: { writeText: async (text) => { calls.clipboard = text; } } },
    window: {
      activeTextEditor: editor,
      showInformationMessage: async (text) => { calls.notices.push(text); },
      showErrorMessage: async (text, ...buttons) => {
        calls.notices.push(text);
        if (options.copyErrorAction && buttons.includes('复制错误引用')) return '复制错误引用';
      },
      showWarningMessage: async (text, ...buttons) => {
        calls.notices.push(text);
        if (buttons[0]?.detail) (calls.confirmations ??= []).push(buttons[0].detail);
        if (buttons.includes('开始执行')) return options.confirmBatch ? options.confirmBatch(text, ...buttons) : options.startBatch ? '开始执行' : undefined;
        return buttons.includes('继续导出') ? '继续导出' : undefined;
      },
      showSaveDialog: async () => { calls.saveDialogs = (calls.saveDialogs ?? 0) + 1; return options.saveDialog ? options.saveDialog() : options.target; },
      setStatusBarMessage: () => ({ dispose() {} }),
      withProgress: async (_config, task) => task({ report: ({ message }) => calls.progress.push(message) }, new CancellationTokenSource().token),
      showQuickPick: async () => { throw new Error('unexpected connection picker'); },
    },
    workspace: {
      isTrusted: options.trusted ?? true,
      fs: { writeFile: async (uri, bytes) => calls.writes.push({ uri, text: bytes.toString('utf8') }) },
      getConfiguration: () => ({ get: (key, fallback) => ({ maxResultRows: 2, readRowLimit: 0, ...options.settings })[key] ?? fallback }),
    },
    Uri: {
      file: (fsPath) => ({ scheme: 'file', fsPath }),
      joinPath: (uri, ...parts) => {
        const joined = path.join(uri.fsPath ?? uri.path ?? '', ...parts);
        return { scheme: uri.scheme, fsPath: joined, toString: () => joined };
      },
    },
  };
  const filename = path.resolve(__dirname, '../out/extension.js');
  const realRequire = createRequire(filename);
  const module = { exports: {} };
  const sandbox = {
    module, exports: module.exports, console, Buffer, process, setTimeout, clearTimeout, setImmediate,
    require: (id) => {
      if (id === 'vscode') return vscode;
      if (id === './connectionManager') return {
        showError: (_label, error) => { throw error; },
        sameConnectionTarget: (a, b) => a.type === b.type && a.host === b.host && a.database === b.database,
      };
      if (id === './connectionForm') return {};
      if (id === './dataCommands') return {};
      if (id === './feedbackActions') return {
        rememberFeedback: (record) => { calls.feedback = record; },
        copyFeedback: async () => true, saveFeedback: async () => true,
      };
      if (id === './tsvFileWriter' && options.writerFactory) return { createTsvFileWriter: options.writerFactory };
      if (id === './parameterForm') return { openParameterForm: async (inputs) => {
        calls.forms.push(inputs);
        return options.decision;
      } };
      if (id === './batchScript') return { runBatchScript: async (...args) => {
        calls.scripts.push(args);
        return options.batchScript ? options.batchScript(...args) : options.batchOutput;
      } };
      if (id === './batchProgress' && options.progressOptions) {
        const { BatchProgress } = realRequire(id);
        return { BatchProgress: class extends BatchProgress {
          constructor(report, extra) { super(report, { ...extra, ...options.progressOptions }); }
        } };
      }
      return realRequire(id);
    },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\nmodule.exports.hooks = { runQuery, runBatch, prepareStatementSql, ResultPanel, setDataKeys: (keys) => { dataKeys = keys; }, setParameterState: (state) => { parameterState = state; } };', sandbox);
  const hooks = module.exports.hooks;
  if (options.keys) hooks.setDataKeys(options.keys);
  hooks.ResultPanel.open = (result, metadata) => calls.results.push({ result, metadata });
  hooks.ResultPanel.openPlan = (snapshot) => calls.plans.push(snapshot);
  hooks.ResultPanel.openError = (error) => calls.errors.push(error);
  const makeSession = (id) => ({
    broken: false, close: async () => { calls.closed.push(id); },
    execute: async (statement, signal, sink, submitted) => {
      submitted();
      calls.executed.push(statement);
      if (options.batchMode) {
        sink.onAffectedRows(options.affectedRows ?? null);
        return { hasResultSet: false, rowsRead: 0, affectedRows: options.affectedRows ?? null };
      }
      sink.onColumns(['plan']);
      for (let i = 0; i < (options.rowCount ?? 1); i++) await sink.onRow({ plan: `  +- node ${i}` });
      return { hasResultSet: true, rowsRead: options.rowCount ?? 1, affectedRows: null };
    },
  });
  const session = makeSession('spark');
  const profileSessions = new Map([['spark', session], ['mysql', makeSession('mysql')]]);
  const manager = {
    getProfiles: () => profiles,
    open: async (profile) => { calls.opened.push(profile.id); return profileSessions.get(profile.id); },
  };
  const state = { documentConnections: new Map(), sessions: new DocumentSessions(), runningDocuments: new Set(), cancellationSources: new Map() };
  const seed = async (id = 'spark') => {
    const operation = state.sessions.begin(editor.document.uri.toString(), () => {});
    const entry = await state.sessions.open(operation, id, async () => profileSessions.get(id));
    operation.finish();
    return entry;
  };
  const panelFor = (index = calls.results.length - 1) => {
    const panel = new hooks.ResultPanel({
      title: '',
      webview: { html: '', postMessage: async () => true, onDidReceiveMessage: () => ({ dispose() {} }) },
      reveal() {},
      onDidDispose() {},
    });
    panel.update(calls.results[index].result, calls.results[index].metadata);
    panel.render();
    return panel;
  };
  const errorPanelFor = (index = calls.errors.length - 1) => {
    const panel = new hooks.ResultPanel({
      title: '',
      webview: { html: '', postMessage: async () => true, onDidReceiveMessage: () => ({ dispose() {} }) },
      reveal() {},
      onDidDispose() {},
    });
    panel.error = calls.errors[index];
    panel.activeTab = 'error';
    panel.render();
    return panel;
  };
  return { calls, hooks, editor, manager, state, session, profileSessions, profiles, options, seed, panelFor, errorPanelFor,
    run: (explain = false) => hooks.runQuery(manager, state, undefined, undefined, explain),
    runToTsv: () => hooks.runQuery(manager, state, undefined, undefined, false, true),
    runBatch: () => hooks.runBatch(manager, state) };
}

test('normal execution routes each statement, substitutes comment parameters and displays its name', async () => {
  const sql = "-- @default-connection: Spark数仓\n-- @default-param: day = 2026-10-21\n-- @name: 订单\nSELECT '${day}';\n-- @connection: MySQL业务库\n-- @param: day = 2026-10-20\n-- @name: 支付\nSELECT '${day}';";
  const h = harness(sql, { offset: sql.indexOf('SELECT') });
  await h.run();
  h.editor.selection.start = h.editor.selection.end = sql.lastIndexOf('SELECT');
  await h.run();
  assert.deepEqual(h.calls.opened, ['spark', 'mysql']);
  assert.ok(h.calls.executed[0].includes("SELECT '2026-10-21'"));
  assert.ok(h.calls.executed[1].includes("SELECT '2026-10-20'"));
  assert.equal(h.calls.results[0].metadata.statementName, '订单');
  assert.equal(h.calls.results[1].metadata.statementName, '支付');
  assert.equal(h.calls.forms.length, 0);
  assert.equal(h.state.runningDocuments.size, 0);
});

test('explain reuses the file session, reads the full plan and never runs original SQL or applies preview limits', async () => {
  const sql = "-- @connection: Spark数仓\n-- @param: day = 2026-10-21\n-- @name: 订单\nSELECT * FROM orders WHERE dt='${day}';";
  const h = harness(sql, { offset: sql.indexOf('SELECT'), rowCount: 1200 });
  await h.seed();
  await h.run(true);
  assert.deepEqual(h.calls.opened, []);
  assert.equal(h.calls.executed.length, 1);
  assert.match(h.calls.executed[0], /^EXPLAIN FORMATTED\n/);
  assert.doesNotMatch(h.calls.executed[0], /LIMIT/);
  assert.equal(h.calls.results.length, 0);
  assert.equal(h.calls.plans[0].name, '订单');
  assert.ok(h.calls.plans[0].plan.endsWith('  +- node 1199'));
  assert.equal(h.calls.plans[0].parameters.day, '2026-10-21');
  assert.equal(h.state.cancellationSources.size, 0);
});

test('a selection containing only SQL still uses its preceding connection and parameters', async () => {
  const sql = '-- @connection: MySQL业务库\n-- @param: id = 42\nSELECT ${id};';
  const h = harness(sql);
  h.editor.selection = { isEmpty: false, start: sql.indexOf('SELECT'), end: sql.length };
  await h.run();
  assert.deepEqual(h.calls.opened, ['mysql']);
  assert.ok(h.calls.executed[0].includes('SELECT 42'));
});

test('invalid connections and already-explained SQL fail before opening a session', async () => {
  for (const sql of ['-- @connection: missing\nSELECT 1;', '-- @connection: Spark数仓\nEXPLAIN ANALYZE SELECT 1;']) {
    const h = harness(sql);
    await assert.rejects(h.run(true));
    assert.equal(h.calls.opened.length, 0);
    assert.equal(h.calls.executed.length, 0);
  }
});

test('only missing values need a form; comments override remembered or posted values', async () => {
  const h = harness('', { decision: { action: 'execute', values: { id: 'wrong', day: '2026-10-21' } } });
  const result = await h.hooks.prepareStatementSql("SELECT ${id}, '${day}';", 'file:///queries.sql', 'queries.sql', { id: '42' });
  assert.equal(h.calls.forms.length, 1);
  assert.equal(h.calls.forms[0].fixedValues.id, '42');
  assert.equal(result.sql, "SELECT 42, '2026-10-21';");
});

test('inline defaults run directly, while disabled substitution preserves literal placeholders', async () => {
  const h = harness('');
  const resolved = await h.hooks.prepareStatementSql('SELECT ${id=42};', 'file:///queries.sql', 'queries.sql');
  assert.equal(resolved.sql, 'SELECT 42;');
  assert.equal(h.calls.forms.length, 0);
  const disabled = harness('', { settings: { sqlParameters: false } });
  const raw = await disabled.hooks.prepareStatementSql('SELECT ${id}, $${conf};', 'file:///queries.sql', 'queries.sql', { id: '42' });
  assert.equal(raw.sql, 'SELECT ${id}, ${conf};');
  assert.equal(disabled.calls.forms.length, 0);
});

test('an undeclared prototype-shaped parameter cannot silently bypass the missing-value form', async () => {
  const h = harness('');
  const result = await h.hooks.prepareStatementSql('SELECT ${constructor};', 'file:///queries.sql', 'queries.sql');
  assert.equal(result, undefined);
  assert.equal(h.calls.forms.length, 1);
});

test('invalid routing does not fall back to a remembered active connection', async () => {
  const h = harness('-- @connection: missing\nSELECT 1;');
  h.state.documentConnections.set('file:///queries.sql', 'spark');
  await h.seed();
  await assert.rejects(h.run());
  assert.equal(h.calls.executed.length, 0);
});

test('repeated shortcuts cannot start a second query while parameters or connection opening are pending', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.manager.open = async () => { h.calls.opened.push('spark'); await gate; return h.session; };
  const first = h.run();
  await h.run(true);
  release();
  await first;
  assert.equal(h.calls.opened.length, 1);
  assert.equal(h.calls.executed.length, 1);
  assert.equal(h.calls.plans.length, 0);
  // The reservation is released after completion, including for Explain.
  await h.run(true);
  assert.equal(h.calls.plans.length, 1);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const memoryTarget = { scheme: 'memory', toString: () => 'memory:/result.tsv' };

test('switching A → B → A preserves both sessions and their separate state', async () => {
  const sql = '-- @connection: Spark数仓\nUSE analytics;\n-- @connection: MySQL业务库\nSELECT 1;\n-- @connection: Spark数仓\nSELECT 2;';
  const h = harness(sql);
  const original = h.session.execute;
  h.session.execute = async (statement, signal, sink, submitted) => {
    if (/^USE/.test(statement)) h.session.database = 'analytics';
    else assert.equal(h.session.database, 'analytics');
    return original(statement, signal, sink, submitted);
  };
  await h.run();
  h.editor.selection.start = h.editor.selection.end = sql.indexOf('SELECT 1');
  await h.run();
  h.editor.selection.start = h.editor.selection.end = sql.indexOf('SELECT 2');
  await h.run();
  assert.deepEqual(h.calls.opened, ['spark', 'mysql']);
  assert.deepEqual(h.calls.closed, []);
});

test('full export reuses the original session without LIMIT, stays reusable after success, and keeps the session open', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget });
  await h.run();
  const panel = h.panelFor();
  assert.equal(await panel.export('tsv'), true);
  assert.equal(await panel.export('tsv'), true);
  assert.deepEqual(h.calls.opened, ['spark']);
  assert.deepEqual(h.calls.closed, []);
  assert.equal(h.calls.executed[1], 'SELECT 1;');
  assert.equal(h.calls.writes[0].text, 'plan\r\n  +- node 0\r\n  +- node 1\r\n  +- node 2\r\n');
  assert.equal(h.state.cancellationSources.size, 0);
});

test('executing EXPLAIN on the same source expires the old rerun without opening a file or connection', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget });
  await h.run();
  const panel = h.panelFor();
  await h.run(true);
  await assert.rejects(panel.export('tsv'), /会话已失效或执行过其他语句/);
  assert.equal(h.calls.executed.length, 2);
  assert.equal(h.calls.saveDialogs, undefined);
  assert.equal(h.calls.writes.length, 0);
});

function failBeforeSend(session) {
  session.execute = async () => {
    session.broken = true;
    throw new SessionUnavailableError(new Error('连接探活失败'));
  };
}

test('a warehouse SELECT with functions and a hint keeps the session eligible for reconnection', async () => {
  const sql = String.raw`-- @default-connection: Spark数仓
SELECT /*+ COALESCE(1) */ DATE_SUB(CURRENT_DATE(), 1), REGEXP_EXTRACT(url, '\\d+'),
  CAST(amount AS DECIMAL(10, 2)) FROM orders;
SELECT 2;`;
  const h = harness(sql);
  await h.run();
  assert.equal(h.calls.feedback.value.status, 'success');
  const execute = h.session.execute;
  failBeforeSend(h.session);
  h.profileSessions.set('spark', { broken: false, close: async () => {}, execute });
  h.editor.selection.start = h.editor.selection.end = sql.lastIndexOf('SELECT');
  await h.run();
  assert.deepEqual(h.calls.opened, ['spark', 'spark']);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.equal(h.calls.executed.length, 2);
  assert.equal(h.calls.feedback.value.status, 'success');
});

for (const action of ['query', 'plan', 'output']) {
  test(`${action} reconnects once when a clean reused session fails before submission`, async (t) => {
    const directory = action === 'output' ? exportDirectory(t) : undefined;
    const sql = '-- @connection: Spark数仓\n' + (directory ? '-- @output: result.tsv\n' : '') + 'SELECT 1;';
    const h = harness(sql, directory ? { sourceFile: path.join(directory, 'source.sql') } : {});
    h.profiles[0].database = 'default_db';
    const old = await h.seed();
    const execute = h.session.execute;
    failBeforeSend(h.session);
    h.profileSessions.set('spark', { broken: false, close: async () => {}, execute });
    await h.run(action === 'plan');
    assert.deepEqual(h.calls.opened, ['spark']);
    assert.deepEqual(h.calls.closed, ['spark']);
    assert.equal(h.calls.executed.length, 1);
    assert.equal(h.calls.feedback.value.submitted, true);
    assert.equal(h.calls.feedback.value.status, 'success');
    assert.ok(h.calls.progress.includes('原会话已断开，正在重新连接…'));
    assert.equal(old.valid, false);
    if (directory) assert.ok(fs.existsSync(path.join(directory, 'result.tsv')));
  });
}

test('recovery never sends SQL on a replacement that also fails before submission', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;');
  await h.seed();
  failBeforeSend(h.session);
  const replacement = { broken: false, close: async () => {} };
  failBeforeSend(replacement);
  h.profileSessions.set('spark', replacement);
  await h.run();
  assert.deepEqual(h.calls.opened, ['spark']);
  assert.deepEqual(h.calls.executed, []);
  assert.equal(h.calls.feedback.value.submitted, false);
});

test('a previously dispatched state change blocks recovery, even if the state change returned an error', async () => {
  const sql = '-- @connection: Spark数仓\nSET spark.test=true;\nSELECT 2;';
  const h = harness(sql, { offset: sql.indexOf('SET') });
  await h.seed();
  h.session.execute = async (_sql, _signal, _sink, submitted) => {
    submitted();
    throw new Error('server rejected SET');
  };
  await h.run();
  h.editor.selection.start = h.editor.selection.end = sql.indexOf('SELECT');
  failBeforeSend(h.session);
  await h.run();
  assert.deepEqual(h.calls.opened, []);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.equal(h.calls.feedback.value.status, 'failed');
  assert.equal(h.calls.feedback.value.submitted, false);
  assert.equal(h.calls.feedback.value.needsReview, false);
  assert.match(h.calls.errors.at(-1).message, /会话状态已丢失.*USE、SET.*未自动重试/);
});

test('a clean session is never replaced after SQL dispatch, even on connection loss', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;');
  await h.seed();
  h.session.execute = async (_sql, _signal, _sink, submitted) => {
    submitted();
    h.session.broken = true;
    throw new Error('connection is closed');
  };
  await h.run();
  assert.deepEqual(h.calls.opened, []);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.equal(h.calls.feedback.value.submitted, true);
  assert.equal(h.calls.feedback.value.needsReview, true);
});

test('a failed preflight on a truncated result rerun does not reconnect or submit SQL', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget });
  await h.run();
  failBeforeSend(h.session);
  await assert.rejects(h.panelFor().export('tsv'), /SQL 尚未发送/);
  assert.deepEqual(h.calls.opened, ['spark']);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.equal(h.calls.executed.length, 1);
  assert.equal(h.calls.feedback.value.submitted, false);
  assert.equal(h.calls.writes.length, 0);
});

test('closing the source file expires rerun exports but complete in-memory results can still be exported', async () => {
  for (const rowCount of [1, 3]) {
    const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount, target: memoryTarget });
    await h.run();
    const panel = h.panelFor();
    await h.state.sessions.closeDocument('file:///queries.sql');
    if (rowCount === 3) await assert.rejects(panel.export('tsv'), /会话已失效/);
    else assert.equal(await panel.export('tsv'), true);
    assert.deepEqual(h.calls.opened, ['spark']);
  }
});

test('export blocks another operation in the same file while another file can still run', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget });
  await h.run();
  const started = deferred();
  const gate = deferred();
  const originalExecute = h.session.execute;
  h.session.execute = async (...args) => { started.resolve(); await gate.promise; return originalExecute(...args); };
  const exporting = h.panelFor().export('tsv');
  await started.promise;
  await h.run(true);
  assert.equal(h.calls.plans.length, 0);
  assert.ok(h.calls.notices.some((text) => text.includes('已有查询、计划、导出或分批任务')));
  h.editor.document.uri = { scheme: 'file', toString: () => 'file:///other.sql' };
  h.manager.open = async () => ({ broken: false, close: async () => {}, execute: originalExecute });
  await h.run();
  assert.equal(h.calls.results.length, 2);
  gate.resolve();
  assert.equal(await exporting, true);
});

test('cancelling an export retains a healthy session; closing the file cancels then releases it', async () => {
  for (const closeFile of [false, true]) {
    const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget });
    await h.run();
    const started = deferred();
    h.session.execute = async (_sql, signal, _sink, submitted) => {
      submitted();
      started.resolve();
      await new Promise((resolve) => signal.onRequest(resolve));
      const { QueryCancelledError } = require('../out/querySession');
      throw new QueryCancelledError();
    };
    const exporting = h.panelFor().export('tsv');
    await started.promise;
    const closing = closeFile ? h.state.sessions.closeDocument('file:///queries.sql') : undefined;
    if (!closeFile) h.state.cancellationSources.get('file:///queries.sql').cancel();
    assert.equal(await exporting, false);
    await closing;
    assert.equal(h.calls.writes.length, 0);
    assert.deepEqual(h.calls.closed, closeFile ? ['spark'] : []);
    assert.equal(h.state.cancellationSources.size, 0);
  }
});

test('reset cancels a pending save dialog without waiting for a path or starting a database rerun', async () => {
  const prompt = deferred();
  const displayed = deferred();
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', {
    rowCount: 3, saveDialog: () => { displayed.resolve(); return prompt.promise; },
  });
  await h.run();
  const exporting = h.panelFor().export('tsv');
  await displayed.promise;
  const closing = h.state.sessions.closeDocument('file:///queries.sql');
  assert.equal(await exporting, false);
  await closing;
  prompt.resolve(memoryTarget);
  assert.equal(h.calls.executed.length, 1);
  assert.equal(h.calls.writes.length, 0);
});

test('a database failure under the default export directory is not retried as a path failure', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sqltools-session-export-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget, settings: { exportDirectory: directory } });
  await h.run();
  h.session.execute = async (_sql, _signal, _sink, submitted) => {
    submitted();
    throw new Error('test database failure');
  };
  await assert.rejects(h.panelFor().export('tsv'), /test database failure/);
  assert.equal(h.calls.saveDialogs, undefined);
  assert.deepEqual(fs.readdirSync(directory), []);
});

function exportDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sqltools-direct-export-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('@output executes once with resolved parameters on the existing session and streams every row without preview LIMIT', async (t) => {
  const directory = exportDirectory(t);
  const sql = "-- @connection: Spark数仓\n-- @name: 完整订单\n-- @param: day = 2026-10-27\n-- @output: results/orders.tsv\nSELECT '${day}';";
  const h = harness(sql, { sourceFile: path.join(directory, 'orders.sql'), rowCount: 12001 });
  await h.seed();
  h.editor.selection = { isEmpty: false, start: sql.indexOf('SELECT'), end: sql.length };
  await h.run();
  assert.deepEqual(h.calls.executed, ["SELECT '2026-10-27';"]);
  assert.equal(h.calls.opened.length, 0);
  assert.equal(h.calls.results.length, 0);
  assert.equal(h.calls.saveDialogs, undefined);
  const text = fs.readFileSync(path.join(directory, 'results', 'orders.tsv'), 'utf8');
  assert.equal(text.split('\r\n').length, 12003);
  assert.ok(text.endsWith('  +- node 12000\r\n'));
  assert.deepEqual(fs.readdirSync(path.join(directory, 'results')), ['orders.tsv']);
  assert.ok(h.calls.notices.some((notice) => /已导出 12001 行/.test(notice)));
  assert.equal(h.state.runningDocuments.size, 0);
});

test('Explain ignores @output and never creates a directory or result file', async (t) => {
  const directory = exportDirectory(t);
  const h = harness('-- @connection: Spark数仓\n-- @output: results/orders.tsv\nSELECT 1;', { sourceFile: path.join(directory, 'orders.sql') });
  await h.run(true);
  assert.match(h.calls.executed[0], /^EXPLAIN FORMATTED/);
  assert.equal(h.calls.plans.length, 1);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('explicit TSV command uses the default directory, and a cancelled save dialog starts no SQL', async (t) => {
  const directory = exportDirectory(t);
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { settings: { exportDirectory: directory } });
  await h.runToTsv();
  assert.deepEqual(h.calls.executed, ['SELECT 1;']);
  assert.equal(h.calls.saveDialogs, undefined);
  assert.equal(fs.readdirSync(directory).length, 1);
  assert.equal(h.calls.results.length, 0);
  const cancelled = harness('-- @connection: Spark数仓\nSELECT 1;');
  await cancelled.runToTsv();
  assert.equal(cancelled.calls.saveDialogs, 1);
  assert.equal(cancelled.calls.opened.length, 0);
  assert.equal(cancelled.calls.executed.length, 0);
});

test('an existing output opens the error panel before execution, while an invalid path still fails preparation', async (t) => {
  const directory = exportDirectory(t);
  fs.writeFileSync(path.join(directory, 'existing.tsv'), 'original');
  const existing = harness('-- @connection: Spark数仓\n-- @output: existing.tsv\nSELECT 1;', {
    sourceFile: path.join(directory, 'orders.sql'),
  });
  await existing.run();
  assert.ok(existing.calls.errors.some((error) => error.message.includes('目标文件已存在')));
  assert.equal(existing.calls.opened.length, 0);
  assert.equal(existing.calls.executed.length, 0);
  const wrongType = harness('-- @connection: Spark数仓\n-- @output: source.sql\nSELECT 1;', {
    sourceFile: path.join(directory, 'orders.sql'),
  });
  await assert.rejects(wrongType.run(), /只支持文件系统中的 \.tsv/);
  assert.equal(wrongType.calls.opened.length, 0);
  assert.equal(wrongType.calls.executed.length, 0);
  const invalid = harness('-- @connection: Spark数仓\n-- @output: results/${day}.tsv\nSELECT 1;', {
    sourceFile: path.join(directory, 'orders.sql'),
  });
  await assert.rejects(invalid.run());
  assert.equal(invalid.calls.opened.length, 0);
  assert.equal(invalid.calls.executed.length, 0);
  assert.equal(fs.readFileSync(path.join(directory, 'existing.tsv'), 'utf8'), 'original');
  const remote = harness('-- @connection: Spark数仓\nSELECT 1;', { target: memoryTarget });
  await assert.rejects(remote.runToTsv(), /流式写入/);
  assert.equal(remote.calls.executed.length, 0);
});

test('writes and multi-statement parameter expansion cannot execute through direct export', async (t) => {
  const directory = exportDirectory(t);
  for (const body of ['UPDATE orders SET id=1;', '-- @param: fragment = 1; DELETE FROM orders\nSELECT ${fragment};']) {
    const h = harness(`-- @connection: Spark数仓\n-- @output: orders.tsv\n${body}`, { sourceFile: path.join(directory, 'orders.sql') });
    await assert.rejects(h.run());
    assert.equal(h.calls.executed.length, 0);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('database failure after streaming rows cleans partial output and never retries at another path', async (t) => {
  const directory = exportDirectory(t);
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { settings: { exportDirectory: directory } });
  h.session.execute = async (sql, _signal, sink, submitted) => {
    submitted();
    h.calls.executed.push(sql);
    sink.onColumns(['id']);
    await sink.onRow({ id: 1 });
    throw new Error('test lost connection');
  };
  await h.runToTsv();
  assert.ok(h.calls.errors.some((error) => error.message.includes('test lost connection')));
  assert.equal(h.calls.executed.length, 1);
  assert.equal(h.calls.saveDialogs, undefined);
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(h.state.runningDocuments.size, 0);
});

test('file close cancels direct export, waits for cleanup and releases its session', async (t) => {
  const directory = exportDirectory(t);
  const h = harness('-- @connection: Spark数仓\n-- @output: orders.tsv\nSELECT 1;', { sourceFile: path.join(directory, 'orders.sql') });
  const started = deferred();
  h.session.execute = async (_sql, signal, sink, submitted) => {
    submitted();
    sink.onColumns(['id']);
    await sink.onRow({ id: 1 });
    started.resolve();
    await new Promise((resolve) => signal.onRequest(resolve));
    throw new (require('../out/querySession').QueryCancelledError)();
  };
  const running = h.run();
  await started.promise;
  const closing = h.state.sessions.closeDocument('file:///queries.sql');
  await Promise.all([running, closing]);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(h.state.runningDocuments.size, 0);
  assert.ok(h.calls.notices.some((notice) => notice.includes('已取消执行并导出')));
});

test('direct export holds the file lock through path selection, and reset cancels a pending dialog', async () => {
  const prompt = deferred();
  const displayed = deferred();
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { saveDialog: () => { displayed.resolve(); return prompt.promise; } });
  const running = h.runToTsv();
  await displayed.promise;
  await h.run();
  assert.equal(h.calls.executed.length, 0);
  const closing = h.state.sessions.closeDocument('file:///queries.sql');
  await Promise.all([running, closing]);
  prompt.resolve(memoryTarget);
  assert.equal(h.calls.opened.length, 0);
  assert.equal(h.state.runningDocuments.size, 0);
});

test('preview exports also refuse existing local targets before a database rerun and preserve their contents', async (t) => {
  const directory = exportDirectory(t);
  const target = path.join(directory, 'existing.tsv');
  fs.writeFileSync(target, 'original contents');
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: { scheme: 'file', fsPath: target } });
  await h.run();
  await assert.rejects(h.panelFor().export('tsv'), /已存在/);
  assert.equal(h.calls.executed.length, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original contents');
  assert.deepEqual(fs.readdirSync(directory), ['existing.tsv']);
});

test('preview feedback references the selected SQL range and actual parameters without copying a long SQL body', async () => {
  const marker = 'long_sql_body_'.repeat(2000);
  const sql = `-- @default-connection: Spark数仓\nSELECT 1;\n-- @name: 核查\n-- @param: day = 2026-10-28\nSELECT '${marker}',\n'${'${day}'}';\n`;
  const h = harness(sql, { offset: sql.lastIndexOf('SELECT'), rowCount: 3 });
  h.editor.selection = { isEmpty: false, start: sql.lastIndexOf('SELECT'), end: sql.length };
  await h.run();
  const record = h.calls.feedback;
  assert.equal(record.value.name, '核查');
  assert.equal(record.value.connectionName, 'Spark数仓');
  assert.equal(record.value.databaseType, 'Spark');
  assert.equal(record.value.parameters.day, '2026-10-28');
  assert.equal(record.value.source.path, path.resolve('queries.sql'));
  assert.equal(record.value.source.startLine, 5);
  assert.equal(record.value.source.endLine, 6);
  assert.equal(record.value.rowsRead, 3);
  assert.equal(record.value.displayedRows, 2);
  assert.equal(record.value.totalRows, null);
  assert.equal(record.value.previewLimit, 2);
  assert.equal(record.value.readComplete, false);
  const { buildSqlFeedback } = require('../out/sqlFeedback');
  const text = buildSqlFeedback(record.value);
  assert.ok(!text.includes(marker));
  assert.ok(text.length < 1500);
  assert.equal(h.calls.results[0].metadata.feedback, record);
});

test('feedback distinguishes complete reads, truncated previews, and full exports from the original session', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 3, target: memoryTarget, settings: { readRowLimit: -1 } });
  await h.run();
  assert.equal(h.calls.feedback.value.readComplete, true);
  assert.equal(h.calls.feedback.value.totalRows, 3);
  assert.equal(h.calls.feedback.value.truncated, true);
  assert.equal(h.calls.feedback.value.previewLimit, undefined);
  await h.panelFor().export('tsv');
  assert.equal(h.calls.feedback.value.action, 'export');
  assert.equal(h.calls.feedback.value.status, 'success');
  assert.equal(h.calls.feedback.value.submitted, true);
  assert.equal(h.calls.feedback.value.rowsRead, 3);
  assert.equal(h.calls.feedback.value.totalRows, 3);
  assert.equal(h.calls.feedback.value.resultFile, memoryTarget.toString());
  assert.equal(h.calls.feedback.value.previewLimit, undefined);
});

test('in-memory export feedback does not claim another SQL was submitted', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { target: memoryTarget });
  await h.run();
  await h.panelFor().export('tsv');
  assert.equal(h.calls.feedback.value.status, 'success');
  assert.equal(h.calls.feedback.value.submitted, false);
  assert.equal(h.calls.feedback.value.totalRows, 1);
  assert.equal(h.calls.executed.length, 1);
});

test('copy and panel TSV export follow live formula settings on an existing result', async () => {
  const h = harness('-- @connection: Spark数仓\n-- @copy: origin\nSELECT 1;', { target: memoryTarget, settings: {} });
  protectedRows(h, [{ '@heading': '@ wed venue' }], ['@heading']);
  await h.run();
  const panel = h.panelFor();
  for (const [escapeFormulas, expected] of [
    [undefined, '@heading\r\n@ wed venue'],
    [true, "'@heading\r\n'@ wed venue"],
    [false, '@heading\r\n@ wed venue'],
  ]) {
    h.options.settings.escapeSpreadsheetFormulas = escapeFormulas;
    await panel.copyResult();
    assert.equal(h.calls.clipboard, expected);
    assert.equal(await panel.export('tsv'), true);
    assert.equal(h.calls.writes.at(-1).text, `${expected}\r\n`);
  }
});

test('existing result copies follow live referenceFormat settings', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { settings: {} });
  await h.run();
  const panel = h.panelFor();
  const source = h.calls.results.at(-1).metadata.source;
  const target = source.path.replace(/\\/g, '/');
  const range = source.startLine === source.endLine
    ? `${source.startLine}` : `${source.startLine}-${source.endLine}`;
  const citationRange = source.startLine === source.endLine
    ? `L${source.startLine}` : `L${source.startLine}-L${source.endLine}`;
  for (const [format, expected] of [
    [undefined, `\`${target}:${range}\``],
    ['codex', `【${target}†${citationRange}】`],
    ['markdown', `[queries.sql:${range}](${target.startsWith('/') ? `file://${target}` : `file:///${target}`}#${citationRange})`],
  ]) {
    h.options.settings.referenceFormat = format;
    await panel.copyResult();
    assert.ok(h.calls.clipboard.includes(expected), `referenceFormat=${format}`);
  }
});

test('@output preserves source values by default and escapes headers and rows when enabled', async (t) => {
  const directory = exportDirectory(t);
  for (const [filename, settings, expected] of [
    ['raw.tsv', {}, '@heading\r\n@ wed venue\r\n'],
    ['spreadsheet.tsv', { escapeSpreadsheetFormulas: true }, "'@heading\r\n'@ wed venue\r\n"],
  ]) {
    const sql = `-- @connection: Spark数仓\n-- @output: ${filename}\nSELECT 1;`;
    const h = harness(sql, { settings, sourceFile: path.join(directory, 'source.sql') });
    protectedRows(h, [{ '@heading': '@ wed venue' }], ['@heading']);
    await h.run();
    assert.equal(h.calls.feedback.value.status, 'success');
    assert.equal(fs.readFileSync(path.join(directory, filename), 'utf8'), expected);
  }
});

test('successful direct-export feedback references the completed file and no SQL or result text', async (t) => {
  const directory = exportDirectory(t);
  const h = harness('-- @connection: Spark数仓\n-- @name: 完整核查\n-- @output: orders.tsv\nSELECT 1;', { sourceFile: path.join(directory, 'orders.sql'), rowCount: 11 });
  await h.run();
  const value = h.calls.feedback.value;
  assert.equal(value.action, 'export');
  assert.equal(value.status, 'success');
  assert.equal(value.submitted, true);
  assert.equal(value.totalRows, 11);
  assert.equal(value.readComplete, true);
  assert.equal(value.resultFile, path.join(directory, 'orders.tsv'));
  assert.ok(fs.existsSync(value.resultFile));
  assert.equal(value.previewLimit, undefined);
  assert.equal(value.sessionState, 'retained');
});

test('failure feedback keeps partial counts and lost-session state without claiming an output file', async (t) => {
  const directory = exportDirectory(t);
  const h = harness('-- @connection: Spark数仓\n-- @output: orders.tsv\nSELECT 1;', { sourceFile: path.join(directory, 'orders.sql') });
  h.session.execute = async (_sql, _signal, sink, submitted) => {
    submitted();
    sink.onColumns(['id']);
    await sink.onRow({ id: 1 });
    h.session.broken = true;
    throw new Error('test network failure');
  };
  await h.run();
  assert.ok(h.calls.errors.some((error) => error.message.includes('test network failure')));
  const value = h.calls.feedback.value;
  assert.equal(value.status, 'failed');
  assert.equal(value.submitted, true);
  assert.equal(value.rowsRead, 1);
  assert.equal(value.totalRows, null);
  assert.equal(value.resultFile, undefined);
  assert.equal(value.sessionState, 'lost');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('cancelled preparation and invalid routing publish fresh feedback with submitted=false', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT ${missing};');
  await h.run();
  assert.equal(h.calls.feedback.value.status, 'cancelled');
  assert.equal(h.calls.feedback.value.submitted, false);
  assert.equal(h.calls.feedback.value.databaseType, null);
  const invalid = harness('-- @connection: absent\nSELECT 1;');
  await assert.rejects(invalid.run());
  assert.equal(invalid.calls.feedback.value.status, 'failed');
  assert.equal(invalid.calls.feedback.value.submitted, false);
  assert.equal(invalid.calls.feedback.value.connectionName, 'absent');
});

test('source tracking captures dirty state at execution and detects later changes or closure without saving', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;');
  h.editor.document.isDirty = true;
  await h.run();
  const record = h.calls.feedback;
  assert.equal(record.currentSource().savedAtExecution, false);
  assert.equal(record.currentSource().changedSinceExecution, false);
  h.editor.document.isDirty = false;
  h.editor.document.version++;
  assert.equal(record.currentSource().savedAtExecution, false);
  assert.equal(record.currentSource().changedSinceExecution, true);
  h.editor.document.isClosed = true;
  assert.equal(record.currentSource().changedSinceExecution, null);
});

test('plan feedback shares source and parameters but references complete plan text separately', async () => {
  const h = harness('-- @connection: Spark数仓\n-- @name: 核查\n-- @param: n = 1\nSELECT ${n};');
  await h.run(true);
  const record = h.calls.feedback;
  assert.equal(record.value.action, 'explain');
  assert.equal(record.value.status, 'success');
  assert.equal(record.value.explainKind, 'EXPLAIN FORMATTED');
  assert.equal(record.value.parameters.n, '1');
  assert.equal(record.value.planFile, undefined);
  assert.equal(record.planText, h.calls.plans[0].plan);
  const text = require('../out/sqlFeedback').buildSqlFeedback(record.value);
  assert.ok(!text.includes(record.planText));
});

test('DML without result sets only notifies, while zero-row SELECT keeps an empty result panel', async () => {
  const h = harness('-- @connection: MySQL业务库\nINSERT INTO orders VALUES (1);');
  h.profileSessions.get('mysql').execute = async (_sql, _signal, sink, submitted) => {
    submitted();
    sink.onAffectedRows(4);
    return { hasResultSet: false, rowsRead: 0, affectedRows: 4 };
  };
  await h.run();
  assert.equal(h.calls.results.length, 0);
  assert.ok(h.calls.notices.some((text) => /执行成功.*影响 4 行.*耗时/.test(text)));
  assert.equal(h.calls.feedback.value.affectedRows, 4);
  assert.equal(h.calls.feedback.value.status, 'success');
  for (const count of [0, null]) {
    const dml = harness('-- @connection: Spark数仓\nSET spark.test=true;', { batchMode: true, affectedRows: count });
    await dml.run();
    assert.equal(dml.calls.results.length, 0);
    assert.equal(dml.calls.feedback.value.affectedRows, count);
    assert.equal(dml.calls.feedback.value.hasResultSet, false);
    assert.ok(dml.calls.notices.some((text) => text.includes(count === null ? '影响行数未知' : '影响 0 行')));
  }
  const empty = harness('-- @connection: Spark数仓\nSELECT 1 WHERE FALSE;', { rowCount: 0 });
  await empty.run();
  assert.equal(empty.calls.results.length, 1);
  assert.equal(empty.calls.feedback.value.hasResultSet, true);
  assert.equal(empty.calls.feedback.value.totalRows, 0);
});

test('failed writes open the error panel with the statement name and duration and retain feedback', async () => {
  const h = harness('-- @connection: MySQL业务库\n-- @name: 清理当天\nDELETE FROM target;');
  h.profileSessions.get('mysql').execute = async (_sql, _signal, _sink, submitted) => {
    submitted();
    throw Object.assign(new Error('syntax error'), { code: 'ER_PARSE_ERROR' });
  };
  await h.run();
  assert.equal(h.calls.results.length, 0);
  assert.equal(h.calls.errors.length, 1);
  assert.match(h.calls.errors[0].label, /清理当天.*执行失败.*耗时/);
  assert.ok(h.calls.notices.some((text) => /清理当天.*执行失败.*耗时/.test(text)));
  assert.equal(h.calls.feedback.value.status, 'failed');
  assert.equal(h.calls.feedback.value.submitted, true);
  assert.equal(h.calls.feedback.value.needsReview, false);
});

test('long query errors open the output panel without truncating the diagnostic and can be exported', async () => {
  const h = harness('-- @connection: Spark数仓\n-- @name: 核对权益\nSELECT 1;', {
    target: { scheme: 'memory', toString: () => 'memory:/error.txt' },
  });
  const diagnostic = `org.apache.spark.SparkException: Job aborted due to stage failure\n${'  at org.apache.spark.scheduler.Stage.execute(Stage.scala:1)\n'.repeat(180)}`;
  h.profiles[0].database = 'analytics';
  h.session.execute = async (_sql, _signal, _sink, submitted) => { submitted(); throw new Error(diagnostic); };
  await h.run();
  assert.equal(h.calls.errors.length, 1);
  assert.ok(h.calls.errors[0].message.length > 2000);
  assert.ok(h.calls.errors[0].message.includes('Stage.execute(Stage.scala:1)'));
  assert.equal(h.calls.errors[0].context.database, 'analytics');
  assert.ok(h.calls.notices.some((text) => text.includes('完整错误已显示在查询输出面板')));
  assert.ok(!h.calls.notices.some((text) => text.includes('Stage.execute')));

  const panel = h.errorPanelFor();
  assert.ok(panel.panel.webview.html.includes('Stage.execute(Stage.scala:1)'));
  await panel.copyError();
  assert.match(h.calls.clipboard, /数据库: analytics/);
  assert.equal(await panel.exportError(), true);
  assert.ok(h.calls.writes.at(-1).text.length > 2000);
  assert.match(h.calls.writes.at(-1).text, /Stage\.execute\(Stage\.scala:1\)/);
});

test('cancelled submitted statements without result metadata need review, while known result queries do not', async () => {
  for (const knownQuery of [false, true]) {
    const h = harness(`-- @connection: Spark数仓\n${knownQuery ? 'SELECT 1;' : 'INSERT INTO target VALUES (1);'}`);
    const started = deferred();
    h.session.execute = async (_statement, signal, sink, submitted) => {
      submitted();
      if (knownQuery) sink.onColumns(['x']);
      started.resolve();
      await new Promise((resolve) => signal.onRequest(resolve));
      throw new (require('../out/querySession').QueryCancelledError)();
    };
    const running = h.run();
    await started.promise;
    h.state.cancellationSources.get('file:///queries.sql').cancel();
    await running;
    assert.equal(h.calls.feedback.value.status, 'cancelled');
    assert.equal(h.calls.feedback.value.submitted, true);
    assert.equal(h.calls.feedback.value.needsReview, !knownQuery);
    assert.equal(h.calls.notices.some((text) => text.includes('完成情况需核对')), !knownQuery);
  }
});

const batchSql = [
  '-- @default-connection: Spark数仓', '-- @batch-script: ./params.ps1',
  '-- @batch-steps: ["清理", "回填"]', '-- @batch-init: ["初始化"]',
  '-- @name: 初始化', 'SET spark.test=true;',
  '-- @name: 清理', "DELETE FROM target WHERE dt='${day}';",
  '-- @name: 不执行', 'DROP TABLE unrelated;',
  '-- @name: 回填', '-- @connection: MySQL业务库', "INSERT INTO target VALUES ('${day}');",
].join('\n');
const batchOptions = { batchMode: true, startBatch: true, batchOutput: '[{"day":"2024-02-29"},{"day":"2024-03-01"}]' };

test('batch command runs only named steps with reused sessions and compact feedback, without result pages', async () => {
  const h = harness(batchSql, batchOptions);
  await h.seed();
  await h.runBatch();
  assert.deepEqual(h.calls.opened, ['mysql']);
  assert.deepEqual(h.calls.executed, [
    'SET spark.test=true;', "DELETE FROM target WHERE dt='2024-02-29';", "INSERT INTO target VALUES ('2024-02-29');",
    "DELETE FROM target WHERE dt='2024-03-01';", "INSERT INTO target VALUES ('2024-03-01');",
  ]);
  assert.equal(h.calls.scripts.length, 1);
  assert.equal(h.calls.scripts[0][0], path.resolve('params.ps1'));
  assert.equal(h.calls.results.length, 0);
  assert.equal(h.calls.feedback.value.action, 'batch');
  assert.equal(h.calls.feedback.value.status, 'success');
  assert.equal(h.calls.feedback.value.batch.completedBatches, 2);
  assert.equal(h.calls.feedback.value.batch.records[2].databaseType, 'MySQL');
  assert.equal(h.calls.feedback.value.batch.records[2].parameters.day, '2024-02-29');
  assert.equal(h.state.runningDocuments.size, 0);
  assert.equal(h.state.cancellationSources.size, 0);
});

test('ordinary execution and explain strip batch directives without running scripts or other steps', async () => {
  for (const explain of [false, true]) {
    const h = harness(batchSql, { ...batchOptions, offset: batchSql.lastIndexOf('INSERT'), decision: { action: 'execute', values: { day: '2024-03-01' } } });
    await h.run(explain);
    assert.equal(h.calls.scripts.length, 0);
    assert.equal(h.calls.executed.length, 1);
    assert.ok(h.calls.executed[0].includes('INSERT INTO target'));
    assert.doesNotMatch(h.calls.executed[0], /@batch/);
  }
});

test('script errors, invalid arrays, missing last-batch parameters and declined launch submit no SQL', async () => {
  for (const options of [
    { startBatch: false }, { batchOutput: 'bad output' }, { batchOutput: '[{"day":"ok"},{}]' },
    { batchScript: () => { throw new Error('script failed'); } },
    { trusted: false }, { settings: { sqlParameters: false } },
  ]) {
    const clock = batchProgressClock();
    const h = harness(batchSql, { ...batchOptions, ...options, progressOptions: clock.options });
    await h.runBatch();
    assert.equal(h.calls.executed.length, 0);
    assert.equal(h.calls.opened.length, 0);
    assert.equal(h.calls.feedback.value.submitted, false);
    assert.equal(h.state.runningDocuments.size, 0);
    assert.equal(clock.pending(), 0);
  }
  const unsaved = harness(batchSql, batchOptions);
  unsaved.editor.document.uri.scheme = 'untitled';
  await unsaved.runBatch();
  assert.equal(unsaved.calls.scripts.length, 0);
});

test('batch lock spans parameter generation and cancellation prevents any SQL submission', async () => {
  const started = deferred();
  const h = harness(batchSql, { ...batchOptions, batchScript: async (_path, _cwd, signal) => {
    started.resolve();
    await new Promise((resolve) => signal.onRequest(resolve));
    throw new (require('../out/querySession').QueryCancelledError)();
  } });
  const running = h.runBatch();
  await started.promise;
  await h.run(true);
  await h.runBatch();
  assert.equal(h.calls.scripts.length, 1);
  h.state.cancellationSources.get('file:///queries.sql').cancel();
  await running;
  assert.equal(h.calls.executed.length, 0);
  assert.equal(h.calls.feedback.value.status, 'cancelled');
  assert.equal(h.state.runningDocuments.size, 0);
});

test('batch connection loss after DELETE stops INSERT, never reconnects and reports indeterminate writes', async () => {
  const h = harness(batchSql, batchOptions);
  const mysql = h.profileSessions.get('mysql');
  mysql.execute = async (statement, _signal, _sink, submitted) => {
    submitted();
    h.calls.executed.push(statement);
    mysql.broken = true;
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  };
  await h.runBatch();
  assert.equal(h.calls.executed.length, 3);
  assert.deepEqual(h.calls.opened, ['spark', 'mysql']);
  assert.deepEqual(h.calls.closed, ['mysql']);
  assert.equal(h.calls.feedback.value.batch.completedBatches, 0);
  assert.deepEqual(h.calls.feedback.value.batch.records.map((record) => record.status), ['success', 'success', 'failed', 'not-run', 'not-run']);
  assert.equal(h.calls.feedback.value.batch.records[2].needsReview, true);
  assert.ok(h.calls.notices.some((text) => text.includes('第 1 批「回填」') && text.includes('需核对')));
});

test('a failed preflight on a clean session stops the batch before any SQL or reconnection', async () => {
  const h = harness(batchSql, batchOptions);
  await h.seed();
  failBeforeSend(h.session);
  await h.runBatch();
  assert.deepEqual(h.calls.opened, []);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.deepEqual(h.calls.executed, []);
  assert.equal(h.calls.feedback.value.status, 'failed');
  assert.equal(h.calls.feedback.value.submitted, false);
  assert.ok(h.calls.feedback.value.batch.records.every((record) => !record.submitted && !record.needsReview));
});

test('closing a batch file cancels, awaits current cleanup and does not execute later steps', async () => {
  const h = harness(batchSql, batchOptions);
  const started = deferred();
  let cleaned = false;
  h.session.execute = async (statement, signal, _sink, submitted) => {
    submitted();
    h.calls.executed.push(statement);
    started.resolve();
    await new Promise((resolve) => signal.onRequest(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    cleaned = true;
    throw new (require('../out/querySession').QueryCancelledError)();
  };
  const running = h.runBatch();
  await started.promise;
  const closing = h.state.sessions.closeDocument('file:///queries.sql');
  await running;
  await closing;
  assert.equal(cleaned, true);
  assert.equal(h.calls.executed.length, 1);
  assert.deepEqual(h.calls.closed, ['spark']);
  assert.equal(h.calls.feedback.value.batch.records[0].status, 'cancelled');
  assert.ok(h.calls.feedback.value.batch.records.slice(1).every((record) => !record.submitted));
});

test('batch session loss during acknowledged completion stops before switching to another connection', async () => {
  const h = harness(batchSql, batchOptions);
  h.session.execute = async (statement, _signal, _sink, submitted) => {
    submitted();
    h.calls.executed.push(statement);
    h.session.broken = true;
    return { hasResultSet: false, rowsRead: 0, affectedRows: 0 };
  };
  await h.runBatch();
  assert.equal(h.calls.executed.length, 1);
  assert.deepEqual(h.calls.opened, ['spark']);
  assert.equal(h.calls.feedback.value.batch.records[0].status, 'success');
  assert.equal(h.calls.feedback.value.status, 'failed');
  assert.ok(h.calls.feedback.value.batch.records.slice(1).every((record) => record.status === 'not-run'));
});

test('editing the source after launch leaves captured batch SQL and parameters intact', async () => {
  const h = harness(batchSql, { ...batchOptions, confirmBatch: () => {
    h.editor.document.getText = () => batchSql.replaceAll('target', 'wrong_table');
    h.editor.document.version++;
    return '开始执行';
  } });
  await h.runBatch();
  assert.equal(h.calls.executed.length, 5);
  assert.ok(h.calls.executed.every((statement) => !statement.includes('wrong_table')));
  assert.equal(h.calls.feedback.currentSource().changedSinceExecution, true);
});

function batchProgressClock() {
  let now = 0;
  const timers = new Set();
  const callbacks = [];
  return {
    options: {
      now: () => now,
      schedule: (callback) => {
        timers.add(callback);
        callbacks.push(callback);
        return { dispose: () => timers.delete(callback) };
      },
    },
    advance: (ms) => { now += ms; for (const callback of timers) callback(); },
    pending: () => timers.size,
    callbacks,
  };
}

test('a silent long batch step refreshes actual parameters and elapsed time and disposes after completion', async () => {
  const clock = batchProgressClock();
  const h = harness(batchSql, { ...batchOptions, progressOptions: clock.options });
  const started = deferred();
  const gate = deferred();
  const original = h.session.execute;
  h.session.execute = async (...args) => {
    if (args[0].startsWith('DELETE')) { started.resolve(); await gate.promise; }
    return original(...args);
  };
  const running = h.runBatch();
  await started.promise;
  clock.advance(130000);
  assert.match(h.calls.progress.at(-1), /执行 SQL.*已完成 0\/2 批.*第 1 批.*清理.*day=2024-02-29.*任务 2分10秒.*本步 2分10秒/);
  assert.equal(clock.pending(), 1);
  gate.resolve();
  await running;
  assert.equal(clock.pending(), 0);
  const reports = h.calls.progress.length;
  for (const callback of clock.callbacks) callback();
  assert.equal(h.calls.progress.length, reports);
});

test('batch cancellation keeps reporting cleanup until the driver finishes and then clears its timer', async () => {
  const clock = batchProgressClock();
  const h = harness(batchSql, { ...batchOptions, progressOptions: clock.options });
  const started = deferred();
  const cancellation = deferred();
  const cleanup = deferred();
  h.session.execute = async (_sql, signal, _sink, submitted) => {
    submitted();
    started.resolve();
    await new Promise((resolve) => signal.onRequest(resolve));
    cancellation.resolve();
    await cleanup.promise;
    throw new (require('../out/querySession').QueryCancelledError)();
  };
  const running = h.runBatch();
  await started.promise;
  h.state.cancellationSources.get('file:///queries.sql').cancel();
  await cancellation.promise;
  clock.advance(2000);
  assert.match(h.calls.progress.at(-1), /^取消收尾.*本步 2秒$/);
  assert.equal(clock.pending(), 1);
  cleanup.resolve();
  await running;
  assert.equal(clock.pending(), 0);
  assert.equal(h.calls.executed.length, 0);
  assert.equal(h.calls.feedback.value.status, 'cancelled');
});

test('a preview ending exactly at its injected LIMIT remains incomplete and full export reruns the original query', async () => {
  const h = harness('-- @connection: Spark数仓\nSELECT 1;', { rowCount: 2, target: memoryTarget });
  await h.run();
  assert.equal(h.calls.feedback.value.totalRows, null);
  assert.equal(h.calls.results[0].result.truncated, true);
  h.options.rowCount = 7;
  await h.panelFor().export('tsv');
  assert.equal(h.calls.executed.length, 2);
  assert.equal(h.calls.executed[1], 'SELECT 1;');
  assert.equal(h.calls.feedback.value.totalRows, 7);
  assert.equal(h.calls.writes[0].text.split('\r\n').length, 9);
});

async function encryptionKeys() {
  const { DataKeys } = require('../out/dataKeys'); const storage = new Map();
  const keys = new DataKeys({ get: async (id) => storage.get(id), store: async (id, value) => { storage.set(id, value); } });
  await keys.active(); return keys;
}

function protectedRows(h, rows, columns = ['id']) {
  h.session.execute = async (sql, _signal, sink, submitted) => {
    submitted();
    h.calls.executed.push(sql); sink.onColumns(columns);
    for (const row of rows) await sink.onRow(row);
    return { hasResultSet: true, rowsRead: rows.length, affectedRows: null };
  };
}

test('protected parameters reach each driver as plaintext while preview copies and rerun exports use one fixed encryption snapshot', async () => {
  const { encryptValue } = require('../out/fieldEncryption'); const { setDataMode } = require('../out/dataProtection');
  for (const type of ['MySQL', 'Doris', 'Spark']) {
    setDataMode('encrypted'); const keys = await encryptionKeys(); const key = await keys.active();
    const token = encryptValue('private-id-001', 'user', key);
    const h = harness(`-- @connection: Spark数仓\n-- @encrypt: {"id":"user"}\n-- @param: id = ${token}\nSELECT * FROM t WHERE id='${'${id}'}';`, { keys, target: memoryTarget });
    h.editor.document.uri.scheme = 'untitled';
    h.profiles[0].type = type;
    const rows = [{ id: 'private-id-001' }, { id: 'private-id-002' }, { id: 'private-id-003' }];
    protectedRows(h, rows); await h.run();
    assert.ok(h.calls.executed[0].includes("id='private-id-001'")); assert.ok(!h.calls.executed[0].includes('enc:'));
    const panel = h.panelFor(); await panel.copyResult();
    assert.ok(h.calls.clipboard.includes(token)); assert.ok(!h.calls.clipboard.includes('private-id-'));
    assert.match(h.calls.clipboard, /未保存 SQL/);
    assert.doesNotMatch(h.calls.clipboard, /SELECT \* FROM t/);
    h.editor.document.getText = () => '-- @encrypt: {"id":"later-rule"}\nSELECT 1;';
    // Changing mode while an export is awaiting its location cannot change its content.
    h.options.saveDialog = () => { setDataMode('plain'); return memoryTarget; };
    await panel.export('tsv');
    const encrypted = h.calls.writes.at(-1).text;
    assert.ok(encrypted.includes(token)); assert.ok(!encrypted.includes('private-id-'));
    assert.equal(h.calls.executed.length, 2);
    panel.render();
    await panel.copyResult(); assert.ok(h.calls.clipboard.includes('private-id-001'));
    setDataMode('encrypted');
  }
});

test('protected error reference keeps parameter ciphertext and the unsaved SQL template', async () => {
  const { encryptValue } = require('../out/fieldEncryption');
  const { setDataMode } = require('../out/dataProtection');
  setDataMode('encrypted');
  const keys = await encryptionKeys();
  const key = await keys.active();
  const token = encryptValue('private-id-001', 'user', key);
  const h = harness(`-- @connection: Spark数仓\n-- @encrypt: {"id":"user"}\n-- @param: id = ${token}\nSELECT * FROM t WHERE id='${'${id}'}';`, { keys });
  h.editor.document.uri.scheme = 'untitled';
  h.session.execute = async (_sql, _signal, _sink, submitted) => {
    submitted();
    throw new Error('query failed for private-id-001');
  };
  await h.run();
  await new Promise(setImmediate);
  assert.equal(h.calls.errors.length, 1);
  const panel = h.errorPanelFor();
  await panel.copyError();
  assert.ok(h.calls.clipboard.includes(token));
  assert.ok(!h.calls.clipboard.includes('private-id-001'));
  assert.match(h.calls.clipboard, /```sql\nSELECT \* FROM t WHERE id='\$\{id\}';/);
});

test('direct encrypted exports project each streamed row even when global mode changes midway', async (t) => {
  const { encryptValue } = require('../out/fieldEncryption'); const { setDataMode } = require('../out/dataProtection');
  const directory = exportDirectory(t); const keys = await encryptionKeys(); const key = await keys.active();
  setDataMode('encrypted'); t.after(() => setDataMode('encrypted'));
  const h = harness('-- @connection: Spark数仓\n-- @encrypt: {"id":"user"}\n-- @output: protected.tsv\nSELECT id FROM t;',
    { keys, sourceFile: path.join(directory, 'source.sql') });
  h.session.execute = async (sql, _signal, sink, submitted) => {
    submitted();
    h.calls.executed.push(sql); sink.onColumns(['id']);
    await sink.onRow({ id: 'private-a' }); setDataMode('plain'); await sink.onRow({ id: 'private-b' });
    return { hasResultSet: true, rowsRead: 2, affectedRows: null };
  };
  await h.run(); const text = fs.readFileSync(path.join(directory, 'protected.tsv'), 'utf8');
  assert.ok(text.includes(encryptValue('private-a', 'user', key))); assert.ok(text.includes(encryptValue('private-b', 'user', key)));
  assert.ok(!text.includes('private-')); assert.equal(h.calls.executed.length, 1);
});

test('bad encrypted parameters stop before connection or SQL, and explicit field mismatch is deferred safely for empty results', async () => {
  const { setDataMode } = require('../out/dataProtection'); setDataMode('encrypted');
  const keys = await encryptionKeys();
  const bad = harness('-- @connection: Spark数仓\n-- @encrypt: {"id":"user"}\n-- @param: id = enc:v1:bad\nSELECT ${id};', { keys });
  await assert.rejects(bad.run(), (error) => !error.message.includes('enc:v1:bad'));
  assert.equal(bad.calls.opened.length, 0); assert.equal(bad.calls.executed.length, 0);
  const malformed = harness('-- @encrypt secret-value-in-invalid-comment\nSELECT 1;', { keys });
  await assert.rejects(malformed.run(), (error) => !error.message.includes('secret-value-in-invalid-comment'));
  const empty = harness('-- @connection: Spark数仓\n-- @encrypt: {"missing":"user"}\nSELECT count(*) AS n FROM t;', { keys });
  protectedRows(empty, [], ['n']); await empty.run();
  assert.equal(empty.calls.feedback.value.status, 'failed'); assert.equal(empty.calls.results.length, 0);
  const write = harness('-- @connection: Spark数仓\n-- @encrypt: {"id":"user"}\nDELETE FROM t;', { keys, batchMode: true });
  await write.run(); assert.equal(write.calls.feedback.value.status, 'success'); assert.equal(write.calls.results.length, 0);
});

test('batch confirmation and live progress show only protected actual parameters, and late invalid ciphertext prevents all writes', async () => {
  const { encryptValue } = require('../out/fieldEncryption'); const { setDataMode } = require('../out/dataProtection');
  setDataMode('encrypted'); const keys = await encryptionKeys(); const key = await keys.active();
  const source = '-- @connection: Spark数仓\n-- @encrypt: {"id":"user"}\n-- @batch-script: params.ps1\n-- @batch-steps: ["write"]\n-- @name: write\nDELETE FROM t WHERE id=\'${id}\';';
  const h = harness(source, { keys, batchMode: true, startBatch: true,
    batchOutput: JSON.stringify([{ id: encryptValue('private-001', 'user', key), unused: 'private-unused' }]) });
  await h.runBatch();
  assert.ok(h.calls.executed[0].includes('private-001'));
  assert.ok(!h.calls.confirmations.join('').includes('private-'));
  assert.ok(!h.calls.progress.join('').includes('private-'));
  assert.match(h.calls.progress.join(''), /enc:v1:/);
  const bad = harness(source, { keys, batchMode: true, startBatch: true,
    batchOutput: JSON.stringify([{ id: 'good' }, { id: 'enc:bad-last' }]) });
  await bad.runBatch(); assert.equal(bad.calls.executed.length, 0); assert.equal(bad.calls.opened.length, 0);
  assert.ok(!bad.calls.notices.join('').includes('enc:bad-last'));
});
