import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { NoDateError, buildEvent, eventIdForRecord, type EventRecord } from './eventMapping.js';

const base: EventRecord = { id: '8bff5380-10ac-41a4-b927-6fd04447e77d', record_type: 'exam', title: 'Operating Systems', timezone: 'Asia/Kolkata', version: 1 };

describe('eventIdForRecord (deterministic Google event id)', () => {
  it('is stable for the same record and different for different records', () => {
    expect(eventIdForRecord(base.id)).toBe(eventIdForRecord(base.id.toUpperCase()));
    expect(eventIdForRecord(base.id)).not.toBe(eventIdForRecord(randomUUID()));
  });
  it("only uses Google's allowed alphabet (a-v, 0-9) and a legal length, for many ids", () => {
    for (let i = 0; i < 500; i++) {
      const id = eventIdForRecord(randomUUID());
      expect(id).toMatch(/^[0-9a-v]{26}$/);
    }
  });
  it('is injective on a large sample (no collisions)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(eventIdForRecord(randomUUID()));
    expect(seen.size).toBe(5000);
  });
  it('matches a known vector so the encoding can never drift silently', () => {
    expect(eventIdForRecord('00000000-0000-0000-0000-000000000000')).toBe('00000000000000000000000000');
    expect(eventIdForRecord('ffffffff-ffff-ffff-ffff-ffffffffffff')).toBe('vvvvvvvvvvvvvvvvvvvvvvvvvs');
  });
  it('rejects non-UUIDs', () => expect(() => eventIdForRecord('abc')).toThrow());
});

describe('buildEvent', () => {
  it('maps a timed exam, keeping the stated end and the record timezone', () => {
    const e = buildEvent({ ...base, start_at: new Date('2026-12-14T04:00:00Z'), end_at: new Date('2026-12-14T07:00:00Z') });
    expect(e.start).toEqual({ dateTime: '2026-12-14T04:00:00.000Z', timeZone: 'Asia/Kolkata' });
    expect(e.end).toEqual({ dateTime: '2026-12-14T07:00:00.000Z', timeZone: 'Asia/Kolkata' });
    expect(e.summary).toBe('Operating Systems');
    expect(e.extendedProperties.private).toEqual({ noticeflowRecordId: base.id, noticeflowVersion: '1' });
    expect(e.description).not.toContain('No end time'); // the end was real
  });
  it('states it when the end time had to be chosen', () => {
    const e = buildEvent({ ...base, start_at: '2026-12-14T04:00:00Z' });
    expect(e.end.dateTime).toBe('2026-12-14T05:00:00.000Z');
    expect(e.description).toContain('No end time was given');
  });
  it('maps an all-day record with an EXCLUSIVE end date', () => {
    expect(buildEvent({ ...base, start_date: '2026-12-14', is_all_day: true })).toMatchObject({ start: { date: '2026-12-14' }, end: { date: '2026-12-15' } });
    expect(buildEvent({ ...base, start_date: '2026-12-14', end_date: '2026-12-16', is_all_day: true })).toMatchObject({ end: { date: '2026-12-17' } });
  });
  it('crosses month and year boundaries correctly', () => {
    expect(buildEvent({ ...base, start_date: '2026-12-31', is_all_day: true }).end.date).toBe('2027-01-01');
    expect(buildEvent({ ...base, start_date: '2028-02-28', end_date: '2028-02-28', is_all_day: true }).end.date).toBe('2028-02-29');
  });
  it('ignores an end date earlier than the start rather than producing an invalid event', () => {
    expect(buildEvent({ ...base, start_date: '2026-12-14', end_date: '2026-12-10', is_all_day: true }).end.date).toBe('2026-12-15');
  });
  it('deadlines use the due fields, are titled "Due:", and never reuse event fields', () => {
    const e = buildEvent({ ...base, record_type: 'assignment', title: 'Assignment 3', due_date: '2026-12-20', start_at: '2026-01-01T00:00:00Z' });
    expect(e).toMatchObject({ summary: 'Due: Assignment 3', start: { date: '2026-12-20' }, end: { date: '2026-12-21' } });
    const timed = buildEvent({ ...base, record_type: 'deadline', due_at: '2026-12-20T18:29:00Z' });
    expect(timed.start.dateTime).toBe('2026-12-20T18:29:00.000Z');
    expect(timed.end.dateTime).toBe('2026-12-20T18:59:00.000Z');
  });
  it('a date-only record is never given a time (no invented 00:00)', () => {
    const e = buildEvent({ ...base, start_date: '2026-12-14', is_all_day: true });
    expect(e.start.dateTime).toBeUndefined();
  });
  it('refuses a record with no usable date', () => {
    expect(() => buildEvent(base)).toThrow(NoDateError);
    expect(() => buildEvent({ ...base, record_type: 'assignment', start_at: '2026-12-14T04:00:00Z' })).toThrow(NoDateError); // wrong field for its type
  });
  it('includes subject, instructions, location and a provenance note', () => {
    const e = buildEvent({ ...base, start_date: '2026-12-14', is_all_day: true, subject_or_course: 'OS', location: 'Hall 3', instructions: ['Bring ID', 7] });
    expect(e.location).toBe('Hall 3');
    expect(e.description).toContain('OS');
    expect(e.description).toContain('• Bring ID');
    expect(e.description).toContain('Added by NoticeFlow');
  });
});
