// Unit tests for examples/retry-backoff.mjs — uses node:test + mocked fetch + injected sleep.

import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiKeyError,
  HalalTerminal,
  NotFoundError,
  QuotaExceededError,
  RateLimitError,
} from "../dist/index.mjs";
import {
  createQuotaTrackingFetch,
  createResilientClient,
  isRetryableError,
  parseQuotaHeaders,
  parseRetryAfterMs,
  withRetry,
} from "../examples/retry-backoff.mjs";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("parseQuotaHeaders extracts X-RateLimit-* and fallback X-Tokens-Remaining", () => {
  const headers = new Headers({
    "X-Plan": "starter",
    "X-RateLimit-Limit": "2500",
    "X-RateLimit-Remaining": "2495",
    "X-RateLimit-Reset": "1735689600",
    "X-Tokens-Charged": "5",
    "X-Tokens-Overage": "false",
  });
  const parsed = parseQuotaHeaders(headers);
  assert.equal(parsed.plan, "starter");
  assert.equal(parsed.limit, 2500);
  assert.equal(parsed.remaining, 2495);
  assert.equal(parsed.resetUnix, 1735689600);
  assert.equal(parsed.resetAt, "2025-01-01T00:00:00.000Z");
  assert.equal(parsed.charged, 5);
  assert.equal(parsed.overage, false);

  const legacy = parseQuotaHeaders(
    new Headers({ "X-RateLimit-Limit": "unlimited", "X-Tokens-Remaining": "120" }),
  );
  assert.equal(legacy.limit, "unlimited");
  assert.equal(legacy.remaining, 120);
});

test("parseRetryAfterMs handles numeric seconds, HTTP-date, and invalid inputs", () => {
  assert.equal(parseRetryAfterMs("3", 10_000), 3000);
  assert.equal(parseRetryAfterMs("1.5", 10_000), 1500);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:04 GMT", now), 4000);
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:00 GMT", now + 5000), 0);
  assert.equal(parseRetryAfterMs(null, now), null);
  assert.equal(parseRetryAfterMs("not-a-date", now), null);
});

test("createResilientClient retries 429 RateLimitError with exponential backoff and tracks quota", async () => {
  let calls = 0;
  const delays = [];
  const fetchImpl = async () => {
    calls += 1;
    if (calls <= 2) {
      return jsonResponse(
        { code: "RATE_LIMIT", message: "too many requests" },
        429,
        {
          "X-Plan": "free",
          "X-RateLimit-Limit": "500",
          "X-RateLimit-Remaining": "495",
        },
      );
    }
    return jsonResponse(
      {
        symbol: "AAPL",
        is_compliant: true,
        shariah_compliance_status: "compliant",
        by_methodology: {},
        disclaimers: [],
      },
      200,
      {
        "X-Plan": "free",
        "X-RateLimit-Limit": "500",
        "X-RateLimit-Remaining": "490",
        "X-Tokens-Charged": "5",
      },
    );
  };

  const { client, getQuota, callWithRetry } = createResilientClient(
    { apiKey: "ht_test", fetchImpl },
    {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      random: () => 1, // deterministic upper bound: 100ms, 200ms
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  const result = await callWithRetry(() => client.screen("AAPL"));
  assert.equal(result.symbol, "AAPL");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 200]);
  assert.equal(getQuota().remaining, 490);
  assert.equal(getQuota().charged, 5);
});

test("honors Retry-After header on 429 RateLimitError and 503 ServerError", async () => {
  let calls = 0;
  const delays = [];
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse(
        { code: "RATE_LIMIT", message: "slow down" },
        429,
        { "Retry-After": "3" },
      );
    }
    if (calls === 2) {
      return jsonResponse(
        { code: "SERVER_BUSY", message: "too many screening computations in flight" },
        503,
        { "Retry-After": "2" },
      );
    }
    return jsonResponse(
      { symbol: "MSFT", is_compliant: true, shariah_compliance_status: "compliant", by_methodology: {}, disclaimers: [] },
      200,
    );
  };

  const { client, callWithRetry } = createResilientClient(
    { apiKey: "ht_test", fetchImpl },
    {
      maxRetries: 4,
      baseDelayMs: 100,
      maxDelayMs: 10_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  const result = await callWithRetry(() => client.screen("MSFT"));
  assert.equal(result.symbol, "MSFT");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [3000, 2000]);
});

test("does NOT retry 429 QuotaExceededError or OVERAGE_CAP_REACHED", async () => {
  let quotaCalls = 0;
  const delays = [];
  const quotaFetch = async () => {
    quotaCalls += 1;
    return jsonResponse(
      {
        code: "QUOTA_EXCEEDED",
        message: "Monthly quota exhausted",
        detail: "500/500 tokens used on free plan",
      },
      429,
      {
        "X-Plan": "free",
        "X-RateLimit-Limit": "500",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "1735689600",
      },
    );
  };

  const { client, getQuota, callWithRetry } = createResilientClient(
    { apiKey: "ht_test", fetchImpl: quotaFetch },
    {
      maxRetries: 4,
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  await assert.rejects(
    () => callWithRetry(() => client.screen("AAPL")),
    (err) => {
      assert.ok(err instanceof QuotaExceededError);
      assert.equal(err.detail, "500/500 tokens used on free plan");
      return true;
    },
  );
  assert.equal(quotaCalls, 1);
  assert.deepEqual(delays, []);
  assert.equal(getQuota().remaining, 0);
  assert.equal(getQuota().resetAt, "2025-01-01T00:00:00.000Z");

  // OVERAGE_CAP_REACHED also throws RateLimitError (per SDK 429 mapping) and must not be retried.
  let overageCalls = 0;
  const overageClient = createResilientClient(
    {
      apiKey: "ht_test",
      fetchImpl: async () => {
        overageCalls += 1;
        return jsonResponse({ code: "OVERAGE_CAP_REACHED", message: "Spend cap hit" }, 429);
      },
    },
    { maxRetries: 3, sleep: async () => {} },
  );

  await assert.rejects(
    () => overageClient.callWithRetry(() => overageClient.client.screen("AAPL")),
    (err) => err instanceof RateLimitError && err.code === "OVERAGE_CAP_REACHED",
  );
  assert.equal(overageCalls, 1);
});

test("does NOT retry non-transient 401/404 errors and rethrows after maxRetries", async () => {
  assert.equal(isRetryableError(new ApiKeyError("bad key", { status: 401 })), false);
  assert.equal(isRetryableError(new NotFoundError("missing", { status: 404 })), false);

  let calls = 0;
  const tracked = createQuotaTrackingFetch(async () => {
    calls += 1;
    return jsonResponse({ code: "RATE_LIMIT", message: "still throttled" }, 429);
  });
  const ht = new HalalTerminal({ apiKey: "ht_test", fetchImpl: tracked });

  await assert.rejects(
    () =>
      withRetry(() => ht.screen("AAPL"), {
        maxRetries: 2,
        baseDelayMs: 10,
        sleep: async () => {},
      }),
    (err) => err instanceof RateLimitError,
  );
  assert.equal(calls, 3); // 1 initial attempt + 2 retries
});
