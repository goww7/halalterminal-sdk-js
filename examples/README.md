# Examples

Runnable Node.js (>=18) examples for `@halalterminal/sdk`. Build the TypeScript package first so `@halalterminal/sdk` resolves to `dist/`:

```bash
npm run build
```

## Rate-limit retry & quota tracking (`retry-backoff.mjs`)

Demonstrates production-safe handling of HTTP `429` and `503` responses with `@halalterminal/sdk`:

- Uses `ClientOptions.fetchImpl` (`createQuotaTrackingFetch`) to inspect `X-RateLimit-Limit`, `X-RateLimit-Remaining` (or `X-Tokens-Remaining`), `X-RateLimit-Reset`, `X-Tokens-Charged`, and `Retry-After` on every response.
- Retries transient `RateLimitError` (short-window `429`) and `ServerError` (`5xx`, including `503 SERVER_BUSY`) with `Retry-After` support and exponential backoff + jitter.
- Stops immediately without retrying on `QuotaExceededError` (`429 QUOTA_EXCEEDED`) or `RateLimitError` with `code === "OVERAGE_CAP_REACHED"`.

Run:

```bash
HALAL_TERMINAL_API_KEY=ht_your_key node examples/retry-backoff.mjs AAPL MSFT
```
