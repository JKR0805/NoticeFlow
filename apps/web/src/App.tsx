import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Session } from '@supabase/supabase-js';
import { useEffect, useState, type FormEvent } from 'react';
import { DemoBanner, DemoCalendarPanel, DemoSamples } from './components/Demo';
import { OpsStatus } from './components/OpsStatus';
import { RetryButton } from './components/RetryButton';
import { Skeleton } from './components/Skeleton';
import { connectGoogle, disconnectGoogle, googleStatus, listFailedJobs, listSources, uploadFile } from './lib/api';
import { DEMO } from './lib/demo';
import { canRetry, jobBadge, jobLabel, noticeBadge } from './lib/jobs';
import { hrefFor, useRoute, type Route } from './lib/route';
import { supabase } from './lib/supabase';
import { ReviewPage } from './pages/ReviewPage';
import { SettingsPage } from './pages/SettingsPage';

function SignIn() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="card signin" aria-label="Sign in">
      <h2>Sign in</h2>
      <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" /></label>
      <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" /></label>
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
  );
}

/** Public home page: what NoticeFlow is and how it uses Google data, with links to the policies. */
function Landing() {
  return (
    <main className="landing">
      <section className="hero">
        <h1>NoticeFlow</h1>
        <p className="lead">
          Turn the notices you receive (exam timetables, assignments, course emails, internship posters) into records you
          review, then into a calendar you can trust.
        </p>
        <ul className="points">
          <li><strong>Upload a notice.</strong> NoticeFlow reads it and proposes dates, subjects and deadlines.</li>
          <li><strong>You stay in control.</strong> Check each record against the original, edit it or reject it.</li>
          <li><strong>Nothing is added automatically.</strong> A record reaches your calendar only after you approve it, one by one.</li>
          <li>
            <strong>Your calendar stays yours.</strong> With the Google Calendar permission, NoticeFlow creates its own
            "NoticeFlow" calendar and cannot read or change your other calendars.
          </li>
        </ul>
        <p className="muted small">NoticeFlow is a private tool; sign-ups are not open.</p>
      </section>
      <SignIn />
    </main>
  );
}

/** Top navigation for signed-in users. */
function AppBar({ current }: { current: Route['name'] }) {
  return (
    <header className="appbar">
      <nav aria-label="Main">
        <a href="#/" aria-current={current !== 'settings' ? 'page' : undefined}>Inbox</a>
        <a href="#/settings" aria-current={current === 'settings' ? 'page' : undefined}>Settings</a>
      </nav>
      <span className="brand">NoticeFlow</span>
      {!DEMO && <button type="button" onClick={() => void supabase.auth.signOut()}>Sign out</button>}
    </header>
  );
}

function Footer() {
  return (
    <footer className="site-footer">
      <a href="/privacy.html">Privacy Policy</a>
      <span aria-hidden="true">·</span>
      <a href="/terms.html">Terms of Service</a>
    </footer>
  );
}

const GOOGLE_MESSAGES: Record<string, string> = {
  connected: 'Google Calendar is connected.',
  denied: 'Google Calendar was not connected: you did not allow access.',
  no_refresh_token: 'Google did not grant lasting access. Remove NoticeFlow from your Google account permissions and try again.',
  missing_permission: 'Google Calendar was not connected: the calendar permission was not granted.',
  invalid: 'That connection attempt was not valid or has expired. Please try again.',
  not_configured: 'Google Calendar is not set up on the server yet.',
  error: 'Something went wrong connecting Google Calendar. Please try again.',
};

function GooglePanel() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['google-status'], queryFn: googleStatus });
  const [note, setNote] = useState<string | null>(() => {
    const outcome = new URLSearchParams(window.location.search).get('google');
    return outcome ? GOOGLE_MESSAGES[outcome] ?? null : null;
  });
  useEffect(() => {
    // Remove the ?google= outcome so a reload does not show the message again.
    if (new URLSearchParams(window.location.search).has('google')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    }
  }, []);

  async function connect() {
    try {
      window.location.href = await connectGoogle();
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Could not start the connection');
    }
  }
  async function disconnect() {
    await disconnectGoogle();
    await qc.invalidateQueries({ queryKey: ['google-status'] });
    setNote('Google Calendar was disconnected. Events already created stay in your calendar.');
  }

  const configured = status.data?.configured ?? false;
  const connected = status.data?.connected ?? false;

  return (
    <section className="panel" aria-label="Google Calendar">
      <div className="panel-main">
        <div>
          <h2 className="panel-title">Google Calendar</h2>
          <p className="muted small">
            {status.isLoading && 'Checking…'}
            {status.data && !configured && 'Not set up yet. Add your Google credentials to .env and restart the API (see docs/google-setup.md).'}
            {configured && !connected && 'Not connected. Approved records can be added to a dedicated NoticeFlow calendar.'}
            {configured && connected && <><span className="dot ok-dot" aria-hidden="true" /> Connected to your NoticeFlow calendar.</>}
          </p>
        </div>
        {connected ? (
          <button type="button" onClick={() => void disconnect()}>Disconnect</button>
        ) : (
          // Always visible so it is clear where connecting happens; disabled until the server has credentials.
          <button type="button" className="primary" disabled={!configured} onClick={() => void connect()}
            title={configured ? 'Opens Google to ask for permission' : 'Google credentials are not configured on the server yet'}>
            Connect Google Calendar
          </button>
        )}
      </div>
      {note && <p role="status" className="note small">{note}</p>}
    </section>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Every job that stopped for good, calendar syncs included, with the reason and a way to run it again. */
function FailedJobs() {
  const failed = useQuery({ queryKey: ['failed-jobs'], queryFn: listFailedJobs, refetchInterval: 5000 });
  if (failed.isLoading) return <Skeleton />;
  if (failed.isError) return <p role="alert" className="error">{failed.error.message}</p>;
  if (failed.data!.length === 0) return <p className="muted empty">Nothing needs a retry.</p>;
  return (
    <ul className="sources" aria-label="Failed jobs">
      {failed.data!.map((j) => (
        <li key={j.id} className="source">
          <a className="source-name" href={hrefFor({ name: 'source', id: j.source_id })}>{j.title ?? 'Notice'}</a>
          <span className="chip tone-bad">{jobBadge(j)?.text}</span>
          <span className="source-review"><RetryButton job={j} /></span>
          <time className="source-time muted small" dateTime={j.updated_at}>{when(j.updated_at)}</time>
          <p className="source-detail small error">{jobLabel(j.job_type)}: {j.last_error_message ?? 'unknown error'} ({j.attempt_count} of {j.max_attempts} tries used)</p>
        </li>
      ))}
    </ul>
  );
}

function Inbox({ failedOnly }: { failedOnly: boolean }) {
  const qc = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const sources = useQuery({ queryKey: ['sources'], queryFn: listSources, refetchInterval: 3000 });
  const failed = useQuery({ queryKey: ['failed-jobs'], queryFn: listFailedJobs, refetchInterval: 5000 });

  async function onFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    setMessage('Uploading…');
    try {
      const res = await uploadFile(file);
      setMessage(res.duplicate ? 'That file was already uploaded.' : 'Uploaded. Processing started.');
      await qc.invalidateQueries({ queryKey: ['sources'] });
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      input.value = ''; // lets the same file be chosen again
    }
  }

  return (
    <main>
      <h1>Inbox</h1>

      {/* The failed view is only about recovery, so the list comes first. */}
      {failedOnly ? null : DEMO ? <><DemoCalendarPanel /><DemoSamples onMessage={setMessage} /></> : (
        <>
          <GooglePanel />
          <label className="dropzone">
            <span className="dz-title">Upload a notice</span>
            <span className="muted small">PDF, PNG, JPEG or WEBP, up to 20 MB</span>
            <input type="file" accept="application/pdf,image/png,image/jpeg,image/webp" onChange={(e) => void onFile(e.target)} />
          </label>
        </>
      )}
      {message && !failedOnly && <p role="status" className="note small">{message}</p>}
      {sources.isError && <p role="alert" className="error">{(sources.error as Error).message}</p>}

      <div className="topbar">
        <h2 className="section-title">Notices</h2>
        <nav className="filters" aria-label="Filter notices">
          <a href="#/" aria-current={failedOnly ? undefined : 'page'}>All</a>
          <a href="#/failed" aria-current={failedOnly ? 'page' : undefined}>Failed / Needs Retry{failed.data?.length ? ` (${failed.data.length})` : ''}</a>
        </nav>
      </div>
      {failedOnly ? <FailedJobs /> : <>
      {sources.isLoading && <Skeleton rows={4} />}
      {sources.data?.length === 0 && <p className="muted empty">Nothing here yet. Upload a notice to get started.</p>}
      <ul className="sources" aria-label="Notices">
        {(sources.data ?? []).map((s) => {
          const drafts = s.records.draft ?? 0;
          const total = Object.values(s.records).reduce((a, b) => a + (b ?? 0), 0);
          const st = noticeBadge(s.status, s.job);
          const reason = s.job?.last_error_message ?? s.status_detail;
          return (
            <li key={s.id} className="source">
              <a className="source-name" href={hrefFor({ name: 'source', id: s.id })} title={s.subject ?? s.source_type}>{s.subject ?? s.source_type}</a>
              <span className={`chip tone-${st.tone}`}>{st.text}</span>
              <span className="source-review">
                {canRetry(s.job) ? <RetryButton job={s.job} /> : drafts > 0 ? <strong className="badge">{drafts} to review</strong> : total > 0 ? <span className="muted small">All reviewed</span> : null}
              </span>
              <time className="source-time muted small" dateTime={s.created_at}>{when(s.created_at)}</time>
              {reason && <p className={`source-detail small ${st.tone === 'bad' ? 'error' : 'muted'}`}>{reason}</p>}
            </li>
          );
        })}
      </ul>
      </>}
    </main>
  );
}

export default function App() {
  return DEMO ? <DemoApp /> : <PrivateApp />;
}

function Pages({ route }: { route: Route }) {
  // Hash navigation keeps the scroll position, which would open a notice half-way down. Going back to the inbox keeps its place.
  const page = route.name === 'source' ? route.id : route.name;
  useEffect(() => { if (page !== 'inbox' && page !== 'failed') window.scrollTo(0, 0); }, [page]);
  if (route.name === 'source') return <ReviewPage key={route.id} id={route.id} />;
  return route.name === 'settings' ? <SettingsPage /> : <Inbox failedOnly={route.name === 'failed'} />;
}

function DemoApp() {
  const route = useRoute();
  return (
    <>
      <DemoBanner />
      <AppBar current={route.name} />
      <OpsStatus />
      <Pages route={route} />
      <Footer />
    </>
  );
}

function PrivateApp() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const route = useRoute();

  useEffect(() => {
    void supabase.auth.getSession().then(({ data }) => { setSession(data.session); setReady(true); });
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  if (!ready) return null;
  return (
    <>
      {session ? <><AppBar current={route.name} /><OpsStatus /><Pages route={route} /></> : <Landing />}
      <Footer />
    </>
  );
}
