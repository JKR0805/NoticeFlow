import type { CalendarPort } from '../calendar/client.js';
import type { GoogleEventBody } from '../calendar/eventMapping.js';
import { EventNotFoundError, PreconditionFailedError, type GoogleEvent } from '../calendar/google.js';

export type DemoEvent = GoogleEvent & GoogleEventBody & { id: string };

/**
 * Google Calendar's part in the demo, in memory: ids chosen by the client (a second insert is refused), ETags, and
 * conditional updates. The sync code in front of it is the real one, so idempotency and conflicts behave as in production.
 */
export class DemoCalendar implements CalendarPort {
  private calendars = new Map<string, Map<string, DemoEvent>>();
  private etags = 0;

  private on(calendarId: string): Map<string, DemoEvent> {
    let c = this.calendars.get(calendarId);
    if (!c) this.calendars.set(calendarId, (c = new Map()));
    return c;
  }
  private stored(calendarId: string, eventId: string): DemoEvent {
    const e = this.calendars.get(calendarId)?.get(eventId);
    if (!e) throw new EventNotFoundError('event not found');
    return e;
  }
  private save(calendarId: string, eventId: string, body: GoogleEventBody): DemoEvent {
    const event: DemoEvent = { ...structuredClone(body), id: eventId, etag: `"demo-${++this.etags}"`, status: 'confirmed' };
    this.on(calendarId).set(eventId, event);
    return event;
  }

  async insertEvent(calendarId: string, eventId: string, body: GoogleEventBody) {
    if (this.calendars.get(calendarId)?.has(eventId)) return { created: false as const };
    return { created: true as const, event: this.save(calendarId, eventId, body) };
  }
  async getEvent(calendarId: string, eventId: string) {
    return this.stored(calendarId, eventId);
  }
  async patchEvent(calendarId: string, eventId: string, body: Partial<GoogleEventBody>, etag?: string) {
    const current = this.stored(calendarId, eventId);
    if (etag && etag !== current.etag) throw new PreconditionFailedError('the event was changed in the calendar');
    return this.save(calendarId, eventId, { ...current, ...body });
  }

  /** Someone edits the event inside Google Calendar, behind NoticeFlow's back. */
  externalEdit(calendarId: string, eventId: string): DemoEvent {
    const e = this.stored(calendarId, eventId);
    return this.save(calendarId, eventId, { ...e, summary: e.summary.endsWith(EDITED) ? e.summary : `${e.summary}${EDITED}` });
  }
  list(calendarId: string): DemoEvent[] {
    const at = (e: DemoEvent) => e.start.dateTime ?? e.start.date ?? '';
    return [...(this.calendars.get(calendarId)?.values() ?? [])].sort((a, b) => at(a).localeCompare(at(b)));
  }
  /** Forget the calendars of workspaces that no longer exist. */
  keepOnly(calendarIds: ReadonlySet<string>): void {
    for (const id of this.calendars.keys()) if (!calendarIds.has(id)) this.calendars.delete(id);
  }
}
const EDITED = ' (changed in Google Calendar)';
