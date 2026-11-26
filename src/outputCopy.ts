import type { DatabaseType } from './connectionSecurity';
import type { CopyMode } from './copyMode';
import { toTsv } from './exports';
import type { Row } from './queryResults';

export interface OutputSource {
  path: string;
  startLine: number;
  endLine: number;
  saved: boolean;
}

export type ReferenceFormat = 't3code' | 'codex' | 'markdown';

export const DEFAULT_REFERENCE_FORMAT: ReferenceFormat = 't3code';

export function normalizeReferenceFormat(value: unknown): ReferenceFormat {
  return value === 't3code' || value === 'codex' || value === 'markdown'
    ? value
    : DEFAULT_REFERENCE_FORMAT;
}

export interface OutputCopyContext {
  name: string;
  connectionName?: string;
  databaseType?: DatabaseType | null;
  database?: string;
  parameters?: Readonly<Record<string, string>>;
  durationMs?: number;
  generatedAt?: string;
  protectionFields?: Readonly<Record<string, string>>;
  source?: OutputSource;
  sql?: string;
}

export interface ResultCopyInput {
  mode: CopyMode;
  rows: readonly Row[];
  columns: readonly string[];
  escapeFormulas?: boolean;
  referenceFormat?: ReferenceFormat;
  context: OutputCopyContext;
  totalRows: number;
  readComplete: boolean;
  truncated: boolean;
}

export interface PlanCopyInput {
  mode: CopyMode;
  plan: string;
  referenceFormat?: ReferenceFormat;
  context: OutputCopyContext;
}

export interface ErrorCopyInput {
  mode: CopyMode;
  referenceFormat?: ReferenceFormat;
  context: OutputCopyContext;
  error: string;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.max(0, durationMs)} ms`;
  return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 2 : 1)} s`;
}

function inlineCode(text: string): string {
  const longestRun = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = '`'.repeat(longestRun + 1);
  return `${fence}${text}${fence}`;
}

function encodeUriPath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment)
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29'))
    .join('/');
}

function toFileUri(target: string): string {
  if (target.startsWith('//')) {
    const withoutPrefix = target.slice(2);
    const separator = withoutPrefix.indexOf('/');
    const host = separator === -1 ? withoutPrefix : withoutPrefix.slice(0, separator);
    const path = separator === -1 ? '' : withoutPrefix.slice(separator + 1);
    return `file://${encodeURIComponent(host)}${path ? `/${encodeUriPath(path)}` : ''}`;
  }
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(target);
  if (drive) {
    return `file:///${drive[1]}:${encodeUriPath(drive[2] ?? '/')}`;
  }
  return `file://${encodeUriPath(target.startsWith('/') ? target : `/${target}`)}`;
}

function markdownFileName(target: string): string {
  const name = target.slice(target.lastIndexOf('/') + 1) || target;
  return name.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

export function formatSourceReference(
  source: OutputSource,
  format: ReferenceFormat = DEFAULT_REFERENCE_FORMAT,
): string {
  const range = source.startLine === source.endLine
    ? `${source.startLine}` : `${source.startLine}-${source.endLine}`;
  if (!source.saved || !source.path) return `未保存 SQL · L${range}`;
  const target = source.path.replace(/\\/g, '/');
  const citationRange = source.startLine === source.endLine
    ? `L${source.startLine}` : `L${source.startLine}-L${source.endLine}`;
  if (format === 'codex') return `【${target}†${citationRange}】`;
  if (format === 'markdown') {
    return `[${markdownFileName(target)}:${range}](${toFileUri(target)}#${citationRange})`;
  }
  return inlineCode(`${target}:${range}`);
}

function contextLines(
  context: OutputCopyContext,
  referenceFormat: ReferenceFormat = DEFAULT_REFERENCE_FORMAT,
): string[] {
  const title = [context.name, context.databaseType, context.connectionName]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(' · ');
  const lines = [title];
  if (context.source) lines.push(formatSourceReference(context.source, referenceFormat));
  if (context.database) lines.push(`数据库: ${context.database}`);
  const parameters = Object.entries(context.parameters ?? {});
  if (parameters.length > 0) {
    lines.push(`参数: ${parameters.map(([name, value]) => `${name}=${value}`).join(' · ')}`);
  }
  if (context.durationMs !== undefined) lines.push(`耗时: ${formatDuration(context.durationMs)}`);
  const protectedFields = Object.entries(context.protectionFields ?? {});
  if (protectedFields.length > 0) {
    lines.push(`保护字段: ${protectedFields.map(([name, domain]) => `${name}(${domain})`).join(' · ')}`);
  }
  if (context.generatedAt) lines.push(`生成: ${context.generatedAt}`);
  return lines;
}

function unsavedSqlLines(context: OutputCopyContext): string[] {
  if (context.source?.saved === true || !context.sql) return [];
  return ['', '```sql', context.sql, '```'];
}

export function buildSqlReference(
  context: OutputCopyContext,
  referenceFormat: ReferenceFormat = DEFAULT_REFERENCE_FORMAT,
): string {
  const title = [context.name, context.databaseType]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(' · ');
  return [title, context.source ? formatSourceReference(context.source, referenceFormat) : '未保存 SQL', ...unsavedSqlLines(context)]
    .join('\n');
}

export function buildResultCopy(input: ResultCopyInput): string {
  const text = toTsv([...input.rows], [...input.columns], { escapeFormulas: input.escapeFormulas });
  if (input.mode === 'origin') return text;

  const resultLine = input.truncated
    ? input.readComplete
      ? `结果: 已加载 ${input.rows.length} 行，查询共 ${input.totalRows} 行（面板截断）`
      : `结果: 已加载 ${input.rows.length} 行，结果未读完`
    : `结果: ${input.rows.length} 行 × ${input.columns.length} 列（完整）`;
  const lines = [...contextLines(input.context, input.referenceFormat), resultLine];
  lines.push('', text);
  return lines.join('\n');
}

export function buildPlanCopy(input: PlanCopyInput): string {
  if (input.mode === 'origin') return input.plan;
  return [...contextLines(input.context, input.referenceFormat), '', '计划:', input.plan].join('\n');
}

export function buildErrorCopy(input: ErrorCopyInput): string {
  if (input.mode === 'origin') return input.error;
  const lines = [...contextLines(input.context, input.referenceFormat), `错误: ${input.error}`];
  lines.push(...unsavedSqlLines(input.context));
  return lines.join('\n');
}
