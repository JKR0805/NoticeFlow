export interface AppliesTo {
  branch?: string | null;
  section?: string | null;
  semester?: number | null;
}

export interface ProfileFilter {
  branch?: string | null;
  section?: string | null;
  semester?: number | null;
}

const norm = (s: string) => s.trim().toLowerCase();
const splitList = (s: string) => s.split(/\s*(?:[/,&;]|\band\b)\s*/i).map(norm).filter(Boolean);

/**
 * Should this row be pre-selected for the student? (plan §3.2)
 * - Nothing specified on the row => it applies to everyone => selected.
 * - A field the profile has not set cannot rule a row out => selected.
 * - Every field that BOTH sides specify must match (case-insensitive).
 * Rows that do not match are still stored and shown, just not pre-selected.
 */
export function matchesProfile(appliesTo: AppliesTo | null | undefined, profile: ProfileFilter | null | undefined): boolean {
  if (!appliesTo || !profile) return true;
  const textFields = ['branch', 'section'] as const;
  for (const f of textFields) {
    const want = appliesTo[f];
    const have = profile[f];
    // A notice open to several branches/sections is written "CSE / ECE" or "A, B": any one match is enough.
    if (want && have && !splitList(want).includes(norm(have))) return false;
  }
  if (appliesTo.semester != null && profile.semester != null && appliesTo.semester !== profile.semester) return false;
  return true;
}
