import type { TelegramAlertConfig } from './config.ts';
import type { Logger } from './logger.ts';
import type { PassOutcome } from './status.ts';

const TELEGRAM_TIMEOUT_MS = 10_000;

/** Outcomes that need a human. `undefined` means "this pass says nothing new" (keep the current state). */
const problemOf = (outcome: PassOutcome): string | null | undefined => {
  switch (outcome) {
    case 'stale':
    case 'failed':
    case 'needs_confirmation':
      return outcome;
    case 'unstable':
      return undefined;
    default:
      return null;
  }
};

export interface Alerter {
  onPass(outcome: PassOutcome, message: string): Promise<void>;
}

export type Notify = (text: string) => Promise<void>;

export const createTelegramNotify = (config: TelegramAlertConfig, fetchFn: typeof fetch = fetch): Notify => async (text) => {
  // The URL contains the bot token: it is never logged
  const res = await fetchFn(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: config.chatId, text }),
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Telegram sendMessage: HTTP ${res.status}`);
};

/**
 * Calls a human once when a problem starts or changes, and once when it is over —
 * not every minute while it lasts.
 */
export const createAlerter = (logger: Logger, notify: Notify | null): Alerter => {
  let activeProblem: string | null = null;

  const send = async (text: string): Promise<void> => {
    if (!notify) return;
    try {
      await notify(text);
      logger.info('alert.sent');
    } catch (err) {
      logger.error('alert.failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  return {
    async onPass(outcome, message) {
      const problem = problemOf(outcome);
      if (problem === undefined || problem === activeProblem) return;
      const previous = activeProblem;
      activeProblem = problem;
      if (problem) {
        logger.error('alert.problem', { problem, message });
        await send(`⚠️ Остатки WB: ${message}`);
      } else {
        logger.info('alert.recovered', { previous, outcome });
        await send(`✅ Остатки WB: снова в порядке (${message})`);
      }
    },
  };
};
