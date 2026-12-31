import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { apiBaseUrl, getProfile, saveAllowlist, saveProfile, startTelegramPairing, telegramStatus, unpairTelegram, whatsappStatus } from '../lib/api';
import { Icon } from '../components/Icon';
import { Skeleton } from '../components/Skeleton';
import { DEMO } from '../lib/demo';
import { EMPTY_FORM, formFromProfile, sameProfile, toPayload, type ProfileForm } from '../lib/profileForm';

function ProfileSection() {
  const qc = useQueryClient();
  const profile = useQuery({ queryKey: ['profile'], queryFn: getProfile });
  const [saved, setSaved] = useState<ProfileForm>(EMPTY_FORM); // what the server has
  const [form, setForm] = useState<ProfileForm>(EMPTY_FORM);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (profile.data) {
      const f = formFromProfile(profile.data);
      setSaved(f);
      setForm(f);
    }
  }, [profile.data]);

  const dirty = !sameProfile(form, saved);
  const set = (key: keyof ProfileForm, value: string) => { setForm((f) => ({ ...f, [key]: value })); setMessage(null); };

  async function submit(e: FormEvent) {
    e.preventDefault();
    const { payload, error } = toPayload(form);
    if (!payload) return void setMessage({ ok: false, text: error ?? 'Check the form.' });
    setSaving(true);
    try {
      await saveProfile(payload);
      await qc.invalidateQueries({ queryKey: ['profile'] });
      await qc.invalidateQueries({ queryKey: ['source'] }); // pre-selection depends on the profile
      setMessage({ ok: true, text: 'Profile saved. Rows that match it are highlighted when you review a notice.' });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Could not save' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="profile-title">
      <div>
        <h2 id="profile-title" className="panel-title">Your profile</h2>
        <p className="muted small">
          NoticeFlow uses your branch, section and semester to pre-select the rows that apply to you, for example only the
          CSE rows of a timetable that lists several branches. Rows for other branches are still shown, just not pre-selected.
        </p>
      </div>
      {profile.isLoading && <Skeleton />}
      {profile.isError && <p role="alert" className="error">{(profile.error as Error).message}</p>}
      {profile.data && (
        <form onSubmit={submit} className="settings-form">
          <label className="wide">Institution<input value={form.institution} onChange={(e) => set('institution', e.target.value)} autoComplete="organization" /></label>
          <label className="wide">Department<input value={form.department} onChange={(e) => set('department', e.target.value)} /></label>
          <label>Branch<input value={form.branch} onChange={(e) => set('branch', e.target.value)} placeholder="e.g. CSE" /></label>
          <label>Section<input value={form.section} onChange={(e) => set('section', e.target.value)} placeholder="e.g. A" /></label>
          <label>Year<input inputMode="numeric" value={form.year} onChange={(e) => set('year', e.target.value)} placeholder="e.g. 3" /></label>
          <label>Semester<input inputMode="numeric" value={form.semester} onChange={(e) => set('semester', e.target.value)} placeholder="e.g. 5" /></label>
          <div className="settings-actions">
            <button type="submit" className="primary" disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save profile'}</button>
            {dirty && <button type="button" onClick={() => { setForm(saved); setMessage(null); }}>Undo changes</button>}
            <span aria-live="polite" className={`small ${message?.ok ? 'ok' : 'error'}`}>{message?.text}</span>
          </div>
        </form>
      )}
    </section>
  );
}

function TelegramSection() {
  const qc = useQueryClient();
  const [pairing, setPairing] = useState<{ link: string; expires_at: string } | null>(null);
  // While a pairing link is open, check every few seconds so the panel flips to "Connected" by itself.
  const status = useQuery({ queryKey: ['telegram'], queryFn: telegramStatus, refetchInterval: pairing ? 3000 : false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (status.data?.paired) setPairing(null); }, [status.data?.paired]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong'); } finally { setBusy(false); }
  }
  const pair = () => run(async () => setPairing(await startTelegramPairing()));
  const unpair = () => run(async () => { await unpairTelegram(); setPairing(null); await qc.invalidateQueries({ queryKey: ['telegram'] }); });

  const s = status.data;
  return (
    <section className="panel" aria-labelledby="tg-title">
      <div className="panel-main">
        <div>
          <h2 id="tg-title" className="panel-title">Telegram</h2>
          <p className="muted small">
            Send or forward a notice (text, photo, PDF or voice note) to your private NoticeFlow bot. It replies with what it found and
            Approve / Reject buttons. Nothing is approved or added to your calendar until you press a button. Telegram chats are not
            end-to-end encrypted, so avoid sending sensitive documents.
          </p>
        </div>
        {s?.enabled && (s.paired
          ? <button type="button" disabled={busy} onClick={() => void unpair()}>Unpair</button>
          : <button type="button" className="primary" disabled={busy} onClick={() => void pair()}>{pairing ? 'New pairing link' : 'Pair with Telegram'}</button>)}
      </div>

      {status.isLoading && <p className="muted">Loading…</p>}
      {status.isError && <p role="alert" className="error">{(status.error as Error).message}</p>}
      {s && !s.enabled && (
        <p className="muted small">The bot is switched off on the server. Set <code>TELEGRAM_BOT_ENABLED=true</code> and <code>TELEGRAM_BOT_TOKEN</code>, then restart the API (see docs/telegram.md).</p>
      )}
      {s?.enabled && s.paired && (
        <p className="small"><span className="dot ok-dot" aria-hidden="true" /> Connected{s.bot_username ? <> to <strong>@{s.bot_username}</strong></> : ''}
          {s.paired_at ? <span className="muted"> since {new Date(s.paired_at).toLocaleDateString(undefined, { dateStyle: 'medium' })}</span> : null}.</p>
      )}
      {s?.enabled && !s.paired && pairing && (
        <p role="status" className="note small">
          <a href={pairing.link} target="_blank" rel="noreferrer noopener">Open this link in Telegram</a> and press Start. It works once and expires at{' '}
          {new Date(pairing.expires_at).toLocaleTimeString(undefined, { timeStyle: 'short' })}.
        </p>
      )}
      {s?.enabled && !s.paired && !pairing && <p className="muted small">Not connected. Pair once, and only your Telegram account can use the bot.</p>}
      {error && <p role="alert" className="error small">{error}</p>}
    </section>
  );
}

/** Digits only, 8 to 15 long: the same rule the server applies. */
const normalizeNumber = (s: string) => {
  const d = s.replace(/\D/g, '');
  return d.length >= 8 && d.length <= 15 ? d : null;
};

function WhatsappSection() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['whatsapp'], queryFn: whatsappStatus });
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(numbers: string[]) {
    setBusy(true);
    setError(null);
    try {
      await saveAllowlist(numbers);
      await qc.invalidateQueries({ queryKey: ['whatsapp'] });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  }
  async function add(raw: string) {
    const n = normalizeNumber(raw);
    if (!n) return void setError('Enter the number with its country code, for example 919876543210.');
    if (status.data?.allowlist.includes(n)) return void setError('That number is already allowed.');
    await save([...(status.data?.allowlist ?? []), n]);
    setInput('');
  }

  const s = status.data;
  return (
    <section className="panel" aria-labelledby="wa-title">
      <div>
        <h2 id="wa-title" className="panel-title">WhatsApp</h2>
        <p className="muted small">
          Forward a notice (text, image or PDF) to your NoticeFlow WhatsApp number and it appears in your Inbox. NoticeFlow only
          receives: it never replies or sends anything. Messages from numbers that are not on this list are set aside and never opened.
        </p>
      </div>

      {status.isLoading && <p className="muted">Loading…</p>}
      {status.isError && <p role="alert" className="error">{(status.error as Error).message}</p>}
      {s && (
        <>
          <p className="small">
            {s.enabled
              ? <><span className="dot ok-dot" aria-hidden="true" /> Receiving is switched on.</>
              : <span className="muted">Receiving is switched off on the server. Set <code>WHATSAPP_WEBHOOK_ENABLED=true</code> and the WHATSAPP settings, then restart the API (see docs/whatsapp.md).</span>}
          </p>
          {s.enabled && (
            <p className="small muted">Webhook address to give Meta: <code>{apiBaseUrl}{s.webhook_path}</code> (it must be reachable over HTTPS).</p>
          )}

          <div>
            <h3 className="sub-title">Numbers allowed to send you notices</h3>
            {s.allowlist.length === 0 && <p className="muted small">None yet. Add your own WhatsApp number below.</p>}
            <ul className="chips">
              {s.allowlist.map((n) => (
                <li key={n} className="chip tone-ok">
                  +{n}
                  <button type="button" className="chip-x" aria-label={`Remove ${n}`} disabled={busy} onClick={() => void save(s.allowlist.filter((x) => x !== n))}><Icon name="close" /></button>
                </li>
              ))}
            </ul>
            <form onSubmit={(e) => { e.preventDefault(); void add(input); }} className="inline-form">
              <label className="sr-only" htmlFor="wa-number">Phone number</label>
              <input id="wa-number" value={input} onChange={(e) => { setInput(e.target.value); setError(null); }} inputMode="tel" placeholder="Number with country code, e.g. 919876543210" />
              <button type="submit" className="primary" disabled={busy || input.trim() === ''}>Allow this number</button>
            </form>
            {error && <p role="alert" className="error small">{error}</p>}
          </div>

          {s.unknown_senders.length > 0 && (
            <div>
              <h3 className="sub-title">Messages from numbers not on your list</h3>
              <p className="muted small">These were set aside and nothing in them was opened. If one of these is you, allow it.</p>
              <ul className="plain-list">
                {s.unknown_senders.map((u) => (
                  <li key={u.number}>
                    <span>+{u.number} <span className="muted small">({u.messages} message{u.messages === 1 ? '' : 's'})</span></span>
                    <button type="button" disabled={busy} onClick={() => void add(u.number)}>Allow</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function SettingsPage() {
  return (
    <main>
      <h1>Settings</h1>
      <ProfileSection />
      {!DEMO && <><TelegramSection /><WhatsappSection /></>}
    </main>
  );
}
