'use client';

import { useCallback, useEffect, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';

export function useDeskTab(name, fallback, allowed, aliases = {}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const raw = searchParams.get(name) || '';
  const mapped = aliases[raw] || raw;
  const fromUrl = allowed.includes(mapped) ? mapped : fallback;
  const [value, setValueState] = useState(fromUrl);

  const setValue = useCallback((next) => {
    const resolved = aliases[next] && allowed.includes(aliases[next]) ? aliases[next] : (allowed.includes(next) ? next : fallback);
    setValueState(resolved);
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (!resolved || resolved === fallback) params.delete(name);
    else params.set(name, resolved);
    const query = params.toString();
    const path = pathname || window.location.pathname;
    const url = query ? `${path}?${query}` : path;
    window.history.replaceState(window.history.state, '', url);
  }, [aliases, allowed, fallback, name, pathname]);

  useEffect(() => {
    if (raw && aliases[raw] && aliases[raw] !== raw) setValue(aliases[raw]);
  }, [aliases, raw, setValue]);

  return [value, setValue];
}
