import { useEffect, useState } from 'react';
import { readWorkspaceRoute, routeHref } from './navigation.ts';
import type { WorkspaceRoute } from './navigation.ts';

export function useWorkspaceRoute() {
  const [route, setRoute] = useState(() => readWorkspaceRoute(window.location.hash));
  useEffect(() => {
    const sync = () => setRoute(readWorkspaceRoute(window.location.hash));
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('hashchange', sync);
    };
  }, []);

  function navigate(next: WorkspaceRoute, replace = false) {
    const href = routeHref(next);
    if (window.location.hash === href) return;
    if (replace) window.history.replaceState(null, '', href);
    else window.history.pushState(null, '', href);
    setRoute(next);
  }

  return { route, navigate };
}
