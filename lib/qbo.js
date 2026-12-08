const crypto = require('crypto');

const INTUIT_AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const INTUIT_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const QBO_SCOPE = 'com.intuit.quickbooks.accounting';

function isQboConfigured() {
  return Boolean(
    process.env.QBO_CLIENT_ID &&
    process.env.QBO_CLIENT_SECRET &&
    !process.env.QBO_CLIENT_ID.includes('replace_me') &&
    !process.env.QBO_CLIENT_SECRET.includes('replace_me')
  );
}

function getApiHost() {
  return (process.env.QBO_ENV || 'sandbox') === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com';
}

function generateState() {
  return crypto.randomBytes(16).toString('hex');
}

function getAuthUrl(redirectUri, state) {
  const params = new URLSearchParams({
    client_id: process.env.QBO_CLIENT_ID,
    response_type: 'code',
    scope: QBO_SCOPE,
    redirect_uri: redirectUri,
    state
  });
  return `${INTUIT_AUTH_URL}?${params.toString()}`;
}

function getBasicAuthHeader() {
  const raw = `${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`;
  return 'Basic ' + Buffer.from(raw, 'utf8').toString('base64');
}

async function exchangeCodeForTokens(code, redirectUri) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri
  });
  const res = await fetch(INTUIT_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': getBasicAuthHeader(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: body.toString()
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error_description || data.error || 'Failed to exchange QBO OAuth code');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (Number(data.expires_in || 3600) - 120) * 1000
  };
}

async function refreshAccessToken(refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken
  });
  const res = await fetch(INTUIT_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': getBasicAuthHeader(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: body.toString()
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error_description || data.error || 'Failed to refresh QBO access token');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: Date.now() + (Number(data.expires_in || 3600) - 120) * 1000
  };
}

async function runQboQuery(accessToken, realmId, sql) {
  const url = `${getApiHost()}/v3/company/${encodeURIComponent(realmId)}/query?query=${encodeURIComponent(sql)}&minorversion=73`;
  const res = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'application/json'
    }
  });
  const data = await res.json();
  if (!res.ok) {
    const detail = data && data.Fault && data.Fault.Error && data.Fault.Error[0]
      ? data.Fault.Error[0].Message
      : 'QuickBooks API query failed';
    throw new Error(detail);
  }
  return data.QueryResponse || {};
}

async function fetchOverdueInvoices(accessToken, realmId) {
  const today = new Date().toISOString().slice(0, 10);
  const invSql = `SELECT * FROM Invoice WHERE Balance > '0' AND DueDate < '${today}' MAXRESULTS 100`;
  const custSql = `SELECT Id, DisplayName, PrimaryEmailAddr, PrimaryPhone FROM Customer MAXRESULTS 500`;

  const [invResp, custResp] = await Promise.all([
    runQboQuery(accessToken, realmId, invSql),
    runQboQuery(accessToken, realmId, custSql)
  ]);

  const customers = new Map();
  (custResp.Customer || []).forEach(c => {
    customers.set(String(c.Id), {
      email: c.PrimaryEmailAddr && c.PrimaryEmailAddr.Address ? c.PrimaryEmailAddr.Address : '',
      phone: c.PrimaryPhone && c.PrimaryPhone.FreeFormNumber ? c.PrimaryPhone.FreeFormNumber : ''
    });
  });

  const nowMs = Date.now();
  return (invResp.Invoice || []).map(inv => {
    const custId = inv.CustomerRef && inv.CustomerRef.value ? String(inv.CustomerRef.value) : '';
    const custMeta = customers.get(custId) || { email: '', phone: '' };
    const billEmail = (inv.BillEmail && inv.BillEmail.Address) || custMeta.email || '';
    const dueMs = inv.DueDate ? Date.parse(inv.DueDate + 'T00:00:00Z') : nowMs;
    const daysOverdue = Math.max(1, Math.floor((nowMs - dueMs) / 86400000));
    return {
      qboInvoiceId: String(inv.Id),
      invoiceNumber: inv.DocNumber ? `QBO-${inv.DocNumber}` : `QBO-${inv.Id}`,
      customerName: (inv.CustomerRef && inv.CustomerRef.name) || 'QuickBooks Customer',
      customerEmail: billEmail,
      customerPhone: custMeta.phone || '',
      amountCents: Math.round(Number(inv.Balance || inv.TotalAmt || 0) * 100),
      daysOverdue
    };
  });
}

function getDemoQboOverdueInvoices() {
  return [
    {
      qboInvoiceId: 'qbo_9041',
      invoiceNumber: 'QBO-4418',
      customerName: 'Coastal Freight & Logistics LLC',
      customerEmail: 'ap@coastalfreight.example',
      customerPhone: '+15556129904',
      amountCents: 540000,
      daysOverdue: 41
    },
    {
      qboInvoiceId: 'qbo_9042',
      invoiceNumber: 'QBO-4425',
      customerName: 'Bayview Commercial Roofing',
      customerEmail: 'billing@bayviewroofing.example',
      customerPhone: '+15557042218',
      amountCents: 287500,
      daysOverdue: 19
    },
    {
      qboInvoiceId: 'qbo_9043',
      invoiceNumber: 'QBO-4431',
      customerName: 'Merrimack Hospitality Supply',
      customerEmail: 'invoices@merrimacksupply.example',
      customerPhone: '+15558891042',
      amountCents: 725000,
      daysOverdue: 52
    }
  ];
}

module.exports = {
  isQboConfigured,
  generateState,
  getAuthUrl,
  exchangeCodeForTokens,
  refreshAccessToken,
  fetchOverdueInvoices,
  getDemoQboOverdueInvoices
};
