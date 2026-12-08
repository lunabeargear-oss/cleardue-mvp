require('dotenv').config();
const express = require('express');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const Stripe = require('stripe');
const { readDb, writeDb } = require('./lib/db');
const { getNextTouch, formatMoney } = require('./lib/templates');
const qbo = require('./lib/qbo');
const messaging = require('./lib/messaging');

const app = express();
const PORT = process.env.PORT || 3000;
const DEMO_MODE = process.env.DEMO_MODE !== 'false';
const stripe = process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_SECRET_KEY.includes('replace_me')
  ? Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

// Raw body needed for Stripe webhooks
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(200).json({ received: true, mode: 'demo' });
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const invoiceId = session.metadata && session.metadata.invoiceId;
    const plan = (session.metadata && session.metadata.plan) || 'full';
    if (invoiceId) {
      markInvoicePaid(invoiceId, plan);
    }
  }
  res.json({ received: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function getBaseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

function markInvoicePaid(invoiceId, plan = 'full') {
  const db = readDb();
  const inv = db.invoices.find(i => i.id === invoiceId);
  if (!inv || inv.status === 'paid') return inv;
  const feeBps = db.merchant.feeBps || 800;
  const feeCents = Math.round((inv.amountCents * feeBps) / 10000);
  inv.status = 'paid';
  inv.daysOverdue = 0;
  inv.paidAt = new Date().toISOString();
  inv.paymentPlan = plan;
  inv.feeCollectedCents = feeCents;
  db.activity.unshift({
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    type: 'payment',
    message: `${inv.customerName} paid ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}, ${plan}). ClearDue ${(feeBps / 100).toFixed(1)}% fee (${formatMoney(feeCents)}) split automatically. Reminders paused.`
  });
  writeDb(db);
  return inv;
}

// Page routes
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/pay/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pay.html')));

// API: Dashboard State (redacts OAuth secrets)
app.get('/api/state', (req, res) => {
  const db = readDb();
  const overdue = db.invoices.filter(i => i.status !== 'paid');
  const paid = db.invoices.filter(i => i.status === 'paid');
  const totalOverdueCents = overdue.reduce((s, i) => s + i.amountCents, 0);
  const totalRecoveredCents = paid.reduce((s, i) => s + i.amountCents, 0);
  const totalFeeCents = paid.reduce((s, i) => s + (i.feeCollectedCents || 0), 0);
  res.json({
    demoMode: DEMO_MODE || !stripe,
    qboConfigured: qbo.isQboConfigured(),
    merchant: {
      id: db.merchant.id,
      companyName: db.merchant.companyName,
      email: db.merchant.email,
      stripeAccountId: db.merchant.stripeAccountId,
      stripeConnected: db.merchant.stripeConnected,
      feeBps: db.merchant.feeBps,
      qbo: {
        connected: Boolean(db.merchant.qbo && db.merchant.qbo.connected),
        mode: db.merchant.qbo ? db.merchant.qbo.mode : null,
        realmId: db.merchant.qbo ? db.merchant.qbo.realmId : null,
        lastSyncAt: db.merchant.qbo ? db.merchant.qbo.lastSyncAt : null
      }
    },
    metrics: {
      totalOverdueCents,
      totalRecoveredCents,
      totalFeeCents,
      overdueCount: overdue.length,
      paidCount: paid.length
    },
    invoices: db.invoices,
    activity: db.activity.slice(0, 25)
  });
});

// API: QuickBooks Online OAuth2 — Step 1 (Start Connect)
app.get('/api/qbo/connect', (req, res) => {
  const db = readDb();
  const baseUrl = getBaseUrl(req);
  if (qbo.isQboConfigured() && !DEMO_MODE) {
    const state = qbo.generateState();
    db.merchant.qbo.oauthState = state;
    writeDb(db);
    const redirectUri = `${baseUrl}/api/qbo/callback`;
    return res.redirect(qbo.getAuthUrl(redirectUri, state));
  }

  // Demo Mode instant QuickBooks Online connect
  db.merchant.qbo = {
    connected: true,
    mode: 'demo',
    realmId: '9341452890123456',
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    oauthState: null,
    lastSyncAt: null
  };
  db.activity.unshift({
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    type: 'qbo',
    message: 'QuickBooks Online connected (Demo Sandbox). Ready for 1-click overdue invoice sync.'
  });
  writeDb(db);
  res.redirect('/dashboard?qbo=connected');
});

// API: QuickBooks Online OAuth2 — Step 2 (Callback)
app.get('/api/qbo/callback', async (req, res) => {
  const { code, state, realmId, error } = req.query;
  if (error) return res.redirect(`/dashboard?qbo_error=${encodeURIComponent(error)}`);

  const db = readDb();
  if (!state || state !== db.merchant.qbo.oauthState) {
    return res.status(400).send('Invalid QuickBooks OAuth state parameter.');
  }
  if (!code || !realmId) {
    return res.status(400).send('Missing code or realmId from QuickBooks OAuth callback.');
  }

  try {
    const redirectUri = `${getBaseUrl(req)}/api/qbo/callback`;
    const tokens = await qbo.exchangeCodeForTokens(String(code), redirectUri);
    db.merchant.qbo = {
      connected: true,
      mode: process.env.QBO_ENV || 'sandbox',
      realmId: String(realmId),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      oauthState: null,
      lastSyncAt: null
    };
    db.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'qbo',
      message: `QuickBooks Online connected (Realm ${realmId}). Ready for 1-click overdue invoice sync.`
    });
    writeDb(db);
    res.redirect('/dashboard?qbo=connected');
  } catch (err) {
    res.redirect(`/dashboard?qbo_error=${encodeURIComponent(err.message)}`);
  }
});

// API: QuickBooks Online — 1-Click Sync Overdue Invoices
app.post('/api/qbo/sync', async (req, res) => {
  const db = readDb();
  if (!db.merchant.qbo || !db.merchant.qbo.connected) {
    return res.status(400).json({ error: 'QuickBooks Online is not connected yet.' });
  }

  try {
    let fetched = [];
    if (db.merchant.qbo.mode === 'demo' || !qbo.isQboConfigured()) {
      fetched = qbo.getDemoQboOverdueInvoices();
    } else {
      let { accessToken, refreshToken, expiresAt, realmId } = db.merchant.qbo;
      if (!accessToken || Date.now() >= (expiresAt || 0)) {
        const refreshed = await qbo.refreshAccessToken(refreshToken);
        accessToken = refreshed.accessToken;
        db.merchant.qbo.accessToken = refreshed.accessToken;
        db.merchant.qbo.refreshToken = refreshed.refreshToken;
        db.merchant.qbo.expiresAt = refreshed.expiresAt;
      }
      fetched = await qbo.fetchOverdueInvoices(accessToken, realmId);
    }

    const existingQboIds = new Set(db.invoices.filter(i => i.qboInvoiceId).map(i => String(i.qboInvoiceId)));
    let importedCount = 0;
    let skippedCount = 0;

    for (const item of fetched) {
      if (existingQboIds.has(String(item.qboInvoiceId))) {
        skippedCount++;
        continue;
      }
      const inv = {
        id: 'inv_' + uuidv4().slice(0, 8),
        token: 'pay-' + uuidv4().slice(0, 10),
        source: 'quickbooks',
        qboInvoiceId: String(item.qboInvoiceId),
        invoiceNumber: item.invoiceNumber,
        customerName: item.customerName,
        customerEmail: item.customerEmail,
        customerPhone: item.customerPhone,
        amountCents: item.amountCents,
        daysOverdue: item.daysOverdue,
        status: 'overdue',
        touchCount: 0,
        lastNudgeAt: null,
        paidAt: null,
        paymentPlan: null,
        feeCollectedCents: 0
      };
      db.invoices.unshift(inv);
      existingQboIds.add(inv.qboInvoiceId);
      importedCount++;
    }

    db.merchant.qbo.lastSyncAt = new Date().toISOString();
    db.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'qbo',
      message: `QuickBooks sync complete: imported ${importedCount} overdue invoice(s) (${skippedCount} already synced).`
    });
    writeDb(db);

    res.json({ importedCount, skippedCount, totalFetched: fetched.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Disconnect QuickBooks
app.post('/api/qbo/disconnect', (req, res) => {
  const db = readDb();
  db.merchant.qbo = {
    connected: false,
    mode: null,
    realmId: null,
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    oauthState: null,
    lastSyncAt: null
  };
  db.activity.unshift({
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    type: 'qbo',
    message: 'QuickBooks Online disconnected.'
  });
  writeDb(db);
  res.json({ disconnected: true });
});

// API: Connect Stripe Express
app.post('/api/connect/onboard', async (req, res) => {
  const db = readDb();
  const baseUrl = getBaseUrl(req);
  if (stripe && !DEMO_MODE) {
    try {
      let accountId = db.merchant.stripeAccountId;
      if (!accountId) {
        const account = await stripe.accounts.create({
          type: 'express',
          email: db.merchant.email,
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } }
        });
        accountId = account.id;
        db.merchant.stripeAccountId = accountId;
        writeDb(db);
      }
      const link = await stripe.accountLinks.create({
        account: accountId,
        refresh_url: `${baseUrl}/dashboard`,
        return_url: `${baseUrl}/dashboard?connected=1`,
        type: 'account_onboarding'
      });
      return res.json({ url: link.url, accountId });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  db.merchant.stripeAccountId = 'acct_demo_cleardue_01';
  db.merchant.stripeConnected = true;
  db.activity.unshift({
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    type: 'connect',
    message: 'Stripe Connect Express linked (Demo Mode). Automatic 8.0% daily fee splits enabled.'
  });
  writeDb(db);
  res.json({ connected: true, accountId: db.merchant.stripeAccountId, mode: 'demo' });
});

// API: Create Invoice
app.post('/api/invoices', (req, res) => {
  const { invoiceNumber, customerName, customerEmail, customerPhone, amountDollars, daysOverdue } = req.body;
  if (!invoiceNumber || !customerName || !amountDollars) {
    return res.status(400).json({ error: 'invoiceNumber, customerName, and amountDollars are required.' });
  }
  const db = readDb();
  const inv = {
    id: 'inv_' + uuidv4().slice(0, 8),
    token: 'pay-' + uuidv4().slice(0, 10),
    source: 'manual',
    qboInvoiceId: null,
    invoiceNumber: String(invoiceNumber).trim(),
    customerName: String(customerName).trim(),
    customerEmail: String(customerEmail || '').trim(),
    customerPhone: String(customerPhone || '').trim(),
    amountCents: Math.round(Number(amountDollars) * 100),
    daysOverdue: Math.max(1, Number(daysOverdue || 15)),
    status: 'overdue',
    touchCount: 0,
    lastNudgeAt: null,
    paidAt: null,
    paymentPlan: null,
    feeCollectedCents: 0
  };
  db.invoices.unshift(inv);
  db.activity.unshift({
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    type: 'import',
    message: `Imported ${inv.invoiceNumber} for ${inv.customerName} (${formatMoney(inv.amountCents)}, ${inv.daysOverdue}d overdue).`
  });
  writeDb(db);
  res.status(201).json(inv);
});

// API: Send Next Polite Recovery Nudge
app.post('/api/invoices/:id/send-nudge', async (req, res) => {
  const db = readDb();
  const inv = db.invoices.find(i => i.id === req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.status === 'paid') return res.status(400).json({ error: 'Invoice already paid' });

  const template = getNextTouch(inv.touchCount);
  const payUrl = `${getBaseUrl(req)}/pay/${inv.token}`;
  const subject = template.subject(inv, db.merchant);
  const emailBody = template.email(inv, db.merchant, payUrl);
  const smsBody = template.sms(inv, db.merchant, payUrl);

  let emailResult = { note: 'Email skipped (no email on invoice)' };
  let mobileResult = { note: 'SMS/RCS skipped (no phone on invoice)', rcsCard: messaging.buildRcsCardPayload(inv, db.merchant, payUrl), smsFallback: smsBody };

  try {
    emailResult = await messaging.sendEmail({ to: inv.customerEmail, subject, text: emailBody });
  } catch (e) {
    emailResult = { sent: false, note: `Email error: ${e.message}` };
  }

  try {
    mobileResult = await messaging.sendTwilioRcsOrSms({
      to: inv.customerPhone,
      smsBody,
      inv,
      merchant: db.merchant,
      payUrl
    });
  } catch (e) {
    mobileResult = { sent: false, note: `Twilio error: ${e.message}`, rcsCard: messaging.buildRcsCardPayload(inv, db.merchant, payUrl), smsFallback: smsBody };
  }

  const deliveryNote = `${emailResult.note} · ${mobileResult.note}`;

  inv.touchCount = Math.min(5, inv.touchCount + 1);
  inv.lastNudgeAt = new Date().toISOString();
  db.activity.unshift({
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    type: 'nudge',
    message: `Touch #${inv.touchCount} (${template.label}) dispatched to ${inv.customerName} for ${inv.invoiceNumber}. ${deliveryNote}`
  });
  writeDb(db);

  res.json({
    invoice: inv,
    preview: {
      label: template.label,
      subject,
      emailBody,
      smsBody,
      rcsCard: mobileResult.rcsCard,
      payUrl
    },
    delivery: { email: emailResult, mobile: mobileResult },
    deliveryNote
  });
});

// API: Fetch Invoice by Public Pay Token
app.get('/api/pay/:token', (req, res) => {
  const db = readDb();
  const inv = db.invoices.find(i => i.token === req.params.token);
  if (!inv) return res.status(404).json({ error: 'Payment link not found' });
  res.json({
    invoice: inv,
    merchant: {
      companyName: db.merchant.companyName,
      email: db.merchant.email
    }
  });
});

// API: Create Checkout Session (Stripe Connect 8% Fee Split or Demo Instant Pay)
app.post('/api/pay/:token/checkout', async (req, res) => {
  const { plan = 'full' } = req.body || {};
  const db = readDb();
  const inv = db.invoices.find(i => i.token === req.params.token);
  if (!inv) return res.status(404).json({ error: 'Payment link not found' });
  if (inv.status === 'paid') return res.json({ alreadyPaid: true, invoice: inv });

  const chargeAmount = plan === 'installments_3' ? Math.ceil(inv.amountCents / 3) : inv.amountCents;
  const feeBps = db.merchant.feeBps || 800;
  const appFee = Math.round((chargeAmount * feeBps) / 10000);
  const baseUrl = getBaseUrl(req);

  if (stripe && !DEMO_MODE && db.merchant.stripeAccountId) {
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card', 'us_bank_account'],
        line_items: [{
          price_data: {
            currency: 'usd',
            unit_amount: chargeAmount,
            product_data: {
              name: `${db.merchant.companyName} — Invoice ${inv.invoiceNumber}`,
              description: plan === 'installments_3' ? 'Installment 1 of 3 (ClearDue Plan)' : 'Full Invoice Settlement'
            }
          },
          quantity: 1
        }],
        payment_intent_data: {
          application_fee_amount: appFee,
          transfer_data: { destination: db.merchant.stripeAccountId }
        },
        metadata: { invoiceId: inv.id, plan },
        success_url: `${baseUrl}/pay/${inv.token}?paid=1`,
        cancel_url: `${baseUrl}/pay/${inv.token}`
      });
      return res.json({ checkoutUrl: session.url });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  const updated = markInvoicePaid(inv.id, plan);
  res.json({ demoPaid: true, invoice: updated });
});

app.listen(PORT, () => {
  console.log(`ClearDue MVP running on http://localhost:${PORT} (demoMode=${DEMO_MODE || !stripe})`);
});
