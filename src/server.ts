import { stat } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Logger } from './logger.ts';
import { renderPage, type LiveFileInfo } from './page.ts';
import { loadSnapshot } from './status.ts';

export interface StatusServerOptions {
  statusFile: string;
  stocksFile: string;
  staleAfterMin: number;
  logger: Logger;
  now?: () => Date;
}

const readFileInfo = async (path: string): Promise<LiveFileInfo> => {
  try {
    return { path, modifiedAt: (await stat(path)).mtime.toISOString() };
  } catch {
    return { path, modifiedAt: null };
  }
};

const send = (res: ServerResponse, status: number, contentType: string, body: string): void => {
  res.writeHead(status, { 'Content-Type': `${contentType}; charset=utf-8`, 'Cache-Control': 'no-store' });
  res.end(body);
};

/** Reads the status file on every request, so it works next to the loop and after `--once` alike. */
export const createStatusServer = (options: StatusServerOptions): Server => {
  const { statusFile, stocksFile, staleAfterMin, logger } = options;
  const now = options.now ?? (() => new Date());

  return createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method !== 'GET' || (path !== '/' && path !== '/status.json')) {
      send(res, 404, 'text/plain', 'Not found');
      return;
    }
    void (async () => {
      try {
        const [snapshot, file] = await Promise.all([loadSnapshot(statusFile), readFileInfo(stocksFile)]);
        if (path === '/status.json') {
          send(res, 200, 'application/json', JSON.stringify({ now: now().toISOString(), staleAfterMin, file, ...snapshot }, null, 2));
        } else {
          send(res, 200, 'text/html', renderPage({ snapshot, file, staleAfterMin, now: now() }));
        }
      } catch (err) {
        logger.error('status_page.failed', { error: err instanceof Error ? err.stack : String(err) });
        send(res, 500, 'text/plain', 'Internal error');
      }
    })();
  });
};
