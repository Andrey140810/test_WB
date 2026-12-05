import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogData = Record<string, unknown>;

export interface Logger {
  debug(event: string, data?: LogData): void;
  info(event: string, data?: LogData): void;
  warn(event: string, data?: LogData): void;
  error(event: string, data?: LogData): void;
}

export interface FileLoggerOptions {
  /** Rotate when the current file would exceed this size. */
  maxBytes: number;
  /** Rotated files kept next to the current one: service.log.1 … service.log.N. */
  maxFiles: number;
  /** Mirror non-debug events to stdout. */
  stdout?: boolean;
}

const VISIBLE_SECRET_CHARS = 4;
const DEFAULT_OPTIONS: FileLoggerOptions = { maxBytes: 10 * 1024 * 1024, maxFiles: 5, stdout: true };

/** Keeps only a short prefix so logs can tell tokens apart without leaking them. */
export const maskSecret = (secret: string): string =>
  secret.length <= VISIBLE_SECRET_CHARS * 2 ? '***' : `${secret.slice(0, VISIBLE_SECRET_CHARS)}…***`;

const sizeOf = (path: string): number => (existsSync(path) ? statSync(path).size : 0);

/** service.log → .1 → .2 …; the oldest one beyond maxFiles is deleted. */
const rotate = (logFile: string, maxFiles: number): void => {
  rmSync(`${logFile}.${maxFiles}`, { force: true });
  for (let i = maxFiles - 1; i >= 1; i--) {
    if (existsSync(`${logFile}.${i}`)) renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`);
  }
  if (maxFiles > 0) renameSync(logFile, `${logFile}.1`);
  else rmSync(logFile, { force: true });
};

/**
 * Writes one JSON object per line. Synchronous append keeps lines intact if the process dies mid-pass.
 * Full WB responses are large (~100 KB per pass), so the file is rotated by size.
 */
export const createFileLogger = (logFile: string, options: Partial<FileLoggerOptions> = {}): Logger => {
  const { maxBytes, maxFiles, stdout } = { ...DEFAULT_OPTIONS, ...options };
  mkdirSync(dirname(logFile), { recursive: true });
  let currentSize = sizeOf(logFile);

  const write = (level: LogLevel, event: string, data: LogData = {}): void => {
    const time = new Date().toISOString();
    const line = `${JSON.stringify({ time, level, event, ...data })}\n`;
    const lineBytes = Buffer.byteLength(line);
    if (currentSize > 0 && currentSize + lineBytes > maxBytes) {
      rotate(logFile, maxFiles);
      currentSize = 0;
    }
    appendFileSync(logFile, line);
    currentSize += lineBytes;
    if (stdout && level !== 'debug') process.stdout.write(`${time} ${level.toUpperCase()} ${event}\n`);
  };

  return {
    debug: (event, data) => write('debug', event, data),
    info: (event, data) => write('info', event, data),
    warn: (event, data) => write('warn', event, data),
    error: (event, data) => write('error', event, data),
  };
};
