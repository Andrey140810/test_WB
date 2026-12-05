import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogData = Record<string, unknown>;

export interface Logger {
  debug(event: string, data?: LogData): void;
  info(event: string, data?: LogData): void;
  warn(event: string, data?: LogData): void;
  error(event: string, data?: LogData): void;
}

const VISIBLE_SECRET_CHARS = 4;

/** Keeps only a short prefix so logs can tell tokens apart without leaking them. */
export const maskSecret = (secret: string): string =>
  secret.length <= VISIBLE_SECRET_CHARS * 2 ? '***' : `${secret.slice(0, VISIBLE_SECRET_CHARS)}…***`;

/**
 * Writes one JSON object per line to the log file and a short line to stdout.
 * Synchronous append keeps lines intact if the process dies mid-pass.
 */
export const createFileLogger = (logFile: string): Logger => {
  mkdirSync(dirname(logFile), { recursive: true });

  const write = (level: LogLevel, event: string, data: LogData = {}): void => {
    const time = new Date().toISOString();
    appendFileSync(logFile, `${JSON.stringify({ time, level, event, ...data })}\n`);
    if (level !== 'debug') process.stdout.write(`${time} ${level.toUpperCase()} ${event}\n`);
  };

  return {
    debug: (event, data) => write('debug', event, data),
    info: (event, data) => write('info', event, data),
    warn: (event, data) => write('warn', event, data),
    error: (event, data) => write('error', event, data),
  };
};
