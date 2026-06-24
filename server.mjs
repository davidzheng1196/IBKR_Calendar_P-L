import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");

const PORT = Number(process.env.PORT || 4173);
const IBKR_BASE_URL = process.env.IBKR_BASE_URL || "https://localhost:5000/v1/api";
const IBKR_INSECURE_TLS = process.env.IBKR_INSECURE_TLS !== "false";
const IBKR_COOKIE = process.env.IBKR_COOKIE || "";
const TWS_API_PORTS = [4001, 4002, 7496, 7497];

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
]);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    await serveStatic(url.pathname, res);
  } catch (error) {
    if (error instanceof IbkrError) {
      sendJson(res, error.statusCode || 502, {
        error: error.message,
        detail: error.detail,
      });
      return;
    }

    sendJson(res, 500, {
      error: "Unexpected server error",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
});

server.listen(PORT, () => {
  console.log(`P&L Calendar running at http://localhost:${PORT}`);
  console.log(`IBKR gateway target: ${IBKR_BASE_URL}`);
});

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/config") {
    sendJson(res, 200, {
      ibkrBaseUrl: redactLocalUrl(IBKR_BASE_URL),
      gatewayLoginUrl: gatewayRootUrl(IBKR_BASE_URL),
      hasServerCookie: Boolean(IBKR_COOKIE),
      demoAvailable: true,
      expectedGateway: "IBKR Client Portal Gateway",
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ibkr/status") {
    const status = await ibkrRequest("/iserver/auth/status");
    sendJson(res, 200, status);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ibkr/accounts") {
    const accounts = await ibkrRequest("/portfolio/accounts");
    sendJson(res, 200, normalizeAccounts(accounts));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/performance") {
    const accountId = url.searchParams.get("accountId")?.trim();
    const mode = url.searchParams.get("mode") || "ibkr";
    const start = url.searchParams.get("start") || startOfMonthIso(new Date());
    const end = url.searchParams.get("end") || todayIso();

    if (mode === "demo") {
      sendJson(res, 200, buildDemoPerformance(start, end));
      return;
    }

    if (!accountId) {
      sendJson(res, 400, { error: "Choose an IBKR account before loading performance." });
      return;
    }

    const period = periodForRange(start, end);
    const raw = await ibkrRequest("/pa/performance", {
      method: "POST",
      body: {
        acctIds: [accountId],
        freq: "D",
        period,
      },
    });

    const days = normalizePerformance(raw, accountId, start, end);
    sendJson(res, 200, {
      source: "ibkr",
      accountId,
      start,
      end,
      currency: inferCurrency(raw) || "USD",
      days,
      rawShape: describeShape(raw),
    });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

async function ibkrRequest(endpoint, options = {}) {
  const target = new URL(endpoint.replace(/^\/+/, ""), ensureTrailingSlash(IBKR_BASE_URL));
  const body = options.body ? JSON.stringify(options.body) : undefined;
  const transport = target.protocol === "http:" ? http : https;

  return new Promise((resolve, reject) => {
    const request = transport.request(
      target,
      {
        method: options.method || "GET",
        rejectUnauthorized: target.protocol === "https:" ? !IBKR_INSECURE_TLS : undefined,
        headers: {
          Accept: "application/json",
          ...(IBKR_COOKIE ? { Cookie: IBKR_COOKIE } : {}),
          ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const parsed = parseMaybeJson(text);

          if (response.statusCode < 200 || response.statusCode >= 300) {
            const detail = parsed || text;
            const gatewayLoginUrl = gatewayRootUrl(IBKR_BASE_URL);
            const hint =
              response.statusCode === 403
                ? `The gateway is authenticated in your browser, but this Node server has no access to that browser-only session. Restart the app with IBKR_COOKIE set to the localhost:5000 Cookie header, or run a browser-direct/CORS setup. Gateway login URL: ${gatewayLoginUrl}.`
                : null;
            reject(
              new IbkrError(
                `IBKR request to ${endpoint} failed with HTTP ${response.statusCode}`,
                response.statusCode,
                hint ? { response: detail, hint } : detail,
              ),
            );
            return;
          }

          resolve(parsed ?? {});
        });
      },
    );

    request.on("error", async (error) => {
      const detectedTwsPort = await findOpenLocalPort(TWS_API_PORTS);
      const twsNote = detectedTwsPort
        ? ` Detected an IB Gateway/TWS socket API on localhost:${detectedTwsPort}, but this app needs the IBKR Client Portal Gateway REST API at ${redactLocalUrl(IBKR_BASE_URL)}.`
        : "";

      reject(
        new IbkrError(
          `Could not reach IBKR Client Portal Gateway at ${redactLocalUrl(IBKR_BASE_URL)}`,
          503,
          `${error.message}.${twsNote}`,
        ),
      );
    });

    if (body) request.write(body);
    request.end();
  });
}

class IbkrError extends Error {
  constructor(message, statusCode, detail) {
    super(message);
    this.name = "IbkrError";
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

async function serveStatic(requestPath, res) {
  const cleanPath = decodeURIComponent(requestPath.split("?")[0]);
  const relativePath = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
  const filePath = path.resolve(publicDir, relativePath);

  if (!filePath.startsWith(publicDir)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "Content-Type": contentTypes.get(ext) || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  } catch {
    const fallback = await fs.readFile(path.join(publicDir, "index.html"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fallback);
  }
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

function parseMaybeJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizeAccounts(raw) {
  const list = Array.isArray(raw) ? raw : raw?.accounts || raw?.data || [];
  return list.map((account) => ({
    id: account.accountId || account.id || account.accountVan || account.account,
    displayName: account.displayName || account.accountAlias || account.accountTitle || account.accountId || account.id,
    currency: account.currency || "USD",
    type: account.type || account.tradingType || "",
  })).filter((account) => account.id);
}

function normalizePerformance(raw, accountId, start, end) {
  const rows = [];
  const startDate = new Date(`${start}T00:00:00`);
  const endDate = new Date(`${end}T23:59:59`);

  collectPerformanceRows(raw, rows);

  const daysByDate = new Map();
  for (const row of rows) {
    const date = toIsoDate(row.date);
    if (!date) continue;

    const asDate = new Date(`${date}T12:00:00`);
    if (asDate < startDate || asDate > endDate) continue;

    const value = firstFiniteNumber(row.pnl, row.value, row.amount, row.change, row.netLiquidationChange);
    const percent = firstFiniteNumber(row.percent, row.returnPct, row.returnPercent, row.changePct);
    const nav = firstFiniteNumber(row.nav, row.netAssetValue, row.netLiquidation, row.equity);

    if (value == null && percent == null && nav == null) continue;

    daysByDate.set(date, {
      date,
      pnl: value,
      returnPct: percent,
      nav,
      accountId: row.accountId || accountId,
    });
  }

  return [...daysByDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function collectPerformanceRows(node, rows) {
  if (!node || typeof node !== "object") return;

  if (Array.isArray(node)) {
    const tableRows = rowsFromColumnarArray(node);
    if (tableRows.length) {
      rows.push(...tableRows);
      return;
    }

    for (const item of node) collectPerformanceRows(item, rows);
    return;
  }

  const direct = rowFromObject(node);
  if (direct) rows.push(direct);

  const columnar = rowsFromColumnarObject(node);
  if (columnar.length) rows.push(...columnar);

  for (const value of Object.values(node)) collectPerformanceRows(value, rows);
}

function rowFromObject(object) {
  const date = pickValue(object, ["date", "day", "asOfDate", "asofDate", "reportDate", "navDate", "period"]);
  if (!date) return null;

  return {
    date,
    pnl: pickValue(object, ["pnl", "dailyPnl", "profitAndLoss", "pl", "amount", "value"]),
    value: pickValue(object, ["value", "change", "dailyChange"]),
    percent: pickValue(object, ["return", "returns", "returnPct", "returnPercent", "pct", "percent", "changePct"]),
    nav: pickValue(object, ["nav", "netAssetValue", "netLiquidation", "equity"]),
    accountId: pickValue(object, ["accountId", "acctId", "account"]),
  };
}

function rowsFromColumnarObject(object) {
  const dateSeries = pickValue(object, ["dates", "date", "days", "periods"]);
  if (!Array.isArray(dateSeries)) return [];

  const pnlSeries = pickValue(object, ["pnl", "dailyPnl", "profitAndLoss", "amounts", "values"]);
  const returnSeries = pickValue(object, ["returns", "returnPct", "returnPercent", "percent"]);
  const navSeries = pickValue(object, ["nav", "netAssetValue", "netLiquidation", "equity"]);

  return dateSeries.map((date, index) => ({
    date,
    pnl: Array.isArray(pnlSeries) ? pnlSeries[index] : undefined,
    percent: Array.isArray(returnSeries) ? returnSeries[index] : undefined,
    nav: Array.isArray(navSeries) ? navSeries[index] : undefined,
  }));
}

function rowsFromColumnarArray(items) {
  if (items.length < 2) return [];
  const [headers, ...values] = items;
  if (!Array.isArray(headers) || !headers.every((item) => typeof item === "string")) return [];

  const dateIndex = headers.findIndex((header) => /date|day|period/i.test(header));
  if (dateIndex < 0) return [];

  const pnlIndex = headers.findIndex((header) => /p.?n.?l|profit|amount|value/i.test(header));
  const pctIndex = headers.findIndex((header) => /return|percent|pct/i.test(header));
  const navIndex = headers.findIndex((header) => /nav|asset|liquidation|equity/i.test(header));

  return values.filter(Array.isArray).map((value) => ({
    date: value[dateIndex],
    pnl: pnlIndex >= 0 ? value[pnlIndex] : undefined,
    percent: pctIndex >= 0 ? value[pctIndex] : undefined,
    nav: navIndex >= 0 ? value[navIndex] : undefined,
  }));
}

function pickValue(object, keys) {
  for (const key of keys) {
    if (Object.hasOwn(object, key) && object[key] != null) return object[key];
  }

  const lowerMap = new Map(Object.keys(object).map((key) => [key.toLowerCase(), key]));
  for (const key of keys) {
    const actual = lowerMap.get(key.toLowerCase());
    if (actual && object[actual] != null) return object[actual];
  }

  return undefined;
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    const numeric = numericValue(value);
    if (numeric != null) return numeric;
  }
  return null;
}

function numericValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[$,%\s,]/g, "");
  if (!cleaned) return null;
  const numeric = Number(cleaned);
  return Number.isFinite(numeric) ? numeric : null;
}

function toIsoDate(value) {
  if (value == null) return null;
  if (typeof value === "number") {
    const text = String(value);
    if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }

  const text = String(value).trim();
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);

  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function inferCurrency(raw) {
  if (!raw || typeof raw !== "object") return null;
  const direct = pickValue(raw, ["currency", "baseCurrency", "ccy"]);
  if (typeof direct === "string") return direct;
  for (const value of Object.values(raw)) {
    const nested = inferCurrency(value);
    if (nested) return nested;
  }
  return null;
}

function buildDemoPerformance(start, end) {
  const days = [];
  const startDate = new Date(`${start}T12:00:00`);
  const endDate = new Date(`${end}T12:00:00`);
  let nav = 100000;

  for (const date = new Date(startDate); date <= endDate; date.setDate(date.getDate() + 1)) {
    const day = date.getDay();
    if (day === 0 || day === 6) continue;

    const wave = Math.sin(date.getDate() * 1.7) * 420;
    const drift = Math.cos(date.getDate() * 0.61) * 180;
    const pnl = Math.round(wave + drift);
    nav += pnl;
    days.push({
      date: date.toISOString().slice(0, 10),
      pnl,
      returnPct: Number(((pnl / Math.max(nav - pnl, 1)) * 100).toFixed(2)),
      nav: Math.round(nav),
      accountId: "DEMO",
    });
  }

  return {
    source: "demo",
    accountId: "DEMO",
    start,
    end,
    currency: "USD",
    days,
  };
}

function periodForRange(start, end) {
  const days = Math.max(1, Math.ceil((new Date(end) - new Date(start)) / 86400000) + 1);
  if (days <= 7) return "1W";
  if (days <= 31) return "1M";
  if (days <= 92) return "3M";
  if (days <= 183) return "6M";
  if (days <= 366) return "1Y";
  return "2Y";
}

function startOfMonthIso(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1).toISOString().slice(0, 10);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function ensureTrailingSlash(value) {
  return value.endsWith("/") ? value : `${value}/`;
}

function redactLocalUrl(value) {
  return value.replace(/\/\/([^/@]+)@/, "//");
}

function describeShape(value) {
  if (Array.isArray(value)) return `array:${value.length}`;
  if (value && typeof value === "object") return `object:${Object.keys(value).slice(0, 8).join(",")}`;
  return typeof value;
}

function gatewayRootUrl(value) {
  const url = new URL(value);
  return `${url.protocol}//${url.host}`;
}

async function findOpenLocalPort(ports) {
  for (const port of ports) {
    if (await canConnectToPort(port)) return port;
  }
  return null;
}

function canConnectToPort(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(400);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}
