import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { retryJob, type SourceDetail, type SourceRow } from './api';
import { asQueued, type JobView } from './jobs';

/**
 * Retry a failed job. The screen shows it as queued at once and rolls back if the server refuses. The ref stops a second
 * click that arrives before React re-renders the disabled button; the server refuses a duplicate as well (409).
 *
 * Showing the job as queued removes the button, and a refusal brings back a new one. So the reason is read from the shared
 * mutation cache by job id, not from this component's own mutation, or it would be lost with the first button.
 */
export function useRetryJob(job: JobView) {
  const qc = useQueryClient();
  const inFlight = useRef(false);
  const swap = <T extends JobView | null>(j: T): T => (j && j.id === job.id ? (asQueued(j) as T) : j);

  const mutationKey = ['retry-job', job.id];
  const last = useMutationState({ filters: { mutationKey }, select: (m) => m.state }).at(-1);
  const mutation = useMutation({
    mutationKey,
    mutationFn: () => retryJob(job.id),
    onMutate: async () => {
      await Promise.all([qc.cancelQueries({ queryKey: ['sources'] }), qc.cancelQueries({ queryKey: ['source', job.source_id] })]);
      const sources = qc.getQueryData<SourceRow[]>(['sources']);
      const detail = qc.getQueryData<SourceDetail>(['source', job.source_id]);
      if (sources) qc.setQueryData<SourceRow[]>(['sources'], sources.map((s) => ({ ...s, job: swap(s.job) })));
      if (detail) {
        const isNoticeJob = detail.source.job?.id === job.id;
        qc.setQueryData<SourceDetail>(['source', job.source_id], {
          ...detail,
          source: isNoticeJob ? { ...detail.source, job: swap(detail.source.job), status: 'queued', status_detail: null } : detail.source,
          records: detail.records.map((r) => (r.calendar?.job?.id === job.id ? { ...r, calendar: { ...r.calendar, sync_status: 'pending', last_error: null, job: swap(r.calendar.job) } } : r)),
        });
      }
      return { sources, detail };
    },
    onError: (_err, _vars, before) => {
      if (before?.sources) qc.setQueryData(['sources'], before.sources);
      if (before?.detail) qc.setQueryData(['source', job.source_id], before.detail);
    },
    onSettled: () => {
      inFlight.current = false;
      for (const key of [['sources'], ['source', job.source_id], ['failed-jobs'], ['ops-status']]) void qc.invalidateQueries({ queryKey: key });
    },
  });

  return {
    pending: last?.status === 'pending',
    error: last?.status === 'error' && last.error ? last.error.message : null,
    retry: () => {
      if (inFlight.current) return;
      inFlight.current = true;
      mutation.mutate();
    },
  };
}
