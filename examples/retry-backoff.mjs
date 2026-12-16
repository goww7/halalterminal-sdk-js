/**
 * Production pattern for handling HTTP 429 rate limits, 503 capacity refusals,
 * and monthly token-quota headers with `@halalterminal/sdk`.
 *
 * Key distinction:
 *   - `RateLimitError` (429 without QUOTA_EXCEEDED / OVERAGE_CAP_REACHED) and
 *     `ServerError` (5xx, e.g. 503 SERVER_BUSY) are transient: honor `Retry-After`
 *     if present, otherwise retry with exponential backoff + jitter.
 *   - `QuotaExceededError` (429 with `code === "QUOTA_EXCEEDED"`) and
 *     `OVERAGE_CAP_REACHED` mean your billing-period allowance is spent: do NOT
 *     retry; inspect `quota.resetAt` / `err.detail` and alert or prompt upgrade.
 *
 * Run directly (requires Node 18+ and `npm run build` first):
 *   HALAL_TERMINAL_API_KEY=ht_your_key node examples/retry-backoff.mjs AAPL MSFT
 */

import { pathToFileURL } from "node:url";
import {
  HalalTerminal,
  QuotaExceededError,
  RateLimitError,
  ServerError,
} from "@halalterminal/sdk";

/**
 * Parse rate-limit and token-quota headers from a Halal Terminal API Response.
 */
export function parseQuotaHeaders(headers) {
  const limitRaw = headers.get("x-ratelimit-limit");
  const remainingRaw = headers.get("x-ratelimit-remaining") ?? headers.get("x-tokens-remaining");
  const resetRaw = headers.get("x-ratelimit-reset");
  const chargedRaw = headers.get("x-tokens-charged");
  const overageRaw = headers.get("x-tokens-overage");
  const plan = headers.get("x-plan");
  const retryAfter = headers.get("retry-after");

  const limit =
    limitRaw === null
      ? null
      : limitRaw.toLowerCase() === "unlimited"
        ? "unlimited"
        : Number.isFinite(Number(limitRaw))
          ? Number(limitRaw)
          : null;
  const remaining =
    remainingRaw !== null && Number.isFinite(Number(remainingRaw)) ? Number(remainingRaw) : null;
  const resetUnix =
    resetRaw !== null && Number.isFinite(Number(resetRaw)) ? Number(resetRaw) : null;
  const charged =
    chargedRaw !== null && Number.isFinite(Number(chargedRaw)) ? Number(chargedRaw) : null;

  return {
    plan,
    limit,
    remaining,
    resetUnix,
    resetAt: resetUnix !== null ? new Date(resetUnix * 1000).toISOString() : null,
    charged,
    overage: overageRaw === "true",
    retryAfter,
  };
}

/**
 * Parse an HTTP `Retry-After` header (seconds or HTTP-date) into milliseconds.
 * Returns `null` when absent or unparseable.
 */
export function parseRetryAfterMs(retryAfter, nowMs = Date.now()) {
  if (!retryAfter) return null;
  const trimmed = String(retryAfter).trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null;
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) return null;
  return Math.max(0, targetMs - nowMs);
}

/**
 * Wrap `fetch` via `ClientOptions.fetchImpl` so every HTTP response — including
 * 429 and 503 responses before `HalalTerminal` throws — updates the latest quota
 * and `Retry-After` state.
 */
export function createQuotaTrackingFetch(baseFetch = globalThis.fetch, onQuotaUpdate = undefined) {
  let latestQuota = null;

  const trackedFetch = async (input, init) => {
    const res = await baseFetch(input, init);
    const snapshot = parseQuotaHeaders(res.headers);
    latestQuota = snapshot;
    if (onQuotaUpdate) onQuotaUpdate(snapshot, res.status);
    return res;
  };

  trackedFetch.getLatestQuota = () => latestQuota;
  return trackedFetch;
}

/**
 * Return true when an error from `@halalterminal/sdk` is transient and safe to retry.
 */
export function isRetryableError(err) {
  if (err instanceof QuotaExceededError) return false;
  if (err instanceof RateLimitError) {
    return err.code !== "OVERAGE_CAP_REACHED";
  }
  if (err instanceof ServerError) return true;
  return false;
}

/**
 * Execute `fn()` with exponential backoff + full jitter, honoring `Retry-After`
 * when the wrapped `fetchImpl` observed one.
 */
export async function withRetry(fn, opts = {}) {
  const {
    maxRetries = 4,
    baseDelayMs = 500,
    maxDelayMs = 15_000,
    getRetryAfterMs = () => null,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
    now = Date.now,
    onRetry = undefined,
  } = opts;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!isRetryableError(err) || attempt >= maxRetries) {
        throw err;
      }

      const headerDelayMs = parseRetryAfterMs(getRetryAfterMs(), now());
      const expDelayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      // Equal jitter in [expDelayMs / 2, expDelayMs] spreads out concurrent callers
      // without collapsing the backoff floor near zero.
      const jitteredDelayMs = Math.round(expDelayMs * (0.5 + 0.5 * random()));
      const delayMs = headerDelayMs !== null ? Math.min(maxDelayMs, headerDelayMs) : jitteredDelayMs;

      attempt += 1;
      if (onRetry) {
        onRetry({ attempt, maxRetries, delayMs, err, fromRetryAfter: headerDelayMs !== null });
      }
      await sleep(delayMs);
    }
  }
}

/**
 * Create a `HalalTerminal` client wired with quota header tracking and a retry helper.
 */
export function createResilientClient(clientOpts = {}, retryOpts = {}) {
  let latestQuota = null;
  const trackedFetch = createQuotaTrackingFetch(
    clientOpts.fetchImpl ?? globalThis.fetch.bind(globalThis),
    (snapshot) => {
      latestQuota = snapshot;
    },
  );

  const client = new HalalTerminal({ ...clientOpts, fetchImpl: trackedFetch });

  return {
    client,
    getQuota: () => latestQuota,
    callWithRetry: (fn, overrideOpts = {}) =>
      withRetry(fn, {
        ...retryOpts,
        ...overrideOpts,
        getRetryAfterMs: () => latestQuota?.retryAfter ?? null,
      }),
  };
}

async function main() {
  const apiKey = process.env.HALAL_TERMINAL_API_KEY;
  if (!apiKey) {
    console.error(
      "Missing HALAL_TERMINAL_API_KEY.\n" +
        "Usage: HALAL_TERMINAL_API_KEY=ht_your_key node examples/retry-backoff.mjs AAPL MSFT",
    );
    process.exit(1);
  }

  const symbols = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["AAPL", "MSFT"];
  const { client, getQuota, callWithRetry } = createResilientClient({ apiKey });

  for (const symbol of symbols) {
    try {
      const result = await callWithRetry(() => client.screen(symbol), {
        onRetry: ({ attempt, maxRetries, delayMs, err, fromRetryAfter }) => {
          const source = fromRetryAfter ? "Retry-After" : "exponential backoff";
          console.warn(
            `[${symbol}] ${err.name} (${err.status}) — retry ${attempt}/${maxRetries} in ${delayMs}ms (${source})`,
          );
        },
      });
      const quota = getQuota();
      console.log(
        `${result.symbol}: ${result.shariah_compliance_status}` +
          (quota?.remaining !== null && quota?.remaining !== undefined
            ? ` (tokens remaining: ${quota.remaining}/${quota.limit ?? "?"})`
            : ""),
      );
    } catch (err) {
      const quota = getQuota();
      if (err instanceof QuotaExceededError || err?.code === "OVERAGE_CAP_REACHED") {
        console.error(
          `Monthly quota exhausted for ${symbol}: ${err.detail ?? err.message}` +
            (quota?.resetAt ? ` (resets at ${quota.resetAt})` : ""),
        );
        process.exitCode = 1;
        break;
      }
      throw err;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
