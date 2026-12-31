import { useSyncExternalStore } from 'react';

/** Phones, and touch screens in general: mobile browsers show at most the first page of a PDF inside a page. */
export const NO_INLINE_PDF = '(max-width: 40rem), (pointer: coarse)';

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const m = window.matchMedia(query);
      m.addEventListener('change', onChange);
      return () => m.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
  );
}
