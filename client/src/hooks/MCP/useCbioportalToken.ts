import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys, dataService } from 'librechat-data-provider';
import type { CbioportalTarget, PortalDataAccessToken } from './cbioportalToken';
import {
  authByServer,
  collectCbioportalTargets,
  expirationMs,
  isExpiring,
  isSameUser,
  planToken,
} from './cbioportalToken';
import { useMCPServersQuery } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';

type SyncResult =
  /** The variables hold a working token from the portal. */
  | { state: 'synced' }
  /** No portal session; `stale` when the saved token is missing, expiring or rejected. */
  | { state: 'signed-out'; stale: boolean }
  /** The portal session belongs to someone else, so nothing was saved. */
  | { state: 'mismatch'; portalUser: string }
  | { state: 'error' };

export type CbioportalAttention =
  | { kind: 'connect'; path: string }
  | { kind: 'mismatch'; path: string; portalUser: string };

/** What was saved last, to skip saving the same token again: its SHA-256 and expiry. */
type SavedRecord = { fingerprint: string; expiration: number | null };

const POLL_MS = 1500;
const POLL_LIMIT_MS = 5 * 60 * 1000;
/** How long a connection probe's answer is reused, so reloads don't reconnect again and again. */
const PROBE_TTL_MS = 10 * 60 * 1000;

const recordKey = (userId: string, path: string) => `cbioportalToken:${userId}:${path}`;

function readRecord(key: string): SavedRecord | undefined {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A request to the portal with only its own session cookie, never LibreChat's credentials. */
function portalFetch(path: string, method: 'GET' | 'POST' = 'GET') {
  return fetch(`${path}/api/data-access-tokens`, {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
}

/**
 * Whether the saved token still connects: asks LibreChat to connect one server that isn't
 * connected yet, at most once per `PROBE_TTL_MS`. A server that is down looks the same as a
 * rejected token.
 */
async function savedTokenConnects(key: string, targets: CbioportalTarget[]): Promise<boolean> {
  const probeKey = `${key}:probe`;
  const last = JSON.parse(sessionStorage.getItem(probeKey) ?? 'null') as {
    at: number;
    ok: boolean;
  } | null;
  if (last && Date.now() - last.at < PROBE_TTL_MS) {
    return last.ok;
  }
  const status = await dataService.getMCPConnectionStatus().catch(() => undefined);
  const server = targets.find(
    (t) => status?.connectionStatus?.[t.serverName]?.connectionState !== 'connected',
  )?.serverName;
  const ok =
    !server ||
    (await dataService.reinitializeMCPServer(server).catch(() => undefined))?.success === true;
  sessionStorage.setItem(probeKey, JSON.stringify({ at: Date.now(), ok }));
  return ok;
}

/** Runs `task` holding a lock shared by this origin's tabs, where the browser has the API. */
async function withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  return 'locks' in navigator ? navigator.locks.request(name, task) : task();
}

async function allVarsSet(targets: CbioportalTarget[]): Promise<boolean> {
  const flags = await Promise.all(
    targets.map((t) => dataService.getMCPAuthValues(t.serverName).catch(() => undefined)),
  );
  return targets.every((t, i) => flags[i]?.authValueFlags?.[t.varName] === true);
}

/**
 * Keeps the MCP variables marked `fromCbioportal` filled with the user's portal data access
 * token. With a portal session it saves the token silently; without one it asks the user to
 * connect only when the saved token is missing, expiring or rejected.
 */
export function useCbioportalToken() {
  const { user } = useAuthContext();
  const queryClient = useQueryClient();
  const { data: servers } = useMCPServersQuery();
  const targets = useMemo(() => collectCbioportalTargets(servers), [servers]);
  const targetsKey = JSON.stringify([...targets]);
  const [results, setResults] = useState<Record<string, SyncResult>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const pollRef = useRef<number>();

  const sync = useCallback(
    async (path: string, list: CbioportalTarget[]): Promise<SyncResult> => {
      if (!user?.id) {
        return { state: 'error' };
      }
      const key = recordKey(user.id, path);
      // Tabs take turns, so a second tab reuses the DAT the first one just created.
      return withLock(key, async (): Promise<SyncResult> => {
        const listed = await portalFetch(path);
        if (listed.status === 401) {
          const stale =
            isExpiring(readRecord(key)?.expiration) ||
            !(await allVarsSet(list)) ||
            !(await savedTokenConnects(key, list));
          queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);
          return { state: 'signed-out', stale };
        }
        if (!listed.ok) {
          return { state: 'error' };
        }
        const plan = planToken((await listed.json()) as PortalDataAccessToken[], user.username);
        if (plan.kind === 'mismatch') {
          return { state: 'mismatch', portalUser: plan.portalUser };
        }
        let token: PortalDataAccessToken;
        if (plan.kind === 'reuse') {
          token = plan.token;
        } else {
          const created = await portalFetch(path, 'POST');
          if (!created.ok) {
            return { state: 'error' };
          }
          token = (await created.json()) as PortalDataAccessToken;
        }
        if (!isSameUser(token.username, user.username)) {
          return { state: 'mismatch', portalUser: token.username };
        }
        const fingerprint = await sha256(token.token);
        if (readRecord(key)?.fingerprint === fingerprint && (await allVarsSet(list))) {
          return { state: 'synced' };
        }
        for (const [serverName, auth] of Object.entries(authByServer(list, token.token))) {
          await dataService.updateUserPlugins({
            pluginKey: `${Constants.mcp_prefix}${serverName}`,
            action: 'install',
            auth,
          });
        }
        const record: SavedRecord = { fingerprint, expiration: expirationMs(token) ?? null };
        localStorage.setItem(key, JSON.stringify(record));
        sessionStorage.removeItem(`${key}:probe`);
        await Promise.all(
          [
            QueryKeys.mcpServers,
            QueryKeys.mcpTools,
            QueryKeys.mcpAuthValues,
            QueryKeys.mcpConnectionStatus,
          ].map((queryKey) => queryClient.invalidateQueries([queryKey])),
        );
        return { state: 'synced' };
      });
    },
    [user?.id, user?.username, queryClient],
  );

  const run = useCallback(
    async (path: string) => {
      const result = await sync(path, targets.get(path) ?? []).catch(
        (): SyncResult => ({ state: 'error' }),
      );
      setResults((prev) => ({ ...prev, [path]: result }));
    },
    [sync, targets],
  );

  useEffect(() => {
    if (!user?.id || targets.size === 0) {
      return;
    }
    for (const path of targets.keys()) {
      run(path);
    }
    // Once per user and configuration; `servers` refetches after each save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, targetsKey]);

  useEffect(() => () => window.clearInterval(pollRef.current), []);

  /** Must run in a click handler, or the browser blocks the popup. */
  const connect = useCallback(
    (path: string): boolean => {
      const popup = window.open(`${path}/`, 'cbioportal-sign-in', 'popup,width=520,height=680');
      if (!popup) {
        return false;
      }
      setConnecting(path);
      window.clearInterval(pollRef.current);
      const started = Date.now();
      let busy = false;
      const stop = () => {
        window.clearInterval(pollRef.current);
        setConnecting(null);
      };
      pollRef.current = window.setInterval(async () => {
        if (busy) {
          return;
        }
        busy = true;
        const response = await portalFetch(path).catch(() => undefined);
        if (response?.ok) {
          stop();
          popup.close();
          await run(path);
        } else if (popup.closed || Date.now() - started > POLL_LIMIT_MS) {
          stop();
        }
        busy = false;
      }, POLL_MS);
      return true;
    },
    [run],
  );

  const attention = useMemo((): CbioportalAttention | undefined => {
    for (const path of targets.keys()) {
      const result = results[path];
      if (result?.state === 'mismatch') {
        return { kind: 'mismatch', path, portalUser: result.portalUser };
      }
      if (result?.state === 'signed-out' && result.stale) {
        return { kind: 'connect', path };
      }
    }
    return undefined;
  }, [targets, results]);

  return { attention, connect, connecting };
}
