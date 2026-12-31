export type JobStatus = 'queued' | 'processing' | 'succeeded' | 'retrying' | 'failed_archived';
export interface JobView {
  id: string; job_type: string; source_id: string; record_id: string | null; status: JobStatus;
  attempt_count: number; max_attempts: number; last_error_code: string | null; last_error_message: string | null;
  next_retry_at: string | null; updated_at: string; manual_retries: number;
}
export type FailedJob = JobView & { title: string | null };

export type Tone = 'ok' | 'busy' | 'bad' | 'warn' | 'muted';
export interface Badge { text: string; tone: Tone }

/** What a job's state means to the reader. `null` when it finished: the notice's own status says more. */
export function jobBadge(job: JobView | null | undefined): Badge | null {
  if (!job) return null;
  switch (job.status) {
    case 'queued': return { text: 'Queued', tone: 'busy' };
    case 'processing': return { text: job.attempt_count > 1 ? `Processing, try ${job.attempt_count}/${job.max_attempts}` : 'Processing', tone: 'busy' };
    case 'retrying':
      if (job.last_error_code === 'quota') return { text: 'Waiting for AI quota', tone: 'warn' };
      // The attempt that comes next: after one failure out of three, this is try 2 of 3.
      return { text: `Retrying ${Math.min(job.attempt_count + 1, job.max_attempts)}/${job.max_attempts}`, tone: 'warn' };
    case 'failed_archived': return { text: 'Failed', tone: 'bad' };
    default: return null;
  }
}

const SOURCE_BADGE: Record<string, Badge> = {
  extracted: { text: 'Ready', tone: 'ok' },
  duplicate: { text: 'Duplicate', tone: 'muted' },
  received: { text: 'Received', tone: 'busy' },
  fetching: { text: 'Fetching', tone: 'busy' },
  queued: { text: 'Queued', tone: 'busy' },
  processing: { text: 'Processing', tone: 'busy' },
  failed: { text: 'Failed', tone: 'bad' },
  quarantined: { text: 'Quarantined', tone: 'bad' },
  unsupported: { text: 'Unsupported', tone: 'bad' },
};

export function noticeBadge(status: string, job: JobView | null | undefined): Badge {
  return jobBadge(job) ?? SOURCE_BADGE[status] ?? { text: status, tone: 'busy' };
}

export const canRetry = (job: JobView | null | undefined): job is JobView => job?.status === 'failed_archived';

/** The state a job is in the moment a retry is accepted: used to update the screen before the server answers. */
export const asQueued = <T extends JobView>(job: T): T => ({
  ...job, status: 'queued', attempt_count: 0, last_error_code: null, last_error_message: null, next_retry_at: null, manual_retries: job.manual_retries + 1,
});

const JOB_LABEL: Record<string, string> = {
  PROCESS_SOURCE: 'Reading the notice', FETCH_TELEGRAM_FILE: 'Download from Telegram', FETCH_WHATSAPP_MEDIA: 'Download from WhatsApp',
  CALENDAR_CREATE: 'Adding to the calendar', CALENDAR_PATCH: 'Updating the calendar event', CALENDAR_REFRESH: 'Reading the calendar event',
};
export const jobLabel = (type: string) => JOB_LABEL[type] ?? type;

export function formatAge(seconds: number | null): string {
  if (seconds === null) return 'none';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return seconds < 86400 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 86400)}d`;
}
