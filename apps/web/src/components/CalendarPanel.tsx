import { useState } from 'react';
import { demoExternalEdit, type CalendarAction } from '../lib/api';
import { DEMO } from '../lib/demo';
import { canRetry, jobBadge } from '../lib/jobs';
import { hasCalendarDate, type RecordRow } from '../lib/recordForm';
import { Icon } from './Icon';
import { RetryButton } from './RetryButton';

interface Props {
  record: RecordRow;
  connected: boolean;
  disabled: boolean; // unsaved edits, or another action in flight
  unsaved: boolean; // the edits alone, so the reason can be shown
  onAction: (action: CalendarAction, id: string) => Promise<void>;
}

/**
 * Calendar controls for an APPROVED record. Adding to Calendar is a second, explicit approval:
 * every button says what it will do, and nothing happens automatically.
 */
export function CalendarPanel({ record, connected, disabled, unsaved, onAction }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const link = record.calendar ?? null;

  async function run(action: CalendarAction) {
    setError(null);
    setWorking(true);
    try {
      await onAction(action, record.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setWorking(false);
    }
  }
  const [edited, setEdited] = useState(false);
  async function simulateEdit() {
    setError(null);
    try {
      await demoExternalEdit(record.id);
      setEdited(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    }
  }
  const off = disabled || working;
  const stale = link?.sync_status === 'synced' && (link.last_synced_version ?? 0) < record.version;
  const blocked = unsaved && connected && (link ? link.sync_status !== 'pending' && (link.sync_status !== 'synced' || stale) : hasCalendarDate(record));

  let body;
  if (link?.sync_status === 'pending') {
    const badge = jobBadge(link.job);
    body = <p role="status" className="muted">Syncing with your calendar… {badge && badge.tone === 'warn' && <span className={`chip tone-${badge.tone}`}>{badge.text}</span>}</p>;
  } else if (link?.sync_status === 'conflict') {
    body = (
      <>
        <p role="alert" className="warn">{link.last_error ?? 'This event was changed in Google Calendar.'} Which version should win?</p>
        <div className="rec-actions">
          <button type="button" disabled={off} onClick={() => run('keep_google')} title="Leave the event as it is in Google Calendar. Nothing is changed there.">Keep the Google Calendar version</button>
          <button type="button" className="danger" disabled={off} onClick={() => run('overwrite_google')} title="Replace the event in Google Calendar with this record.">Overwrite with this record</button>
        </div>
      </>
    );
  } else if (link?.sync_status === 'failed') {
    body = (
      <>
        <p role="alert" className="error">Could not add to your calendar: {link.last_error ?? 'unknown error'}</p>
        {/* Links from before jobs were tracked have no job to retry: ask for the sync again instead. */}
        {canRetry(link.job) ? <RetryButton job={link.job} disabled={off || !connected} label="Retry calendar sync" />
          : <button type="button" disabled={off || !connected} onClick={() => run('create')}>Try again</button>}
      </>
    );
  } else if (link?.sync_status === 'synced') {
    body = (
      <>
        <p className="ok"><Icon name="check" /> On your calendar{stale ? ', but this record has changed since.' : '.'}</p>
        {stale && (
          <button type="button" disabled={off || !connected} onClick={() => run('update')} title="Change the existing event in your calendar to match this record.">
            Update the calendar event
          </button>
        )}
        {DEMO && !edited && (
          <button type="button" className="ghost" disabled={off} onClick={() => void simulateEdit()} title="Pretend someone changed this event in Google Calendar. The next update from here is then stopped as a conflict.">
            Simulate a change made in Google Calendar
          </button>
        )}
        {edited && <p className="muted small">The event was changed in the simulated calendar. Edit and save this record, then update the event to see the conflict check.</p>}
      </>
    );
  } else if (!hasCalendarDate(record)) {
    body = <p className="muted small">Add a date to this record to put it on your calendar.</p>;
  } else if (!connected) {
    body = <p className="muted small">Connect Google Calendar (on the Inbox page) to add this to your calendar.</p>;
  } else {
    body = (
      <button type="button" className="primary" disabled={off} onClick={() => run('create')}
        title="Creates one event in your NoticeFlow calendar. You can change or remove it later.">
        Add to Google Calendar
      </button>
    );
  }

  return (
    <section className="calendar" aria-label="Calendar">
      <h3>Calendar</h3>
      {body}
      {blocked && <p className="muted small">Save your changes first.</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </section>
  );
}
