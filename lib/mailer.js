const DEFAULT_URL = 'https://cpaas.zoho.in/v1.1/email';
const AUTH_PREFIX = 'Zoho-enczapikey ';
const SEND_TIMEOUT_MS = 15000;

export function zeptoAuthHeader(token) {
  const trimmed = String(token || '').trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith(AUTH_PREFIX.toLowerCase())) return trimmed;
  return `${AUTH_PREFIX}${trimmed}`;
}

function addressList(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const address = String(item || '').trim();
    const key = address.toLowerCase();
    if (!address || seen.has(key)) continue;
    seen.add(key);
    out.push(address);
  }
  return out;
}

export function buildZeptoPayload({ to, cc, subject, html, fromAddress, fromName } = {}) {
  const toList = addressList(to);
  const toKeys = new Set(toList.map((address) => address.toLowerCase()));
  const ccList = addressList(cc).filter((address) => !toKeys.has(address.toLowerCase()));
  const payload = {
    from: {
      address: fromAddress || 'support@tgtenders.in',
      name: fromName || 'TG Tenders',
    },
    to: toList.map((address) => ({ email_address: { address } })),
    subject: String(subject || ''),
    htmlbody: String(html || ''),
  };
  if (ccList.length) {
    payload.cc = ccList.map((address) => ({ email_address: { address } }));
  }
  return payload;
}

function providerMessageId(body) {
  if (!body || typeof body !== 'object') return null;
  return body.request_id
    || body.data?.[0]?.message_id
    || body.data?.[0]?.request_id
    || body.message_id
    || null;
}

async function logEmail(entry) {
  try {
    const { getDb } = await import('./db.js');
    const db = await getDb();
    await db.collection('email_logs').insertOne({
      to: entry.to,
      cc: entry.cc || null,
      category: entry.category || null,
      subject: entry.subject || '',
      job_id: entry.job_id ? String(entry.job_id) : null,
      bid_number: entry.bid_number || null,
      status: entry.status,
      provider_message_id: entry.provider_message_id || null,
      error: entry.error || null,
      created_at: new Date(),
    });
  } catch (err) {
    console.error('[mailer] email_logs write failed:', err?.message || err);
  }
}

export async function sendEmail({
  to,
  cc,
  subject,
  html,
  category,
  job_id,
  bid_number,
  timeoutMs = SEND_TIMEOUT_MS,
  fetchImpl,
} = {}) {
  const header = zeptoAuthHeader(process.env.ZEPTOMAIL_TOKEN);
  const url = String(process.env.ZEPTOMAIL_API_URL || DEFAULT_URL).trim() || DEFAULT_URL;
  const payload = buildZeptoPayload({
    to,
    cc,
    subject,
    html,
    fromAddress: process.env.ZEPTOMAIL_FROM_EMAIL || 'support@tgtenders.in',
    fromName: process.env.ZEPTOMAIL_FROM_NAME || 'TG Tenders',
  });
  const baseLog = {
    to: payload.to.map((row) => row.email_address.address),
    cc: payload.cc ? payload.cc.map((row) => row.email_address.address) : null,
    category: category || null,
    subject,
    job_id,
    bid_number,
  };

  if (!header || !payload.to.length) {
    const error = !header ? 'ZEPTOMAIL_TOKEN is not configured.' : 'Recipient is required.';
    await logEmail({ ...baseLog, status: 'failed', error });
    return { ok: false, provider_message_id: null, error };
  }

  const doFetch = fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        Authorization: header,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    const messageId = providerMessageId(body);
    if (!res.ok) {
      const error = body?.error?.message || body?.message || `ZeptoMail HTTP ${res.status}`;
      await logEmail({ ...baseLog, status: 'failed', error, provider_message_id: messageId });
      return { ok: false, provider_message_id: messageId, error };
    }
    await logEmail({ ...baseLog, status: 'sent', provider_message_id: messageId });
    return { ok: true, provider_message_id: messageId, error: null };
  } catch (err) {
    const error = err?.name === 'AbortError' ? 'Email send timed out.' : (err?.message || 'Email send failed.');
    await logEmail({ ...baseLog, status: 'failed', error });
    return { ok: false, provider_message_id: null, error };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendEmailSafe(input) {
  try {
    return await sendEmail(input);
  } catch (err) {
    console.error('[mailer] sendEmailSafe:', err?.message || err);
    return { ok: false, provider_message_id: null, error: err?.message || 'Email send failed.' };
  }
}
