'use client';

import { useEffect, useMemo, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { staffHeaders } from '@/components/workflow/api';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

const FILTERS = [
  { key: 'ALL', label: 'All' },
  { key: 'ACCEPTED', label: 'Accepted' },
  { key: 'REJECTED', label: 'Rejected' },
  { key: 'PENDING', label: 'Pending' },
];

const STATUS_STYLE = {
  ACCEPTED: 'bg-emerald-100 text-emerald-800',
  REJECTED: 'bg-red-100 text-red-800',
  PENDING: 'bg-amber-100 text-amber-800',
};

function fmtDate(value) {
  if (!value) return '—';
  const at = new Date(value);
  return Number.isNaN(at.getTime())
    ? '—'
    : at.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function Pill({ label, value }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</p>
      <p className="text-lg font-black text-[#0A2647]">{value}</p>
    </div>
  );
}

/** Read-only suggestion history for one client, with a PDF download. */
export default function ClientSuggestionHistoryDialog({ open, onOpenChange, clientEmail, clientName }) {
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState('ALL');

  useEffect(() => {
    if (!open || !clientEmail) return undefined;
    let cancelled = false;
    setLoading(true);
    setError('');
    setData(null);
    setFilter('ALL');
    fetch(`/api/reports/client-suggestions?client=${encodeURIComponent(clientEmail)}`, {
      credentials: 'include',
      headers: staffHeaders(),
    })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'Could not load suggestion history.');
        if (!cancelled) setData(body);
      })
      .catch((err) => { if (!cancelled) setError(err.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, clientEmail]);

  const rows = useMemo(() => {
    const all = data?.rows || [];
    return filter === 'ALL' ? all : all.filter((row) => row.decision === filter);
  }, [data, filter]);

  const summary = data?.summary;
  const avg = summary?.avg_response_lag_hours == null ? '—' : `${summary.avg_response_lag_hours}h`;

  const download = async () => {
    setDownloading(true);
    try {
      const res = await fetch(`/api/reports/client-suggestions?client=${encodeURIComponent(clientEmail)}&format=pdf`, {
        credentials: 'include',
        headers: staffHeaders(),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Could not generate the PDF.');
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const named = disposition.match(/filename="([^"]+)"/);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = named ? named[1] : 'Suggestions_Report.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{data?.client?.name || clientName || clientEmail} — Suggestion History</DialogTitle>
          <DialogDescription>{clientEmail}. Every tender suggested to this client, newest first.</DialogDescription>
        </DialogHeader>

        {loading && <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
        {error && <p className="text-sm text-red-600">{error}</p>}

        {summary && (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <Pill label="Total Suggested" value={summary.total_suggested} />
              <Pill label="Accepted" value={summary.accepted} />
              <Pill label="Rejected" value={summary.rejected} />
              <Pill label="Pending" value={summary.pending} />
              <Pill label="Avg Response Lag" value={avg} />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {FILTERS.map((item) => (
                  <Button
                    key={item.key}
                    type="button"
                    size="sm"
                    variant={filter === item.key ? 'default' : 'outline'}
                    className="h-7 rounded-full text-xs"
                    onClick={() => setFilter(item.key)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
              <Button type="button" size="sm" onClick={download} disabled={downloading} className="bg-[#0A2647] hover:bg-[#144272]">
                {downloading ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Download className="mr-1 h-4 w-4" />}
                Download PDF
              </Button>
            </div>

            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-3 py-2">#</th>
                    <th className="px-3 py-2">Bid Number &amp; Title</th>
                    <th className="px-3 py-2">Suggested Date</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Decision Date &amp; Lag</th>
                    <th className="px-3 py-2">Rejection Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">No suggestions in this view.</td></tr>
                  )}
                  {rows.map((row, index) => (
                    <tr key={`${row.job_id}-${row.suggested_at}-${index}`} className="border-t border-slate-100 align-top">
                      <td className="px-3 py-2 text-slate-500">{index + 1}</td>
                      <td className="px-3 py-2">
                        <p className="font-mono font-bold text-[#0A2647]">{row.bid_number || 'No bid no'}</p>
                        <p className="text-slate-600">{row.title || 'Untitled tender'}</p>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{fmtDate(row.suggested_at)}</td>
                      <td className="px-3 py-2">
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${STATUS_STYLE[row.decision] || STATUS_STYLE.PENDING}`}>
                          {row.decision === 'ACCEPTED' ? 'Accepted' : row.decision === 'REJECTED' ? 'Rejected' : 'Pending'}
                        </span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {row.decision === 'PENDING'
                          ? <span className="text-slate-500">Waiting {row.lag_label}</span>
                          : <>{fmtDate(row.decided_at)}<span className="block text-slate-500">Lag {row.lag_label}</span></>}
                      </td>
                      <td className="px-3 py-2 text-slate-700">{row.decision === 'REJECTED' && row.rejection_reason ? row.rejection_reason : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
