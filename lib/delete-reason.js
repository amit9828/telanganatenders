/** Confirm an MD delete. Returns null when cancelled, otherwise the optional reason ('' when blank). */
export function askDeleteReason(message) {
  if (typeof window === 'undefined') return null;
  const answer = window.prompt(`${message}\n\nReason (optional):`, '');
  if (answer === null) return null;
  return String(answer).trim();
}

export function withDeleteReason(url, reason) {
  if (!reason) return url;
  return `${url}${url.includes('?') ? '&' : '?'}reason=${encodeURIComponent(reason)}`;
}
