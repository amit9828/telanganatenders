import { handleJobQueryUpdate } from '@/lib/workflow-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PATCH(request, { params }) {
  return handleJobQueryUpdate(request, params.id, params.qid);
}
