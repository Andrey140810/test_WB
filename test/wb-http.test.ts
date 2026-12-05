import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WbAuthError, WbUnavailableError } from '../src/wb/http.ts';
import { createTestHttp, TEST_TOKEN } from './helpers.ts';

const URL_A = 'https://marketplace.test/api/v3/warehouses';

describe('http client: logging', () => {
  it('sends the real token but never writes it to the log', async () => {
    const { http, fetch, logger } = createTestHttp([{ status: 200, body: { ok: true } }]);
    await http.request('GET', URL_A);

    assert.equal(fetch.requests[0]?.headers.Authorization, TEST_TOKEN);
    const log = JSON.stringify(logger.entries);
    assert.equal(log.includes(TEST_TOKEN), false);
    assert.equal(log.includes('secret-payload'), false);
    assert.match(log, /eyJh…\*\*\*/);
  });

  it('logs the full response body and a preview of large request bodies', async () => {
    const stocks = Array.from({ length: 1000 }, (_, i) => ({ chrtId: i, amount: 1 }));
    const { http, logger } = createTestHttp([{ status: 200, body: { answer: 42 } }]);
    await http.request('PUT', URL_A, { stocks });

    const entry = logger.entries.find((e) => e.event === 'wb.request');
    assert.deepEqual(entry?.data.responseBody, { answer: 42 });
    const requestBody = entry?.data.requestBody as { stocks: unknown[]; stocksTotal: number };
    assert.equal(requestBody.stocks.length, 5);
    assert.equal(requestBody.stocksTotal, 1000);
  });
});

describe('http client: retries', () => {
  it('waits as long as x-ratelimit-retry says on 429, then retries', async () => {
    const { http, fetch, clock } = createTestHttp([
      { status: 429, headers: { 'x-ratelimit-retry': '3' }, body: { title: 'too many requests' } },
      { status: 200, body: [] },
    ]);
    const response = await http.request('GET', URL_A);
    assert.equal(response.status, 200);
    assert.equal(fetch.requests.length, 2);
    assert.deepEqual(clock.sleeps, [3000]);
  });

  it('retries 5xx with growing pauses and gives up after maxRetries', async () => {
    const { http, fetch, clock } = createTestHttp(
      [{ status: 502 }, { status: 503 }, { status: 500 }],
      { maxRetries: 2 },
    );
    await assert.rejects(http.request('GET', URL_A), WbUnavailableError);
    assert.equal(fetch.requests.length, 3);
    assert.deepEqual(clock.sleeps, [1000, 2000]);
  });

  it('retries network errors', async () => {
    const { http } = createTestHttp([new TypeError('fetch failed'), { status: 200, body: [] }]);
    assert.equal((await http.request('GET', URL_A)).status, 200);
  });

  it('stops immediately on 401: retrying a bad token is pointless', async () => {
    const { http, fetch } = createTestHttp([{ status: 401, body: { title: 'unauthorized' } }]);
    await assert.rejects(http.request('GET', URL_A), WbAuthError);
    assert.equal(fetch.requests.length, 1);
  });

  it('returns other 4xx to the caller without retrying', async () => {
    const { http, fetch } = createTestHttp([{ status: 409, body: [{ code: 'NotFound' }] }]);
    assert.equal((await http.request('PUT', URL_A, {})).status, 409);
    assert.equal(fetch.requests.length, 1);
  });
});

describe('http client: pacing', () => {
  it('keeps the minimal interval between requests to the same host only', async () => {
    const { http, clock } = createTestHttp(
      [{ status: 200 }, { status: 200 }, { status: 200 }],
      { requestIntervalMs: 1100 },
    );
    await http.request('GET', URL_A);
    await http.request('GET', 'https://content.test/ping');
    await http.request('GET', URL_A);
    assert.deepEqual(clock.sleeps, [1100]);
  });

  it('counts the interval from the end of the previous request, not its start', async () => {
    const { http, clock } = createTestHttp([{ status: 200 }, { status: 200 }], { requestIntervalMs: 1100, latencyMs: 900 });
    await http.request('POST', URL_A);
    await http.request('POST', URL_A);
    assert.deepEqual(clock.sleeps, [1100]);
  });
});
