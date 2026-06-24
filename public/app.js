const state = {
  currentMonth: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
  days: [],
  source: "none",
  currency: "USD",
  selectedAccount: "",
  gatewayLoginUrl: "https://localhost:5000",
};

const elements = {
  accountSelect: document.querySelector("#accountSelect"),
  bestDay: document.querySelector("#bestDay"),
  calendar: document.querySelector("#calendar"),
  connectButton: document.querySelector("#connectButton"),
  demoButton: document.querySelector("#demoButton"),
  gatewayLoginButton: document.querySelector("#gatewayLoginButton"),
  monthLabel: document.querySelector("#monthLabel"),
  monthPnl: document.querySelector("#monthPnl"),
  nextMonth: document.querySelector("#nextMonth"),
  prevMonth: document.querySelector("#prevMonth"),
  refreshButton: document.querySelector("#refreshButton"),
  selectedDay: document.querySelector("#selectedDay"),
  sourceLabel: document.querySelector("#sourceLabel"),
  statusDot: document.querySelector("#statusDot"),
  statusText: document.querySelector("#statusText"),
  winRate: document.querySelector("#winRate"),
  worstDay: document.querySelector("#worstDay"),
};

elements.connectButton.addEventListener("click", connectIbkr);
elements.demoButton.addEventListener("click", loadDemoData);
elements.gatewayLoginButton.addEventListener("click", () => window.open(state.gatewayLoginUrl, "_blank", "noopener"));
elements.refreshButton.addEventListener("click", refreshPerformance);
elements.prevMonth.addEventListener("click", () => moveMonth(-1));
elements.nextMonth.addEventListener("click", () => moveMonth(1));
elements.accountSelect.addEventListener("change", () => {
  state.selectedAccount = elements.accountSelect.value;
  if (state.selectedAccount) refreshPerformance();
});

render();
loadConfig();
loadDemoData();

async function loadConfig() {
  try {
    const config = await getJson("/api/config");
    if (config.gatewayLoginUrl) state.gatewayLoginUrl = config.gatewayLoginUrl;
  } catch {
    // Keep the default localhost gateway URL.
  }
}

async function connectIbkr() {
  setBusy(true);
  setStatus("Checking Client Portal session", "idle");

  try {
    const status = await getJson("/api/ibkr/status");
    const authenticated = Boolean(status.authenticated || status.connected || status.ssoExpires || status.competing);

    if (!authenticated) {
      setStatus("Client Portal needs login", "bad");
      showToast("IBKR responded, but the session is not authenticated. Open the Client Portal Gateway login page, sign in, then try Connect IBKR again.");
      return;
    }

    const accounts = await getJson("/api/ibkr/accounts");
    fillAccounts(accounts);
    setStatus("Connected to Client Portal", "good");
    await refreshPerformance();
  } catch (error) {
    setStatus("Client Portal unavailable", "bad");
    showToast(error.message);
  } finally {
    setBusy(false);
  }
}

async function loadDemoData() {
  setBusy(true);
  try {
    const range = monthRange(state.currentMonth);
    const data = await getJson(`/api/performance?mode=demo&start=${range.start}&end=${range.end}`);
    applyPerformance(data);
    setStatus("Demo data loaded", "idle");
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(false);
  }
}

async function refreshPerformance() {
  if (!state.selectedAccount) {
    await loadDemoData();
    return;
  }

  setBusy(true);
  try {
    const range = monthRange(state.currentMonth);
    const params = new URLSearchParams({
      accountId: state.selectedAccount,
      start: range.start,
      end: range.end,
    });
    const data = await getJson(`/api/performance?${params}`);
    applyPerformance(data);
    setStatus("Connected to Client Portal", "good");
  } catch (error) {
    setStatus("Client Portal refresh failed", "bad");
    showToast(error.message);
  } finally {
    setBusy(false);
  }
}

function applyPerformance(data) {
  state.days = Array.isArray(data.days) ? data.days : [];
  state.source = data.source || "unknown";
  state.currency = data.currency || "USD";
  render();
}

function fillAccounts(accounts) {
  elements.accountSelect.innerHTML = "";

  if (!accounts.length) {
    const option = new Option("No accounts returned", "");
    elements.accountSelect.add(option);
    state.selectedAccount = "";
    return;
  }

  for (const account of accounts) {
    const label = [account.displayName || account.id, account.currency, account.type].filter(Boolean).join(" - ");
    elements.accountSelect.add(new Option(label, account.id));
  }

  state.selectedAccount = accounts[0].id;
  elements.accountSelect.value = state.selectedAccount;
}

function moveMonth(offset) {
  state.currentMonth = new Date(state.currentMonth.getFullYear(), state.currentMonth.getMonth() + offset, 1);
  if (state.selectedAccount) {
    refreshPerformance();
  } else {
    loadDemoData();
  }
}

function render() {
  const monthFormatter = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
  elements.monthLabel.textContent = monthFormatter.format(state.currentMonth);

  const daysByDate = new Map(state.days.map((day) => [day.date, day]));
  const gridDates = buildCalendarDates(state.currentMonth);
  const today = isoDate(new Date());

  elements.calendar.innerHTML = "";
  for (const date of gridDates) {
    const iso = isoDate(date);
    const data = daysByDate.get(iso);
    const button = document.createElement(data ? "button" : "div");
    button.className = dayClassName(date, data, today);

    const number = document.createElement("span");
    number.className = "date-number";
    number.textContent = date.getDate();
    button.append(number);

    const pnl = document.createElement("span");
    pnl.className = "pnl";
    pnl.textContent = data?.pnl == null ? "" : money(data.pnl, state.currency);
    button.append(pnl);

    const returnText = document.createElement("span");
    returnText.className = "return";
    returnText.textContent = data?.returnPct == null ? "" : `${numberText(data.returnPct)}%`;
    button.append(returnText);

    if (data) {
      button.type = "button";
      button.ariaLabel = `${iso}: ${money(data.pnl ?? 0, state.currency)}`;
      button.addEventListener("click", () => selectDay(data));
    }

    elements.calendar.append(button);
  }

  renderSummary();
}

function renderSummary() {
  const monthDays = state.days.filter((day) => {
    const date = new Date(`${day.date}T12:00:00`);
    return date.getFullYear() === state.currentMonth.getFullYear() && date.getMonth() === state.currentMonth.getMonth();
  });
  const pnlDays = monthDays.filter((day) => Number.isFinite(day.pnl));
  const total = pnlDays.reduce((sum, day) => sum + day.pnl, 0);
  const wins = pnlDays.filter((day) => day.pnl > 0).length;
  const best = pnlDays.reduce((winner, day) => (!winner || day.pnl > winner.pnl ? day : winner), null);
  const worst = pnlDays.reduce((loser, day) => (!loser || day.pnl < loser.pnl ? day : loser), null);

  elements.monthPnl.textContent = money(total, state.currency);
  elements.winRate.textContent = pnlDays.length ? `${Math.round((wins / pnlDays.length) * 100)}%` : "0%";
  elements.bestDay.textContent = best ? `${shortDate(best.date)} ${money(best.pnl, state.currency)}` : "-";
  elements.worstDay.textContent = worst ? `${shortDate(worst.date)} ${money(worst.pnl, state.currency)}` : "-";
  elements.sourceLabel.textContent = state.source === "ibkr" ? "IBKR" : state.source === "demo" ? "Demo" : "None";
}

function selectDay(day) {
  const pieces = [
    `${longDate(day.date)}: ${money(day.pnl ?? 0, state.currency)}`,
    day.returnPct == null ? null : `${numberText(day.returnPct)}% return`,
    day.nav == null ? null : `${money(day.nav, state.currency)} NAV`,
  ].filter(Boolean);

  elements.selectedDay.textContent = pieces.join(" - ");
}

function buildCalendarDates(monthDate) {
  const first = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1);
  const start = new Date(first);
  start.setDate(first.getDate() - first.getDay());

  const dates = [];
  for (let index = 0; index < 42; index += 1) {
    const next = new Date(start);
    next.setDate(start.getDate() + index);
    dates.push(next);
  }
  return dates;
}

function dayClassName(date, data, today) {
  const classes = ["day"];
  if (date.getMonth() !== state.currentMonth.getMonth()) classes.push("outside");
  if (isoDate(date) === today) classes.push("today");
  if (data) classes.push("has-data");
  if (data?.pnl > 0) classes.push("positive");
  if (data?.pnl < 0) classes.push("negative");
  if (data && data.pnl === 0) classes.push("flat");
  return classes.join(" ");
}

function monthRange(date) {
  const start = new Date(date.getFullYear(), date.getMonth(), 1);
  const end = new Date(date.getFullYear(), date.getMonth() + 1, 0);
  return { start: isoDate(start), end: isoDate(end) };
}

async function getJson(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.detail ? ` ${typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)}` : "";
    throw new Error(`${data.error || "Request failed."}${detail}`);
  }
  return data;
}

function setBusy(isBusy) {
  for (const button of [
    elements.connectButton,
    elements.demoButton,
    elements.gatewayLoginButton,
    elements.refreshButton,
    elements.prevMonth,
    elements.nextMonth,
  ]) {
    button.disabled = isBusy;
  }
}

function setStatus(text, tone) {
  elements.statusText.textContent = text;
  elements.statusDot.className = `status-dot ${tone}`;
}

function showToast(message) {
  const existing = document.querySelector(".toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  document.body.append(toast);
  window.setTimeout(() => toast.remove(), 9000);
}

function money(value, currency) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency,
    maximumFractionDigits: Math.abs(value) >= 1000 ? 0 : 2,
  }).format(value || 0);
}

function numberText(value) {
  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 2,
    minimumFractionDigits: Math.abs(value) < 1 ? 2 : 0,
  }).format(value);
}

function shortDate(value) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(`${value}T12:00:00`));
}

function longDate(value) {
  return new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(
    new Date(`${value}T12:00:00`),
  );
}

function isoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
