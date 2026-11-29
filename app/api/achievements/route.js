import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { resolveActorRole } from '@/lib/staff-auth';
import { uploadWorkflowDocument } from '@/lib/cloudflare-r2';
import { achievementImageKind, canManageAchievements } from '@/lib/achievements';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function json(data, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function publicRow(doc) {
  const id = String(doc._id);
  return {
    id,
    caption: doc.caption || '',
    content_type: doc.content_type || '',
    created_at: doc.created_at || null,
    image: `/api/achievements/${id}/image`,
  };
}

export async function GET() {
  const db = await getDb();
  const rows = await db.collection('achievements')
    .find({ active: { $ne: false } }, { projection: { image_base64: 0 } })
    .sort({ order: 1, created_at: -1 })
    .toArray();
  return json({ items: rows.map(publicRow) });
}

export async function POST(request) {
  const actor = await resolveActorRole(request);
  if (!actor?.role) return json({ error: 'Please sign in.' }, 401);
  if (!canManageAchievements(actor)) return json({ error: 'Only MD can add an achievement.' }, 403);
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('multipart/form-data')) return json({ error: 'Image must be sent as multipart/form-data.' }, 415);
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
    return json({ error: 'Choose an image to upload.' }, 400);
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const mime = achievementImageKind(buffer);
  if (!mime) return json({ error: 'Upload a PNG, JPG, or WEBP image under 5MB.' }, 400);
  const uploaded = await uploadWorkflowDocument(buffer, file.name || 'achievement.png', {
    jobId: 'achievements',
    contentType: mime,
  });
  const now = new Date();
  const doc = {
    caption: String(form.get('caption') || '').trim().slice(0, 160),
    content_type: mime,
    name: file.name || 'achievement',
    r2_key: uploaded?.key || null,
    url: uploaded?.url || null,
    image_base64: uploaded?.key ? null : buffer.toString('base64'),
    order: 0,
    active: true,
    created_at: now,
    created_by: actor.email || actor.empId || 'MD',
  };
  const db = await getDb();
  const result = await db.collection('achievements').insertOne(doc);
  return json({ success: true, item: publicRow({ ...doc, _id: result.insertedId }) }, 201);
}
