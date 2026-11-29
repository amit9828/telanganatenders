export const CATEGORIES = {
  CLIENT_ACTION: 'CLIENT_ACTION',
  STAFF_ALERT: 'STAFF_ALERT',
  QUERY_ALERT: 'QUERY_ALERT',
  LEGAL_AUDIT: 'LEGAL_AUDIT',
};

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function appBaseUrl() {
  return String(process.env.APP_BASE_URL || process.env.NEXTAUTH_URL || 'https://www.tgtenders.in').replace(/\/+$/, '');
}

function formatWhen(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString();
}

function layout({ heading, intro, rowsHtml, extraHtml, ctaLabel, ctaHref }) {
  const href = ctaHref || appBaseUrl();
  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f4f7fb;font-family:Arial,Helvetica,sans-serif;color:#0A2647;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7fb;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #dbe3ee;border-radius:12px;">
        <tr><td style="background:#0A2647;color:#ffffff;padding:18px 24px;font-size:18px;font-weight:700;">TG Tenders</td></tr>
        <tr><td style="padding:24px;">
          <h1 style="margin:0 0 12px;font-size:20px;color:#0A2647;">${escapeHtml(heading)}</h1>
          <p style="margin:0 0 16px;line-height:1.5;color:#334155;">${escapeHtml(intro)}</p>
          ${rowsHtml || ''}
          ${extraHtml || ''}
          <p style="margin:24px 0 0;">
            <a href="${escapeHtml(href)}" style="display:inline-block;background:#0A2647;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:700;">${escapeHtml(ctaLabel || 'Open TG Tenders')}</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function rowsTable(rows) {
  const body = rows
    .filter((row) => row.value != null && String(row.value).trim() !== '')
    .map((row) => `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;width:42%;">${escapeHtml(row.label)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;">${escapeHtml(row.value)}</td>
    </tr>`)
    .join('');
  if (!body) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:8px;">${body}</table>`;
}

export function submissionLifecycleEmail({
  bidNumber,
  tenderTitle,
  timeline = {},
  verifyUrl,
} = {}) {
  const href = verifyUrl || `${appBaseUrl()}/client`;
  return {
    category: CATEGORIES.CLIENT_ACTION,
    subject: `Review your submitted bid ${bidNumber || ''}`.trim(),
    html: layout({
      heading: 'Your bid has been submitted',
      intro: 'Please review the bid receipt and complete Email OTP verification from your dashboard.',
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
        { label: 'Suggested Date', value: formatWhen(timeline.suggested) },
        { label: 'Quotation Uploaded Date', value: formatWhen(timeline.quotation_uploaded) },
        { label: 'Quotation Renovated Date', value: formatWhen(timeline.quotation_renovated) },
        { label: 'Docs Completed Date', value: formatWhen(timeline.docs_completed) },
        { label: 'Submitted Date', value: formatWhen(timeline.submitted) },
      ]),
      ctaLabel: 'Verify receipt',
      ctaHref: href,
    }),
  };
}

export function quotationAwaitingGmEmail({ bidNumber, tenderTitle, branch, deskUrl } = {}) {
  const renovated = branch === 'RENOVATED';
  return {
    category: CATEGORIES.STAFF_ALERT,
    subject: `Quotation awaiting your approval ${bidNumber || ''}`.trim(),
    html: layout({
      heading: 'Quotation awaiting GM approval',
      intro: renovated
        ? 'BO Team sent the client quotation, a renovated quotation, and an optional reference PDF for your approval.'
        : 'BO Team marked the client quotation OK and sent it for your approval.',
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
        { label: 'Branch', value: renovated ? 'Renovated' : 'OK' },
      ]),
      ctaLabel: 'Open GM desk',
      ctaHref: deskUrl || `${appBaseUrl()}/gm`,
    }),
  };
}

export function revisedQuotationClientEmail({ bidNumber, tenderTitle, deskUrl } = {}) {
  return {
    category: CATEGORIES.CLIENT_ACTION,
    subject: `Approve your revised quotation ${bidNumber || ''}`.trim(),
    html: layout({
      heading: 'Revised quotation needs your approval',
      intro: 'Your revised quotation is ready. Sign in with your own account to approve it. Staff sign-in cannot approve this step.',
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
      ]),
      ctaLabel: 'Review quotation',
      ctaHref: deskUrl || `${appBaseUrl()}/client`,
    }),
  };
}

export function quoteDecisionEmail({ bidNumber, tenderTitle, decision, remarks } = {}) {
  return {
    category: CATEGORIES.STAFF_ALERT,
    subject: `Quotation ${decision || 'updated'} ${bidNumber || ''}`.trim(),
    html: layout({
      heading: `Quotation ${decision || 'updated'}`,
      intro: 'A quotation decision was recorded. Open the BO desk to continue the bid.',
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
        { label: 'Decision', value: decision },
        { label: 'Remarks', value: remarks },
      ]),
      ctaLabel: 'Open BO desk',
      ctaHref: `${appBaseUrl()}/bo`,
    }),
  };
}

export function boQueryEmail({ bidNumber, tenderTitle, event, title, remarks } = {}) {
  return {
    category: CATEGORIES.QUERY_ALERT,
    subject: `Query ${event || 'updated'} ${bidNumber || ''}`.trim(),
    html: layout({
      heading: `Job query ${event || 'updated'}`,
      intro: 'A missing-document or clarification query changed. Escalations are visible to MD.',
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
        { label: 'Query', value: title },
        { label: 'Event', value: event },
        { label: 'Remarks', value: remarks },
      ]),
      ctaLabel: 'Open BO desk',
      ctaHref: `${appBaseUrl()}/bo`,
    }),
  };
}

export function receiptOtpEmail({ bidNumber, tenderTitle, otp, expiresMinutes = 10 } = {}) {
  return {
    category: CATEGORIES.CLIENT_ACTION,
    subject: `Receipt verification code ${bidNumber || ''}`.trim(),
    html: layout({
      heading: 'Receipt verification code',
      intro: `Use this one-time code to verify the bid receipt. It expires in ${expiresMinutes} minutes.`,
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
        { label: 'OTP', value: otp },
      ]),
      ctaLabel: 'Open dashboard',
      ctaHref: `${appBaseUrl()}/client`,
    }),
  };
}

export function receiptAuditReportEmail({
  bidNumber,
  tenderTitle,
  clientEmail,
  verifiedAt,
  clientIp,
  isImpersonated = false,
  lifecycle = {},
} = {}) {
  return {
    category: CATEGORIES.LEGAL_AUDIT,
    subject: `Bid Submission & OTP Verification Audit Report ${bidNumber || ''}`.trim(),
    html: layout({
      heading: 'Bid Submission & OTP Verification Audit Report',
      intro: 'This report records the client Email OTP verification of the submitted bid receipt.',
      rowsHtml: rowsTable([
        { label: 'GeM Bid Number', value: bidNumber },
        { label: 'Tender Title', value: tenderTitle },
        { label: 'Client Email', value: clientEmail },
        { label: 'Verified At (UTC)', value: formatWhen(verifiedAt) },
        { label: 'Client IP', value: clientIp },
        { label: 'Impersonated', value: isImpersonated ? 'true' : 'false' },
        { label: 'Suggested Date', value: formatWhen(lifecycle.suggested) },
        { label: 'Quotation Uploaded Date', value: formatWhen(lifecycle.quotation_uploaded) },
        { label: 'Quotation Renovated Date', value: formatWhen(lifecycle.quotation_renovated) },
        { label: 'Docs Completed Date', value: formatWhen(lifecycle.docs_completed) },
        { label: 'Submitted Date', value: formatWhen(lifecycle.submitted) },
      ]),
      ctaLabel: 'Open TG Tenders',
      ctaHref: appBaseUrl(),
    }),
  };
}
