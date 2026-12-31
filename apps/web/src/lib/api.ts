import { DEMO, demoToken, forgetDemoToken } from './demo';
import type { FailedJob, JobStatus, JobView } from './jobs';
import { supabase } from './supabase';
import type { Profile } from './profileForm';
import type { RecordRow } from './recordForm';

// The demo is served by its own API, so its requests are same-origin.
const API_URL = DEMO ? '' : ((import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:4000');

export interface SourceRow {
  id: string;
  source_type: string;
  subject: string | null;
  status: string;
  status_detail: string | null;
  created_at: string;
  job: JobView | null;
  records: Partial<Record<'draft' | 'approved' | 'rejected' | 'superseded', number>>;
}

export interface AttachmentRow { id: string; original_filename: string | null; mime_type: string; file_size: number; page_count: number | null }
export interface SourceDetail {
  source: Omit<SourceRow, 'records'>;
  attachments: AttachmentRow[];
  records: RecordRow[];
}
export interface DecideResult { updated: string[]; skipped: { id: string; reason: string }[] }
export interface HistoryItem { kind: 'decision' | 'edit'; action: string; note?: string | null; diff?: Record<string, { old: unknown; new: unknown }> | null; at: string }

async function accessToken(): Promise<string> {
  if (DEMO) return demoToken(API_URL);
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('not signed in');
  return token;
}

async function send(path: string, init: { method: string; headers?: Record<string, string>; body?: BodyInit }): Promise<Response> {
  const attempt = async (token: string) => fetch(`${API_URL}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  const token = await accessToken();
  const res = await attempt(token);
  if (!DEMO || res.status !== 401) return res;
  // The demo resets itself: this workspace is gone, so start a fresh one. Links into the old one no longer exist.
  forgetDemoToken(token);
  window.location.hash = '#/';
  return attempt(await accessToken());
}

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  return parse<T>(await send(path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
}

export const listSources = async () => (await call<{ sources: SourceRow[] }>('GET', '/api/sources')).sources;
export const getSource = (id: string) => call<SourceDetail>('GET', `/api/sources/${id}`);
export const getAttachmentUrl = (id: string) => call<{ url: string; mime_type: string; filename: string | null }>('GET', `/api/attachments/${id}/url`);
export const patchRecord = (id: string, patch: Record<string, unknown>) =>
  call<{ record: RecordRow; changed: boolean; diff: Record<string, unknown> }>('PATCH', `/api/records/${id}`, patch);
export const decide = (ids: string[], action: 'approve' | 'reject', note?: string) =>
  call<DecideResult>('POST', '/api/records/decide', { ids, action, ...(note ? { note } : {}) });
export const getHistory = async (id: string) => (await call<{ history: HistoryItem[] }>('GET', `/api/records/${id}/history`)).history;

export const listFailedJobs = async () => (await call<{ jobs: FailedJob[] }>('GET', '/api/jobs/failed')).jobs;
export const retryJob = async (id: string) => (await call<{ job: JobView }>('POST', `/api/jobs/${id}/retry`)).job;

export interface QueueDepth { queue: string; pending: number; in_flight: number; scheduled: number; archived: number; oldest_pending_age_seconds: number | null }
export interface OpsStatusData {
  version: string; queues: QueueDepth[]; jobs: Record<JobStatus, number>;
  worker: { status: 'online' | 'offline' | 'simulated'; last_seen_at: string | null; age_seconds: number | null; provider: string | null; version: string | null; busy: boolean };
  spend: { unit: string; used_today: number; daily_budget: number | null; remaining: number | null; requests_today: number; failed_attempts_today: number; voice_jobs_today: number };
}
export const opsStatus = () => call<OpsStatusData>('GET', '/api/ops/status');

// Demo build only; the private API does not have these routes.
export interface DemoEvent { id: string; summary: string; start: { date?: string; dateTime?: string; timeZone?: string } }
export const demoSamples = async () => (await call<{ samples: { id: string; label: string }[] }>('GET', '/api/demo/samples')).samples;
export const addDemoSample = (id: string) => call<{ source_id: string; duplicate?: boolean }>('POST', '/api/demo/samples', { id });
export const demoCalendar = async () => (await call<{ events: DemoEvent[] }>('GET', '/api/demo/calendar')).events;
export const demoExternalEdit = (recordId: string) => call<{ edited: true }>('POST', '/api/demo/calendar/external-edit', { record_id: recordId });

export const getProfile = async () => (await call<{ profile: Profile }>('GET', '/api/profile')).profile;
export const saveProfile = async (profile: Profile) => (await call<{ profile: Profile }>('PUT', '/api/profile', profile)).profile;

export interface WhatsappStatus {
  enabled: boolean; webhook_path: string; allowlist: string[]; unknown_senders: { number: string; messages: number }[];
}
export const whatsappStatus = () => call<WhatsappStatus>('GET', '/api/whatsapp/status');
export const saveAllowlist = async (numbers: string[]) => (await call<{ allowlist: string[] }>('PUT', '/api/whatsapp/allowlist', { numbers })).allowlist;
export interface TelegramStatus { enabled: boolean; paired: boolean; paired_at: string | null; bot_username: string | null }
export const telegramStatus = () => call<TelegramStatus>('GET', '/api/telegram/status');
export const startTelegramPairing = () => call<{ link: string; expires_at: string }>('POST', '/api/telegram/pair');
export const unpairTelegram = () => call<{ paired: false }>('DELETE', '/api/telegram/pair');
export const apiBaseUrl = API_URL;

export interface GoogleStatus { configured: boolean; connected: boolean; calendar_id: string | null }
export interface CalendarRequestResult { queued: string[]; skipped: { id: string; reason: string }[] }
export type CalendarAction = 'create' | 'update' | 'keep_google' | 'overwrite_google';

export const googleStatus = () => call<GoogleStatus>('GET', '/api/google/status');
export const connectGoogle = async () => (await call<{ url: string }>('POST', '/api/google/connect')).url;
export const disconnectGoogle = () => call<{ connected: boolean }>('DELETE', '/api/google');
/** Each of these IS the user's explicit Calendar approval; the server records it and queues the sync. */
export async function calendarAction(action: CalendarAction, recordIds: string[]): Promise<CalendarRequestResult> {
  if (action === 'create') return call('POST', '/api/calendar/create', { record_ids: recordIds });
  if (action === 'update') return call('POST', '/api/calendar/update', { record_id: recordIds[0] });
  await call('POST', '/api/calendar/resolve', { record_id: recordIds[0], resolution: action });
  return { queued: recordIds, skipped: [] };
}

export async function uploadFile(file: File): Promise<{ source_id: string; duplicate?: boolean }> {
  const form = new FormData();
  form.append('file', file);
  return parse(await send('/api/uploads', { method: 'POST', body: form }));
}
