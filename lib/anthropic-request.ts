import { setTimeout as sleep } from "node:timers/promises";

/**
 * POST to Claude's Messages API, retrying when the provider is briefly busy
 * (rate limit, overloaded, 5xx, dropped connection). Retries stop once the
 * time budget is spent so the route still finishes inside its maxDuration.
 */
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export type AnthropicRequestOptions = {
  apiKey: string | undefined;
  maxAttempts?: number;
  /** Do not start another attempt after this many ms since the first one. */
  retryBudgetMs?: number;
  baseDelayMs?: number;
};

export async function postAnthropicMessages(body: unknown, options: AnthropicRequestOptions): Promise<Response> {
  const maxAttempts = options.maxAttempts ?? 4;
  const retryBudgetMs = options.retryBudgetMs ?? 90_000;
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const started = Date.now();
  const payload = JSON.stringify(body);

  for (let attempt = 1; ; attempt++) {
    let response: Response | null = null;
    let networkError: unknown = null;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": options.apiKey ?? "",
          "anthropic-version": "2023-06-01",
        },
        body: payload,
      });
    } catch (error) {
      networkError = error;
    }

    const retryable = networkError != null || (response != null && RETRYABLE_STATUSES.has(response.status));
    if (!retryable) return response as Response;

    const delay = retryDelayMs(response, attempt, baseDelayMs);
    const outOfTime = Date.now() - started + delay > retryBudgetMs;
    if (attempt >= maxAttempts || outOfTime) {
      if (response) return response;
      throw networkError;
    }
    console.warn("Anthropic request retrying", { attempt, status: response?.status ?? "network_error", delayMs: delay });
    await response?.body?.cancel().catch(() => undefined);
    await sleep(delay);
  }
}

function retryDelayMs(response: Response | null, attempt: number, baseDelayMs: number): number {
  const header = Number(response?.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, 30_000);
  const exponential = baseDelayMs * 2 ** (attempt - 1);
  return Math.round(exponential * (0.75 + Math.random() * 0.5));
}
