import { setTimeout as delay } from 'node:timers/promises';
import { maskSecret, type Logger } from '../logger.ts';

const REQUEST_TIMEOUT_MS = 30_000;
const BACKOFF_BASE_MS = 1000;
const MAX_RATE_LIMIT_WAITS = 10;
const DEFAULT_RATE_LIMIT_WAIT_SEC = 1;
const MS_IN_SEC = 1000;
const BODY_PREVIEW_ITEMS = 5;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH';

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

/** Token is invalid or has no access: retrying will not help, a human must act. */
export class WbAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WbAuthError';
  }
}

/** WB did not answer properly after all retries (5xx, network, timeouts, rate limit). */
export class WbUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WbUnavailableError';
  }
}

export interface HttpClientOptions {
  token: string;
  logger: Logger;
  maxRetries: number;
  requestIntervalMs: number;
  logFullRequestBody: boolean;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface HttpClient {
  /** Returns 2xx and 4xx responses (except 401/403/429) for the caller to interpret. */
  request(method: HttpMethod, url: string, body?: unknown): Promise<HttpResponse>;
}

const parseBody = (text: string): unknown => {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** Large arrays (up to 1000 stocks per request every minute) are shortened unless full logging is on. */
const previewBody = (body: unknown): unknown => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  return Object.fromEntries(Object.entries(body).flatMap(([key, value]) =>
    Array.isArray(value) && value.length > BODY_PREVIEW_ITEMS
      ? [[key, value.slice(0, BODY_PREVIEW_ITEMS)], [`${key}Total`, value.length]]
      : [[key, value]]));
};

const retryAfterMs = (headers: Record<string, string>): number => {
  const seconds = Number(headers['x-ratelimit-retry'] ?? headers['retry-after']);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RATE_LIMIT_WAIT_SEC) * MS_IN_SEC;
};

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const createHttpClient = (options: HttpClientOptions): HttpClient => {
  const { token, logger, maxRetries, requestIntervalMs, logFullRequestBody } = options;
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const now = options.now ?? Date.now;
  // Interval counts from the end of the previous request: a 1000-item read takes ~1 s,
  // and counting from its start still hits the sandbox limit of 1 request/sec.
  const lastFinishedAt = new Map<string, number>();
  const pace = async (host: string): Promise<void> => {
    const last = lastFinishedAt.get(host);
    const wait = last === undefined ? 0 : last + requestIntervalMs - now();
    if (wait > 0) await sleep(wait);
  };

  const sendOnce = async (method: HttpMethod, url: string, body: unknown): Promise<HttpResponse> => {
    const { host } = new URL(url);
    await pace(host);
    const headers = { Authorization: token, 'Content-Type': 'application/json' };
    const requestLog = {
      method,
      url,
      requestHeaders: { ...headers, Authorization: maskSecret(token) },
      requestBody: logFullRequestBody ? body : previewBody(body),
    };
    const startedAt = now();
    try {
      const res = await fetchFn(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const response: HttpResponse = {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        data: parseBody(await res.text()),
      };
      logger.debug('wb.request', {
        ...requestLog,
        status: response.status,
        responseHeaders: response.headers,
        responseBody: response.data,
        durationMs: now() - startedAt,
      });
      return response;
    } catch (err) {
      logger.warn('wb.request.network_error', { ...requestLog, error: errorMessage(err), durationMs: now() - startedAt });
      throw err;
    } finally {
      lastFinishedAt.set(host, now());
    }
  };

  const request = async (method: HttpMethod, url: string, body?: unknown): Promise<HttpResponse> => {
    let failures = 0;
    let rateLimitWaits = 0;
    const retryOrThrow = async (reason: string): Promise<void> => {
      if (failures >= maxRetries) throw new WbUnavailableError(`${method} ${url}: ${reason} (after ${failures + 1} attempts)`);
      const backoff = BACKOFF_BASE_MS * 2 ** failures++;
      logger.warn('wb.request.retry', { method, url, reason, attempt: failures, backoffMs: backoff });
      await sleep(backoff);
    };

    for (;;) {
      let response: HttpResponse;
      try {
        response = await sendOnce(method, url, body);
      } catch (err) {
        await retryOrThrow(errorMessage(err));
        continue;
      }

      const { status } = response;
      if (status === 429) {
        if (rateLimitWaits++ >= MAX_RATE_LIMIT_WAITS) throw new WbUnavailableError(`${method} ${url}: rate limited too many times`);
        const wait = retryAfterMs(response.headers);
        logger.warn('wb.request.rate_limited', { method, url, waitMs: wait });
        await sleep(wait);
        continue;
      }
      if (status >= 500) {
        await retryOrThrow(`HTTP ${status}`);
        continue;
      }
      if (status === 401 || status === 403) {
        throw new WbAuthError(`${method} ${url}: HTTP ${status}, check WB_TOKEN and its access scopes`);
      }
      return response;
    }
  };

  return { request };
};
