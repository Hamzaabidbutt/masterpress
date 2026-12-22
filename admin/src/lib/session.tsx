import { type Actor, type Capability, can } from '@masterpress/shared/auth';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ApiError, get, post, setApiSite } from './api';
import type { Me } from './types';

interface SessionValue {
  me: Me | null;
  loading: boolean;
  site: Me['sites'][number] | null;
  setSite: (id: number) => void;
  reload: () => Promise<void>;
  signOut: () => Promise<void>;
  /** Cosmetic capability check for hiding controls; the API enforces the same table. */
  can: (cap: Capability) => boolean;
  actor: Actor | null;
}

const Ctx = createContext<SessionValue | null>(null);
const SITE_KEY = 'mp.site';

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  // Preview and appearance tabs name their site in the address, so switching sites elsewhere can't move them.
  const [siteId, setSiteId] = useState<number | null>(
    () =>
      Number(new URLSearchParams(location.search).get('site')) ||
      Number(localStorage.getItem(SITE_KEY)) ||
      null,
  );

  const reload = useCallback(async () => {
    try {
      setMe(await get<Me>('/auth/me'));
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) console.error(e);
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const site = me?.sites.find((s) => s.id === siteId) ?? me?.sites[0] ?? null;
  setApiSite(site?.id ?? null);

  const value = useMemo<SessionValue>(() => {
    const actor: Actor | null = me
      ? { userId: me.user.id, isSuperadmin: me.user.isSuperadmin, role: site?.role ?? null }
      : null;
    return {
      me,
      loading,
      site,
      actor,
      setSite: (id) => {
        localStorage.setItem(SITE_KEY, String(id));
        setSiteId(id);
      },
      reload,
      signOut: async () => {
        await post('/auth/logout').catch(() => undefined);
        setMe(null);
      },
      can: (cap) => !!actor && can(actor, cap),
    };
  }, [me, loading, site, reload]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}

/** Minimal async loader hook: { data, error, loading, reload }. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data: T | null; error: unknown; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: caller controls deps
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    fn().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error: unknown) => live && setState({ data: null, error, loading: false }),
    );
    return () => {
      live = false;
    };
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}
