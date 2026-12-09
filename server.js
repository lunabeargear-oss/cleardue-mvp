require('dotenv').config();
const express = require('express');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const Stripe = require('stripe');
const db = require('./lib/db');
const auth = require('./lib/auth');
const { getNextTouch, formatMoney } = require('./lib/templates');
const qbo = require('./lib/qbo');
const messaging = require('./lib/messaging');

const app = express();
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const DEMO_MODE = process.env.DEMO_MODE !== 'false';
const stripe = process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_SECRET_KEY.includes('replace_me')
  ? Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

// Raw body needed for Stripe webhooks
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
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
    const userId = session.metadata && session.metadata.userId;
    const plan = (session.metadata && session.metadata.plan) || 'full';
    if (invoiceId) {
      await db.markInvoicePaid(invoiceId, plan, userId || null);
    }
  }
  res.json({ received: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

function getBaseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

async function getAuthenticatedUser(req) {
  const userId = auth.getSessionUserId(req);
  if (!userId) return null;
  return db.findUserById(userId);
}

async function requireAuthPage(req, res, next) {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) return res.redirect('/login');
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

async function requireAuthApi(req, res, next) {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

// Health check
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    storage: db.getStorageMode(),
    multiTenant: true,
    demoMode: DEMO_MODE || !stripe
  });
});

// Page routes
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.get('/login', async (req, res) => {
  const user = await getAuthenticatedUser(req);
  if (user) return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/signup', async (req, res) => {
  const user = await getAuthenticatedUser(req);
  if (user) return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'public', 'signup.html'));
});

app.get('/dashboard', requireAuthPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.get('/pay/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pay.html'));
});

// Auth API routes
app.post('/api/auth/signup', async (req, res) => {
  try {
    const { companyName, email, password } = req.body || {};
    const cleanCompany = String(companyName || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPass = String(password || '');

    if (!cleanCompany || cleanCompany.length < 2) {
      return res.status(400).json({ error: 'Please enter your company name.' });
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid work email address.' });
    }
    if (cleanPass.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    const passwordHash = auth.hashPassword(cleanPass);
    const user = await db.createUser({
      companyName: cleanCompany,
      email: cleanEmail,
      passwordHash
    });

    auth.setSessionCookie(req, res, user.id);
    res.status(201).json({
      user: {
        id: user.id,
        email: user.email,
        companyName: user.merchant.companyName
      }
    });
  } catch (err) {
    if (err.code === 'DUPLICATE_EMAIL') {
      return res.status(409).json({ error: err.message });
    }
    res.status(500).json({ error: 'Could not create account. Please try again.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPass = String(password || '');

    if (!cleanEmail || !cleanPass) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const user = await db.findUserByEmail(cleanEmail);
    if (!user || !auth.verifyPassword(cleanPass, user.passwordHash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    auth.setSessionCookie(req, res, user.id);
    res.json({
      user: {
        id: user.id,
        email: user.email,
        companyName: user.merchant.companyName
      }
    });
  } catch {
    res.status(500).json({ error: 'Sign-in failed. Please try again.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  auth.clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuthApi, (req, res) => {
  res.json({
    authenticated: true,
    user: {
      id: req.user.id,
      email: req.user.email,
      companyName: req.user.merchant.companyName
    }
  });
});

// API: Client-Scoped Dashboard State (redacts OAuth secrets)
app.get('/api/state', requireAuthApi, async (req, res) => {
  const user = req.user;
  const overdue = user.invoices.filter(i => i.status !== 'paid');
  const paid = user.invoices.filter(i => i.status === 'paid');
  const totalOverdueCents = overdue.reduce((s, i) => s + i.amountCents, 0);
  const totalRecoveredCents = paid.reduce((s, i) => s + i.amountCents, 0);
  const totalFeeCents = paid.reduce((s, i) => s + (i.feeCollectedCents || 0), 0);
  res.json({
    demoMode: DEMO_MODE || !stripe,
    qboConfigured: qbo.isQboConfigured(),
    storage: db.getStorageMode(),
    user: {
      id: user.id,
      email: user.email
    },
    merchant: {
      id: user.merchant.id,
      companyName: user.merchant.companyName,
      email: user.merchant.email,
      stripeAccountId: user.merchant.stripeAccountId,
      stripeConnected: user.merchant.stripeConnected,
      feeBps: user.merchant.feeBps,
      qbo: {
        connected: Boolean(user.merchant.qbo && user.merchant.qbo.connected),
        mode: user.merchant.qbo ? user.merchant.qbo.mode : null,
        realmId: user.merchant.qbo ? user.merchant.qbo.realmId : null,
        lastSyncAt: user.merchant.qbo ? user.merchant.qbo.lastSyncAt : null
      }
    },
    metrics: {
      totalOverdueCents,
      totalRecoveredCents,
      totalFeeCents,
      overdueCount: overdue.length,
      paidCount: paid.length
    },
    invoices: user.invoices,
    activity: user.activity.slice(0, 25)
  });
});

// API: QuickBooks Online OAuth2 — Step 1 (Start Connect, per-client)
app.get('/api/qbo/connect', requireAuthPage, async (req, res) => {
  const baseUrl = getBaseUrl(req);
  if (qbo.isQboConfigured() && !DEMO_MODE) {
    const state = `${req.user.id}.${qbo.generateState()}`;
    await db.updateUser(req.user.id, user => {
      user.merchant.qbo.oauthState = state;
    });
    const redirectUri = `${baseUrl}/api/qbo/callback`;
    return res.redirect(qbo.getAuthUrl(redirectUri, state));
  }

  // Demo Mode instant QuickBooks Online connect for this client only
  await db.updateUser(req.user.id, user => {
    user.merchant.qbo = {
      connected: true,
      mode: 'demo',
      realmId: '9341452890123456',
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      oauthState: null,
      lastSyncAt: null
    };
    user.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'qbo',
      message: 'QuickBooks Online connected (Demo Sandbox). Ready for 1-click overdue invoice sync.'
    });
  });
  res.redirect('/dashboard?qbo=connected');
});

// API: QuickBooks Online OAuth2 — Step 2 (Callback)
app.get('/api/qbo/callback', requireAuthPage, async (req, res) => {
  const { code, state, realmId, error } = req.query;
  if (error) return res.redirect(`/dashboard?qbo_error=${encodeURIComponent(error)}`);

  if (!state || state !== req.user.merchant.qbo.oauthState) {
    return res.status(400).send('Invalid QuickBooks OAuth state parameter.');
  }
  if (!code || !realmId) {
    return res.status(400).send('Missing code or realmId from QuickBooks OAuth callback.');
  }

  try {
    const redirectUri = `${getBaseUrl(req)}/api/qbo/callback`;
    const tokens = await qbo.exchangeCodeForTokens(String(code), redirectUri);
    await db.updateUser(req.user.id, user => {
      user.merchant.qbo = {
        connected: true,
        mode: process.env.QBO_ENV || 'sandbox',
        realmId: String(realmId),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        oauthState: null,
        lastSyncAt: null
      };
      user.activity.unshift({
        id: uuidv4(),
        timestamp: new Date().toISOString(),
        type: 'qbo',
        message: `QuickBooks Online connected (Realm ${realmId}). Ready for 1-click overdue invoice sync.`
      });
    });
    res.redirect('/dashboard?qbo=connected');
  } catch (err) {
    res.redirect(`/dashboard?qbo_error=${encodeURIComponent(err.message)}`);
  }
});

// API: QuickBooks Online — 1-Click Sync Overdue Invoices (per-client)
app.post('/api/qbo/sync', requireAuthApi, async (req, res) => {
  const user = req.user;
  if (!user.merchant.qbo || !user.merchant.qbo.connected) {
    return res.status(400).json({ error: 'QuickBooks Online is not connected yet.' });
  }

  try {
    let fetched = [];
    let refreshedTokens = null;

    if (user.merchant.qbo.mode === 'demo' || !qbo.isQboConfigured()) {
      fetched = qbo.getDemoQboOverdueInvoices();
    } else {
      let { accessToken, refreshToken, expiresAt, realmId } = user.merchant.qbo;
      if (!accessToken || Date.now() >= (expiresAt || 0)) {
        refreshedTokens = await qbo.refreshAccessToken(refreshToken);
        accessToken = refreshedTokens.accessToken;
      }
      fetched = await qbo.fetchOverdueInvoices(accessToken, realmId);
    }

    const summary = await db.updateUser(user.id, u => {
      if (refreshedTokens) {
        u.merchant.qbo.accessToken = refreshedTokens.accessToken;
        u.merchant.qbo.refreshToken = refreshedTokens.refreshToken;
        u.merchant.qbo.expiresAt = refreshedTokens.expiresAt;
      }
      const existingQboIds = new Set(u.invoices.filter(i => i.qboInvoiceId).map(i => String(i.qboInvoiceId)));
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
        u.invoices.unshift(inv);
        existingQboIds.add(inv.qboInvoiceId);
        importedCount++;
      }

      u.merchant.qbo.lastSyncAt = new Date().toISOString();
      u.activity.unshift({
        id: uuidv4(),
        timestamp: new Date().toISOString(),
        type: 'qbo',
        message: `QuickBooks sync complete: imported ${importedCount} overdue invoice(s) (${skippedCount} already synced).`
      });
      return { importedCount, skippedCount, totalFetched: fetched.length };
    });

    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Disconnect QuickBooks (per-client)
app.post('/api/qbo/disconnect', requireAuthApi, async (req, res) => {
  await db.updateUser(req.user.id, user => {
    user.merchant.qbo = db.createEmptyQbo();
    user.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'qbo',
      message: 'QuickBooks Online disconnected.'
    });
  });
  res.json({ disconnected: true });
});

// API: Connect Stripe Express (per-client)
app.post('/api/connect/onboard', requireAuthApi, async (req, res) => {
  const user = req.user;
  const baseUrl = getBaseUrl(req);
  if (stripe && !DEMO_MODE) {
    try {
      let accountId = user.merchant.stripeAccountId;
      if (!accountId) {
        const account = await stripe.accounts.create({
          type: 'express',
          email: user.merchant.email,
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } }
        });
        accountId = account.id;
        await db.updateUser(user.id, u => {
          u.merchant.stripeAccountId = accountId;
        });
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

  const demoAcctId = `acct_demo_${user.id.slice(-6)}`;
  await db.updateUser(user.id, u => {
    u.merchant.stripeAccountId = demoAcctId;
    u.merchant.stripeConnected = true;
    u.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'connect',
      message: 'Stripe Connect Express linked (Demo Mode). Automatic 8.0% daily fee splits enabled.'
    });
  });
  res.json({ connected: true, accountId: demoAcctId, mode: 'demo' });
});

// API: Create Invoice (per-client)
app.post('/api/invoices', requireAuthApi, async (req, res) => {
  const { invoiceNumber, customerName, customerEmail, customerPhone, amountDollars, daysOverdue } = req.body || {};
  if (!invoiceNumber || !customerName || !amountDollars) {
    return res.status(400).json({ error: 'invoiceNumber, customerName, and amountDollars are required.' });
  }
  const inv = await db.updateUser(req.user.id, user => {
    const created = {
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
    user.invoices.unshift(created);
    user.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'import',
      message: `Added ${created.invoiceNumber} for ${created.customerName} (${formatMoney(created.amountCents)}, ${created.daysOverdue}d overdue).`
    });
    return created;
  });
  res.status(201).json(inv);
});

// API: Delete Invoice (strictly scoped to signed-in client)
app.delete('/api/invoices/:id', requireAuthApi, async (req, res) => {
  const deleted = await db.updateUser(req.user.id, user => {
    const idx = user.invoices.findIndex(i => i.id === req.params.id);
    if (idx === -1) return null;
    const [removed] = user.invoices.splice(idx, 1);
    user.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'delete',
      message: `Removed invoice ${removed.invoiceNumber} (${removed.customerName}).`
    });
    return removed;
  });
  if (!deleted) return res.status(404).json({ error: 'Invoice not found' });
  res.json({ deleted: true, id: deleted.id });
});

// API: Send Next Polite Recovery Nudge (strictly scoped to signed-in client)
app.post('/api/invoices/:id/send-nudge', requireAuthApi, async (req, res) => {
  const user = req.user;
  const inv = user.invoices.find(i => i.id === req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.status === 'paid') return res.status(400).json({ error: 'Invoice already paid' });

  const template = getNextTouch(inv.touchCount);
  const payUrl = `${getBaseUrl(req)}/pay/${inv.token}`;
  const subject = template.subject(inv, user.merchant);
  const emailBody = template.email(inv, user.merchant, payUrl);
  const smsBody = template.sms(inv, user.merchant, payUrl);

  let emailResult = { note: 'Email skipped (no email on invoice)' };
  let mobileResult = {
    note: 'SMS/RCS skipped (no phone on invoice)',
    rcsCard: messaging.buildRcsCardPayload(inv, user.merchant, payUrl),
    smsFallback: smsBody
  };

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
      merchant: user.merchant,
      payUrl
    });
  } catch (e) {
    mobileResult = {
      sent: false,
      note: `Twilio error: ${e.message}`,
      rcsCard: messaging.buildRcsCardPayload(inv, user.merchant, payUrl),
      smsFallback: smsBody
    };
  }

  const deliveryNote = `${emailResult.note} · ${mobileResult.note}`;

  const updatedInv = await db.updateUser(user.id, u => {
    const target = u.invoices.find(i => i.id === req.params.id);
    if (!target) return null;
    target.touchCount = Math.min(5, target.touchCount + 1);
    target.lastNudgeAt = new Date().toISOString();
    u.activity.unshift({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'nudge',
      message: `Touch #${target.touchCount} (${template.label}) dispatched to ${target.customerName} for ${target.invoiceNumber}. ${deliveryNote}`
    });
    return target;
  });

  res.json({
    invoice: updatedInv,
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

// API: Fetch Invoice by Public Pay Token (returns ONLY owning merchant's company name)
app.get('/api/pay/:token', async (req, res) => {
  const found = await db.findInvoiceByToken(req.params.token);
  if (!found) return res.status(404).json({ error: 'Payment link not found' });
  res.json({
    invoice: found.invoice,
    merchant: {
      companyName: found.merchant.companyName,
      email: found.merchant.email
    }
  });
});

// API: Create Checkout Session (Stripe Connect 8% Fee Split or Demo Instant Pay)
app.post('/api/pay/:token/checkout', async (req, res) => {
  const { plan = 'full' } = req.body || {};
  const found = await db.findInvoiceByToken(req.params.token);
  if (!found) return res.status(404).json({ error: 'Payment link not found' });
  const { invoice: inv, merchant, userId } = found;
  if (inv.status === 'paid') return res.json({ alreadyPaid: true, invoice: inv });

  const chargeAmount = plan === 'installments_3' ? Math.ceil(inv.amountCents / 3) : inv.amountCents;
  const feeBps = merchant.feeBps || 800;
  const appFee = Math.round((chargeAmount * feeBps) / 10000);
  const baseUrl = getBaseUrl(req);

  if (stripe && !DEMO_MODE && merchant.stripeAccountId) {
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card', 'us_bank_account'],
        line_items: [{
          price_data: {
            currency: 'usd',
            unit_amount: chargeAmount,
            product_data: {
              name: `${merchant.companyName} — Invoice ${inv.invoiceNumber}`,
              description: plan === 'installments_3' ? 'Installment 1 of 3 (ClearDue Plan)' : 'Full Invoice Settlement'
            }
          },
          quantity: 1
        }],
        payment_intent_data: {
          application_fee_amount: appFee,
          transfer_data: { destination: merchant.stripeAccountId }
        },
        metadata: { userId: userId || '', invoiceId: inv.id, plan },
        success_url: `${baseUrl}/pay/${inv.token}?paid=1`,
        cancel_url: `${baseUrl}/pay/${inv.token}`
      });
      return res.json({ checkoutUrl: session.url });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  const paid = await db.markInvoicePaid(inv.id, plan, userId);
  res.json({ demoPaid: true, invoice: paid ? paid.invoice : inv });
});

db.initDb()
  .then(mode => {
    app.listen(PORT, () => {
      console.log(`ClearDue Multi-Tenant Portal running on http://localhost:${PORT} (storage=${mode}, demoMode=${DEMO_MODE || !stripe})`);
    });
  })
  .catch(err => {
    console.error('Failed to initialize ClearDue database:', err);
    process.exit(1);
  });
