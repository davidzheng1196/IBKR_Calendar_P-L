# IBKR P&L Calendar

A local P&L calendar for Interactive Brokers accounts. It serves a browser UI and a tiny Node proxy that talks to the IBKR Client Portal Gateway running on your machine.

## What it does

- Connects to the local IBKR Client Portal Gateway.
- Lists accounts from `/portfolio/accounts`.
- Requests daily account performance from `/pa/performance`.
- Renders daily P&L in a month calendar with monthly totals, win rate, best day, and worst day.
- Falls back to demo data when IBKR is not connected.

## Run it

```powershell
node server.mjs
```

Open http://localhost:4173.

## Connect IBKR

1. Start the IBKR Client Portal Gateway, not the desktop IB Gateway / TWS API app.
2. Sign in through the gateway login flow.
3. Leave the gateway running.
4. Start this app and click `Connect IBKR`.

If the app shows `HTTP 403 - Access Denied`, open the gateway root URL first:

```text
https://localhost:5000
```

Complete the Client Portal Gateway login there, then return to the calendar and click `Connect Client Portal`.

If `https://localhost:5000/v1/api/iserver/auth/status` shows `"authenticated": true` in Chrome but the calendar still gets `403`, Chrome has the gateway session cookie but the Node server does not. Restart the app with the gateway cookie:

```powershell
$env:IBKR_COOKIE="paste the Cookie request header for localhost:5000 here"
node server.mjs
```

In Chrome DevTools, open the `Network` tab on the authenticated `localhost:5000` API request, select the request, and copy the `Cookie` request header value.

The default gateway target is:

```text
https://localhost:5000/v1/api
```

Override it if your gateway uses a different host or port:

```powershell
$env:IBKR_BASE_URL="https://localhost:5000/v1/api"
node server.mjs
```

The app does not store your IBKR username, password, session cookies, account data, or P&L history.

## IB Gateway vs Client Portal Gateway

The desktop IB Gateway / TWS API app shows a window with `Interactive Brokers API Server connected`. That gateway exposes IBKR's socket API, usually on ports such as `4001`, `4002`, `7496`, or `7497`.

This calendar uses IBKR's Client Portal Gateway because daily historical performance is exposed through the Web API endpoint `/pa/performance`. The Client Portal Gateway exposes a local HTTPS REST API, usually at `https://localhost:5000/v1/api`.

## Notes

- IBKR's local gateway commonly uses a local/self-signed TLS certificate. This app allows that by default for `localhost`. Set `IBKR_INSECURE_TLS=false` if your gateway has a trusted certificate.
- IBKR rate limits `/pa/performance`, so the app refreshes when you ask or change months instead of polling aggressively.
- Historical P&L availability depends on what IBKR returns for your account and permissions.
