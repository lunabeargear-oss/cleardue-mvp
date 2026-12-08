const { formatMoney } = require('./templates');

function isConfigured(val) {
  return Boolean(val && !String(val).includes('replace_me'));
}

function buildRcsCardPayload(inv, merchant, payUrl) {
  const fullAmt = formatMoney(inv.amountCents);
  const partAmt = formatMoney(Math.ceil(inv.amountCents / 3));
  return {
    verifiedSender: `${merchant.companyName} via ClearDue`,
    title: `Invoice ${inv.invoiceNumber} — ${fullAmt}`,
    subtitle: `${inv.daysOverdue} days past due · Polite 1-click settlement`,
    actions: [
      { label: `Pay in Full (${fullAmt})`, url: `${payUrl}?plan=full` },
      { label: `3-Month Plan (${partAmt}/mo)`, url: `${payUrl}?plan=installments_3` }
    ]
  };
}

async function sendEmail({ to, subject, text }) {
  if (!isConfigured(process.env.RESEND_API_KEY) || !to) {
    return { channel: 'email', sent: false, mode: 'simulated', note: 'Email simulated (add RESEND_API_KEY for live send)' };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || 'billing@cleardue.io',
      to: [to],
      subject,
      text
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Resend email failed');
  return { channel: 'email', sent: true, mode: 'live', id: data.id, note: `Email sent to ${to}` };
}

async function sendTwilioRcsOrSms({ to, smsBody, inv, merchant, payUrl }) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const auth = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const msgSvcSid = process.env.TWILIO_MESSAGING_SERVICE_SID;
  const rcsContentSid = process.env.TWILIO_RCS_CONTENT_SID;

  const rcsCard = buildRcsCardPayload(inv, merchant, payUrl);

  if (!isConfigured(sid) || !isConfigured(auth) || !to) {
    return {
      channel: 'rcs_with_sms_fallback',
      sent: false,
      mode: 'simulated',
      rcsCard,
      smsFallback: smsBody,
      note: 'RCS/SMS simulated (add TWILIO_ACCOUNT_SID & TWILIO_AUTH_TOKEN for live delivery)'
    };
  }

  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const basic = 'Basic ' + Buffer.from(`${sid}:${auth}`, 'utf8').toString('base64');
  const params = new URLSearchParams({ To: to });

  let modeUsed = 'sms';
  if (isConfigured(msgSvcSid) && isConfigured(rcsContentSid)) {
    // Twilio Messaging Service sends verified RCS Rich Card and auto-falls back to SMS on non-RCS handsets
    modeUsed = 'rcs_rich_card_with_sms_fallback';
    params.set('MessagingServiceSid', msgSvcSid);
    params.set('ContentSid', rcsContentSid);
    params.set('ContentVariables', JSON.stringify({
      '1': merchant.companyName,
      '2': inv.invoiceNumber,
      '3': formatMoney(inv.amountCents),
      '4': formatMoney(Math.ceil(inv.amountCents / 3)),
      '5': payUrl
    }));
  } else if (isConfigured(msgSvcSid)) {
    params.set('MessagingServiceSid', msgSvcSid);
    params.set('Body', smsBody);
  } else if (isConfigured(from)) {
    params.set('From', from);
    params.set('Body', smsBody);
  } else {
    throw new Error('Configure TWILIO_MESSAGING_SERVICE_SID or TWILIO_FROM_NUMBER');
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': basic,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params.toString()
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Twilio API send failed');

  return {
    channel: modeUsed,
    sent: true,
    mode: 'live',
    sid: data.sid,
    rcsCard,
    smsFallback: smsBody,
    note: modeUsed === 'rcs_rich_card_with_sms_fallback'
      ? `RCS Rich Card dispatched via Twilio (auto SMS fallback enabled) to ${to}`
      : `SMS dispatched via Twilio to ${to}`
  };
}

module.exports = { buildRcsCardPayload, sendEmail, sendTwilioRcsOrSms };
