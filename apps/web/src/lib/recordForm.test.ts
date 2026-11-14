import { describe, expect, it } from 'vitest';
import { buildPatch, formFromRecord, remapKind, type RecordRow } from './recordForm';

function rec(over: Partial<RecordRow> = {}): RecordRow {
  return {
    id: 'r1', source_id: 's1', record_type: 'exam', title: 'Operating Systems', description: null, subject_or_course: null, organizer: null,
    applies_to: { branch: 'CSE', semester: 5 }, start_at: '2026-12-14T04:00:00.000Z', start_date: null, end_at: '2026-12-14T07:00:00.000Z',
    end_date: null, due_at: null, due_date: null, is_all_day: false, timezone: 'Asia/Kolkata', raw_date_text: null, location: null, url: null,
    eligibility: null, instructions: [], preselected: true, warnings: [], status: 'draft', version: 1, created_at: '', updated_at: '', ...over,
  };
}

describe('formFromRecord', () => {
  it('shows times as wall clock in the record timezone', () => {
    const f = formFromRecord(rec());
    expect(f.start).toBe('2026-12-14T09:30');
    expect(f.end).toBe('2026-12-14T12:30');
    expect(f.allDay).toBe(false);
  });
  it('shows date-only values untouched', () => {
    const f = formFromRecord(rec({ start_at: null, end_at: null, start_date: '2026-12-14', is_all_day: true }));
    expect(f).toMatchObject({ allDay: true, start: '2026-12-14', end: '' });
  });
  it('splits deadlines into date-only vs timed', () => {
    expect(formFromRecord(rec({ record_type: 'assignment', start_at: null, end_at: null, due_date: '2026-12-20' }))).toMatchObject({ dueTimed: false, due: '2026-12-20' });
    expect(formFromRecord(rec({ record_type: 'assignment', start_at: null, end_at: null, due_at: '2026-12-20T18:29:00Z' }))).toMatchObject({ dueTimed: true, due: '2026-12-20T23:59' });
  });
});

describe('buildPatch', () => {
  it('is empty when nothing changed (so a form is not "dirty" just from rendering it)', () => {
    expect(buildPatch(rec(), formFromRecord(rec())).patch).toEqual({});
    expect(buildPatch(rec({ is_all_day: true, start_at: null, end_at: null, start_date: '2026-12-14' }), formFromRecord(rec({ is_all_day: true, start_at: null, end_at: null, start_date: '2026-12-14' }))).patch).toEqual({});
  });

  it('sends only what changed', () => {
    const f = { ...formFromRecord(rec()), title: ' Operating Systems II ', location: 'Hall 3' };
    expect(buildPatch(rec(), f).patch).toEqual({ title: 'Operating Systems II', location: 'Hall 3' });
  });

  it('converts an edited wall time back to the record zone', () => {
    const f = { ...formFromRecord(rec()), start: '2026-12-14T10:00' };
    expect(buildPatch(rec(), f).patch).toEqual({ start_at: '2026-12-14T10:00:00+05:30' });
  });

  it('turning an event into all-day swaps the fields and clears the timestamps', () => {
    const f = { ...formFromRecord(rec()), allDay: true, start: '2026-12-14', end: '' };
    expect(buildPatch(rec(), f).patch).toEqual({ is_all_day: true, start_date: '2026-12-14', start_at: null, end_at: null });
  });

  it('turning all-day into timed swaps back', () => {
    const r = rec({ is_all_day: true, start_at: null, end_at: null, start_date: '2026-12-14' });
    const f = { ...formFromRecord(r), allDay: false, start: '2026-12-14T09:30' };
    expect(buildPatch(r, f).patch).toEqual({ is_all_day: false, start_at: '2026-12-14T09:30:00+05:30', start_date: null });
  });

  it('only changes applies_to when a part of it changed, sending all of it', () => {
    const f = { ...formFromRecord(rec()), branch: 'ECE' };
    expect(buildPatch(rec(), f).patch).toEqual({ applies_to: { branch: 'ECE', section: null, semester: 5 } });
    const cleared = { ...formFromRecord(rec()), branch: '', semester: '' };
    expect(buildPatch(rec(), cleared).patch).toEqual({ applies_to: { branch: null, section: null, semester: null } });
  });

  it('validates before sending', () => {
    const base = formFromRecord(rec());
    expect(buildPatch(rec(), { ...base, title: '  ' }).error).toMatch(/Title/);
    expect(buildPatch(rec(), { ...base, semester: '5.5' }).error).toMatch(/Semester/);
    expect(buildPatch(rec(), { ...base, semester: '99' }).error).toMatch(/Semester/);
    expect(buildPatch(rec(), { ...base, start: '2026-12-14T13:00' }).error).toMatch(/end cannot be before/);
    expect(buildPatch(rec(), { ...base, start: '2026-02-31T09:00' }).error).toMatch(/valid/);
  });

  it('edits a date-only deadline and a timed deadline', () => {
    const r = rec({ record_type: 'assignment', start_at: null, end_at: null, due_date: '2026-12-20' });
    expect(buildPatch(r, { ...formFromRecord(r), due: '2026-12-22' }).patch).toEqual({ due_date: '2026-12-22' });
    const timed = { ...formFromRecord(r), dueTimed: true, due: '2026-12-22T23:59' };
    expect(buildPatch(r, timed).patch).toEqual({ due_at: '2026-12-22T23:59:00+05:30', due_date: null });
  });
});

describe('remapKind (changing a type must not lose the date)', () => {
  it('exam -> assignment carries the start into the deadline', () => {
    const f = remapKind(formFromRecord(rec()), 'assignment');
    expect(f).toMatchObject({ record_type: 'assignment', dueTimed: true, due: '2026-12-14T09:30' });
  });
  it('all-day exam -> assignment keeps it date-only', () => {
    const r = rec({ is_all_day: true, start_at: null, end_at: null, start_date: '2026-12-14' });
    expect(remapKind(formFromRecord(r), 'assignment')).toMatchObject({ dueTimed: false, due: '2026-12-14' });
  });
  it('assignment -> exam carries the deadline into the start', () => {
    const r = rec({ record_type: 'assignment', start_at: null, end_at: null, due_at: '2026-12-20T18:29:00Z' });
    expect(remapKind(formFromRecord(r), 'exam')).toMatchObject({ record_type: 'exam', allDay: false, start: '2026-12-20T23:59' });
  });
  it('switching within the same kind changes only the type', () => {
    const f = formFromRecord(rec());
    expect(remapKind(f, 'class')).toEqual({ ...f, record_type: 'class' });
  });
  it('the resulting patch for exam -> assignment clears the event fields and sets the deadline', () => {
    const r = rec();
    const patch = buildPatch(r, remapKind(formFromRecord(r), 'assignment')).patch;
    expect(patch).toEqual({ record_type: 'assignment', due_at: '2026-12-14T09:30:00+05:30', start_at: null, end_at: null });
  });
});
