const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'store.json');

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    const seed = {
      merchant: {
        id: 'merch_demo_01',
        companyName: 'Apex Wholesale Supply LLC',
        email: 'ar@apexwholesale.example',
        stripeAccountId: null,
        stripeConnected: false,
        feeBps: Number(process.env.SUCCESS_FEE_BPS || 800),
        qbo: {
          connected: false,
          mode: null,
          realmId: null,
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          oauthState: null,
          lastSyncAt: null
        }
      },
      invoices: [
        {
          id: 'inv_1001',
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
        },
        {
          id: 'inv_1002',
          token: 'pay-harbor-9104',
          source: 'manual',
          qboInvoiceId: null,
          invoiceNumber: 'INV-2026-1051',
          customerName: 'Harbor Mechanical HVAC',
          customerEmail: 'billing@harbormech.example',
          customerPhone: '+15553098821',
          amountCents: 312000,
          daysOverdue: 22,
          status: 'overdue',
          touchCount: 1,
          lastNudgeAt: new Date(Date.now() - 86400000 * 2).toISOString(),
          paidAt: null,
          paymentPlan: null,
          feeCollectedCents: 0
        },
        {
          id: 'inv_1003',
          token: 'pay-summit-7731',
          source: 'manual',
          qboInvoiceId: null,
          invoiceNumber: 'INV-2026-1019',
          customerName: 'Summit Retail Group',
          customerEmail: 'accounts@summitretail.example',
          customerPhone: '+15554920017',
          amountCents: 640000,
          daysOverdue: 0,
          status: 'paid',
          touchCount: 2,
          lastNudgeAt: new Date(Date.now() - 86400000 * 1).toISOString(),
          paidAt: new Date().toISOString(),
          paymentPlan: 'full',
          feeCollectedCents: 51200
        }
      ],
      activity: [
        {
          id: uuidv4(),
          timestamp: new Date().toISOString(),
          type: 'payment',
          message: 'Summit Retail Group paid INV-2026-1019 ($6,400.00). ClearDue 8% fee ($512.00) split automatically.'
        }
      ]
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(seed, null, 2));
  }
}

function readDb() {
  ensureDb();
  const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!data.merchant.qbo) {
    data.merchant.qbo = {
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
  return data;
}

function writeDb(data) {
  ensureDb();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

module.exports = { readDb, writeDb };
