import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { HalalTerminal, QuotaExceededError } from "@halalterminal/sdk";
import {
  formatPortfolioReport,
  parseCsvLine,
  parsePortfolioCsv,
  screenCsvFile,
  screenPortfolioSymbols,
} from "../examples/csv-portfolio.mjs";

const DISCLAIMER = {
  id: "screening",
  version: "2026-05-12",
  lang: "en",
  severity: "religious",
  text: "Methodology-based screen, not a fatwa.",
  url: "https://halalterminal.com/legal/disclaimer#no-shariah-certification",
};

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("parseCsvLine handles quoted commas and escaped double quotes", () => {
  assert.deepEqual(
    parseCsvLine('AAPL,15,"Tech, ""consumer"" hardware"'),
    ["AAPL", "15", 'Tech, "consumer" hardware'],
  );
  assert.throws(() => parseCsvLine('AAPL,"unterminated'), /Unterminated quoted CSV field/);
});

test("parsePortfolioCsv deduplicates symbols, ignores comments/blank lines, and detects ticker header", () => {
  const csv = [
    "\uFEFF# Portfolio export",
    "Shares,Ticker,Notes",
    "10,aapl,\"Core holding\"",
    "5,msft,",
    "3,AAPL,Duplicate lot",
    "2,bac,Bank",
    "",
  ].join("\n");

  const parsed = parsePortfolioCsv(csv);
  assert.deepEqual(parsed.headers, ["Shares", "Ticker", "Notes"]);
  assert.equal(parsed.rows.length, 4);
  assert.deepEqual(parsed.symbols, ["AAPL", "MSFT", "BAC"]);
});

test("parsePortfolioCsv supports headerless single-column symbol lists", () => {
  const parsed = parsePortfolioCsv("aapl\nmsft\n");
  assert.deepEqual(parsed.headers, []);
  assert.deepEqual(parsed.symbols, ["AAPL", "MSFT"]);
});

test("screenPortfolioSymbols batches requests, aggregates counts, and deduplicates disclaimers", async () => {
  const batches = [];
  const fetchImpl = async (_url, init) => {
    const { symbols } = JSON.parse(init.body);
    batches.push(symbols);
    return jsonResponse({
      summary: { total: symbols.length, compliant: 0, non_compliant: 0 },
      results: symbols.map((sym) => ({
        symbol: sym,
        is_compliant: sym !== "BAC",
        shariah_compliance_status: sym === "BAC" ? "non_compliant" : "compliant",
        purification_rate: sym === "AAPL" ? 0.0125 : sym === "BAC" ? null : 0,
        compliance_explanation: sym === "BAC" ? "Interest-based banking revenue > 5%" : "Passes thresholds",
      })),
      disclaimers: [DISCLAIMER],
    });
  };

  const client = new HalalTerminal({ apiKey: "ht_test", fetchImpl });
  const result = await screenPortfolioSymbols(client, ["AAPL", "MSFT", "BAC"], { batchSize: 2 });

  assert.deepEqual(batches, [["AAPL", "MSFT"], ["BAC"]]);
  assert.deepEqual(result.summary, {
    total: 3,
    compliant: 2,
    non_compliant: 1,
    insufficient_data: 0,
  });
  assert.equal(result.disclaimers.length, 1);

  const report = formatPortfolioReport(result);
  assert.match(report, /AAPL\s+compliant\s+1\.25%\s+Passes thresholds/);
  assert.match(report, /BAC\s+non_compliant\s+-\s+Interest-based banking revenue > 5%/);
  assert.match(report, /Summary: 3 screened \| 2 compliant \| 1 non-compliant \| 0 insufficient data/);
  assert.match(report, /\[religious\] Methodology-based screen, not a fatwa\./);
});

test("screenCsvFile retries transient 429 and fails fast on QuotaExceededError", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ht-csv-test-"));
  const csvPath = join(dir, "holdings.csv");
  await writeFile(csvPath, "symbol,shares\naapl,10\nbac,5\n", "utf8");

  try {
    let calls = 0;
    const sleeps = [];
    const ok = await screenCsvFile(csvPath, {
      clientOpts: {
        apiKey: "ht_test",
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return jsonResponse({ code: "RATE_LIMIT", message: "slow down" }, 429, { "Retry-After": "1" });
          }
          return jsonResponse({
            summary: { total: 2, compliant: 1, non_compliant: 1 },
            results: [
              { symbol: "AAPL", is_compliant: true, shariah_compliance_status: "compliant", purification_rate: 0 },
              { symbol: "BAC", is_compliant: false, shariah_compliance_status: "non_compliant", purification_rate: null },
            ],
            disclaimers: [DISCLAIMER],
          });
        },
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    assert.equal(calls, 2);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(ok.summary.compliant, 1);
    assert.equal(ok.summary.non_compliant, 1);

    let quotaCalls = 0;
    await assert.rejects(
      () =>
        screenCsvFile(csvPath, {
          clientOpts: {
            apiKey: "ht_test",
            fetchImpl: async () => {
              quotaCalls += 1;
              return jsonResponse({ code: "QUOTA_EXCEEDED", message: "limit hit" }, 429);
            },
          },
          sleep: async () => {},
        }),
      (err) => err instanceof QuotaExceededError,
    );
    assert.equal(quotaCalls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
