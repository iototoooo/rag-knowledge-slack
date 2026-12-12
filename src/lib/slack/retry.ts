import { SlackApiError } from "./client";

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_RETRY: RetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Slack API 呼び出しの基本的な再試行 (429 は Retry-After を尊重、5xx/通信エラーは指数バックオフ) */
export async function withSlackRetry<T>(fn: () => Promise<T>, opts: Partial<RetryOptions> = {}): Promise<T> {
  const o = { ...DEFAULT_RETRY, ...opts };
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const retryable = e instanceof SlackApiError && e.retryable;
      if (!retryable || attempt >= o.maxAttempts) throw e;
      const backoff = (e as SlackApiError).retryAfterMs ?? o.baseDelayMs * 2 ** (attempt - 1);
      await o.sleep(Math.min(backoff, o.maxDelayMs));
    }
  }
}
