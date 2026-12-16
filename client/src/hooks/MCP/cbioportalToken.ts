import type { MCPServersListResponse } from 'librechat-data-provider';

/** A user variable that LibreChat fills from the cBioPortal on its own origin. */
export type CbioportalTarget = { serverName: string; varName: string };

/** A data access token as the portal's `/api/data-access-tokens` returns it. */
export type PortalDataAccessToken = {
  token: string;
  username: string;
  expiration?: string | number | null;
};

/** A saved token is replaced once it has less than this left. */
export const MIN_REMAINING_MS = 7 * 24 * 60 * 60 * 1000;

/** The variables with `fromCbioportal`, grouped by that portal path. */
export function collectCbioportalTargets(
  servers?: MCPServersListResponse,
): Map<string, CbioportalTarget[]> {
  const byPath = new Map<string, CbioportalTarget[]>();
  for (const [serverName, config] of Object.entries(servers ?? {})) {
    for (const [varName, spec] of Object.entries(config.customUserVars ?? {})) {
      if (spec.fromCbioportal == null) {
        continue;
      }
      // '' for a portal at the root, so `${path}/api/...` stays a root path
      const path = spec.fromCbioportal.replace(/\/+$/, '');
      byPath.set(path, [...(byPath.get(path) ?? []), { serverName, varName }]);
    }
  }
  return byPath;
}

/**
 * When the token expires, in ms; `undefined` when it never does or the value can't be read.
 * The portal writes `yyyy-MM-dd HH:mm:ss` without a zone, which Jackson means as UTC.
 */
export function expirationMs(token: PortalDataAccessToken): number | undefined {
  const { expiration } = token;
  if (expiration == null) {
    return undefined;
  }
  if (typeof expiration === 'number') {
    return expiration;
  }
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(expiration)
    ? `${expiration.replace(' ', 'T')}Z`
    : expiration;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Whether a token expiring at `expiration` should be replaced now. */
export function isExpiring(expiration: number | null | undefined, now = Date.now()): boolean {
  return expiration != null && expiration - now < MIN_REMAINING_MS;
}

/**
 * The user's longest-lived token, unless even that one is expiring. Reusing it instead of
 * creating one matters: the portal keeps few tokens per user and revokes the oldest.
 */
export function pickReusableToken(
  tokens: PortalDataAccessToken[],
  now = Date.now(),
): PortalDataAccessToken | undefined {
  let best: PortalDataAccessToken | undefined;
  let bestExpiration = -Infinity;
  for (const token of tokens) {
    const expiration = expirationMs(token) ?? Infinity;
    if (expiration > bestExpiration) {
      best = token;
      bestExpiration = expiration;
    }
  }
  return best && !isExpiring(bestExpiration, now) ? best : undefined;
}

/** Whether a portal username names the chat user. LibreChat stores usernames lowercased. */
export function isSameUser(portalUser: string, chatUser: string): boolean {
  return portalUser.toLowerCase() === chatUser.toLowerCase();
}

export type TokenPlan =
  | { kind: 'mismatch'; portalUser: string }
  | { kind: 'reuse'; token: PortalDataAccessToken }
  | { kind: 'create' };

/**
 * What to do with the portal's token list. The listed tokens name the portal user, so a
 * mismatch is caught before creating a token, which would revoke that user's oldest one.
 */
export function planToken(
  tokens: PortalDataAccessToken[],
  chatUser: string,
  now = Date.now(),
): TokenPlan {
  const portalUser = tokens[0]?.username;
  if (portalUser != null && !isSameUser(portalUser, chatUser)) {
    return { kind: 'mismatch', portalUser };
  }
  const token = pickReusableToken(tokens, now);
  return token ? { kind: 'reuse', token } : { kind: 'create' };
}

/** Variables to save per server: `{ serverName: { varName: token } }`. */
export function authByServer(
  targets: CbioportalTarget[],
  token: string,
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  for (const { serverName, varName } of targets) {
    result[serverName] = { ...result[serverName], [varName]: token };
  }
  return result;
}
