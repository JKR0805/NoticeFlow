import type { JobView } from '../lib/jobs';
import { useRetryJob } from '../lib/useRetryJob';

/** Puts one failed job back on its queue. Render it only for a job that can be retried. */
export function RetryButton({ job, disabled = false, label = 'Retry' }: { job: JobView; disabled?: boolean; label?: string }) {
  const { retry, pending, error } = useRetryJob(job);
  return (
    <span className="retry">
      <button type="button" onClick={retry} disabled={disabled || pending} aria-busy={pending}>{pending ? 'Retrying…' : label}</button>
      {error && <span role="alert" className="error small">{error}</span>}
    </span>
  );
}
