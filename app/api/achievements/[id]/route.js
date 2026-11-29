import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { resolveActorRole } from '@/lib/staff-auth';
import { deleteR2Key } from '@/lib/cloudflare-r2';
import { asObjectId } from '@/lib/workflow';
import { canManageAchievements } from '@/lib/achievements';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(data, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function DELETE(request, { params }) {
  const actor = await resolveActorRole(request);
  if (!actor?.role) return json({ error: 'Please sign in.' }, 401);
  if (!canManageAchievements(actor)) return json({ error: 'Only MD can delete an achievement.' }, 403);
  const oid = asObjectId(params.id);
  if (!oid) return json({ error: 'Achievement not found.' }, 404);
  const db = await getDb();
  const doc = await db.collection('achievements').findOne({ _id: oid });
  if (!doc) return json({ error: 'Achievement not found.' }, 404);
  if (doc.r2_key) {
    try { await deleteR2Key(doc.r2_key); } catch { /* row removal still proceeds */ }
  }
  await db.collection('achievements').deleteOne({ _id: oid });
  return json({ success: true });
}
