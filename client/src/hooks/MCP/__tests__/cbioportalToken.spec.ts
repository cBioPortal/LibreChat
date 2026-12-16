import type { MCPServersListResponse } from 'librechat-data-provider';
import {
  MIN_REMAINING_MS,
  authByServer,
  collectCbioportalTargets,
  expirationMs,
  isSameUser,
  planToken,
  pickReusableToken,
} from '../cbioportalToken';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const tok = (token: string, expiration?: string | number | null, username = 'testuser') => ({
  token,
  username,
  expiration,
});

describe('collectCbioportalTargets', () => {
  it('groups variables with fromCbioportal by path and ignores the rest', () => {
    const servers = {
      nav: {
        serverName: 'nav',
        url: 'http://nav/mcp',
        customUserVars: {
          DAT: { title: 't', description: 'd', fromCbioportal: '/cbioportal/' },
          OTHER: { title: 't', description: 'd' },
        },
      },
      db: {
        serverName: 'db',
        url: 'http://db/mcp',
        customUserVars: { DAT: { title: 't', description: 'd', fromCbioportal: '/cbioportal' } },
      },
      plain: { serverName: 'plain', url: 'http://plain/mcp' },
    } as unknown as MCPServersListResponse;
    expect([...collectCbioportalTargets(servers)]).toEqual([
      [
        '/cbioportal',
        [
          { serverName: 'nav', varName: 'DAT' },
          { serverName: 'db', varName: 'DAT' },
        ],
      ],
    ]);
    expect(collectCbioportalTargets(undefined).size).toBe(0);
  });
  it('keeps a portal at the root as the empty path', () => {
    const servers = {
      nav: {
        serverName: 'nav',
        url: 'http://nav/mcp',
        customUserVars: { DAT: { title: 't', description: 'd', fromCbioportal: '/' } },
      },
    } as unknown as MCPServersListResponse;
    expect([...collectCbioportalTargets(servers)]).toEqual([
      ['', [{ serverName: 'nav', varName: 'DAT' }]],
    ]);
  });
});

describe('expirationMs', () => {
  it("reads the portal's zoneless format as UTC", () => {
    expect(expirationMs(tok('a', '2027-03-16 17:00:03'))).toBe(Date.parse('2027-03-16T17:00:03Z'));
  });
  it('accepts epoch ms and ISO strings, and has no expiry for null or unreadable values', () => {
    expect(expirationMs(tok('a', 1234))).toBe(1234);
    expect(expirationMs(tok('a', '2027-03-16T17:00:03+01:00'))).toBe(
      Date.parse('2027-03-16T16:00:03Z'),
    );
    expect(expirationMs(tok('a', null))).toBeUndefined();
    expect(expirationMs(tok('a', 'soon'))).toBeUndefined();
  });
});

describe('pickReusableToken', () => {
  it('picks the longest-lived token', () => {
    const tokens = [tok('old', fmt(NOW + 30 * DAY)), tok('new', fmt(NOW + 80 * DAY))];
    expect(pickReusableToken(tokens, NOW)?.token).toBe('new');
  });
  it('reuses nothing when even the longest-lived token is expiring', () => {
    const tokens = [tok('a', fmt(NOW + MIN_REMAINING_MS - 1000)), tok('b', fmt(NOW - DAY))];
    expect(pickReusableToken(tokens, NOW)).toBeUndefined();
    expect(pickReusableToken([], NOW)).toBeUndefined();
  });
  it('prefers a token that never expires', () => {
    const tokens = [tok('a', fmt(NOW + 80 * DAY)), tok('forever', null)];
    expect(pickReusableToken(tokens, NOW)?.token).toBe('forever');
  });
});

describe('isSameUser', () => {
  it('ignores case, since LibreChat stores usernames lowercased', () => {
    expect(isSameUser('TestUser', 'testuser')).toBe(true);
    expect(isSameUser('testuser', 'otheruser')).toBe(false);
  });
});

describe('planToken', () => {
  const valid = fmt(NOW + 80 * DAY);
  const expiring = fmt(NOW + DAY);
  it('reports another portal user before creating, even when all of their tokens are expiring', () => {
    expect(planToken([tok('a', expiring, 'other')], 'testuser', NOW)).toEqual({
      kind: 'mismatch',
      portalUser: 'other',
    });
    expect(planToken([tok('a', valid, 'other')], 'testuser', NOW)).toEqual({
      kind: 'mismatch',
      portalUser: 'other',
    });
  });
  it('reuses a valid token of the same user regardless of case', () => {
    expect(planToken([tok('a', valid, 'TestUser')], 'testuser', NOW)).toEqual({
      kind: 'reuse',
      token: tok('a', valid, 'TestUser'),
    });
  });
  it('creates a token when the list is empty or only has expiring ones', () => {
    expect(planToken([], 'testuser', NOW)).toEqual({ kind: 'create' });
    expect(planToken([tok('a', expiring)], 'testuser', NOW)).toEqual({ kind: 'create' });
  });
});

describe('authByServer', () => {
  it('merges variables of the same server', () => {
    expect(
      authByServer(
        [
          { serverName: 'nav', varName: 'A' },
          { serverName: 'nav', varName: 'B' },
          { serverName: 'db', varName: 'A' },
        ],
        'x',
      ),
    ).toEqual({ nav: { A: 'x', B: 'x' }, db: { A: 'x' } });
  });
});
