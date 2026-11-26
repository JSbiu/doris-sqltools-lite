const assert = require('node:assert/strict');
const test = require('node:test');
const {
  DEFAULT_REFERENCE_FORMAT,
  buildErrorCopy,
  buildPlanCopy,
  buildResultCopy,
  buildSqlReference,
  formatSourceReference,
  normalizeReferenceFormat,
} = require('../out/outputCopy');

const source = { path: 'D:\\queries\\orders.sql', startLine: 12, endLine: 24, saved: true };
const context = {
  name: '订单汇总',
  connectionName: '分析 Doris',
  databaseType: 'Doris',
  database: 'analytics',
  parameters: { biz_date: '2026-10-30' },
  durationMs: 842,
  source,
  sql: 'SELECT * FROM orders',
};

test('saved SQL defaults to a T3 Code inline path reference and no SQL body', () => {
  const reference = buildSqlReference(context);
  assert.equal(DEFAULT_REFERENCE_FORMAT, 't3code');
  assert.equal(reference, '订单汇总 · Doris\n`D:/queries/orders.sql:12-24`');
  assert.doesNotMatch(reference, /SELECT/);
});

test('formats single-line and multi-line references for t3code, codex and markdown', () => {
  const single = { path: 'D:\\queries\\orders.sql', startLine: 12, endLine: 12, saved: true };
  assert.equal(formatSourceReference(source), '`D:/queries/orders.sql:12-24`');
  assert.equal(formatSourceReference(source, 't3code'), '`D:/queries/orders.sql:12-24`');
  assert.equal(formatSourceReference(source, 'codex'), '【D:/queries/orders.sql†L12-L24】');
  assert.equal(
    formatSourceReference(source, 'markdown'),
    '[orders.sql:12-24](file:///D:/queries/orders.sql#L12-L24)',
  );
  assert.equal(formatSourceReference(single), '`D:/queries/orders.sql:12`');
  assert.equal(formatSourceReference(single, 'codex'), '【D:/queries/orders.sql†L12】');
  assert.equal(
    formatSourceReference(single, 'markdown'),
    '[orders.sql:12](file:///D:/queries/orders.sql#L12)',
  );
});

test('unsaved SQL keeps the marked line range and SQL block in every reference format', () => {
  const unsaved = { path: '', startLine: 3, endLine: 3, saved: false };
  const unsavedRange = { path: 'D:\\ignored.sql', startLine: 3, endLine: 5, saved: false };
  for (const format of ['t3code', 'codex', 'markdown']) {
    assert.equal(formatSourceReference(unsaved, format), '未保存 SQL · L3');
    assert.equal(formatSourceReference(unsavedRange, format), '未保存 SQL · L3-5');
  }
  const reference = buildSqlReference({
    ...context,
    source: { path: '', startLine: 3, endLine: 3, saved: false },
  });
  assert.match(reference, /未保存 SQL/);
  assert.match(reference, /```sql\nSELECT \* FROM orders\n```/);
});

test('normalizes unknown reference formats back to t3code', () => {
  for (const value of ['t3code', 'codex', 'markdown']) {
    assert.equal(normalizeReferenceFormat(value), value);
  }
  for (const value of [undefined, null, '', 'T3CODE', 'markdown ', 'html', 42]) {
    assert.equal(normalizeReferenceFormat(value), 't3code');
  }
});

test('markdown references encode Windows, Unix, UNC and special path segments', () => {
  const windows = { path: 'C:\\Program Files\\订单\\a(b).sql', startLine: 12, endLine: 24, saved: true };
  assert.equal(
    formatSourceReference(windows, 'markdown'),
    '[a(b).sql:12-24](file:///C:/Program%20Files/%E8%AE%A2%E5%8D%95/a%28b%29.sql#L12-L24)',
  );

  const unix = { path: '/var/queries/a b (1).sql', startLine: 12, endLine: 12, saved: true };
  assert.equal(
    formatSourceReference(unix, 'markdown'),
    '[a b (1).sql:12](file:///var/queries/a%20b%20%281%29.sql#L12)',
  );

  const unc = { path: '//server/share dir/订单 (final).sql', startLine: 12, endLine: 24, saved: true };
  assert.equal(
    formatSourceReference(unc, 'markdown'),
    '[订单 (final).sql:12-24](file://server/share%20dir/%E8%AE%A2%E5%8D%95%20%28final%29.sql#L12-L24)',
  );
  assert.equal(formatSourceReference(windows, 't3code'), '`C:/Program Files/订单/a(b).sql:12-24`');
  assert.equal(formatSourceReference(unc, 'codex'), '【//server/share dir/订单 (final).sql†L12-L24】');
});

test('markdown file names escape brackets and t3code expands inline-code fences for backticks', () => {
  const bracketed = { path: 'D:/queries/a[b].sql', startLine: 7, endLine: 7, saved: true };
  assert.equal(
    formatSourceReference(bracketed, 'markdown'),
    '[a\\[b\\].sql:7](file:///D:/queries/a%5Bb%5D.sql#L7)',
  );

  const backtick = { path: 'D:/queries/a`b.sql', startLine: 7, endLine: 14, saved: true };
  assert.equal(formatSourceReference(backtick, 't3code'), '``D:/queries/a`b.sql:7-14``');
  const twoBackticks = { path: 'D:/queries/a``b.sql', startLine: 7, endLine: 14, saved: true };
  assert.equal(formatSourceReference(twoBackticks, 't3code'), '```D:/queries/a``b.sql:7-14```');
});

test('SQL reference, result, plan and error copy paths all pass through the selected format', () => {
  const rows = [{ id: 1, name: 'A' }];
  const columns = ['id', 'name'];
  const expected = {
    t3code: '`D:/queries/orders.sql:12-24`',
    codex: '【D:/queries/orders.sql†L12-L24】',
    markdown: '[orders.sql:12-24](file:///D:/queries/orders.sql#L12-L24)',
  };
  for (const [format, reference] of Object.entries(expected)) {
    const outputs = {
      sql: buildSqlReference(context, format),
      result: buildResultCopy({
        mode: 'extra', rows, columns, context, totalRows: 1, readComplete: true, truncated: false,
        referenceFormat: format,
      }),
      plan: buildPlanCopy({
        mode: 'extra', plan: 'PLAN FRAGMENT 0', context, referenceFormat: format,
      }),
      error: buildErrorCopy({
        mode: 'extra', context, error: 'Unknown column x', referenceFormat: format,
      }),
    };
    for (const [name, text] of Object.entries(outputs)) {
      assert.ok(text.includes(reference), `${name} uses ${format}`);
    }
  }
});

test('origin result is pure TSV and extra result adds facts without SQL body', () => {
  const rows = [{ id: 1, name: 'A' }, { id: 2, name: 'B' }];
  const columns = ['id', 'name'];
  assert.equal(buildResultCopy({
    mode: 'origin', rows, columns, context, totalRows: 2, readComplete: true, truncated: false,
  }), 'id\tname\r\n1\tA\r\n2\tB');

  const extra = buildResultCopy({
    mode: 'extra', rows, columns, context, totalRows: 2, readComplete: true, truncated: false,
  });
  assert.match(extra, /订单汇总 · Doris · 分析 Doris/);
  assert.match(extra, /`D:\/queries\/orders\.sql:12-24`/);
  assert.match(extra, /参数: biz_date=2026-10-30/);
  assert.match(extra, /耗时: 842 ms/);
  assert.match(extra, /结果: 2 行 × 2 列（完整）/);
  assert.doesNotMatch(extra, /^列:/m);
  assert.equal((extra.match(/id\tname/g) ?? []).length, 1, 'TSV header is the only column definition');
  assert.match(extra, /id\tname\r\n1\tA\r\n2\tB/);
  assert.doesNotMatch(extra, /SELECT \* FROM orders/);
});

test('the formula option applies to the TSV in both copy modes', () => {
  const input = {
    rows: [{ '@title': '=1+1' }], columns: ['@title'],
    context, totalRows: 1, readComplete: true, truncated: false,
  };
  assert.equal(buildResultCopy({ ...input, mode: 'origin' }), '@title\r\n=1+1');
  assert.equal(buildResultCopy({ ...input, mode: 'origin', escapeFormulas: true }), "'@title\r\n'=1+1");
  assert.ok(buildResultCopy({ ...input, mode: 'extra', escapeFormulas: false }).endsWith('\n\n@title\r\n=1+1'));
  assert.ok(buildResultCopy({ ...input, mode: 'extra', escapeFormulas: true }).endsWith("\n\n'@title\r\n'=1+1"));
});

test('plan origin is pure plan text and extra carries facts, not the explain request or checklist', () => {
  const plan = 'PLAN FRAGMENT 0\n  TABLE: orders';
  assert.equal(buildPlanCopy({ mode: 'origin', plan, context }), plan);
  const extra = buildPlanCopy({ mode: 'extra', plan, context });
  assert.match(extra, /`D:\/queries\/orders\.sql:12-24`/);
  assert.match(extra, /计划:\nPLAN FRAGMENT 0/);
  assert.doesNotMatch(extra, /EXPLAIN VERBOSE/);
  assert.doesNotMatch(extra, /审核要求/);
  assert.doesNotMatch(extra, /分区裁剪/);
});

test('error origin is pure error text and extra contains the reference without SQL body', () => {
  const error = 'Unknown column x';
  assert.equal(buildErrorCopy({ mode: 'origin', context, error }), error);
  const text = buildErrorCopy({ mode: 'extra', context, error });
  assert.match(text, /`D:\/queries\/orders\.sql:12-24`/);
  assert.match(text, /错误: Unknown column x/);
  assert.doesNotMatch(text, /SELECT \* FROM orders/);
});
