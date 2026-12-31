import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { DEMO } from './demo';

// Supabase is used ONLY for sign-in. All data goes through the Node API. The demo build has no sign-in at all.
export const supabase: SupabaseClient = DEMO
  ? (null as unknown as SupabaseClient)
  : createClient(import.meta.env.VITE_SUPABASE_URL as string, import.meta.env.VITE_SUPABASE_ANON_KEY as string);
