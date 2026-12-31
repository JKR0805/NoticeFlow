import { useQuery } from '@tanstack/react-query';
import { opsStatus } from '../lib/api';
import { formatAge } from '../lib/jobs';

const QUEUE_LABEL: Record<string, string> = {
  ingest: 'Channel downloads', process_source: 'Notice extraction', extraction_results: 'Extraction results',
  calendar_actions: 'Calendar sync', telegram_out: 'Telegram replies',
};
const WORKER_TEXT = { online: 'Worker online', offline: 'Worker offline', simulated: 'Worker simulated' } as const;
const num = (n: number) => n.toLocaleString();

/** One line under the app bar; opens to queue depths, worker heartbeat and today's AI spend. */
export function OpsStatus() {
  const q = useQuery({ queryKey: ['ops-status'], queryFn: opsStatus, refetchInterval: 15_000 });
  if (q.isLoading) return null;
  if (q.isError || !q.data) return <div className="ops"><p className="ops-line warn">System status is unavailable.</p></div>;

  const { queues, jobs, worker, spend } = q.data;
  const waiting = queues.reduce((n, x) => n + x.pending, 0);
  const oldest = queues.reduce<number | null>((m, x) => (x.oldest_pending_age_seconds === null ? m : Math.max(m ?? 0, x.oldest_pending_age_seconds)), null);
  const active = jobs.processing + jobs.retrying;

  return (
    <details className="ops">
      <summary className="ops-line">
        <span><span className={`dot ${worker.status === 'offline' ? 'bad-dot' : 'ok-dot'}`} aria-hidden="true" />{WORKER_TEXT[worker.status]}</span>
        <span>{waiting} waiting{active > 0 ? `, ${active} active` : ''}</span>
        {jobs.failed_archived > 0 && <span className="error">{jobs.failed_archived} failed</span>}
        <span className="ops-spend">{num(spend.used_today)}{spend.daily_budget !== null ? ` of ${num(spend.daily_budget)}` : ''} Neurons today</span>
      </summary>
      <div className="ops-body">
        <div className="ops-scroll">
          <table>
            <caption className="sr-only">Queue depths</caption>
            <thead><tr><th scope="col">Queue</th><th scope="col">Pending</th><th scope="col">In flight</th><th scope="col">Scheduled</th><th scope="col">Archived</th><th scope="col">Oldest pending</th></tr></thead>
            <tbody>
              {queues.map((x) => (
                <tr key={x.queue}>
                  <th scope="row">{QUEUE_LABEL[x.queue] ?? x.queue}</th>
                  <td>{x.pending}</td><td>{x.in_flight}</td><td>{x.scheduled}</td><td>{x.archived}</td><td>{formatAge(x.oldest_pending_age_seconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <dl className="ops-facts">
          <div><dt>Worker heartbeat</dt><dd>{worker.status === 'simulated' ? 'simulated in the demo' : worker.age_seconds === null ? 'never seen' : `${formatAge(worker.age_seconds)} ago${worker.busy ? ', busy' : ''}`}</dd></div>
          <div><dt>Oldest waiting job</dt><dd>{formatAge(oldest)}</dd></div>
          <div><dt>AI spend today</dt><dd>{num(spend.used_today)} Neurons, {num(spend.requests_today)} requests{spend.remaining !== null ? `, ${num(spend.remaining)} left` : ''}</dd></div>
          <div><dt>Version</dt><dd><code>{q.data.version.slice(0, 7)}</code></dd></div>
        </dl>
      </div>
    </details>
  );
}
