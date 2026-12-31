import { describe, expect, it } from 'vitest';
import { asQueued, canRetry, formatAge, jobBadge, noticeBadge, type JobView } from './jobs';

const job = (over: Partial<JobView> = {}): JobView => ({
  id: 'j', job_type: 'PROCESS_SOURCE', source_id: 's', record_id: null, status: 'queued', attempt_count: 0, max_attempts: 3,
  last_error_code: null, last_error_message: null, next_retry_at: null, updated_at: '2026-12-31T00:00:00Z', manual_retries: 0, ...over,
});

describe('jobBadge', () => {
  it('names the attempt that comes next while retrying', () => {
    expect(jobBadge(job({ status: 'retrying', attempt_count: 1 }))).toEqual({ text: 'Retrying 2/3', tone: 'warn' });
    expect(jobBadge(job({ status: 'retrying', attempt_count: 2 }))?.text).toBe('Retrying 3/3');
    expect(jobBadge(job({ status: 'retrying', attempt_count: 3 }))?.text).toBe('Retrying 3/3'); // never 4/3
  });
  it('does not call a quota wait a retry', () => {
    expect(jobBadge(job({ status: 'retrying', last_error_code: 'quota' }))?.text).toBe('Waiting for AI quota');
  });
  it('shows the attempt number only from the second try on', () => {
    expect(jobBadge(job({ status: 'processing', attempt_count: 1 }))?.text).toBe('Processing');
    expect(jobBadge(job({ status: 'processing', attempt_count: 2 }))?.text).toBe('Processing, try 2/3');
  });
});

describe('noticeBadge', () => {
  it('falls back to the notice status once the job is done or missing', () => {
    expect(noticeBadge('extracted', job({ status: 'succeeded' })).text).toBe('Ready');
    expect(noticeBadge('unsupported', null).text).toBe('Unsupported');
    expect(noticeBadge('something_new', null).text).toBe('something_new');
  });
  it('lets a live job win over a stale notice status', () => {
    expect(noticeBadge('failed', job({ status: 'queued' })).text).toBe('Queued');
  });
});

describe('retry', () => {
  it('is offered only for a failed job', () => {
    expect(canRetry(job({ status: 'failed_archived' }))).toBe(true);
    for (const status of ['queued', 'processing', 'retrying', 'succeeded'] as const) expect(canRetry(job({ status }))).toBe(false);
    expect(canRetry(null)).toBe(false);
  });
  it('predicts the state the server will return', () => {
    const next = asQueued(job({ status: 'failed_archived', attempt_count: 3, last_error_code: 'timeout', last_error_message: 'x', manual_retries: 1 }));
    expect(next).toMatchObject({ status: 'queued', attempt_count: 0, last_error_code: null, last_error_message: null, manual_retries: 2 });
    expect(canRetry(next)).toBe(false);
  });
});

it('formatAge uses one unit', () => {
  expect([null, 5, 75, 7300, 200000].map(formatAge)).toEqual(['none', '5s', '1m', '2h', '2d']);
});
