import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DEMO } from './lib/demo';
import './styles.css';

const root = createRoot(document.getElementById('root')!);
const missing = DEMO ? [] : ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'].filter((k) => !import.meta.env[k]);

if (missing.length > 0) {
  // Without these the sign-in client cannot be created and the app would otherwise show nothing at all.
  root.render(
    <main>
      <h1>Setup needed</h1>
      <p role="alert" className="error">
        These settings are empty: <code>{missing.join(', ')}</code>. Add them to the repo-root <code>.env</code> (see
        .env.example), then restart <code>pnpm dev:web</code>. On Vercel, set them under Settings, then Environment Variables, and redeploy.
      </p>
    </main>,
  );
} else {
  // Loaded only now: importing App creates the Supabase client, which throws when its settings are missing.
  const queryClient = new QueryClient();
  void import('./App').then(({ default: App }) =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
}
