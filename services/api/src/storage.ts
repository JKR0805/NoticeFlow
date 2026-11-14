import { createClient } from '@supabase/supabase-js';
import type { Config } from './config.js';

/** Minimal object-store port so routes can be tested without Supabase. */
export interface ObjectStore {
  put(path: string, bytes: Buffer, contentType: string): Promise<void>;
  remove(paths: string[]): Promise<void>;
  signedUrl(path: string, ttlSeconds: number): Promise<string>;
}

export function createSupabaseStore(cfg: Pick<Config, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY' | 'STORAGE_BUCKET'>): ObjectStore {
  const client = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const bucket = () => client.storage.from(cfg.STORAGE_BUCKET);
  return {
    async put(path, bytes, contentType) {
      const { error } = await bucket().upload(path, bytes, { contentType, upsert: false });
      if (error) throw new Error(`storage upload failed: ${error.message}`);
    },
    async remove(paths) {
      const { error } = await bucket().remove(paths);
      if (error) throw new Error(`storage remove failed: ${error.message}`);
    },
    async signedUrl(path, ttlSeconds) {
      const { data, error } = await bucket().createSignedUrl(path, ttlSeconds);
      if (error || !data) throw new Error(`signed url failed: ${error?.message ?? 'unknown'}`);
      return data.signedUrl;
    },
  };
}
