# ClearDue MVP — 15-Minute Deployment Guide (with QuickBooks Online OAuth2)

Automated, relationship-safe B2B invoice recovery with **1-click QuickBooks Online sync** and instant **8% Stripe Connect** daily fee splits.

## 1. Run Locally (2 Minutes)
```bash
npm install
cp .env.example .env
npm start
```
Open `http://localhost:3000` (landing page), `/dashboard` (client dashboard with QuickBooks + Stripe Connect), and `/pay/pay-northstar-4820` (1-click debtor payment portal).

## 2. Deploy to GitHub + Render (5 Minutes)
1. Push this folder to a new GitHub repository (`cleardue-mvp`).
2. In Render, click **New + -> Blueprint**, select your repo, and Render will auto-read `render.yaml`.
3. Set `BASE_URL` to your live Render URL (e.g., `https://cleardue-app.onrender.com`).

## 3. Enable Live QuickBooks Online OAuth2 (5 Minutes)
1. Go to the **Intuit Developer Portal** (`developer.intuit.com`), create an app with the **QuickBooks Online Accounting** scope (`com.intuit.quickbooks.accounting`).
2. Under **Keys & credentials -> Redirect URIs**, add:
   `https://YOUR-RENDER-URL/api/qbo/callback`
3. Copy `Client ID` (`QBO_CLIENT_ID`) and `Client Secret` (`QBO_CLIENT_SECRET`) into Render Environment Variables.
4. Use `QBO_ENV=sandbox` while testing with Intuit's sandbox company, then switch to `QBO_ENV=production` once Intuit approves production keys.

## 4. Turn On Real Daily Money (Stripe Connect)
1. In your Stripe Dashboard, enable **Stripe Connect (Express)**.
2. Copy your live `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (listening to `/api/webhooks/stripe` for `checkout.session.completed`) into Render, and set `DEMO_MODE=false`.
3. Optional: Add `RESEND_API_KEY` to send live automated recovery emails.
