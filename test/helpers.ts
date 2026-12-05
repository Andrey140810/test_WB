import type { LogData, Logger, LogLevel } from '../src/logger.ts';
import { createHttpClient, type HttpClient } from '../src/wb/http.ts';

export interface LogEntry {
  level: LogLevel;
  event: string;
  data: LogData;
}

export const createMemoryLogger = (): Logger & { entries: LogEntry[] } => {
  const entries: LogEntry[] = [];
  const log = (level: LogLevel) => (event: string, data: LogData = {}): void => {
    entries.push({ level, event, data });
  };
  return { entries, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
};

export type FakeReply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** fetch replacement that answers from a queue and records every request. */
export const createFakeFetch = (replies: FakeReply[]): typeof fetch & { requests: RecordedRequest[] } => {
  const requests: RecordedRequest[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected request ${init?.method} ${String(input)}`);
    if (reply instanceof Error) throw reply;
    const text = reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status, headers: reply.headers });
  };
  return Object.assign(fake, { requests }) as typeof fetch & { requests: RecordedRequest[] };
};

/** Virtual clock: sleep advances time instantly and records waits. */
export const createFakeClock = (): { now: () => number; sleep: (ms: number) => Promise<void>; advance: (ms: number) => void; sleeps: number[] } => {
  let time = 0;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    advance: (ms) => {
      time += ms;
    },
    sleeps,
  };
};

export const TEST_TOKEN = 'eyJhbGciOiJFUzI1NiJ9.secret-payload.signature';

export const createTestHttp = (
  replies: FakeReply[],
  overrides: { maxRetries?: number; requestIntervalMs?: number; logFullRequestBody?: boolean; latencyMs?: number } = {},
): { http: HttpClient; fetch: ReturnType<typeof createFakeFetch>; clock: ReturnType<typeof createFakeClock>; logger: ReturnType<typeof createMemoryLogger> } => {
  const fakeFetch = createFakeFetch(replies);
  const clock = createFakeClock();
  const logger = createMemoryLogger();
  const http = createHttpClient({
    token: TEST_TOKEN,
    logger,
    maxRetries: overrides.maxRetries ?? 3,
    requestIntervalMs: overrides.requestIntervalMs ?? 0,
    logFullRequestBody: overrides.logFullRequestBody ?? false,
    fetch: async (input, init) => {
      clock.advance(overrides.latencyMs ?? 0);
      return fakeFetch(input, init);
    },
    sleep: clock.sleep,
    now: clock.now,
  });
  return { http, fetch: fakeFetch, clock, logger };
};
