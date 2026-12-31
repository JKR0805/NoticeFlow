import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { addDemoSample, demoCalendar, demoSamples } from '../lib/api';
import { DEMO_BANNER } from '../lib/demo';
import { formatDateOnly, formatInZone } from '../lib/time';

export function DemoBanner() {
  return <p className="demo-banner" role="note">{DEMO_BANNER}</p>;
}

/** Stands in for the upload box: visitors pick a bundled synthetic notice, so no one's document reaches the demo. */
export function DemoSamples({ onMessage }: { onMessage: (text: string) => void }) {
  const qc = useQueryClient();
  const samples = useQuery({ queryKey: ['demo-samples'], queryFn: demoSamples, staleTime: Infinity });
  const [busy, setBusy] = useState(false);

  async function add(id: string) {
    setBusy(true);
    try {
      const r = await addDemoSample(id);
      onMessage(r.duplicate ? 'That notice is already in your inbox.' : 'Added. Processing started.');
      await qc.invalidateQueries({ queryKey: ['sources'] });
    } catch (e) {
      onMessage(e instanceof Error ? e.message : 'Could not add the notice');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="Add a sample notice">
      <div>
        <h2 className="panel-title">Send a notice through the pipeline</h2>
        <p className="muted small">The demo accepts bundled sample notices only. Extraction results were prepared in advance; dates are resolved and checked by the real code.</p>
      </div>
      <div className="rec-actions">
        {(samples.data ?? []).map((s) => <button key={s.id} type="button" disabled={busy} onClick={() => void add(s.id)}>{s.label}</button>)}
      </div>
    </section>
  );
}

/** What the simulated Google Calendar holds right now. */
export function DemoCalendarPanel() {
  const events = useQuery({ queryKey: ['demo-calendar'], queryFn: demoCalendar, refetchInterval: 4000 });
  const list = events.data ?? [];
  return (
    <section className="panel" aria-label="Simulated calendar">
      <div>
        <h2 className="panel-title">Simulated Google Calendar</h2>
        <p className="muted small">{list.length === 0 ? 'No events yet. Approve a record, then add it to the calendar.' : `${list.length} event${list.length === 1 ? '' : 's'}. Nothing leaves this demo.`}</p>
      </div>
      {list.length > 0 && (
        <ul className="plain-list events">
          {list.map((e) => (
            <li key={e.id}>
              <span>{e.summary}</span>
              <span className="muted small">{e.start.date ? formatDateOnly(e.start.date) : e.start.dateTime ? formatInZone(e.start.dateTime, e.start.timeZone ?? 'Asia/Kolkata') : ''}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
