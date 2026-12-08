function formatMoney(cents) {
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const CADENCE = [
  {
    touch: 1,
    label: 'Day 15 — Friendly Check-In',
    subject: (inv, merch) => `Quick check-in on Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)})`,
    email: (inv, merch, payUrl) =>
      `Hi ${inv.customerName} team,\n\nHope your week is going well. Just a quick note that Invoice ${inv.invoiceNumber} for ${formatMoney(inv.amountCents)} from ${merch.companyName} is now ${inv.daysOverdue} days past due.\n\nYou can clear it in 15 seconds via ACH, card, or Apple Pay here:\n${payUrl}\n\nIf it's already in the mail or you need a quick 3-part installment option, just click the link above—no back-and-forth needed.\n\nThanks,\n${merch.companyName} Billing`,
    sms: (inv, merch, payUrl) =>
      `Hi ${inv.customerName} — friendly reminder from ${merch.companyName}: Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) is past due. 1-click ACH/card or 3-pay link: ${payUrl}`
  },
  {
    touch: 2,
    label: 'Day 22 — Frictionless Payment Plan Offer',
    subject: (inv, merch) => `Easy 3-part option for Invoice ${inv.invoiceNumber}`,
    email: (inv, merch, payUrl) =>
      `Hi ${inv.customerName} team,\n\nFollowing up on Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) for ${merch.companyName}. We know cash flow timing can get tight, so we turned on an automatic 3-installment option on your payment link with zero paperwork:\n${payUrl}\n\nPay in full or split into 3 monthly payments in one click.\n\nBest,\n${merch.companyName} Accounts Receivable`,
    sms: (inv, merch, payUrl) =>
      `${merch.companyName}: We enabled a 3-installment option for Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}). Settle in 1 click: ${payUrl}`
  },
  {
    touch: 3,
    label: 'Day 30 — Priority Account Notice',
    subject: (inv, merch) => `Action needed: Invoice ${inv.invoiceNumber} is 30+ days overdue`,
    email: (inv, merch, payUrl) =>
      `Hi ${inv.customerName} AP team,\n\nInvoice ${inv.invoiceNumber} for ${formatMoney(inv.amountCents)} is now over 30 days past due. To keep your account in good standing and avoid any pause on upcoming orders with ${merch.companyName}, please settle or select an installment plan today:\n${payUrl}\n\nThank you,\n${merch.companyName}`,
    sms: (inv, merch, payUrl) =>
      `Action needed (${merch.companyName}): Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) is 30+ days past due. Pay or split now to keep your account active: ${payUrl}`
  },
  {
    touch: 4,
    label: 'Day 40 — Account Hold Warning',
    subject: (inv, merch) => `Account hold warning — Invoice ${inv.invoiceNumber}`,
    email: (inv, merch, payUrl) =>
      `Hi ${inv.customerName} team,\n\nWe want to keep working together smoothly, so we're sending a courtesy heads-up before placing a temporary hold on your ${merch.companyName} account. Please resolve Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) within 72 hours using the link below:\n${payUrl}\n\nRegards,\n${merch.companyName} Billing`,
    sms: (inv, merch, payUrl) =>
      `Courtesy notice from ${merch.companyName}: Please clear Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) within 72 hrs to avoid an account hold: ${payUrl}`
  },
  {
    touch: 5,
    label: 'Day 50 — Final Resolution Before Formal Collections',
    subject: (inv, merch) => `Final direct-resolution notice: Invoice ${inv.invoiceNumber}`,
    email: (inv, merch, payUrl) =>
      `Hi ${inv.customerName} team,\n\nThis is our final direct notice for Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) before ${merch.companyName} escalates this balance to formal commercial collections. You can still resolve it privately in one click or start a 3-part plan here:\n${payUrl}\n\nSincerely,\n${merch.companyName}`,
    sms: (inv, merch, payUrl) =>
      `Final direct notice (${merch.companyName}): Clear Invoice ${inv.invoiceNumber} (${formatMoney(inv.amountCents)}) before formal escalation: ${payUrl}`
  }
];

function getNextTouch(touchCount) {
  const idx = Math.min(Math.max(0, touchCount), CADENCE.length - 1);
  return CADENCE[idx];
}

module.exports = { CADENCE, getNextTouch, formatMoney };
