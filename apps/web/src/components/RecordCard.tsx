import { useEffect, useMemo, useState } from 'react';
import { DUE_TYPES, RECORD_TYPES, buildPatch, formFromRecord, remapKind, type FormState, type RecordRow, type RecordType } from '../lib/recordForm';
import { formatDateOnly, formatInZone } from '../lib/time';
import type { CalendarAction } from '../lib/api';
import { CalendarPanel } from './CalendarPanel';

const WARNING_TEXT: Record<string, string> = {
  ambiguous_year: 'The year was not stated; check it.',
  ambiguous_day_month: 'The day and month could be read two ways; check it.',
  relative_date_anchor: 'The date was relative (e.g. "tomorrow"); check it.',
  conflicting_times: 'The times conflict; check them.',
  low_ocr_quality: 'The text was hard to read; check it.',
  uncertain_table_row: 'The table row was uncertain; check it.',
  missing_field: 'Something is missing.',
  duplicate_candidate: 'This may duplicate an existing record.',
  model_parser_disagreement: 'The extraction and the date parser disagreed; check the date.',
  not_found_in_source: 'Not clearly found in the source text; check it.',
  date_inferred_from_page: 'No date was found for this record; this is the only date on the page. Check it.',
};

interface Props {
  record: RecordRow;
  selected: boolean;
  busy: boolean;
  onSelect: (id: string, checked: boolean) => void;
  onDirtyChange: (id: string, dirty: boolean) => void;
  onSave: (id: string, patch: Record<string, unknown>) => Promise<void>;
  onDecide: (ids: string[], action: 'approve' | 'reject') => Promise<void>;
  calendarConnected: boolean;
  onCalendar: (action: CalendarAction, id: string) => Promise<void>;
}

type DateKey = 'start' | 'end' | 'due';

export function RecordCard({ record, selected, busy, onSelect, onDirtyChange, onSave, onDecide, calendarConnected, onCalendar }: Props) {
  const [form, setForm] = useState<FormState>(() => formFromRecord(record));
  const [placeholders, setPlaceholders] = useState<Set<DateKey>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Reset the form whenever the server copy changes (after a save, or another tab's edit).
  useEffect(() => {
    setForm(formFromRecord(record));
    setPlaceholders(new Set());
    setError(null);
    // A refetch returns a new object with the same content; depending on `record` itself would discard unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.id, record.updated_at, record.version]);

  const isDue = DUE_TYPES.has(form.record_type);
  const locked = record.status === 'rejected' || record.status === 'superseded';
  const { patch, error: formError } = useMemo(() => buildPatch(record, form), [record, form]);
  const dirty = Object.keys(patch).length > 0 && !formError;
  const timeUnset = placeholders.size > 0;

  useEffect(() => onDirtyChange(record.id, dirty || timeUnset), [record.id, dirty, timeUnset, onDirtyChange]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));
  const touch = (key: DateKey, value: string) => {
    set(key, value);
    setPlaceholders((p) => { const n = new Set(p); n.delete(key); return n; });
  };

  /** All-day <-> timed. Never invents a time: a date turned into a timed value stays a visible placeholder until set. */
  function toggleAllDay(allDay: boolean) {
    setForm((f) => {
      if (allDay) return { ...f, allDay: true, start: f.start.slice(0, 10), end: f.end.slice(0, 10) };
      return { ...f, allDay: false, start: f.start && !f.start.includes('T') ? `${f.start}T00:00` : f.start, end: f.end && !f.end.includes('T') ? `${f.end}T00:00` : f.end };
    });
    if (!allDay) setPlaceholders((p) => new Set([...p, ...((form.start && !form.start.includes('T') ? ['start'] : []) as DateKey[]), ...((form.end && !form.end.includes('T') ? ['end'] : []) as DateKey[])]));
    else setPlaceholders((p) => { const n = new Set(p); n.delete('start'); n.delete('end'); return n; });
  }
  function toggleDueTimed(timed: boolean) {
    setForm((f) => ({ ...f, dueTimed: timed, due: timed ? (f.due && !f.due.includes('T') ? `${f.due}T00:00` : f.due) : f.due.slice(0, 10) }));
    if (timed && form.due && !form.due.includes('T')) setPlaceholders((p) => new Set([...p, 'due']));
    else setPlaceholders((p) => { const n = new Set(p); n.delete('due'); return n; });
  }

  async function save() {
    setError(null);
    setSaving(true);
    try {
      await onSave(record.id, patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  }
  async function decide(action: 'approve' | 'reject') {
    setError(null);
    try {
      await onDecide([record.id], action);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update');
    }
  }

  const current = record.is_all_day || (!record.start_at && record.start_date)
    ? record.start_date && formatDateOnly(record.start_date)
    : record.start_at && formatInZone(record.start_at, record.timezone);
  const currentDue = record.due_at ? formatInZone(record.due_at, record.timezone) : record.due_date ? formatDateOnly(record.due_date) : null;
  const dim = record.status === 'draft' && !record.preselected;
  const id = (name: string) => `${name}-${record.id}`;

  return (
    <article className={`rec ${record.status} ${dim ? 'dim' : ''}`} aria-label={`Record: ${record.title}`}>
      <header className="rec-head">
        {record.status === 'draft' && (
          <label className="check">
            <input type="checkbox" checked={selected} disabled={busy} onChange={(e) => onSelect(record.id, e.target.checked)} />
            <span className="sr-only">Select this record</span>
          </label>
        )}
        <span className={`chip ${record.status}`}>{record.status === 'approved' && record.version > 1 ? 'approved (edited)' : record.status}</span>
        {dim && <span className="chip muted-chip">other branch</span>}
        <label className="sr-only" htmlFor={id('type')}>Type</label>
        <select id={id('type')} value={form.record_type} disabled={locked} onChange={(e) => setForm((f) => remapKind(f, e.target.value as RecordType))}>
          {RECORD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <label className="sr-only" htmlFor={id('title')}>Title</label>
        <input id={id('title')} className="grow" value={form.title} disabled={locked} onChange={(e) => set('title', e.target.value)} />
      </header>

      {dim && <p className="muted small">This row names a different branch, section or semester than your profile.</p>}

      {(current || currentDue || record.raw_date_text) && (
        <p className="muted small">
          {record.raw_date_text && <>Source said: <q>{record.raw_date_text}</q>. </>}
          {(current || currentDue) && <>Saved as: <strong>{currentDue ?? current}</strong>{record.timezone ? ` (${record.timezone})` : ''}.</>}
        </p>
      )}

      <div className="fields">
        <label>Subject / course<input value={form.subject_or_course} disabled={locked} onChange={(e) => set('subject_or_course', e.target.value)} /></label>
        <label>Location<input value={form.location} disabled={locked} onChange={(e) => set('location', e.target.value)} /></label>
        <label>Branch<input value={form.branch} disabled={locked} onChange={(e) => set('branch', e.target.value)} /></label>
        <label>Section<input value={form.section} disabled={locked} onChange={(e) => set('section', e.target.value)} /></label>
        <label>Semester<input inputMode="numeric" value={form.semester} disabled={locked} onChange={(e) => set('semester', e.target.value)} /></label>
      </div>

      <fieldset className="dates" disabled={locked}>
        <legend>{isDue ? 'Deadline' : 'When'}</legend>
        {isDue ? (
          <>
            <label className="inline"><input type="checkbox" checked={form.dueTimed} onChange={(e) => toggleDueTimed(e.target.checked)} /> Include a time</label>
            <label>{form.dueTimed ? 'Due (date and time)' : 'Due (date only)'}
              <input type={form.dueTimed ? 'datetime-local' : 'date'} value={form.due} onChange={(e) => touch('due', e.target.value)} />
            </label>
          </>
        ) : (
          <>
            <label className="inline"><input type="checkbox" checked={form.allDay} onChange={(e) => toggleAllDay(e.target.checked)} /> All day (no time)</label>
            <label>{form.allDay ? 'Starts (date)' : 'Starts'}
              <input type={form.allDay ? 'date' : 'datetime-local'} value={form.start} onChange={(e) => touch('start', e.target.value)} />
            </label>
            <label>{form.allDay ? 'Ends (date, optional)' : 'Ends (optional)'}
              <input type={form.allDay ? 'date' : 'datetime-local'} value={form.end} onChange={(e) => touch('end', e.target.value)} />
            </label>
          </>
        )}
        {timeUnset && <p role="status" className="warn small">No time was recorded for this date. Pick the real time before saving; midnight is only a placeholder.</p>}
        <p className="muted small">Times are in {record.timezone}.</p>
      </fieldset>

      {record.warnings.length > 0 && (
        <ul className="warnings" aria-label="Things to check">
          {record.warnings.map((w, i) => (
            <li key={i}>{w.message || WARNING_TEXT[w.code] || w.code}</li>
          ))}
        </ul>
      )}
      {(record.evidence?.length ?? 0) > 0 && (
        <details className="evidence">
          <summary>Where this came from ({record.evidence!.length})</summary>
          <ul>
            {record.evidence!.map((e, i) => (
              <li key={i}>
                <strong>{e.field_name}</strong>
                {e.page != null && ` · page ${e.page}`}{e.table_row != null && ` · row ${e.table_row}`}
                {e.quoted_text && <>: <q>{e.quoted_text}</q></>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {(formError || error) && <p role="alert" className="error">{formError || error}</p>}

      {record.status === 'approved' && (
        <CalendarPanel record={record} connected={calendarConnected} disabled={dirty || timeUnset || busy} unsaved={dirty && !timeUnset} onAction={onCalendar} />
      )}

      {record.status === 'draft' && dirty && !timeUnset && <p className="muted small">Save your changes first, then approve.</p>}
      {!locked && (
        <footer className="rec-actions">
          <button type="button" onClick={save} disabled={!dirty || timeUnset || saving || busy}>{saving ? 'Saving…' : 'Save changes'}</button>
          {record.status === 'draft' && (
            <>
              <button type="button" className="primary" onClick={() => decide('approve')} disabled={dirty || timeUnset || busy}
                title={dirty || timeUnset ? 'Save your changes first' : 'Mark this record as correct. Nothing is added to your calendar.'}>
                Approve
              </button>
              <button type="button" className="danger" onClick={() => decide('reject')} disabled={busy}>Reject</button>
            </>
          )}
        </footer>
      )}
    </article>
  );
}
