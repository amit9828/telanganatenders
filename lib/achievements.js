export const ACHIEVEMENT_MAX_BYTES = 5 * 1024 * 1024;

export function canManageAchievements(actor) {
  const role = String(actor?.role || '').trim().toUpperCase();
  return role === 'MD' || role === 'ADMIN';
}

/** PNG, JPEG, or WEBP by file signature. Anything else, including a PDF, is rejected. */
export function achievementImageKind(buffer) {
  if (!buffer || buffer.length < 12 || buffer.length > ACHIEVEMENT_MAX_BYTES) return null;
  const hex = buffer.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('52494646') && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
