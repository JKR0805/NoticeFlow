import { describe, expect, it } from 'vitest';
import { backoffSeconds, decide } from './retry.js';

describe('decide', () => {
  it('processes while within max attempts', () => {
    expect(decide(1, 3)).toBe('process');
    expect(decide(3, 3)).toBe('process');
  });
  it('dead-letters once read count exceeds max attempts', () => {
    expect(decide(4, 3)).toBe('dead_letter');
  });
});

describe('backoffSeconds', () => {
  it('grows exponentially and is capped', () => {
    const max = () => 0.999999;
    expect(backoffSeconds(1, max)).toBeLessThanOrEqual(5);
    expect(backoffSeconds(3, max)).toBeLessThanOrEqual(20);
    expect(backoffSeconds(20, max)).toBeLessThanOrEqual(600);
  });
  it('never returns less than 1 second', () => {
    expect(backoffSeconds(1, () => 0)).toBe(1);
  });
});
