export interface Profile {
  institution: string | null; department: string | null; branch: string | null; section: string | null;
  year: number | null; semester: number | null;
}
/** What the user types. Numbers are text until validated. */
export interface ProfileForm { institution: string; department: string; branch: string; section: string; year: string; semester: string }

export const EMPTY_FORM: ProfileForm = { institution: '', department: '', branch: '', section: '', year: '', semester: '' };

export const formFromProfile = (p: Profile): ProfileForm => ({
  institution: p.institution ?? '', department: p.department ?? '', branch: p.branch ?? '', section: p.section ?? '',
  year: p.year != null ? String(p.year) : '', semester: p.semester != null ? String(p.semester) : '',
});

function whole(text: string, min: number, max: number, label: string): { value: number | null; error?: string } {
  const t = text.trim();
  if (t === '') return { value: null };
  const n = Number(t);
  if (!Number.isInteger(n) || n < min || n > max) return { value: null, error: `${label} must be a whole number from ${min} to ${max}.` };
  return { value: n };
}

/** Validate before sending, so the user gets the message next to the field instead of a server error. */
export function toPayload(f: ProfileForm): { payload?: Profile; error?: string } {
  const year = whole(f.year, 1, 10, 'Year');
  if (year.error) return { error: year.error };
  const semester = whole(f.semester, 1, 20, 'Semester');
  if (semester.error) return { error: semester.error };
  const text = (s: string) => (s.trim() === '' ? null : s.trim());
  return {
    payload: {
      institution: text(f.institution), department: text(f.department), branch: text(f.branch), section: text(f.section),
      year: year.value, semester: semester.value,
    },
  };
}

export const sameProfile = (a: ProfileForm, b: ProfileForm) => (Object.keys(a) as (keyof ProfileForm)[]).every((k) => a[k].trim() === b[k].trim());
