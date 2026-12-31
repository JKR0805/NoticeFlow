import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '../../db/client.js';
import { HttpError } from '../records/service.js';
import type { DemoCalendar } from './calendar.js';
import { DEMO_EMAIL_PATTERN } from './config.js';
import { seedWorkspace } from './seed.js';

const LOCK = sql`select pg_advisory_xact_lock(hashtext('noticeflow-demo-sessions'))`;
export const demoCalendarId = (userId: string) => `demo-${userId}`;

export interface SessionOptions { ttlMinutes: number; maxSessions: number; now?: () => number }

/**
 * One throwaway workspace per visitor: its own user row, so the normal `user_id` scoping keeps visitors apart. The
 * token is signed with a key made at startup. A restart therefore ends every session, and `reset` clears their data.
 */
export class DemoSessions {
  private key = randomBytes(32);
  private now: () => number;
  constructor(private db: Db, private calendar: DemoCalendar, private o: SessionOptions) {
    this.now = o.now ?? Date.now;
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }

  async create(): Promise<{ token: string; expires_at: string }> {
    const userId = randomUUID();
    const calendarId = demoCalendarId(userId);
    await this.db.transaction().execute(async (trx) => {
      await LOCK.execute(trx); // so the limit is exact
      const { rows } = await sql<{ n: string }>`select count(*) as n from auth.users where email like ${DEMO_EMAIL_PATTERN}`.execute(trx);
      if (Number(rows[0]!.n) >= this.o.maxSessions) throw new HttpError(503, 'The demo is busy right now. Please try again in a few minutes.');
      await sql`insert into auth.users (id, email, aud, role, created_at) values (${userId}::uuid, ${`demo-${userId}@demo.invalid`}, 'authenticated', 'authenticated', now())`.execute(trx);
      await trx.insertInto('profiles').values({ user_id: userId, institution: 'Sample University', department: 'Computer Science', branch: 'CSE', semester: 5, year: 3 })
        .onConflict((oc) => oc.column('user_id').doUpdateSet({ branch: 'CSE', semester: 5 })).execute();
      await trx.insertInto('integrations').values({ user_id: userId, kind: 'google_calendar', enabled: true, config: JSON.stringify({ calendar_id: calendarId }) }).execute();
      await seedWorkspace(trx, userId, calendarId, this.calendar);
    });
    const exp = this.now() + this.o.ttlMinutes * 60_000;
    const payload = `${userId}.${exp}`;
    return { token: `${payload}.${this.sign(payload)}`, expires_at: new Date(exp).toISOString() };
  }

  /** The user id, or null for a token that is forged, expired, or from before a restart. */
  verify(token: string): string | null {
    const m = /^([0-9a-f-]{36})\.(\d{1,16})\.([\w-]{43})$/.exec(token);
    if (!m) return null;
    const good = timingSafeEqual(Buffer.from(this.sign(`${m[1]}.${m[2]}`)), Buffer.from(m[3]!));
    return good && Number(m[2]) > this.now() ? m[1]! : null;
  }

  /** Delete workspaces whose token has expired (all their rows cascade), and forget their calendars. */
  async sweep(maxAgeMinutes = this.o.ttlMinutes + 5): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      await LOCK.execute(trx); // a workspace being created has a calendar but no visible user row yet: wait for it
      const r = await sql`delete from auth.users where email like ${DEMO_EMAIL_PATTERN} and created_at < now() - make_interval(mins => ${maxAgeMinutes})`.execute(trx);
      const left = await sql<{ id: string }>`select id from auth.users where email like ${DEMO_EMAIL_PATTERN}`.execute(trx);
      this.calendar.keepOnly(new Set(left.rows.map((u) => demoCalendarId(u.id))));
      return Number(r.numAffectedRows ?? 0);
    });
  }

  /** At startup: nobody's token is valid any more, so nothing in the database is reachable. */
  async reset(queues: readonly string[]): Promise<void> {
    await sql`delete from auth.users where email like ${DEMO_EMAIL_PATTERN}`.execute(this.db);
    for (const q of queues) await sql`select pgmq.purge_queue(${q}::text)`.execute(this.db);
    await this.trimArchives(queues, 0);
  }

  async trimArchives(queues: readonly string[], olderThanMinutes = 24 * 60): Promise<void> {
    for (const q of queues) await sql`delete from ${sql.table(`pgmq.a_${q}`)} where archived_at <= now() - make_interval(mins => ${olderThanMinutes})`.execute(this.db);
  }
}
