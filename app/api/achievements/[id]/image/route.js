import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fetchR2Buffer } from '@/lib/cloudflare-r2';
import { asObjectId } from '@/lib/workflow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request, { params }) {
  const oid = asObjectId(params.id);
  if (!oid) return NextResponse.json({ error: 'Achievement not found.' }, { status: 404 });
  const db = await getDb();
  const doc = await db.collection('achievements').findOne({ _id: oid });
  if (!doc) return NextResponse.json({ error: 'Achievement not found.' }, { status: 404 });
  let buffer = null;
  if (doc.r2_key) buffer = await fetchR2Buffer(doc.r2_key);
  if (!buffer?.length && doc.image_base64) buffer = Buffer.from(String(doc.image_base64), 'base64');
  if (!buffer?.length) return NextResponse.json({ error: 'Image is missing.' }, { status: 404 });
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': doc.content_type || 'application/octet-stream',
      'Content-Length': String(buffer.length),
      'Cache-Control': 'public, max-age=86400',
    },
  });
}
