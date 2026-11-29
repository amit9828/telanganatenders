import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { resolveClientEmail } from '@/lib/staff-auth';
import { createCashfreeOrder, paymentDestination } from '@/lib/payments';
import { assertPurchasable, comboIncludesUdyam, orderAmount, unlimitedActive } from '@/lib/billing-access';
import { pendingOrderDoc, paygBase, unlimitedBase, acceptsCheckoutTerm, unlimitedTerms, trackingCharge } from '@/lib/billing-schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(data, status = 200) {
  return NextResponse.json(data, { status });
}

export async function POST(request) {
  const email = await resolveClientEmail(request);
  if (!email) return json({ error: 'Sign in with Google before checkout.' }, 401);
  const body = await request.json().catch(() => ({}));
  const db = await getDb();
  const ids = (Array.isArray(body.plan_ids) && body.plan_ids.length ? body.plan_ids : [body.plan_id])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (!ids.length || ids.every((id) => id === 'udyam')) {
    return json({ error: 'Udyam is included with a registration combo and cannot be bought alone.' }, 400);
  }
  let base = 0;
  const names = [];
  let includesUdyam = false;
  let primary = null;
  let bidCount = null;
  let months = null;
  for (const id of ids) {
    const check = await assertPurchasable(db, id);
    if (check.error) return json({ error: check.error }, check.status);
    primary = primary || check.item;
    if (comboIncludesUdyam(id) || ['vendor_assessment', 'oem_panel_approval', 'product_catalogs'].includes(id)) includesUdyam = true;
    if (id === 'custom_bids_10') {
      names.push(check.item.name);
      bidCount = Math.max(1, Math.floor(Number(body.bid_count) || 1));
      base += paygBase(check.item, bidCount);
    } else if (id === 'saas_unlimited') {
      const channel = body.pricing_channel === 'homepage' ? 'homepage' : 'dashboard';
      if (!acceptsCheckoutTerm({ channel, planId: id, months: body.months })) {
        return json({ error: 'That Unlimited duration is not available on this page.' }, 400);
      }
      months = Math.floor(Number(body.months));
      const term = unlimitedTerms(channel).find((row) => row.months === months);
      names.push(`Unlimited (${term.label})`);
      base += unlimitedBase(check.item, months, channel);
    } else if (String(id).startsWith('track_')) {
      names.push(check.item.name);
      base += trackingCharge(check.item);
    } else {
      names.push(check.item.name);
      base += Number(check.item.base_price) || 0;
    }
  }
  if (ids.includes('custom_bids_10')) {
    const buyer = await db.collection('users').findOne({ email: String(email).toLowerCase() });
    if (unlimitedActive(buyer)) {
      return json({ error: 'Unlimited already includes bids.' }, 400);
    }
  }
  if (!(base > 0)) return json({ error: 'This service is not priced yet.' }, 400);
  const money = orderAmount({ base_price: base });
  if (!(money.total_amount >= 1)) return json({ error: 'This service is not priced yet.' }, 400);
  const orderId = `order_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const draft = pendingOrderDoc({
    orderId,
    email,
    planId: primary.service_key,
    basePrice: base,
  });
  draft.plan_ids = ids;
  draft.bid_count = bidCount;
  draft.months = months;
  draft.tender_id = body.tender_id || null;
  draft.includes_udyam = includesUdyam;
  const buyer = await db.collection('users').findOne(
    { email: String(email).toLowerCase() },
    { projection: { agreement_signed: 1, onboarding_complete: 1 } },
  );
  draft.return_to = paymentDestination(draft, buyer);
  await db.collection('payments').insertOne(draft);

  const cashfree = await createCashfreeOrder(db, {
    email,
    plan: 'single',
    customAmount: money.total_amount,
    tenderId: body.tender_id || null,
    return_to: draft.return_to,
    reason: names.join(', '),
    order_id: orderId,
  }, request);
  const payload = await cashfree.json();
  if (!cashfree.ok) {
    await db.collection('payments').updateOne({ order_id: orderId }, { $set: { status: 'FAILED', updated_at: new Date() } });
    return json(payload, cashfree.status);
  }
  return json({
    ...payload,
    order_id: orderId,
    subtotal: money.subtotal,
    gst_amount: money.gst_amount,
    total_amount: money.total_amount,
    includes_udyam: includesUdyam,
    months,
  });
}
