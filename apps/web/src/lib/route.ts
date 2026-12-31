import { useEffect, useState } from 'react';

export type Route = { name: 'inbox' } | { name: 'failed' } | { name: 'settings' } | { name: 'source'; id: string };

export function parseHash(hash: string): Route {
  if (hash === '#/settings') return { name: 'settings' };
  if (hash === '#/failed') return { name: 'failed' };
  const m = /^#\/source\/([0-9a-f-]{36})$/i.exec(hash);
  return m ? { name: 'source', id: m[1]! } : { name: 'inbox' };
}

export const hrefFor = (route: Route) => (route.name === 'source' ? `#/source/${route.id}` : route.name === 'inbox' ? '#/' : `#/${route.name}`);

/** Tiny hash router: survives reloads and needs no dependency. */
export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
