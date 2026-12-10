#!/usr/bin/env node
/**
 * Amazon Price Tracker powered by BetterFetch (zero dependencies, Node 20+).
 *
 * Reads targets.json, fetches structured Amazon product data via POST /api/v1/scrape,
 * updates data/latest.json + data/history.csv, writes a GitHub Actions Job Summary,
 * and optionally sends Slack/Discord webhook alerts on price targets or restocks.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const TARGETS_PATH = resolve(ROOT, "targets.json");
const DATA_DIR = resolve(ROOT, "data");
const LATEST_PATH = join(DATA_DIR, "latest.json");
const HISTORY_PATH = join(DATA_DIR, "history.csv");

const CSV_HEADER =
  "timestamp,asin,name,geo,price,price_value,currency,in_stock,availability,url\n";

export function loadDotEnv(filePath = join(ROOT, ".env")) {
  if (!existsSync(filePath)) return;
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function resolveApiKey() {
  const fromEnv = process.env.BETTERFETCH_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const credFile = join(homedir(), ".betterfetch", "credentials.json");
  if (!existsSync(credFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(credFile, "utf8"));
    return typeof parsed?.apiKey === "string" && parsed.apiKey.trim()
      ? parsed.apiKey.trim()
      : null;
  } catch {
    return null;
  }
}

export function csvEscape(value) {
  if (value === null || value === undefined) return "";
  const str = String(value);
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function formatCsvRow(record) {
  return (
    [
      record.fetchedAt,
      record.asin ?? "",
      record.name ?? "",
      record.geoUsed ?? record.geo ?? "",
      record.price ?? "",
      record.priceValue ?? "",
      record.currency ?? "",
      record.inStock ?? "",
      record.availability ?? "",
      record.url ?? "",
    ]
      .map(csvEscape)
      .join(",") + "\n"
  );
}

export function evaluateAlerts(target, current, previous) {
  const alerts = [];
  if (!current.ok) return alerts;

  if (
    typeof target.targetPrice === "number" &&
    typeof current.priceValue === "number" &&
    current.priceValue <= target.targetPrice
  ) {
    const prevWasAbove =
      !previous || typeof previous.priceValue !== "number" || previous.priceValue > target.targetPrice;
    if (prevWasAbove || previous.priceValue !== current.priceValue) {
      alerts.push(
        `Price target hit: ${target.name} is ${current.price ?? current.priceValue} ` +
          `(target <= ${target.targetPrice} ${current.currency ?? ""})`.trim()
      );
    }
  }

  if (target.alertOnRestock && previous?.inStock === false && current.inStock === true) {
    alerts.push(`Back in stock: ${target.name} (${current.price ?? "check price"})`);
  }

  return alerts;
}

export async function scrapeTarget(target, { apiKey, apiBaseUrl, timeoutMs = 60_000 }) {
  const payload = {
    url: target.url,
    formats: ["structured"],
    timeout: timeoutMs,
    ...(target.geo ? { geo: target.geo } : {}),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetch(`${apiBaseUrl}/api/v1/scrape`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "X-Betterfetch-Client": "starter/amazon-price-tracker",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs + 15_000),
    });

    if (resp.status === 429 && attempt === 0) {
      const retryAfter = Math.min(30, Math.max(2, Number(resp.headers.get("retry-after")) || 5));
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      continue;
    }

    const body = await resp.json().catch(() => ({ success: false, error: `HTTP ${resp.status}` }));
    const creditsUsed = Number(resp.headers.get("x-betterfetch-credits-used") ?? body.creditsUsed ?? 0);
    const creditsRemainingHeader = resp.headers.get("x-betterfetch-credits-remaining");
    const creditsRemaining =
      creditsRemainingHeader !== null
        ? Number(creditsRemainingHeader)
        : typeof body.creditsRemaining === "number"
          ? body.creditsRemaining
          : null;

    if (resp.status === 402) {
      const detail = body.detail ?? body;
      return {
        ok: false,
        creditsExhausted: true,
        errorCode: "credits_exhausted",
        error: detail.error || "Credit balance exhausted",
        upgradeUrl: detail.upgradeUrl || "https://betterfetch.co/dashboard?tab=billing",
        creditsUsed: 0,
        creditsRemaining: 0,
      };
    }

    if (!resp.ok || !body.success) {
      return {
        ok: false,
        errorCode: body.errorCode || `http_${resp.status}`,
        error: body.error || body.detail || `Request failed (HTTP ${resp.status})`,
        creditsUsed,
        creditsRemaining,
      };
    }

    const s = body.data?.structured ?? {};
    return {
      ok: true,
      asin: s.asin ?? null,
      title: s.title ?? null,
      price: s.price ?? null,
      priceValue: typeof s.priceValue === "number" ? s.priceValue : null,
      currency: s.currency ?? null,
      availability: s.availability ?? null,
      inStock: typeof s.inStock === "boolean" ? s.inStock : null,
      geoUsed: body.geoUsed ?? target.geo ?? null,
      creditsUsed,
      creditsRemaining,
    };
  }

  return { ok: false, errorCode: "rate_limited", error: "Rate limited after retry", creditsUsed: 0, creditsRemaining: null };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  let stopEarly = false;

  async function next() {
    while (!stopEarly) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const res = await worker(items[idx], idx);
      results[idx] = res;
      if (res?.creditsExhausted) {
        stopEarly = true;
        return;
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

async function sendWebhookAlerts(webhookUrl, alerts) {
  if (!webhookUrl || alerts.length === 0) return;
  const text = `BetterFetch Amazon Price Alerts:\n${alerts.map((a) => `• ${a}`).join("\n")}`;
  const resp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, content: text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) {
    console.warn(`Alert webhook returned HTTP ${resp.status}`);
  }
}

function writeJobSummary(records, alerts, { creditsUsed, creditsRemaining }) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const rows = records.map((r) => {
    const status = r.ok ? (r.inStock === false ? "Out of stock" : "In stock") : `Error: ${r.errorCode}`;
    const price = r.ok ? (r.price ?? "—") : "—";
    const delta =
      typeof r.priceDelta === "number" && r.priceDelta !== 0
        ? `${r.priceDelta > 0 ? "+" : ""}${r.priceDelta.toFixed(2)}`
        : "—";
    return `| ${r.name} | \`${r.asin ?? "—"}\` | ${price} | ${delta} | ${status} |`;
  });

  const md = [
    "## Amazon Price Tracker Run",
    "",
    "| Product | ASIN | Price | Change | Status |",
    "|---|---|---:|---:|---|",
    ...rows,
    "",
    `**Credits used:** ${creditsUsed}` +
      (creditsRemaining !== null ? ` · **Remaining:** ${creditsRemaining}` : ""),
    ...(alerts.length ? ["", "### Alerts", ...alerts.map((a) => `- ${a}`)] : []),
    "",
  ].join("\n");

  appendFileSync(summaryPath, md, "utf8");
}

export async function main() {
  loadDotEnv();

  const apiKey = resolveApiKey();
  if (!apiKey) {
    console.error(
      "Missing BETTERFETCH_API_KEY. Set it in .env, GitHub Secrets, or run `npx -y @betterfetch/mcp login`."
    );
    process.exitCode = 1;
    return;
  }

  const apiBaseUrl = (process.env.BETTERFETCH_API_URL || "https://betterfetch.co").replace(/\/$/, "");
  const concurrency = Math.max(1, Math.min(10, Number(process.env.BETTERFETCH_CONCURRENCY) || 3));
  const targets = JSON.parse(readFileSync(TARGETS_PATH, "utf8"));

  const previousByUrl = new Map();
  if (existsSync(LATEST_PATH)) {
    try {
      const prev = JSON.parse(readFileSync(LATEST_PATH, "utf8"));
      for (const item of prev.products ?? []) {
        previousByUrl.set(item.url, item);
      }
    } catch {
      // Ignore malformed previous snapshot
    }
  }

  const fetchedAt = new Date().toISOString();
  let totalCreditsUsed = 0;
  let lastCreditsRemaining = null;
  const alerts = [];

  console.log(`Fetching ${targets.length} Amazon product(s) via ${apiBaseUrl} (concurrency=${concurrency})...`);

  const rawResults = await runPool(targets, concurrency, async (target) => {
    try {
      return await scrapeTarget(target, { apiKey, apiBaseUrl });
    } catch (err) {
      return {
        ok: false,
        errorCode: "network_error",
        error: err instanceof Error ? err.message : String(err),
        creditsUsed: 0,
        creditsRemaining: null,
      };
    }
  });

  mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(HISTORY_PATH)) {
    writeFileSync(HISTORY_PATH, CSV_HEADER, "utf8");
  }

  const records = [];
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const res = rawResults[i] ?? {
      ok: false,
      errorCode: "skipped",
      error: "Skipped after credit exhaustion",
      creditsUsed: 0,
      creditsRemaining: 0,
    };

    totalCreditsUsed += res.creditsUsed ?? 0;
    if (typeof res.creditsRemaining === "number") {
      lastCreditsRemaining = res.creditsRemaining;
    }

    const prev = previousByUrl.get(target.url);
    const priceDelta =
      res.ok && typeof res.priceValue === "number" && typeof prev?.priceValue === "number"
        ? Number((res.priceValue - prev.priceValue).toFixed(2))
        : null;

    const record = {
      name: target.name,
      url: target.url,
      geo: target.geo ?? null,
      targetPrice: target.targetPrice ?? null,
      fetchedAt,
      ...res,
      priceDelta,
    };
    records.push(record);

    if (res.ok) {
      appendFileSync(HISTORY_PATH, formatCsvRow(record), "utf8");
      const targetAlerts = evaluateAlerts(target, record, prev);
      alerts.push(...targetAlerts);
      console.log(
        `  ✓ ${target.name}: ${record.price ?? "N/A"} (${record.inStock === false ? "out of stock" : "in stock"})`
      );
    } else {
      console.warn(`  ✗ ${target.name}: [${res.errorCode}] ${res.error}`);
      if (res.creditsExhausted) {
        console.error(`Credits exhausted. Upgrade at ${res.upgradeUrl}`);
      }
    }
  }

  writeFileSync(
    LATEST_PATH,
    JSON.stringify(
      {
        updatedAt: fetchedAt,
        creditsUsed: totalCreditsUsed,
        creditsRemaining: lastCreditsRemaining,
        products: records,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  await sendWebhookAlerts(process.env.ALERT_WEBHOOK_URL?.trim(), alerts);
  writeJobSummary(records, alerts, {
    creditsUsed: totalCreditsUsed,
    creditsRemaining: lastCreditsRemaining,
  });

  console.log(
    `Done. ${records.filter((r) => r.ok).length}/${records.length} succeeded · ` +
      `${totalCreditsUsed} credit(s) used` +
      (lastCreditsRemaining !== null ? ` · ${lastCreditsRemaining} remaining` : "")
  );

  if (records.every((r) => !r.ok)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
