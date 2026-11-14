import { describe, expect, it } from 'vitest';
import { EMPTY_FORM, formFromProfile, sameProfile, toPayload } from './profileForm';

describe('profile form', () => {
  it('round-trips a profile', () => {
    const p = { institution: 'Sample University', department: 'CS', branch: 'ECE', section: 'A', year: 3, semester: 5 };
    expect(toPayload(formFromProfile(p)).payload).toEqual(p);
  });
  it('turns empty fields into null and trims text', () => {
    expect(toPayload({ ...EMPTY_FORM, branch: '  ECE ' }).payload).toEqual({ institution: null, department: null, branch: 'ECE', section: null, year: null, semester: null });
    expect(toPayload(EMPTY_FORM).payload).toEqual({ institution: null, department: null, branch: null, section: null, year: null, semester: null });
  });
  it('rejects bad numbers with a message naming the field', () => {
    expect(toPayload({ ...EMPTY_FORM, semester: '0' }).error).toMatch(/Semester/);
    expect(toPayload({ ...EMPTY_FORM, semester: '21' }).error).toMatch(/Semester/);
    expect(toPayload({ ...EMPTY_FORM, semester: '5.5' }).error).toMatch(/Semester/);
    expect(toPayload({ ...EMPTY_FORM, semester: 'five' }).error).toMatch(/Semester/);
    expect(toPayload({ ...EMPTY_FORM, year: '11' }).error).toMatch(/Year/);
  });
  it('detects whether anything changed, ignoring surrounding spaces', () => {
    const a = { ...EMPTY_FORM, branch: 'ECE' };
    expect(sameProfile(a, { ...a, branch: 'ECE ' })).toBe(true);
    expect(sameProfile(a, { ...a, section: 'A' })).toBe(false);
  });
});
