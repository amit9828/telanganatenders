function headerValue(request, name) {
  const headers = request?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  const key = Object.keys(headers).find((item) => item.toLowerCase() === lower);
  return key ? String(headers[key] || '') : '';
}

export function requestAuditMeta(request, { email, isImpersonated } = {}) {
  const forwarded = headerValue(request, 'x-forwarded-for').split(',')[0].trim();
  const realIp = headerValue(request, 'x-real-ip').trim();
  return {
    client_ip: forwarded || realIp || null,
    user_agent: headerValue(request, 'user-agent').trim() || null,
    at: new Date().toISOString(),
    actor_email: email ? String(email).trim().toLowerCase() : null,
    is_impersonated: Boolean(isImpersonated),
  };
}
