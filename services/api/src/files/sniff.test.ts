import { describe, expect, it } from 'vitest';
import { sniffFileType } from './sniff.js';

describe('sniffFileType', () => {
  it('detects PDF', () => expect(sniffFileType(Buffer.from('%PDF-1.7\n...'))?.mime).toBe('application/pdf'));
  it('detects PNG', () =>
    expect(sniffFileType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))?.ext).toBe('png'));
  it('detects JPEG', () => expect(sniffFileType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe('jpg'));
  it('detects WEBP', () =>
    expect(sniffFileType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))?.ext).toBe('webp'));
  it('rejects an executable renamed to .pdf', () => expect(sniffFileType(Buffer.from('MZ\x90\x00'))).toBeNull());
  it('rejects empty and tiny input', () => {
    expect(sniffFileType(Buffer.alloc(0))).toBeNull();
    expect(sniffFileType(Buffer.from('%PD'))).toBeNull();
  });
});
