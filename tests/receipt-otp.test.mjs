import assert from 'node:assert/strict';
import test from 'node:test';
import { buildZeptoPayload, zeptoAuthHeader } from '../lib/mailer.js';
import { escapeHtml, receiptOtpEmail, CATEGORIES } from '../lib/email-templates.js';
import {
  IMPERSONATION_BLOCK_MESSAGE,
  OTP_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  assertClientNotImpersonated,
  cooldownRemainingMs,
  evaluateOtpAttempt,
  generateOtp,
  hashOtp,
  isExpired,
  isLocked,
  lifecycleSnapshot,
  maskEmail,
  otpMatches,
} from '../lib/receipt-otp.js';
import { requestAuditMeta } from '../lib/request-audit.js';

test('zeptoAuthHeader adds the prefix only when it is missing', () => {
  assert.equal(zeptoAuthHeader('raw-token'), 'Zoho-enczapikey raw-token');
  assert.equal(zeptoAuthHeader('  raw-token  '), 'Zoho-enczapikey raw-token');
  assert.equal(zeptoAuthHeader('Zoho-enczapikey already'), 'Zoho-enczapikey already');
  assert.equal(zeptoAuthHeader('zoho-enczapikey mixed-case'), 'zoho-enczapikey mixed-case');
  assert.equal(zeptoAuthHeader(''), '');
});

test('buildZeptoPayload uses the CPaaS body and drops a cc that matches to', () => {
  const same = buildZeptoPayload({
    to: 'Client@Example.com',
    cc: 'client@example.com',
    subject: 'Hi',
    html: '<p>x</p>',
  });
  assert.deepEqual(same.from, { address: 'support@tgtenders.in', name: 'TG Tenders' });
  assert.deepEqual(same.to, [{ email_address: { address: 'Client@Example.com' } }]);
  assert.equal(same.htmlbody, '<p>x</p>');
  assert.equal('cc' in same, false);

  const distinct = buildZeptoPayload({
    to: 'client@example.com',
    cc: ['audit@tgtenders.in', 'client@example.com'],
    subject: 'Hi',
    html: 'body',
  });
  assert.deepEqual(distinct.cc, [{ email_address: { address: 'audit@tgtenders.in' } }]);
});

test('OTP hash matches with timingSafeEqual and rejects a different code', () => {
  const otp = generateOtp();
  assert.match(otp, /^\d{6}$/);
  const hash = hashOtp(otp);
  assert.equal(hash, hashOtp(otp));
  assert.notEqual(hash, otp);
  assert.equal(otpMatches(otp, hash), true);
  assert.equal(otpMatches('000000', hash), false);
  assert.equal(otpMatches(otp, 'abcd'), false);
  assert.equal(otpMatches(otp, ''), false);
});

test('OTP expires after 10 minutes', () => {
  const now = Date.parse('2026-11-29T00:00:00.000Z');
  const expiresAt = new Date(now + OTP_TTL_MS).toISOString();
  assert.equal(OTP_TTL_MS, 10 * 60 * 1000);
  assert.equal(isExpired(expiresAt, now + OTP_TTL_MS - 1), false);
  assert.equal(isExpired(expiresAt, now + OTP_TTL_MS), true);
  assert.equal(evaluateOtpAttempt({
    plain: '123456',
    hash: hashOtp('123456'),
    attempts: 0,
    expiresAt,
    now: now + OTP_TTL_MS,
  }).reason, 'expired');
});

test('cooldown lasts 60 seconds', () => {
  const sent = Date.parse('2026-11-29T00:00:00.000Z');
  assert.equal(OTP_COOLDOWN_MS, 60 * 1000);
  assert.equal(cooldownRemainingMs(new Date(sent), sent + 1000), 59000);
  assert.equal(cooldownRemainingMs(new Date(sent), sent + OTP_COOLDOWN_MS), 0);
  assert.equal(cooldownRemainingMs(null, sent), 0);
});

test('five failed attempts lock the OTP, and a valid fifth attempt still succeeds', () => {
  const hash = hashOtp('654321');
  const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();
  let attempts = 0;
  for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i += 1) {
    const result = evaluateOtpAttempt({ plain: '000000', hash, attempts, expiresAt });
    assert.equal(result.ok, false);
    assert.equal(result.locked, false);
    attempts = result.attempts;
  }
  assert.equal(attempts, 4);
  assert.equal(isLocked(attempts), false);

  const validFifth = evaluateOtpAttempt({ plain: '654321', hash, attempts, expiresAt });
  assert.equal(validFifth.ok, true);
  assert.equal(validFifth.locked, false);

  const failedFifth = evaluateOtpAttempt({ plain: '000000', hash, attempts, expiresAt });
  assert.equal(failedFifth.ok, false);
  assert.equal(failedFifth.attempts, 5);
  assert.equal(failedFifth.locked, true);
  assert.equal(isLocked(failedFifth.attempts), true);

  const afterLock = evaluateOtpAttempt({ plain: '654321', hash, attempts: 5, expiresAt });
  assert.equal(afterLock.ok, false);
  assert.equal(afterLock.reason, 'locked');
});

test('impersonation is rejected with 403 before OTP work', () => {
  assert.doesNotThrow(() => assertClientNotImpersonated({ isImpersonated: false, email: 'a@b.com' }));
  assert.throws(
    () => assertClientNotImpersonated({ isImpersonated: true, email: 'a@b.com' }),
    (err) => err.status === 403 && err.message === IMPERSONATION_BLOCK_MESSAGE,
  );
});

test('lifecycle snapshot and audit meta keep only the expected fields', () => {
  const snapshot = lifecycleSnapshot({
    history: [
      { action: 'suggest_sow', at: '2026-11-01T00:00:00.000Z' },
      { action: 'upload_quotation', at: '2026-11-02T00:00:00.000Z' },
      { action: 'upload_quotation', at: '2026-11-03T00:00:00.000Z' },
      { action: 'send_md', at: '2026-11-04T00:00:00.000Z' },
      { action: 'confirm_receipt', at: '2026-11-05T00:00:00.000Z' },
    ],
  });
  assert.equal(snapshot.suggested, '2026-11-01T00:00:00.000Z');
  assert.equal(snapshot.quotation_uploaded, '2026-11-02T00:00:00.000Z');
  assert.equal(snapshot.quotation_renovated, '2026-11-03T00:00:00.000Z');
  assert.equal(snapshot.docs_completed, '2026-11-04T00:00:00.000Z');
  assert.equal(snapshot.submitted, '2026-11-05T00:00:00.000Z');

  const meta = requestAuditMeta({
    headers: {
      get(name) {
        if (name === 'x-forwarded-for') return '203.0.113.5, 10.0.0.1';
        if (name === 'user-agent') return 'TestAgent';
        return '';
      },
    },
  }, { email: 'Client@Example.com', isImpersonated: false });
  assert.equal(meta.client_ip, '203.0.113.5');
  assert.equal(meta.user_agent, 'TestAgent');
  assert.equal(meta.actor_email, 'client@example.com');
  assert.equal(meta.is_impersonated, false);
  assert.match(meta.at, /Z$/);
});

test('templates escape HTML and tag the OTP mail as a client action', () => {
  assert.equal(escapeHtml(`<b>"&'</b>`), '&lt;b&gt;&quot;&amp;&#39;&lt;/b&gt;');
  const mail = receiptOtpEmail({ bidNumber: '<GEM>', tenderTitle: 'A & B', otp: '123456' });
  assert.equal(mail.category, CATEGORIES.CLIENT_ACTION);
  assert.equal(mail.html.includes('<GEM>'), false);
  assert.equal(mail.html.includes('&lt;GEM&gt;'), true);
  assert.equal(mail.html.includes('123456'), true);
});
