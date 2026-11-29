'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { workflowFetch } from '@/components/workflow/api';

function QueryRow({ job, query, team, onChanged, readOnly = false }) {
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);

  const patch = async (action, extra = {}) => {
    setBusy(true);
    try {
      await workflowFetch(`/api/workflow/jobs/${job._id}/queries/${query.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, remarks, ...extra }),
      });
      toast.success('Query updated.');
      onChanged?.();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-slate-200 p-3 space-y-2 bg-white">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-bold text-[#0A2647]">{query.title}</p>
        <span className="text-[10px] font-bold uppercase text-slate-500">
          {query.status}{query.escalated ? ' · escalated' : ''}{query.overdue ? ' · overdue' : ''}
        </span>
      </div>
      <p className="text-xs text-slate-600">{query.description}</p>
      <p className="text-[11px] text-slate-500">
        Raised by {query.raised_by?.name || query.raised_by?.email || 'BO'} · Resolver {query.resolver?.name || 'unassigned'}
      </p>
      {query.resolution_remarks && <p className="text-xs text-emerald-700">Resolved: {query.resolution_remarks}</p>}
      {query.status === 'OPEN' && !readOnly && (
        <>
          <Textarea rows={2} placeholder="Resolution remarks" value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => patch('resolve')}>Resolve</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => patch('escalate')}>Escalate</Button>
            <select
              className="h-8 rounded-md border px-2 text-xs"
              defaultValue=""
              onChange={(e) => { if (e.target.value) patch('reassign', { resolver_emp_id: e.target.value }); }}
            >
              <option value="">Reassign</option>
              {team.map((member) => <option key={member.emp_id} value={member.emp_id}>{member.name}</option>)}
            </select>
          </div>
        </>
      )}
    </div>
  );
}

export default function BoQueriesBoard({ jobs = [], team = [], onRefresh, readOnly = false }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [jobId, setJobId] = useState('');
  const [resolver, setResolver] = useState('');
  const [file, setFile] = useState(null);
  const [filter, setFilter] = useState('OPEN');

  const raise = async (event) => {
    event.preventDefault();
    if (!jobId) return toast.error('Pick a job.');
    const form = new FormData();
    form.append('title', title);
    form.append('description', description);
    form.append('type', 'MISSING_DOC');
    if (resolver) form.append('resolver_emp_id', resolver);
    if (file) form.append('evidence', file);
    try {
      await workflowFetch(`/api/workflow/jobs/${jobId}/queries`, { method: 'POST', body: form });
      toast.success('Query raised.');
      setTitle('');
      setDescription('');
      setFile(null);
      onRefresh?.();
    } catch (err) {
      toast.error(err.message);
    }
  };

  const visible = (query) => {
    if (filter === 'RESOLVED') return query.status === 'RESOLVED';
    if (filter === 'ESCALATED') return query.escalated;
    if (filter === 'OVERDUE') return query.overdue;
    return query.status === 'OPEN';
  };

  return (
    <div className="space-y-4">
      <h3 className="font-bold text-[#0A2647]">Job queries</h3>
      {!readOnly && <form onSubmit={raise} className="grid sm:grid-cols-2 gap-2 rounded-xl border border-slate-200 p-3 bg-slate-50">
        <select className="h-9 rounded-md border px-2 text-sm" value={jobId} onChange={(e) => setJobId(e.target.value)}>
          <option value="">Job</option>
          {jobs.map((job) => <option key={job._id} value={job._id}>{job.bid_no || job.title}</option>)}
        </select>
        <select className="h-9 rounded-md border px-2 text-sm" value={resolver} onChange={(e) => setResolver(e.target.value)}>
          <option value="">Resolver</option>
          {team.map((member) => <option key={member.emp_id} value={member.emp_id}>{member.name}</option>)}
        </select>
        <Input placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} required />
        <Input type="file" accept="application/pdf,image/png,image/jpeg,image/webp" onChange={(e) => setFile(e.target.files?.[0] || null)} />
        <Textarea className="sm:col-span-2" rows={2} placeholder="What is missing?" value={description} onChange={(e) => setDescription(e.target.value)} />
        <Button type="submit" className="sm:col-span-2">Raise query</Button>
      </form>}
      <div className="flex gap-2">
        {['OPEN', 'RESOLVED', 'ESCALATED', 'OVERDUE'].map((item) => (
          <Button key={item} size="sm" variant={filter === item ? 'default' : 'outline'} onClick={() => setFilter(item)}>{item}</Button>
        ))}
      </div>
      {jobs.map((job) => {
        const queries = (job.queries || []).filter(visible);
        if (!queries.length) return null;
        return (
          <section key={job._id} className="space-y-2">
            <h4 className="text-sm font-bold text-[#0A2647]">{job.bid_no || job.title}</h4>
            {queries.map((query) => (
              <QueryRow key={query.id} job={job} query={query} team={team} onChanged={onRefresh} readOnly={readOnly} />
            ))}
          </section>
        );
      })}
    </div>
  );
}
