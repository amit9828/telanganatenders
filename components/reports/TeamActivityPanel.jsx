'use client';

import { Briefcase, Loader2, RefreshCw, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { openWorkflowFile } from '@/components/workflow/api';
import { askDeleteReason } from '@/lib/delete-reason';
import { currentHandler, jobDeadline } from '@/lib/tender-deadline';

/** Global Suggestions and Master Live Tracking. Delete is rendered only when canDelete is set. */
export default function TeamActivityPanel({
  suggestions = [],
  tracking = [],
  loading = false,
  onRefresh,
  canDelete = false,
  onDelete,
  onOpenReport,
}) {
  const remove = async (job) => {
    const name = job.bid_no || job.title || 'this card';
    const reason = askDeleteReason(`Delete ${name}? It is removed from every board. This cannot be undone.`);
    if (reason === null) return;
    await onDelete?.(job, reason);
  };

  return (
    <div className="space-y-6">
      <Card className="shadow-sm border-t-4 border-t-blue-600">
        <CardHeader className="bg-blue-50/50 border-b pb-4 flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-[#0A2647] text-lg flex items-center gap-2"><Send className="w-5 h-5 text-blue-600" /> Global Suggestions</CardTitle>
            <CardDescription>Waiting for client approval only — parked LIVE tenders and AWAITING_CLIENT. Approved jobs leave this table at MD_CHECKLIST.</CardDescription>
          </div>
          <Button variant="ghost" size="sm" onClick={() => onRefresh?.()} disabled={loading}>
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </CardHeader>
        <CardContent className="pt-4 max-h-[450px] overflow-y-auto pr-2">
          {loading && suggestions.length === 0 ? (
            <div className="text-center py-12 text-slate-400"><Loader2 className="w-6 h-6 mx-auto mb-2 animate-spin" /><p className="text-sm">Loading team suggestions...</p></div>
          ) : suggestions.length === 0 ? (
            <div className="text-center py-12 text-slate-400"><Send className="w-10 h-10 mx-auto mb-2 opacity-30" /><p className="text-sm">No tenders waiting for client approval.</p></div>
          ) : (
            <table className="premium-table text-sm text-left">
              <thead>
                <tr><th>Client</th><th>Bid</th><th>Status</th><th>Last date</th><th>Current handler</th><th>Date</th></tr>
              </thead>
              <tbody>
                {suggestions.map((job) => {
                  const deadline = jobDeadline(job);
                  return (
                    <tr key={job._id || job.id} className={deadline?.urgent ? 'bg-red-50' : undefined}>
                      <td className="align-top">
                        <p className="font-semibold text-slate-800 text-xs">{job.parked_client_name || job.client_name || job.parked_client_email || job.client_email || '—'}</p>
                        <p className="text-[9px] text-slate-400 font-mono">{job.parked_client_email || job.client_email || ''}</p>
                      </td>
                      <td className="align-top">
                        <p className="font-semibold text-xs">{job.bid_no || 'PENDING'}</p>
                        <p className="text-[10px] text-slate-500 line-clamp-1">{job.title}</p>
                        {onOpenReport && (
                          <Button type="button" size="sm" variant="outline" className="mt-1 h-7 text-[10px]" onClick={() => onOpenReport(job)}>
                            View Bid Report
                          </Button>
                        )}
                      </td>
                      <td className="align-top">
                        <Badge className="text-[10px] border bg-amber-100 text-amber-800 border-amber-200">
                          {job.status === 'AWAITING_CLIENT' ? 'AWAITING_CLIENT' : 'LIVE (parked)'}
                        </Badge>
                      </td>
                      <td className={`align-top text-xs whitespace-nowrap ${deadline?.urgent ? 'font-bold text-red-600' : 'text-slate-600'}`}>{deadline?.text || '—'}</td>
                      <td className="align-top text-xs font-semibold text-slate-700 whitespace-nowrap">{currentHandler(job)}</td>
                      <td className="align-top text-[10px] text-slate-500 whitespace-nowrap">{job.updated_at || job.created_at ? new Date(job.updated_at || job.created_at).toLocaleDateString() : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Card className="shadow-sm border-t-4 border-t-purple-600">
        <CardHeader className="bg-purple-50/50 border-b pb-4">
          <CardTitle className="text-[#0A2647] text-lg flex items-center gap-2"><Briefcase className="w-5 h-5 text-purple-600" /> Master Live Tracking</CardTitle>
          <CardDescription>Internal operations only — MD_CHECKLIST through AWAITING_RECEIPT. SUBMITTED moves to Submitted Tracking; WON stays there; Lost goes to Archive.</CardDescription>
        </CardHeader>
        <CardContent className="pt-4 max-h-[450px] overflow-y-auto pr-2">
          {loading && tracking.length === 0 ? (
            <div className="text-center py-12 text-slate-400"><Loader2 className="w-6 h-6 mx-auto mb-2 animate-spin" /><p className="text-sm">Loading live tracking...</p></div>
          ) : tracking.length === 0 ? (
            <div className="text-center py-12 text-slate-400"><Briefcase className="w-10 h-10 mx-auto mb-2 opacity-30" /><p className="text-sm">No jobs in the internal pipeline.</p></div>
          ) : (
            <table className="premium-table text-sm text-left">
              <thead>
                <tr>
                  <th>Client</th><th>Bid</th><th>Status</th><th>Last date</th><th>Current handler</th><th>SOW</th>
                  {canDelete && <th></th>}
                </tr>
              </thead>
              <tbody>
                {tracking.map((job) => {
                  const deadline = jobDeadline(job);
                  return (
                    <tr key={job._id || job.id} className={deadline?.urgent ? 'bg-red-50' : undefined}>
                      <td className="align-top text-xs font-semibold">{job.client_name || job.client_email || '—'}</td>
                      <td className="align-top">
                        <p className="font-semibold text-xs">{job.bid_no || 'PENDING'}</p>
                        <p className="text-[10px] text-slate-500 line-clamp-1">{job.title}</p>
                      </td>
                      <td className="align-top"><Badge variant="outline" className="text-[10px]">{job.status}</Badge></td>
                      <td className={`align-top text-xs whitespace-nowrap ${deadline?.urgent ? 'font-bold text-red-600' : 'text-slate-600'}`}>{deadline?.text || '—'}</td>
                      <td className="align-top text-xs">{currentHandler(job)}</td>
                      <td className="align-top">
                        {job.sow ? (
                          <Button size="sm" variant="outline" className="h-7 text-[10px]" onClick={() => openWorkflowFile(job._id, 'sow').catch(() => {})}>View SOW</Button>
                        ) : '—'}
                      </td>
                      {canDelete && (
                        <td className="align-top">
                          <Button size="sm" variant="destructive" className="h-7 text-[10px]" onClick={() => remove(job)}>Delete</Button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
