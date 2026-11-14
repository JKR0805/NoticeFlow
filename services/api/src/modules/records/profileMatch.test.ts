import { describe, expect, it } from 'vitest';
import { matchesProfile } from './profileMatch.js';

const me = { branch: 'CSE', section: 'A', semester: 5 };

describe('matchesProfile', () => {
  it('selects rows that name nothing', () => {
    expect(matchesProfile(null, me)).toBe(true);
    expect(matchesProfile({}, me)).toBe(true);
    expect(matchesProfile({ branch: null, section: null, semester: null }, me)).toBe(true);
  });
  it('selects matching rows, ignoring case and whitespace', () => {
    expect(matchesProfile({ branch: ' cse ', semester: 5 }, me)).toBe(true);
  });
  it('selects a row open to several branches or sections when the profile is one of them', () => {
    expect(matchesProfile({ branch: 'CSE / ECE' }, { branch: 'ECE' })).toBe(true);
    expect(matchesProfile({ branch: 'CSE, ECE & ME' }, { branch: 'me' })).toBe(true);
    expect(matchesProfile({ branch: 'CSE and ECE' }, { branch: 'ECE' })).toBe(true);
    expect(matchesProfile({ section: 'A,B' }, { section: 'B' })).toBe(true);
    expect(matchesProfile({ branch: 'CSE / ECE' }, { branch: 'EEE' })).toBe(false);
    expect(matchesProfile({ branch: 'CSE / ECE' }, { branch: 'CS' })).toBe(false); // no partial-word matches
  });
  it('does not select other branches, sections or semesters', () => {
    expect(matchesProfile({ branch: 'ECE' }, me)).toBe(false);
    expect(matchesProfile({ branch: 'CSE', section: 'B' }, me)).toBe(false);
    expect(matchesProfile({ semester: 3 }, me)).toBe(false);
  });
  it('cannot rule rows out when the profile is empty or unset', () => {
    expect(matchesProfile({ branch: 'ECE' }, null)).toBe(true);
    expect(matchesProfile({ branch: 'ECE' }, { branch: null })).toBe(true);
  });
});
