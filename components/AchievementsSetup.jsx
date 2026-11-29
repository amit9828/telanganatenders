'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { toast } from 'sonner';

export default function AchievementsSetup({ token }) {
  const [items, setItems] = useState([]);
  const [file, setFile] = useState(null);
  const [caption, setCaption] = useState('');
  const [busy, setBusy] = useState(false);

  const headers = () => (token ? { Authorization: `Bearer ${token}` } : {});

  const load = () => {
    fetch('/api/achievements')
      .then((res) => res.json())
      .then((data) => setItems(Array.isArray(data.items) ? data.items : []))
      .catch(() => {});
  };

  useEffect(() => { load(); }, []);

  const upload = async (event) => {
    event.preventDefault();
    if (!file) return toast.error('Choose an image.');
    const form = new FormData();
    form.append('file', file);
    if (caption.trim()) form.append('caption', caption.trim());
    setBusy(true);
    try {
      const res = await fetch('/api/achievements', { method: 'POST', credentials: 'include', headers: headers(), body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed.');
      setFile(null);
      setCaption('');
      event.target.reset();
      toast.success('Achievement added.');
      load();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/achievements/${id}`, { method: 'DELETE', credentials: 'include', headers: headers() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not delete.');
      setItems((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="text-[#0A2647]">Achievements (Home Page Showcase)</CardTitle>
        <CardDescription>Recommended: 9:16 vertical portrait images for mobile & desktop</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={upload} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="text-sm font-semibold text-slate-700">
            Image
            <input type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" className="mt-1 block text-xs" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </label>
          <label className="text-sm font-semibold text-slate-700">
            Caption
            <input value={caption} onChange={(e) => setCaption(e.target.value)} className="mt-1 block h-9 rounded-md border px-2 text-sm" placeholder="Optional" />
          </label>
          <Button type="submit" disabled={busy}>Upload</Button>
        </form>
        <div className="flex gap-3 overflow-x-auto pb-2">
          {items.map((item) => (
            <figure key={item.id} className="w-[140px] shrink-0 space-y-2">
              <img src={item.image} alt={item.caption || 'Achievement'} className="aspect-[9/16] w-full rounded-xl object-cover shadow" />
              <Button type="button" size="sm" variant="outline" className="w-full" disabled={busy} onClick={() => remove(item.id)}>Delete</Button>
            </figure>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
