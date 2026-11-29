// Runs in middleware (edge) and in node tests, so keep it import-light and pure.
import { DESIGNATIONS, matchDesignation } from './designations.js';

function key(value) {
  return String(value || '').toUpperCase().replace(/[\s-]+/g, '_');
}

function isBoValue(value) {
  const d = matchDesignation(value);
  return d === DESIGNATIONS.BO_TL || d === DESIGNATIONS.BO_MEMBER;
}

/** Which desk a NextAuth token belongs to: md | gm | tl | bo | employee | client | ''. */
export function deskOf(token) {
  const role = key(token?.role);
  const designation = key(token?.designation);
  if (role === 'MD' || role === 'ADMIN') return 'md';
  if (designation === 'GM' || role === 'GM' || role === 'GENERAL_MANAGER') return 'gm';
  if (designation === 'DOC_TEAM_TL' || designation === 'TL' || role === 'TL') return 'tl';
  if (isBoValue(token?.designation) || isBoValue(token?.role)) return 'bo';
  if (designation === 'DOC_TEAM_MEMBER' || role === 'EMPLOYEE' || token?.emp_id) return 'employee';
  if (token?.email) return 'client';
  return '';
}

/**
 * Whether a caller may open `kind`. The MD session cookie grants MD access on its own;
 * it never hides the desk of a staff login sharing the same browser.
 */
export function canEnterDesk(kind, { tokenDesk = '', mdCookie = false, authed = false, impersonationOk = false } = {}) {
  const isMd = tokenDesk === 'md' || Boolean(mdCookie);
  if (kind === 'md') return isMd;
  if (kind === 'gm') return tokenDesk === 'gm' || isMd;
  if (kind === 'tl') return tokenDesk === 'tl' || isMd || Boolean(impersonationOk);
  if (kind === 'bo') return tokenDesk === 'bo' || isMd || Boolean(impersonationOk);
  if (kind === 'employee') return (Boolean(authed) && tokenDesk !== 'client') || isMd;
  if (kind === 'client') return Boolean(authed);
  return false;
}
