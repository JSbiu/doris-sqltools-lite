import type { Row } from './queryResults';
import { createIdleGuard } from './idleGuard';

// Driver-agnostic surface the extension talks to. Both the MySQL/Doris driver
// (mysql2) and the Spark Thrift driver (hive-driver) implement this, so
// extension.ts never has to know which wire protocol is underneath.

export type { Row };

// Where a driver hands each row as it arrives. The sink decides how much to
// keep; a driver must never accumulate the whole result set on its own, which
// is what used to make a wide answer cost hundreds of megabytes.
export interface RowSink {
  // Called once for each result set, even when it has no rows or column names.
  onColumns(columns: string[]): void;
  // Returning a promise makes the driver wait for it, which is what keeps a
  // fetch loop from outrunning a sink that writes to disk. A synchronous sink
  // just returns nothing.
  onRow(row: Row): void | Promise<void>;
  // A statement that returns no result set (INSERT/UPDATE/DDL). Never combined
  // with onColumns/onRow for the same statement.
  // null means the driver did not provide a known affected-row count.
  onAffectedRows(count: number | null): void;
}

export interface QuerySummary {
  // Based on driver metadata, independent of SQL text and returned row count.
  hasResultSet: boolean;
  // Every row the server sent, including the ones the sink discarded. This is
  // what the "共 N 行" line reports.
  rowsRead: number;
  // null for result sets and for statements whose affected-row count is unknown.
  affectedRows: number | null;
}

// The extension owns a vscode.CancellationToken. Adapters only need to know
// whether cancellation was requested and to be told once when it happens --
// how a driver actually interrupts a statement differs per protocol (MySQL
// needs a second connection and KILL QUERY, HiveServer2 has CancelOperation).
//
// Why a statement stopped is carried alongside *that* it stopped, because the
// two reasons lead to opposite outcomes: a user cancel throws the rows away,
// while a row limit means the caller already has everything it wanted and must
// get them back.
export type StopReason = 'user' | 'limit';

export interface CancelSignal {
  readonly requested: boolean;
  readonly reason: StopReason | undefined;
  onRequest(listener: () => void): { dispose(): void };
}

export interface QuerySession {
  execute(sql: string, signal: CancelSignal, sink: RowSink, onSubmitted?: () => void): Promise<QuerySummary>;
  // Set once the underlying connection had to be torn down -- a cancel the
  // server would not honour, or a socket-level failure. The caller must drop
  // the session instead of reusing it.
  readonly broken: boolean;
  close(): Promise<void>;
}

export class SessionUnavailableError extends Error {
  public constructor(cause?: unknown) {
    const detail = cause instanceof Error ? ` ${cause.message}` : '';
    super(`会话已失效，本次 SQL 尚未发送。${detail}`, { cause });
    this.name = 'SessionUnavailableError';
  }
}

export const SESSION_PROBE_IDLE_MS = 60_000;
export const TCP_KEEPALIVE_DELAY_MS = 30_000;

export async function probeSession(
  signal: CancelSignal, probe: () => Promise<unknown>, retire: () => void,
): Promise<void> {
  if (signal.requested) throw new QueryCancelledError();
  const guard = createIdleGuard(4_000, retire);
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
  const subscription = signal.onRequest(cancel);
  if (signal.requested) {
    subscription.dispose();
    throw new QueryCancelledError();
  }
  try {
    guard.noteActivity();
    await Promise.race([
      probe(),
      guard.whenExpired.then(() => { throw new Error('会话探活在 4 秒内未收到响应。'); }),
      cancelled.then(() => { throw new QueryCancelledError(); }),
    ]);
  } catch (error) {
    if (error instanceof QueryCancelledError && !guard.expired && signal.requested) {
      retire();
      throw error;
    }
    retire();
    throw new SessionUnavailableError(error);
  } finally {
    guard.dispose();
    subscription.dispose();
  }
}

// Raised when a statement was interrupted, so callers can report "已取消"
// instead of surfacing a driver error the user did not cause.
export class QueryCancelledError extends Error {
  public constructor(message = '查询已取消。') {
    super(message);
    this.name = 'QueryCancelledError';
  }
}

export function isQueryCancelled(error: unknown): boolean {
  return error instanceof QueryCancelledError;
}

// For statements that must run to completion no matter what (opening a session,
// the form's "测试连接"), where no token exists to listen to.
export const neverCancelled: CancelSignal = {
  requested: false,
  reason: undefined,
  onRequest: () => ({ dispose: () => undefined }),
};
