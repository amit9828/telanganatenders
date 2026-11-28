import { handleReceiptOtpSend } from '@/lib/workflow-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request, { params }) {
  return handleReceiptOtpSend(request, params.id);
}
