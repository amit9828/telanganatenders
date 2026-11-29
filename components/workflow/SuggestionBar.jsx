'use client';

import { useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Clock, FileText, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { staffHeaders, staffPdfHref, openWorkflowFile } from '@/components/workflow/api';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { workflowFetch } from '@/components/workflow/api';
import { jobMatchesBoardSearch } from '@/lib/bo-team';

function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString();
}

function clientLabel(job) {
  return job.parked_client_name || job.parked_client_email || 'Unassigned client';
}

export default function SuggestionBar({
  jobs = [],
  pdfEmail,
  onRefresh,
  onPatchJob,
  onOpenReport,
  canAct = true,
  canAssign = false,
  members = [],
  actorEmpId = '',
}) {
  const [busyId, setBusyId] = useState('');
  const [sowByJob, setSowByJob] = useState({});
  const [sowJob, setSowJob] = useState(null);
  const [quotationRequired, setQuotationRequired] = useState(null);
  const [query, setQuery] = useState('');

  const groups = useMemo(() => {
    const map = new Map();
    const visible = (jobs || []).filter((job) => jobMatchesBoardSearch(job, query));
    for (const job of visible) {
      if (!job?.parked_client_email) continue;
      const key = String(job.parked_client_email).toLowerCase();
      if (!map.has(key)) map.set(key, { label: clientLabel(job), email: key, jobs: [] });
      map.get(key).jobs.push(job);
    }
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [jobs, query]);

  const openPdf = async (job) => {
    const tenderId = String(job.tender_id || '');
    const isCustom = tenderId.startsWith('client-req:') || !/^[a-f0-9]{24}$/i.test(tenderId);
    if (isCustom) {
      try {
        await openWorkflowFile(job._id, 'tender');
      } catch (err) {
        toast.error(err.message || 'No tender PDF is attached to this card.');
      }
      return;
    }
    if (!tenderId) return toast.error('No tender PDF is attached to this card.');
    window.location.assign(staffPdfHref(tenderId, { email: pdfEmail, role: 'employee' }));
  };

  const removeParked = async (job) => {
    if (!job?._id) return;
    setBusyId(job._id);
    try {
      const res = await fetch(`/api/workflow/jobs/${job._id}/unpark`, {
        method: 'POST',
        credentials: 'include',
        headers: staffHeaders({ 'Content-Type': 'application/json' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Remove failed (${res.status})`);
      setSowByJob((prev) => {
        const next = { ...prev };
        delete next[job._id];
        return next;
      });
      if (data.job) onPatchJob?.(data.job);
      else onRefresh?.();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const openSowDialog = (job) => {
    setQuotationRequired(null);
    setSowByJob((prev) => ({ ...prev, [job._id]: null }));
    setSowJob(job);
  };

  const assignSow = async (job, assigned_emp_id) => {
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/advance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'assign_sow', assigned_emp_id }),
      });
      if (data?.job) onPatchJob?.(data.job);
      return data;
    } catch (err) {
      toast.error(err.message);
      return null;
    } finally {
      setBusyId('');
    }
  };

  const doSowMyself = async (job) => {
    const data = await assignSow(job, actorEmpId);
    if (!data) return;
    toast.success('SOW task is yours. Upload the SOW PDF to send it to the client.');
    openSowDialog(data.job || job);
  };

  const forwardToClient = async (job, quotationRequired) => {
    const jobId = String(job._id?.$oid || job._id || '');
    const file = sowByJob[job._id] || sowByJob[jobId];
    if (quotationRequired == null) {
      toast.error('Is a Quotation Required from the client? (Yes/No)');
      return;
    }
    if (!file) {
      toast.error('Choose a SOW PDF first.');
      return;
    }
    if (file.type && file.type !== 'application/pdf' && !String(file.name || '').toLowerCase().endsWith('.pdf')) {
      toast.error('SOW must be a PDF.');
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      toast.error('SOW PDF must be under 4MB. Larger files hit the host 4.5MB request limit (413).');
      return;
    }
    if (!jobId) return toast.error('This parked tender is missing an id.');
    setBusyId(jobId);
    try {
      const form = new FormData();
      if (job.parked_client_email) form.append('client_email', String(job.parked_client_email));
      if (job.parked_client_id || job.client_id) {
        form.append('client_id', String(job.parked_client_id || job.client_id));
      }
      form.append('sow', file);
      form.append('quotation_required', quotationRequired ? 'true' : 'false');
      const res = await fetch(`/api/workflow/jobs/${encodeURIComponent(jobId)}/suggest`, {
        method: 'POST',
        credentials: 'include',
        headers: staffHeaders(),
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 413) {
          throw new Error('SOW PDF is too large for the server (over ~4.5MB). Upload a file under 4MB.');
        }
        throw new Error(data.error || `Forward failed (${res.status})`);
      }
      toast.success('Sent to client. They will see it on Recommended.');
      setSowJob(null);
      setSowByJob((prev) => {
        const next = { ...prev };
        delete next[job._id];
        return next;
      });
      if (data.job) onPatchJob?.(data.job);
      else onRefresh?.();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  return (
    <>
    <Card className="tender-shadow">
      <CardHeader>
        <CardTitle className="text-[#0A2647] text-lg">Suggestion Bar</CardTitle>
        <CardDescription>
          Tenders parked for a client. Choose Do it myself or assign a BO member, then upload the SOW PDF and send. The client is not notified until you send.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by tender number or client..."
          className="h-8 max-w-xs text-xs"
        />
        {groups.length === 0 && (
          <p className="text-sm text-slate-400 text-center py-10">{query.trim() ? 'No tender matches that search.' : 'No parked suggestions yet. Select a client and click Suggest on Live Tenders.'}</p>
        )}
        {groups.map((group) => (
          <div key={group.email} className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-black text-[#0A2647] uppercase tracking-wide">{group.label}</h3>
              <Badge variant="outline" className="text-[10px]">{group.jobs.length}</Badge>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
              {group.jobs.map((job) => {
                const assigneeId = String(job.bo_sow_assignee?.emp_id || '');
                const mine = Boolean(assigneeId) && assigneeId === String(actorEmpId || '');
                const cardBusy = busyId === job._id;
                return (
                  <div
                    key={job._id}
                    className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm flex flex-col justify-between min-h-[168px]"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-1">
                        <p className="text-[10px] font-mono font-bold text-amber-800 bg-amber-50 border border-amber-100 rounded px-1.5 py-0.5 inline-block">
                          {job.bid_no || 'No tender no'}
                        </p>
                        {canAct && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 w-6 p-0 text-slate-400 hover:text-red-600 hover:bg-red-50"
                          disabled={busyId === job._id}
                          onClick={() => removeParked(job)}
                          title="Remove suggestion"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                        )}
                      </div>
                      <p className="mt-2 text-xs font-bold text-[#0A2647] line-clamp-2 leading-snug">
                        {job.title || 'Untitled tender'}
                      </p>
                      <p className="mt-2 text-[10px] text-red-600 font-bold flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {fmtDate(job.last_date)}
                      </p>
                    </div>
                    <div className="flex flex-col gap-1.5 pt-2 border-t border-slate-100 mt-2">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-[10px] w-full"
                        onClick={() => openPdf(job)}
                      >
                        <FileText className="w-3 h-3 mr-1" /> View PDF
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-[10px] w-full"
                        onClick={() => onOpenReport?.(job)}
                      >
                        View Bid Report
                      </Button>
                      {canAssign && !assigneeId && (
                        <Button
                          size="sm"
                          className="h-8 text-[10px] w-full bg-emerald-600 hover:bg-emerald-700"
                          disabled={cardBusy}
                          onClick={() => doSowMyself(job)}
                        >
                          <Upload className="w-3 h-3 mr-1" /> {cardBusy ? 'Taking…' : 'Do it myself (Upload SOW)'}
                        </Button>
                      )}
                      {canAssign && assigneeId && !mine && (
                        <p className="text-[10px] font-semibold text-slate-600">
                          Assigned: {job.bo_sow_assignee?.name || assigneeId}
                        </p>
                      )}
                      {canAssign && !mine && (
                        <Select
                          disabled={cardBusy}
                          onValueChange={async (assigned_emp_id) => {
                            const data = await assignSow(job, assigned_emp_id);
                            if (data) toast.success('SOW assigned.');
                          }}
                        >
                          <SelectTrigger className="h-7 text-[10px]">
                            <SelectValue placeholder={assigneeId ? 'Reassign' : 'Assign to BO Member'} />
                          </SelectTrigger>
                          <SelectContent>
                            {members.map((member) => (
                              <SelectItem key={member.emp_id} value={member.emp_id}>{member.name}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      {mine && (
                        <Button
                          size="sm"
                          className="h-8 text-[10px] w-full bg-emerald-600 hover:bg-emerald-700"
                          disabled={cardBusy}
                          onClick={() => openSowDialog(job)}
                        >
                          <Upload className="w-3 h-3 mr-1" /> {cardBusy ? 'Sending…' : 'Upload SOW'}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
    <Dialog open={Boolean(sowJob)} onOpenChange={(open) => { if (!open && busyId !== sowJob?._id) setSowJob(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Upload SOW</DialogTitle>
          <DialogDescription>
            {sowJob?.bid_no || sowJob?.title || 'Tender'}: attach the Scope of Work PDF. The client is notified only after you send.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label>SOW PDF *</Label>
            <input
              type="file"
              accept="application/pdf"
              className="mt-1 block w-full text-sm"
              disabled={busyId === sowJob?._id}
              onChange={(e) => {
                const file = e.target.files?.[0] || null;
                if (sowJob) setSowByJob((prev) => ({ ...prev, [sowJob._id]: file }));
              }}
            />
          </div>
          <div>
            <Label>Is a Quotation Required from the client? (Yes/No) *</Label>
            <div className="mt-1 flex gap-2">
              <Button type="button" variant={quotationRequired === true ? 'default' : 'outline'} onClick={() => setQuotationRequired(true)}>Yes</Button>
              <Button type="button" variant={quotationRequired === false ? 'default' : 'outline'} onClick={() => setQuotationRequired(false)}>No</Button>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busyId === sowJob?._id} onClick={() => setSowJob(null)}>Cancel</Button>
          <Button
            className="bg-emerald-600 hover:bg-emerald-700"
            disabled={!sowJob || !sowByJob[sowJob._id] || quotationRequired == null || busyId === sowJob?._id}
            onClick={() => sowJob && forwardToClient(sowJob, quotationRequired)}
          >
            {busyId === sowJob?._id ? 'Sending…' : 'Send to Client'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
