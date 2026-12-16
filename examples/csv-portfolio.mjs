/**
 * Screen a CSV portfolio of stock symbols from Node.js using `@halalterminal/sdk`.
 *
 * Uses `client.scanPortfolio(symbols)` in deduplicated batches and prints a
 * per-symbol compliance table, summary counts, and the SDK's Shariah/data
 * disclaimers. Retries transient `429 RateLimitError` / `5xx ServerError`
 * responses while failing fast on `QuotaExceededError` or `OVERAGE_CAP_REACHED`.
 *
 * Zero external runtime dependencies — uses only Node.js built-ins + `@halalterminal/sdk`.
 *
 * Run (requires Node 18+ and `npm run build` first):
 *   HALAL_TERMINAL_API_KEY=ht_your_key node examples/csv-portfolio.mjs examples/portfolio.csv
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  HalalTerminal,
  QuotaExceededError,
  RateLimitError,
  ServerError,
} from "@halalterminal/sdk";

/**
 * Parse a single CSV line handling RFC 4180 quoted fields and escaped quotes (`""`).
 */
export function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (inQuotes) {
    throw new Error(`Unterminated quoted CSV field in line: ${line}`);
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Parse portfolio CSV text into `{ headers, rows, symbols }` with deduplicated,
 * uppercased ticker symbols. Recognizes `symbol` or `ticker` column headers;
 * falls back to column 0 when no recognized header is present.
 */
export function parsePortfolioCsv(csvText, { symbolColumn } = {}) {
  const cleanText = csvText.replace(/^\uFEFF/, "");
  const rawLines = cleanText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (rawLines.length === 0) {
    return { headers: [], rows: [], symbols: [] };
  }

  const firstRow = parseCsvLine(rawLines[0]);
  const normalizedHeaders = firstRow.map((h) => h.toLowerCase());
  const detectedIndex = symbolColumn
    ? normalizedHeaders.indexOf(symbolColumn.toLowerCase())
    : normalizedHeaders.findIndex((h) => h === "symbol" || h === "ticker");

  if (symbolColumn && detectedIndex === -1) {
    throw new Error(`Column "${symbolColumn}" not found in CSV header: ${firstRow.join(", ")}`);
  }

  const hasHeader = detectedIndex !== -1;
  const colIndex = hasHeader ? detectedIndex : 0;
  const headers = hasHeader ? firstRow : [];
  const dataLines = hasHeader ? rawLines.slice(1) : rawLines;

  const rows = [];
  const seen = new Set();
  const symbols = [];

  for (const line of dataLines) {
    const fields = parseCsvLine(line);
    const rawSymbol = (fields[colIndex] ?? "").trim().toUpperCase();
    if (!rawSymbol) continue;
    rows.push({ symbol: rawSymbol, fields });
    if (!seen.has(rawSymbol)) {
      seen.add(rawSymbol);
      symbols.push(rawSymbol);
    }
  }

  return { headers, rows, symbols };
}

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.("retry-after");
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }
  const targetMs = Date.parse(trimmed);
  return Number.isNaN(targetMs) ? null : Math.max(0, targetMs - Date.now());
}

async function runWithRetry(fn, { getRetryAfterMs, maxRetries = 3, baseDelayMs = 500, sleep } = {}) {
  const sleepFn = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err) {
      const retryable =
        err instanceof ServerError ||
        (err instanceof RateLimitError &&
          !(err instanceof QuotaExceededError) &&
          err.code !== "OVERAGE_CAP_REACHED");
      if (!retryable || attempt >= maxRetries) throw err;
      const delayMs = getRetryAfterMs?.() ?? baseDelayMs * 2 ** attempt;
      attempt += 1;
      await sleepFn(delayMs);
    }
  }
}

/**
 * Screen unique `symbols` via `client.scanPortfolio()` in chunks, merging
 * summary counts, per-symbol results, and deduplicated disclaimers.
 */
export async function screenPortfolioSymbols(
  client,
  symbols,
  { batchSize = 50, retry = {} } = {},
) {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }
  if (symbols.length === 0) {
    return {
      summary: { total: 0, compliant: 0, non_compliant: 0, insufficient_data: 0 },
      results: [],
      disclaimers: [],
    };
  }

  const results = [];
  const disclaimersByKey = new Map();

  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const response = await runWithRetry(() => client.scanPortfolio(batch), retry);

    for (const item of response.results ?? []) {
      results.push(item);
    }
    for (const d of response.disclaimers ?? []) {
      const key = `${d.id}:${d.version}:${d.lang}`;
      if (!disclaimersByKey.has(key)) {
        disclaimersByKey.set(key, d);
      }
    }
  }

  let compliant = 0;
  let nonCompliant = 0;
  let insufficientData = 0;

  for (const item of results) {
    if (item.is_compliant === true || item.shariah_compliance_status === "compliant") {
      compliant += 1;
    } else if (item.is_compliant === false || item.shariah_compliance_status === "non_compliant") {
      nonCompliant += 1;
    } else {
      insufficientData += 1;
    }
  }

  return {
    summary: {
      total: results.length,
      compliant,
      non_compliant: nonCompliant,
      insufficient_data: insufficientData,
    },
    results,
    disclaimers: [...disclaimersByKey.values()],
  };
}

/**
 * Format screening results into a readable ASCII summary report.
 */
export function formatPortfolioReport(scanResult) {
  const { summary, results, disclaimers } = scanResult;
  const lines = [];

  const rows = results.map((item) => {
    const symbol = String(item.symbol ?? "-");
    const status = String(
      item.shariah_compliance_status ??
        (item.is_compliant === true
          ? "compliant"
          : item.is_compliant === false
            ? "non_compliant"
            : "insufficient_data"),
    );
    const purification =
      typeof item.purification_rate === "number"
        ? `${(item.purification_rate * 100).toFixed(2)}%`
        : "-";
    const reason = String(item.compliance_explanation ?? "");
    return { symbol, status, purification, reason };
  });

  const symWidth = Math.max("SYMBOL".length, ...rows.map((r) => r.symbol.length));
  const statusWidth = Math.max("STATUS".length, ...rows.map((r) => r.status.length));
  const purWidth = Math.max("PURIFICATION".length, ...rows.map((r) => r.purification.length));

  lines.push(
    `${"SYMBOL".padEnd(symWidth)}  ${"STATUS".padEnd(statusWidth)}  ${"PURIFICATION".padEnd(purWidth)}  NOTES`,
  );
  lines.push(
    `${"-".repeat(symWidth)}  ${"-".repeat(statusWidth)}  ${"-".repeat(purWidth)}  -----`,
  );

  for (const row of rows) {
    lines.push(
      `${row.symbol.padEnd(symWidth)}  ${row.status.padEnd(statusWidth)}  ${row.purification.padEnd(purWidth)}  ${row.reason}`,
    );
  }

  lines.push("");
  lines.push(
    `Summary: ${summary.total} screened | ${summary.compliant} compliant | ${summary.non_compliant} non-compliant | ${summary.insufficient_data} insufficient data`,
  );

  if (disclaimers.length > 0) {
    lines.push("");
    lines.push("Disclaimers:");
    for (const d of disclaimers) {
      lines.push(`- [${d.severity}] ${d.text} (${d.url})`);
    }
  }

  return lines.join("\n");
}

/**
 * Convenience pipeline: read a CSV file and screen all unique symbols.
 */
export async function screenCsvFile(
  csvPath,
  { client, clientOpts = {}, symbolColumn, batchSize = 50, sleep } = {},
) {
  let latestRetryAfterMs = null;
  const activeClient =
    client ??
    new HalalTerminal({
      ...clientOpts,
      fetchImpl: async (input, init) => {
        const baseFetch = clientOpts.fetchImpl ?? globalThis.fetch.bind(globalThis);
        const res = await baseFetch(input, init);
        latestRetryAfterMs = parseRetryAfterMs(res.headers);
        return res;
      },
    });

  const csvText = await readFile(csvPath, "utf8");
  const parsed = parsePortfolioCsv(csvText, { symbolColumn });
  const scan = await screenPortfolioSymbols(activeClient, parsed.symbols, {
    batchSize,
    retry: { getRetryAfterMs: () => latestRetryAfterMs, sleep },
  });

  return { ...scan, parsed };
}

async function main() {
  const args = process.argv.slice(2);
  const csvPathArg = args[0] ?? "examples/portfolio.csv";
  const apiKey = process.env.HALAL_TERMINAL_API_KEY;

  if (!apiKey) {
    console.error(
      "Missing HALAL_TERMINAL_API_KEY.\n" +
        "Usage: HALAL_TERMINAL_API_KEY=ht_your_key node examples/csv-portfolio.mjs [path/to/portfolio.csv]",
    );
    process.exit(1);
  }

  const csvPath = resolve(process.cwd(), csvPathArg);
  const { parsed, summary, results, disclaimers } = await screenCsvFile(csvPath, {
    clientOpts: { apiKey },
  });

  if (parsed.symbols.length === 0) {
    console.log(`No symbols found in ${csvPathArg}.`);
    return;
  }

  console.log(formatPortfolioReport({ summary, results, disclaimers }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
