const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { Pool } = require('pg');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'store.json');

let pool = null;
let storageMode = 'json';
let writeQueue = Promise.resolve();

function createEmptyQbo() {
  return {
    connected: false,
    mode: null,
    realmId: null,
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    oauthState: null,
    lastSyncAt: null
  };
}

function createInitialStore() {
  return {
    users: [],
    demoMerchant: {
      id: 'merch_demo_public',
      companyName: 'Apex Wholesale Supply LLC',
      email: 'ar@apexwholesale.example',
      stripeAccountId: null,
      stripeConnected: false,
      feeBps: Number(process.env.SUCCESS_FEE_BPS || 800)
    },
    demoInvoices: [
      {
        id: 'inv_demo_1001',
        token: 'pay-northstar-4820',
        source: 'manual',
        qboInvoiceId: null,
        invoiceNumber: 'INV-2026-1042',
        customerName: 'Northstar Builders Inc.',
        customerEmail: 'ap@northstarbuilders.example',
        customerPhone: '+15552014490',
        amountCents: 485000,
        daysOverdue: 34,
        status: 'overdue',
        touchCount: 2,
        lastNudgeAt: new Date(Date.now() - 86400000 * 3).toISOString(),
        paidAt: null,
        paymentPlan: null,
        feeCollectedCents: 0
      }
    ]
  };
}

function normalizeStore(data) {
  if (!data || typeof data !== 'object') return createInitialStore();
  if (!Array.isArray(data.users)) data.users = [];
  if (!data.demoMerchant) data.demoMerchant = createInitialStore().demoMerchant;
  if (!Array.isArray(data.demoInvoices)) data.demoInvoices = createInitialStore().demoInvoices;
  for (const u of data.users) {
    if (!u.merchant) {
      u.merchant = {
        id: 'merch_' + uuidv4().slice(0, 8),
        companyName: u.companyName || 'My Company',
        email: u.email,
        stripeAccountId: null,
        stripeConnected: false,
        feeBps: Number(process.env.SUCCESS_FEE_BPS || 800),
        qbo: createEmptyQbo()
      };
    }
    if (!u.merchant.qbo) u.merchant.qbo = createEmptyQbo();
    if (!Array.isArray(u.invoices)) u.invoices = [];
    if (!Array.isArray(u.activity)) u.activity = [];
  }
  return data;
}

async function initDb() {
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  if (databaseUrl) {
    const isLocal = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: isLocal ? false : { rejectUnauthorized: false }
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cleardue_store (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const existing = await pool.query('SELECT id FROM cleardue_store WHERE id = $1', ['main']);
    if (existing.rows.length === 0) {
      const seed = createInitialStore();
      await pool.query(
        'INSERT INTO cleardue_store (id, data) VALUES ($1, $2::jsonb)',
        ['main', JSON.stringify(seed)]
      );
    }
    storageMode = 'postgres';
    return storageMode;
  }

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(createInitialStore(), null, 2));
  }
  storageMode = 'json';
  return storageMode;
}

function getStorageMode() {
  return storageMode;
}

async function readStore() {
  if (storageMode === 'postgres' && pool) {
    const res = await pool.query('SELECT data FROM cleardue_store WHERE id = $1', ['main']);
    if (res.rows.length === 0) {
      const seed = createInitialStore();
      await pool.query(
        'INSERT INTO cleardue_store (id, data) VALUES ($1, $2::jsonb)',
        ['main', JSON.stringify(seed)]
      );
      return seed;
    }
    return normalizeStore(res.rows[0].data);
  }
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    const seed = createInitialStore();
    fs.writeFileSync(DB_FILE, JSON.stringify(seed, null, 2));
    return seed;
  }
  return normalizeStore(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
}

async function writeStore(data) {
  const normalized = normalizeStore(data);
  if (storageMode === 'postgres' && pool) {
    await pool.query(
      `INSERT INTO cleardue_store (id, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      ['main', JSON.stringify(normalized)]
    );
    return;
  }
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(normalized, null, 2));
}

function mutateStore(mutator) {
  const task = writeQueue.then(async () => {
    const store = await readStore();
    const result = await mutator(store);
    await writeStore(store);
    return result;
  });
  writeQueue = task.catch(() => {});
  return task;
}

async function findUserByEmail(email) {
  const norm = String(email || '').trim().toLowerCase();
  const store = await readStore();
  return store.users.find(u => u.email === norm) || null;
}

async function findUserById(userId) {
  if (!userId) return null;
  const store = await readStore();
  return store.users.find(u => u.id === userId) || null;
}

async function createUser({ companyName, email, passwordHash }) {
  const normEmail = String(email || '').trim().toLowerCase();
  const cleanCompany = String(companyName || '').trim();
  return mutateStore(store => {
    if (store.users.some(u => u.email === normEmail)) {
      const err = new Error('An account with that email already exists.');
      err.code = 'DUPLICATE_EMAIL';
      throw err;
    }
    const userId = 'usr_' + uuidv4().slice(0, 12);
    const user = {
      id: userId,
      email: normEmail,
      passwordHash,
      createdAt: new Date().toISOString(),
      merchant: {
        id: 'merch_' + uuidv4().slice(0, 10),
        companyName: cleanCompany,
        email: normEmail,
        stripeAccountId: null,
        stripeConnected: false,
        feeBps: Number(process.env.SUCCESS_FEE_BPS || 800),
        qbo: createEmptyQbo()
      },
      invoices: [],
      activity: [
        {
          id: uuidv4(),
          timestamp: new Date().toISOString(),
          type: 'account',
          message: `Welcome to ClearDue, ${cleanCompany}. Connect QuickBooks or add your first overdue invoice to get started.`
        }
      ]
    };
    store.users.push(user);
    return user;
  });
}

async function updateUser(userId, updater) {
  return mutateStore(async store => {
    const user = store.users.find(u => u.id === userId);
    if (!user) return null;
    const result = await updater(user, store);
    return result === undefined ? user : result;
  });
}

async function findInvoiceByToken(token) {
  const store = await readStore();
  for (const user of store.users) {
    const inv = user.invoices.find(i => i.token === token);
    if (inv) {
      return { userId: user.id, merchant: user.merchant, invoice: inv, isDemo: false };
    }
  }
  const demoInv = store.demoInvoices.find(i => i.token === token);
  if (demoInv) {
    return { userId: null, merchant: store.demoMerchant, invoice: demoInv, isDemo: true };
  }
  return null;
}

async function markInvoicePaid(invoiceId, plan = 'full', userId = null) {
  return mutateStore(store => {
    const targetUsers = userId ? store.users.filter(u => u.id === userId) : store.users;
    for (const user of targetUsers) {
      const inv = user.invoices.find(i => i.id === invoiceId);
      if (inv) {
        if (inv.status === 'paid') return { invoice: inv, merchant: user.merchant };
        const feeBps = user.merchant.feeBps || 800;
        const feeCents = Math.round((inv.amountCents * feeBps) / 10000);
        inv.status = 'paid';
        inv.daysOverdue = 0;
        inv.paidAt = new Date().toISOString();
        inv.paymentPlan = plan;
        inv.feeCollectedCents = feeCents;
        const dollars = '$' + (inv.amountCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const feeDollars = '$' + (feeCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        user.activity.unshift({
          id: uuidv4(),
          timestamp: new Date().toISOString(),
          type: 'payment',
          message: `${inv.customerName} paid ${inv.invoiceNumber} (${dollars}, ${plan}). ClearDue ${(feeBps / 100).toFixed(1)}% fee (${feeDollars}) split automatically. Reminders paused.`
        });
        return { invoice: inv, merchant: user.merchant };
      }
    }
    const demoInv = store.demoInvoices.find(i => i.id === invoiceId);
    if (demoInv) {
      if (demoInv.status === 'paid') return { invoice: demoInv, merchant: store.demoMerchant };
      const feeBps = store.demoMerchant.feeBps || 800;
      demoInv.status = 'paid';
      demoInv.daysOverdue = 0;
      demoInv.paidAt = new Date().toISOString();
      demoInv.paymentPlan = plan;
      demoInv.feeCollectedCents = Math.round((demoInv.amountCents * feeBps) / 10000);
      return { invoice: demoInv, merchant: store.demoMerchant };
    }
    return null;
  });
}

module.exports = {
  createEmptyQbo,
  initDb,
  getStorageMode,
  readStore,
  writeStore,
  mutateStore,
  findUserByEmail,
  findUserById,
  createUser,
  updateUser,
  findInvoiceByToken,
  markInvoicePaid
};
