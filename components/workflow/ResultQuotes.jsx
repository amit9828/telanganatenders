'use client';

import { toast } from 'sonner';
import { openWorkflowFile } from '@/components/workflow/api';

function money(value) {
  const amount = Number(value);
  return amount > 0 ? amount : null;
}

export default function ResultQuotes({ job }) {
  const rows = [
    ['L1', job?.l1_quotation ?? job?.l1_price],
    ['L2', job?.l2_quotation],
    ['L3', job?.l3_quotation],
  ].filter(([, value]) => money(value));
  const shot = job?.result_screenshot?.name || job?.result_screenshot?.r2_key || job?.result_screenshot?.pdf_base64;
  if (!rows.length && !shot) return null;
  return (
    <div className="space-y-1 px-1">
      {rows.map(([label, value]) => (
        <p key={label} className="text-xs font-semibold text-emerald-800">
          {label}: ₹{money(value).toLocaleString('en-IN')}
        </p>
      ))}
      {shot && (
        <button
          type="button"
          className="text-xs font-semibold text-blue-700 underline"
          onClick={() => openWorkflowFile(job._id, 'result_screenshot').catch((err) => toast.error(err.message || 'Could not open the result screenshot'))}
        >
          View Result Screenshot
        </button>
      )}
    </div>
  );
}
