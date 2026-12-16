import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * In-memory Cloudflare D1 test adapter backed by Node's built-in node:sqlite.
 */
export function createTestD1(schemaPath?: string): {
  readonly db: D1Database;
  readonly close: () => void;
} {
  const sqlite = new DatabaseSync(':memory:');
  const resolvedSchema = schemaPath ?? path.resolve(process.cwd(), 'schema.sql');
  const schemaSql = fs.readFileSync(resolvedSchema, 'utf8');
  sqlite.exec(schemaSql);

  const makeStatement = (sql: string, boundParams: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]): D1PreparedStatement {
      return makeStatement(sql, values);
    },
    async first<T = unknown>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(sql);
      const row =
        (stmt.get(...(boundParams as never[])) as Record<string, unknown> | undefined) ?? null;
      if (!row) {
        return null;
      }
      if (colName !== undefined) {
        return (row[colName] as T | undefined) ?? null;
      }
      return row as T;
    },
    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = sqlite.prepare(sql);
      const info = stmt.run(...(boundParams as never[]));
      const changes = Number(info.changes ?? 0);
      return {
        success: true,
        results: [] as T[],
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: 0,
          rows_written: changes,
          last_row_id: Number(info.lastInsertRowid ?? 0),
          changed_db: changes > 0,
          changes,
        },
      } as unknown as D1Result<T>;
    },
    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...(boundParams as never[])) as T[];
      return {
        success: true,
        results: rows,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: rows.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0,
        },
      } as unknown as D1Result<T>;
    },
    raw: (async (options?: { columnNames?: boolean }) => {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...(boundParams as never[])) as Record<string, unknown>[];
      if (options?.columnNames) {
        const cols = rows[0] ? Object.keys(rows[0]) : [];
        return [cols, ...rows.map((row) => Object.values(row))];
      }
      return rows.map((row) => Object.values(row));
    }) as D1PreparedStatement['raw'],
  });

  const db = {
    prepare(query: string): D1PreparedStatement {
      return makeStatement(query);
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        results.push(await stmt.all<T>());
      }
      return results;
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    withSession(): D1DatabaseSession {
      throw new Error('withSession is not implemented in test D1');
    },
  } as unknown as D1Database;

  return {
    db,
    close: () => sqlite.close(),
  };
}
