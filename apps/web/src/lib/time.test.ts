import { describe, expect, it } from 'vitest';
import { formatDateOnly, formatInZone, isoToLocalInput, localInputToIso, offsetMinutes } from './time';

const IST = 'Asia/Kolkata';
const NY = 'America/New_York';

describe('offsetMinutes', () => {
  it('knows fixed and DST offsets', () => {
    expect(offsetMinutes(new Date('2026-12-14T00:00:00Z'), IST)).toBe(330);
    expect(offsetMinutes(new Date('2026-01-15T12:00:00Z'), NY)).toBe(-300); // EST
    expect(offsetMinutes(new Date('2026-07-15T12:00:00Z'), NY)).toBe(-240); // EDT
  });
});

describe('isoToLocalInput', () => {
  it('shows wall time in the record zone, not the browser zone', () => {
    expect(isoToLocalInput('2026-12-12T04:00:00Z', IST)).toBe('2026-12-12T09:30');
    expect(isoToLocalInput('2026-12-12T09:30:00+05:30', IST)).toBe('2026-12-12T09:30');
  });
  it('rolls the date over correctly', () => {
    expect(isoToLocalInput('2026-12-11T19:00:00Z', IST)).toBe('2026-12-12T00:30'); // still the 11th in UTC
  });
  it('is empty for null or garbage', () => {
    expect(isoToLocalInput(null, IST)).toBe('');
    expect(isoToLocalInput('nope', IST)).toBe('');
  });
});

describe('localInputToIso', () => {
  it('attaches the zone offset', () => {
    expect(localInputToIso('2026-12-12T09:30', IST)).toBe('2026-12-12T09:30:00+05:30');
    expect(localInputToIso('2026-01-15T09:30', NY)).toBe('2026-01-15T09:30:00-05:00');
    expect(localInputToIso('2026-07-15T09:30', NY)).toBe('2026-07-15T09:30:00-04:00'); // DST
  });
  it('round-trips with isoToLocalInput', () => {
    for (const [local, tz] of [['2026-12-12T09:30', IST], ['2026-07-15T23:45', NY], ['2026-03-01T00:00', 'UTC']] as const) {
      expect(isoToLocalInput(localInputToIso(local, tz)!, tz)).toBe(local);
    }
  });
  it('represents the same instant', () => {
    expect(new Date(localInputToIso('2026-12-12T09:30', IST)!).toISOString()).toBe('2026-12-12T04:00:00.000Z');
  });
  it('rejects malformed or impossible input', () => {
    expect(localInputToIso('', IST)).toBeNull();
    expect(localInputToIso('2026-12-12 09:30', IST)).toBeNull();
    expect(localInputToIso('2026-02-31T09:30', IST)).toBeNull();
  });
});

describe('formatting', () => {
  it('formats a date-only value without a timezone shift', () => {
    const s = formatDateOnly('2026-12-14');
    for (const part of ['Mon', '14', 'Dec', '2026']) expect(s).toContain(part); // punctuation varies by ICU version
  });
  it('formats an instant in the record zone', () => {
    const s = formatInZone('2026-12-12T04:00:00Z', IST);
    for (const part of ['Sat', '12', 'Dec', '2026']) expect(s).toContain(part);
    expect(s.toLowerCase()).toContain('9:30'); // 04:00Z is 09:30 in Kolkata
  });
});
