import { useState, type FormEvent } from 'react';
import { DEMO_URL } from '../lib/demo';
import { supabase } from '../lib/supabase';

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
    <form onSubmit={submit} className="signin" aria-labelledby="signin-title">
      <div>
        <h2 id="signin-title">Sign in</h2>
        <p className="muted small">NoticeFlow is a private tool; sign-ups are not open.</p>
      </div>
      <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" /></label>
      <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" /></label>
      {error && <p role="alert" className="error small">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
  );
}

/** One row of a sample timetable and the record NoticeFlow proposes for it: the product in one picture. */
function Example() {
  return (
    <figure className="example">
      <figcaption>One row of a timetable becomes one record to check</figcaption>
      <table>
        <thead><tr><th scope="col">Date</th><th scope="col">Subject</th><th scope="col">Time</th></tr></thead>
        <tbody>
          <tr><td>12/12/2026</td><td>Database Management Systems</td><td>9:30 AM - 12:30 PM</td></tr>
          <tr className="picked"><td>14/12/2026</td><td>Operating Systems</td><td>9:30 AM - 12:30 PM</td></tr>
        </tbody>
      </table>
      <div className="example-record">
        <p><span className="chip draft">draft</span> <strong>Operating Systems</strong></p>
        <p>Mon, 14 Dec 2026, 9:30 am to 12:30 pm</p>
        <p className="muted small">Waits for your approval before anything reaches your calendar.</p>
      </div>
    </figure>
  );
}

/** Public home page: the demo for visitors, sign-in for the owner, and how NoticeFlow uses Google data. */
export function LandingPage() {
  return (
    <>
      <header className="landing-bar"><span className="brand">NoticeFlow</span></header>
      <main className="landing">
        <section className="hero">
          <h1>Turn notices into a calendar you can trust</h1>
          <p className="lead">
            NoticeFlow reads exam timetables, assignments, course emails and internship posters, and proposes records for you to review.
          </p>
          <div className="demo-cta">
            <a className="button primary" href={DEMO_URL}>Try the live demo</a>
            <p className="muted small">No account needed. Sample notices and a simulated calendar. It can take about a minute to start.</p>
          </div>
        </section>
        <SignIn />
        <section className="landing-more" aria-label="How it works">
          <Example />
          <ul className="points">
            <li><strong>You stay in control.</strong> Check each record against the original, edit it or reject it.</li>
            <li><strong>Nothing is added automatically.</strong> A record reaches your calendar only after you approve it.</li>
            <li>
              <strong>Your calendar stays yours.</strong> With the Google Calendar permission, NoticeFlow creates its own
              "NoticeFlow" calendar and cannot read or change your other calendars.
            </li>
          </ul>
        </section>
      </main>
    </>
  );
}
