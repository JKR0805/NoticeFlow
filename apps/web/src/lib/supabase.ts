import { createClient } from '@supabase/supabase-js';

// Supabase is used ONLY for sign-in. All data goes through the Node API.
export const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL as string,
  import.meta.env.VITE_SUPABASE_ANON_KEY as string,
);
