import { handleJobQueries } from '@/lib/workflow-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
  return handleJobQueries(request, params.id);
}

export async function POST(request, { params }) {
  return handleJobQueries(request, params.id);
}
