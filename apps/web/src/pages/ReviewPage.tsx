import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { OriginalViewer } from '../components/OriginalViewer';
import { Icon } from '../components/Icon';
import { RetryButton } from '../components/RetryButton';
import { RecordCard } from '../components/RecordCard';
import { Skeleton } from '../components/Skeleton';
import { calendarAction, decide, getSource, googleStatus, patchRecord, type CalendarAction } from '../lib/api';
import { canRetry, noticeBadge } from '../lib/jobs';
import { hasCalendarDate } from '../lib/recordForm';

const PROCESSING = new Set(['received', 'fetching', 'queued', 'processing']);

function Toast({ tone, text, onClose }: { tone: 'ok' | 'error'; text: string; onClose: () => void }) {
  return (
    <div className="toast">
      <p role={tone === 'ok' ? 'status' : 'alert'} className={tone}>{text}</p>
      <button type="button" className="icon-button" aria-label="Dismiss message" onClick={onClose}><Icon name="close" /></button>
    </div>
  );
}

export function ReviewPage({ id }: { id: string }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['source', id],
    queryFn: () => getSource(id),
    refetchInterval: (query) => {
      const d = query.state.data;
      // Keep refreshing while the notice is processing or a Calendar sync is in flight.
      const syncing = d?.records.some((r) => r.calendar?.sync_status === 'pending');
      return d && (PROCESSING.has(d.source.status) || syncing) ? 3000 : false;
    },
  });
  const google = useQuery({ queryKey: ['google-status'], queryFn: googleStatus });

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const initialised = useRef(false);

  // A result message floats over the records, so it leaves by itself; errors stay until dismissed.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // Pre-select the drafts that match the student's profile, once, when the records first arrive.
  useEffect(() => {
    if (initialised.current || !q.data || q.data.records.length === 0) return;
    initialised.current = true;
    setSelected(new Set(q.data.records.filter((r) => r.status === 'draft' && r.preselected).map((r) => r.id)));
  }, [q.data]);

  const onSelect = useCallback((rid: string, checked: boolean) => {
    setSelected((s) => { const n = new Set(s); if (checked) n.add(rid); else n.delete(rid); return n; });
  }, []);
  const onDirtyChange = useCallback((rid: string, isDirty: boolean) => {
    setDirty((d) => {
      if (d.has(rid) === isDirty) return d;
      const n = new Set(d); if (isDirty) n.add(rid); else n.delete(rid); return n;
    });
  }, []);

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['source', id] }), qc.invalidateQueries({ queryKey: ['sources'] })]);

  const onSave = useCallback(async (rid: string, patch: Record<string, unknown>) => {
    await patchRecord(rid, patch);
    await refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const onDecide = useCallback(async (ids: string[], action: 'approve' | 'reject') => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const res = await decide(ids, action);
      const done = action === 'approve' ? 'approved' : 'rejected';
      setNotice(
        `${res.updated.length} record${res.updated.length === 1 ? '' : 's'} ${done}.` +
        (res.skipped.length ? ` ${res.skipped.length} skipped (${[...new Set(res.skipped.map((s) => s.reason))].join(', ')}).` : ''),
      );
      setSelected((s) => { const n = new Set(s); ids.forEach((x) => n.delete(x)); return n; });
      await refresh();
    } finally {
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const onCalendar = useCallback(async (action: CalendarAction, rid: string) => {
    setError(null); setNotice(null);
    const res = await calendarAction(action, [rid]);
    if (res.skipped.length) throw new Error(res.skipped[0]!.reason);
    await refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function addAllToCalendar(ids: string[]) {
    setBusy(true); setError(null); setNotice(null);
    try {
      const res = await calendarAction('create', ids);
      setNotice(
        `${res.queued.length} record${res.queued.length === 1 ? '' : 's'} sent to your calendar.` +
        (res.skipped.length ? ` ${res.skipped.length} skipped (${[...new Set(res.skipped.map((s) => s.reason))].join(', ')}).` : ''),
      );
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  if (q.isLoading) return <main><Skeleton rows={2} tall /></main>;
  if (q.isError) return <main><p role="alert" className="error">{(q.error as Error).message}</p><a href="#/">Back to the inbox</a></main>;
  const { source, attachments, records } = q.data!;

  const badge = noticeBadge(source.status, source.job);
  const reason = source.job?.last_error_message ?? source.status_detail;
  const drafts = records.filter((r) => r.status === 'draft');
  const needsLook = drafts.filter((r) => r.warnings.length > 0).length;
  const selectedIds = drafts.filter((r) => selected.has(r.id)).map((r) => r.id);
  const selectedDirty = selectedIds.some((rid) => dirty.has(rid));
  const ordered = [...drafts, ...records.filter((r) => r.status !== 'draft')];
  const calendarConnected = !!google.data?.connected;
  // Approved, dated, and not yet on the calendar: what the "add all" button sends.
  const addable = records.filter((r) => r.status === 'approved' && !r.calendar && hasCalendarDate(r)).map((r) => r.id);

  async function bulk(action: 'approve' | 'reject') {
    try {
      await onDecide(selectedIds, action);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    }
  }

  return (
    <main className="review">
      <header className="review-head">
        <a href="#/" className="back"><Icon name="back" /> Inbox</a>
        <h1>{source.subject ?? 'Notice'}</h1>
        <p className="muted small">Status: <span className={`chip tone-${badge.tone}`}>{badge.text}</span>{reason && source.status !== 'failed' ? ` ${reason}` : ''}</p>
      </header>

      {PROCESSING.has(source.status) && <p role="status" className="muted">This notice is still being processed. Records will appear here automatically.</p>}
      {source.status === 'failed' && (
        <div className="panel">
          <p role="alert" className="error">Processing failed: {reason ?? 'unknown error'}</p>
          {canRetry(source.job) && <RetryButton job={source.job} label="Retry this notice" />}
        </div>
      )}

      <div className="review-grid">
        <OriginalViewer attachments={attachments} />

        <section aria-label="Extracted records" className="records">
          {records.length === 0 && source.status !== 'failed' && !PROCESSING.has(source.status) && <p className="muted">No records were extracted from this notice.</p>}

          <div className="bulkbars">
          {drafts.length > 0 && (
            <div className={drafts.length > 1 ? 'bulkbar docked' : 'bulkbar'} role="group" aria-label="Bulk actions">
              <div className="bulk-summary">
                <strong>{drafts.length} to review</strong>
                {needsLook > 0 && <span className="muted small"> · {needsLook} with things to check</span>}
              </div>
              <div className="bulk-group" role="group" aria-label="Choose records">
                <span className="muted small">Select:</span>
                <button type="button" className="ghost" onClick={() => setSelected(new Set(drafts.filter((r) => r.preselected).map((r) => r.id)))}>my branch</button>
                <button type="button" className="ghost" onClick={() => setSelected(new Set(drafts.map((r) => r.id)))}>all</button>
                <button type="button" className="ghost" onClick={() => setSelected(new Set())}>none</button>
              </div>
              <div className="bulk-group bulk-actions">
                <button type="button" className="primary" disabled={busy || selectedIds.length === 0 || selectedDirty} onClick={() => bulk('approve')}
                  title={selectedDirty ? 'Save or undo your edits on the selected records first' : 'Mark the selected records as correct. Nothing is added to your calendar.'}>
                  Approve selected ({selectedIds.length})
                </button>
                <button type="button" className="danger" disabled={busy || selectedIds.length === 0} onClick={() => bulk('reject')}>Reject selected</button>
                {selectedDirty && <span className="muted small">Save or undo your edits on the selected records first.</span>}
              </div>
            </div>
          )}

          {addable.length > 0 && (
            <div className="bulkbar" role="group" aria-label="Calendar">
              <span>{addable.length} approved record{addable.length === 1 ? '' : 's'} not on your calendar yet</span>
              <span className="spacer" />
              <button type="button" className="primary" disabled={busy || !calendarConnected} onClick={() => addAllToCalendar(addable)}
                title={calendarConnected ? 'Creates one event per record in your NoticeFlow calendar.' : 'Connect Google Calendar on the Inbox page first.'}>
                Add all to Google Calendar ({addable.length})
              </button>
              {!calendarConnected && <span className="muted small">Connect Google Calendar on the Inbox page first.</span>}
            </div>
          )}

          <div aria-live="polite" className="toasts">
            {notice && <Toast tone="ok" text={notice} onClose={() => setNotice(null)} />}
            {error && <Toast tone="error" text={error} onClose={() => setError(null)} />}
          </div>
          </div>

          {ordered.map((r) => (
            <RecordCard
              key={r.id}
              record={r}
              selected={selected.has(r.id)}
              busy={busy}
              onSelect={onSelect}
              onDirtyChange={onDirtyChange}
              onSave={onSave}
              onDecide={onDecide}
              calendarConnected={calendarConnected}
              onCalendar={onCalendar}
            />
          ))}
        </section>
      </div>
    </main>
  );
}
