export const DESIGNATIONS = {
  GM: 'GM',
  DOC_TEAM_TL: 'DOC_TEAM_TL',
  DOC_TEAM_MEMBER: 'DOC_TEAM_MEMBER',
  BO_TL: 'BO_TL',
  BO_MEMBER: 'BO_MEMBER',
};

export const DESIGNATION_LABELS = {
  GM: 'General Manager',
  DOC_TEAM_TL: 'Doc Team TL',
  DOC_TEAM_MEMBER: 'Employee',
  BO_TL: 'BO Team Lead',
  BO_MEMBER: 'BO Member',
};

export function matchDesignation(value) {
  const raw = String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!raw) return null;
  if (raw === 'GM' || raw === 'GENERAL_MANAGER') return DESIGNATIONS.GM;
  if (raw === 'BO_TL' || raw === 'BO_TEAM_TL' || raw === 'BO_LEAD' || raw === 'BID_OPS_TL') {
    return DESIGNATIONS.BO_TL;
  }
  if (raw === 'BO_MEMBER' || raw === 'BO' || raw === 'BO_TEAM' || raw === 'BID_OPS') {
    return DESIGNATIONS.BO_MEMBER;
  }
  if (raw === 'DOC_TEAM_TL' || raw === 'TL' || raw === 'TEAM_LEAD' || raw === 'TEAMLEAD' || raw === 'TEAM_LEADER' || raw === 'DOC_TEAM_LEAD') {
    return DESIGNATIONS.DOC_TEAM_TL;
  }
  if (raw === 'DOC_TEAM_MEMBER' || raw === 'MEMBER' || raw === 'EMPLOYEE' || raw === 'MAKER') {
    return DESIGNATIONS.DOC_TEAM_MEMBER;
  }
  return null;
}

export function normalizeDesignation(value) {
  return matchDesignation(value) || DESIGNATIONS.DOC_TEAM_MEMBER;
}

export function resolveStaffDesignation(member) {
  return matchDesignation(member?.designation) || matchDesignation(member?.role) || DESIGNATIONS.DOC_TEAM_MEMBER;
}

export function isGmActor(actor) {
  if (!actor) return false;
  if (matchDesignation(actor.designation) === DESIGNATIONS.GM) return true;
  const role = String(actor.role || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  return role === 'GM' || role === 'GENERAL_MANAGER';
}

export function isBoTl(actor) {
  if (!actor) return false;
  return matchDesignation(actor.designation) === DESIGNATIONS.BO_TL
    || matchDesignation(actor.role) === DESIGNATIONS.BO_TL;
}

export function isBoMember(actor) {
  if (!actor) return false;
  return matchDesignation(actor.designation) === DESIGNATIONS.BO_MEMBER
    || matchDesignation(actor.role) === DESIGNATIONS.BO_MEMBER;
}

export function isBoActor(actor) {
  return isBoTl(actor) || isBoMember(actor);
}

export function staffRoleOf(member) {
  return matchDesignation(member?.designation) || matchDesignation(member?.role);
}

export function deskPathForDesignation(designation) {
  const d = normalizeDesignation(designation);
  if (d === DESIGNATIONS.GM) return '/gm';
  if (d === DESIGNATIONS.DOC_TEAM_TL) return '/tl';
  if (d === DESIGNATIONS.BO_TL || d === DESIGNATIONS.BO_MEMBER) return '/bo';
  return '/employee';
}

export function deskPathForStaff(member) {
  return deskPathForDesignation(resolveStaffDesignation(member));
}

export function loginAsLabel(member) {
  const d = resolveStaffDesignation(member);
  if (d === DESIGNATIONS.GM) return 'Login as GM';
  if (d === DESIGNATIONS.DOC_TEAM_TL) return 'Login as TL';
  if (d === DESIGNATIONS.BO_TL) return 'Login as BO Lead';
  if (d === DESIGNATIONS.BO_MEMBER) return 'Login as BO';
  return 'Login as Employee';
}
