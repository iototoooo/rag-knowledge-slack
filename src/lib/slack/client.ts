/** Slack への送信口。この工程では MockSlackClient のみ使用 (実送信しない) */
export interface SlackClient {
  postMessage(p: { channel: string; text: string; threadTs?: string | null }): Promise<{ ts: string }>;
  updateMessage(p: { channel: string; ts: string; text: string }): Promise<void>;
}

export class SlackApiError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`slack api error: ${code}`);
  }
}

/** Slack Web API の失敗を再試行可否に分類 (429 / 5xx / 通信エラー = 再試行可) */
export function classifySlackFailure(status: number, body: { ok?: boolean; error?: string } | null, retryAfter: string | null): SlackApiError | null {
  if (status === 429) {
    const sec = Number(retryAfter);
    return new SlackApiError("ratelimited", true, Number.isFinite(sec) && sec >= 0 ? sec * 1000 : 1000);
  }
  if (status >= 500) return new SlackApiError(`http_${status}`, true);
  if (status !== 200) return new SlackApiError(`http_${status}`, false);
  if (body?.ok) return null;
  const code = body?.error ?? "unknown_error";
  const transient = ["internal_error", "fatal_error", "service_unavailable", "request_timeout", "ratelimited"];
  return new SlackApiError(code, transient.includes(code));
}

/**
 * 実送信用 (次工程で使用。SLACK_BOT_TOKEN 設定時のみ生成する想定)。
 * テスト・ローカルでは生成しない。
 */
export class WebSlackClient implements SlackClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${this.token}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new SlackApiError("network_error", true);
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    const err = classifySlackFailure(res.status, body, res.headers.get("retry-after"));
    if (err) throw err;
    return body as Record<string, unknown>;
  }

  async postMessage(p: { channel: string; text: string; threadTs?: string | null }): Promise<{ ts: string }> {
    const body = await this.call("chat.postMessage", { channel: p.channel, text: p.text, thread_ts: p.threadTs ?? undefined, unfurl_links: false });
    return { ts: String(body.ts) };
  }

  async updateMessage(p: { channel: string; ts: string; text: string }): Promise<void> {
    await this.call("chat.update", { channel: p.channel, ts: p.ts, text: p.text });
  }
}

export interface OutboxMessage {
  kind: "post" | "update";
  channel: string;
  ts: string;
  threadTs: string | null;
  text: string;
}

/** ローカル用の送信先。送信内容を記録し、失敗 (429/5xx 等) を任意に注入できる */
export class MockSlackClient implements SlackClient {
  readonly outbox: OutboxMessage[] = [];
  private readonly failures: SlackApiError[] = [];
  private seq = 0;
  calls = 0;

  constructor(private readonly onSend?: (m: OutboxMessage) => void) {}

  /** 次の送信呼び出しで順に投げる失敗を登録 */
  failNext(...errors: SlackApiError[]): void {
    this.failures.push(...errors);
  }

  private maybeFail(): void {
    this.calls++;
    const f = this.failures.shift();
    if (f) throw f;
  }

  private record(m: OutboxMessage): void {
    this.outbox.push(m);
    this.onSend?.(m);
  }

  async postMessage(p: { channel: string; text: string; threadTs?: string | null }): Promise<{ ts: string }> {
    this.maybeFail();
    const ts = `${1_800_000_000 + ++this.seq}.000100`;
    this.record({ kind: "post", channel: p.channel, ts, threadTs: p.threadTs ?? null, text: p.text });
    return { ts };
  }

  async updateMessage(p: { channel: string; ts: string; text: string }): Promise<void> {
    this.maybeFail();
    const original = this.outbox.find((m) => m.kind === "post" && m.ts === p.ts);
    if (!original) throw new SlackApiError("message_not_found", false);
    this.record({ kind: "update", channel: p.channel, ts: p.ts, threadTs: original.threadTs, text: p.text });
  }
}
