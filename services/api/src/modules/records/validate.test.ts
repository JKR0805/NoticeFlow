import { describe, expect, it } from 'vitest';
import { editSchema, normalizeForms, validateDateFields } from './validate.js';

const ok = (o: unknown) => editSchema.safeParse(o).success;

describe('editSchema', () => {
  it('accepts a normal partial edit', () => {
    expect(ok({ title: 'Operating Systems', applies_to: { branch: 'CSE', semester: 5 }, start_at: '2026-12-14T09:30:00+05:30' })).toBe(true);
  });
  it('rejects an empty patch', () => expect(ok({})).toBe(false));
  it('rejects server-controlled and unknown fields (no mass assignment)', () => {
    for (const f of ['status', 'user_id', 'source_id', 'version', 'id', 'warnings', 'preselected', 'bogus']) {
      expect(ok({ title: 'x', [f]: 'y' })).toBe(false);
    }
  });
  it('rejects bad values', () => {
    expect(ok({ title: '   ' })).toBe(false);
    expect(ok({ record_type: 'party' })).toBe(false);
    expect(ok({ timezone: 'Mars/Olympus' })).toBe(false);
    expect(ok({ start_at: '2026-12-14 09:30' })).toBe(false); // no offset
    expect(ok({ start_date: '2026-02-31' })).toBe(false); // not a real date
    expect(ok({ start_date: '14/12/2026' })).toBe(false);
    expect(ok({ applies_to: { branch: 'CSE', extra: 1 } })).toBe(false);
    expect(ok({ applies_to: { semester: 0 } })).toBe(false);
  });
  it('only stores http(s) URLs (the UI renders them as links)', () => {
    expect(ok({ url: 'https://example.com/apply' })).toBe(true);
    expect(ok({ url: 'javascript:alert(1)' })).toBe(false);
    expect(ok({ url: 'data:text/html,<script>1</script>' })).toBe(false);
    expect(ok({ url: 'not a url' })).toBe(false);
    expect(ok({ url: null })).toBe(true);
  });
});

describe('normalizeForms', () => {
  it('setting a timestamp clears the date form and vice versa', () => {
    expect(normalizeForms({ start_at: '2026-12-14T09:30:00+05:30' }).patch).toMatchObject({ start_date: null });
    expect(normalizeForms({ due_date: '2026-12-20' }).patch).toMatchObject({ due_at: null });
  });
  it('rejects sending both forms of one value', () => {
    expect(normalizeForms({ start_at: '2026-12-14T09:30:00+05:30', start_date: '2026-12-14' }).error).toMatch(/not both/);
  });
  it('clearing a value does not touch the other form', () => {
    expect(normalizeForms({ start_at: null }).patch).toEqual({ start_at: null });
  });
});

describe('validateDateFields (mirrors the DB CHECK constraints)', () => {
  it('passes valid combinations', () => {
    expect(validateDateFields({ start_at: '2026-12-14T09:30:00+05:30', end_at: '2026-12-14T12:30:00+05:30' })).toBeNull();
    expect(validateDateFields({ start_date: '2026-12-14', is_all_day: true })).toBeNull();
    expect(validateDateFields({ due_date: '2026-12-20' })).toBeNull();
  });
  it('rejects both forms of one value', () => {
    expect(validateDateFields({ start_at: '2026-12-14T09:30:00+05:30', start_date: '2026-12-14' })).toMatch(/cannot both/);
  });
  it('rejects an all-day record with a time', () => {
    expect(validateDateFields({ is_all_day: true, start_at: '2026-12-14T09:30:00+05:30' })).toMatch(/all-day/);
  });
  it('rejects end before start, for times and for dates', () => {
    expect(validateDateFields({ start_at: '2026-12-14T12:30:00+05:30', end_at: '2026-12-14T09:30:00+05:30' })).toMatch(/end must not/);
    expect(validateDateFields({ start_date: '2026-12-15', end_date: '2026-12-14' })).toMatch(/end date/);
  });
  it('accepts Date objects as returned by the driver', () => {
    expect(validateDateFields({ start_at: new Date('2026-12-14T04:00:00Z'), end_at: new Date('2026-12-14T07:00:00Z') })).toBeNull();
  });
});
