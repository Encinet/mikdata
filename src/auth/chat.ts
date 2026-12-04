import { policyIsFresh, type SessionService } from './sessions';
import { activeSession } from './model';
import { eligibleAccount, type AccountRecord } from '../players/accounts';
import { consumeRateLimit, rateLimitKey } from './rate-limit';
import { bufferToBase64url, base64urlToBuffer, chatSessionScope, sha256 } from './tokens';
import type { AuthResult, SessionRecord } from './model';
import type { Env } from '../env';

export const TOKEN32 = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const TOKEN48 = /^[A-Za-z0-9_-]{64}$/;

type ChatLogin = { session: SessionRecord; account: AccountRecord };

function activeChatLogin(row: ChatLogin | undefined): row is ChatLogin {
  return !!row && activeSession(row.session) && eligibleAccount(row.account) &&
    Date.parse(row.session.authenticatedAt) > (row.account.credentialsChangedAt ?? 0);
}

function controlToken(env: Env) {
  const token = env.MIKDATA_TO_MIKD_CHAT_TOKEN;
  return token && TOKEN32.test(token) && token !== env.MIKDATA_CHAT_LEASE_MASTER_KEY ? token : null;
}

function postChatControl(env: Env, token: string, path: string, body: object, timeout = 5000) {
  return env.VPC_SERVICE.fetch(new URL('/api/chat/' + path, env.MINECRAFT_SERVER_URL), {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function connectWebChat(
  sessions: SessionService,
  sessionId: string,
  request: Record<string, unknown>,
): Promise<AuthResult> {
  const { type, connectionId, channelBinding, chatScope } = request;
  const fields = Object.keys(request).length;
  if (!(type === 'admit' && fields === 2 || type === 'authorize' && fields === 4 && typeof connectionId === 'string' && TOKEN32.test(connectionId) &&
      typeof channelBinding === 'string' && TOKEN48.test(channelBinding)))
    return { status: 422, body: { error: 'invalid_connection' } };
  if (!sessionId) return { status: 401, body: { error: 'unauthenticated' } };
  if (typeof chatScope !== 'string' || !TOKEN48.test(chatScope))
    return { status: 422, body: { error: 'invalid_connection' } };
  if (chatScope !== await chatSessionScope(sessionId))
    return { status: 403, body: { error: 'session_changed' } };
  const token = controlToken(sessions.env);
  const master = sessions.env.MIKDATA_CHAT_LEASE_MASTER_KEY;
  if (!token || !master || !TOKEN32.test(master))
    return { status: 503, body: { error: 'chat_unavailable' } };
  const sidHash = await sha256(sessionId);
  const row = (await sessions.storage.chatSessions([sidHash])).get(sidHash);
  if (!activeChatLogin(row))
    return { status: 401, body: { error: 'unauthenticated', clearSession: true } };
  const { session } = row;
  let { account } = row;
  const limited = await consumeRateLimit(sessions.env.DB, rateLimitKey('web-chat:' + type, session.playerUuid), 20, 60);
  if (limited) return limited;

  try {
    if (type === 'admit') {
      const response = await postChatControl(sessions.env, token, 'admit', { sessionRef: sidHash });
      if (response.status === 429) return { status: 429, body: { error: 'chat_capacity' } };
      if (response.ok) {
        const { ticket } = await response.json() as { ticket?: unknown };
        if (typeof ticket === 'string' && TOKEN32.test(ticket))
          return { status: 200, body: { ticket } };
      }
      return { status: 503, body: { error: 'chat_unavailable' } };
    }
    if (!policyIsFresh(account)) {
      const bound = await postChatControl(sessions.env, token, 'binding', { connectionId, channelBinding, sessionRef: sidHash });
      if (bound.status === 409) return { status: 409, body: { error: 'connection_unavailable' } };
      if (bound.status !== 204) return { status: 503, body: { error: 'chat_unavailable' } };
      const refreshed = await sessions.readAccount(session.playerUuid);
      if (!eligibleAccount(refreshed)) return { status: 403, body: { error: 'chat_forbidden' } };
      account = refreshed;
    }
    const valid = await sessions.storage.transaction((txn) => sessions.sessionStillActive(txn, session));
    if (!valid) return { status: 401, body: { error: 'unauthenticated', clearSession: true } };
    const checkedAt = Date.now();
    const masterKey = await importHmac(base64urlToBuffer(master), ['sign']);
    const renewalKey = bufferToBase64url(await deriveRenewalKey(masterKey, sidHash));
    const response = await postChatControl(sessions.env, token, 'authorize', {
      connectionId, channelBinding, playerUuid: session.playerUuid, playerName: account.currentName,
      sessionRef: sidHash, renewalKey, authenticatedAt: Date.parse(session.authenticatedAt), checkedAt,
      expiresAt: Math.min(checkedAt + 60_000, Date.parse(session.idleExpiresAt), Date.parse(session.absoluteExpiresAt)),
    });
    if (!response.ok) {
      const status = [403, 409, 429].includes(response.status) ? response.status : 503;
      const failure = (await response.json().catch(() => null)) as { error?: unknown } | null;
      const error =
        status === 429
          ? failure?.error === 'chat_capacity'
            ? 'chat_capacity'
            : 'connection_limit'
          : status === 409
            ? 'connection_unavailable'
            : 'chat_unavailable';
      return { status, body: { error } };
    }
    const result = (await response.json()) as { lastActivityAt?: unknown };
    // Only accepted messages attested by the plugin count as activity, never a browser claim.
    if (
      typeof result.lastActivityAt === 'number' &&
      Number.isSafeInteger(result.lastActivityAt) &&
      result.lastActivityAt > Date.parse(session.lastSeenAt) &&
      result.lastActivityAt <= Date.now() + 5000
    )
      await sessions.touchSession(session, result.lastActivityAt);
    return { status: 200, body: { ok: true } };
  } catch {
    return { status: 503, body: { error: 'chat_unavailable' } };
  }
}

const encoder = new TextEncoder();

async function importHmac(bytes: Uint8Array<ArrayBuffer>, usages: ('sign' | 'verify')[]) {
  try {
    return await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-384' }, false, usages);
  } finally {
    bytes.fill(0);
  }
}

function deriveRenewalKey(master: CryptoKey, sessionRef: string) {
  return crypto.subtle.sign('HMAC', master, encoder.encode('mikd/chat/lease-key/v3\0' + sessionRef));
}

interface LeaseCheck {
  sessionRef: string;
  requestedAt: number;
  lastActivityAt: number;
  proof: string;
}

function hasSessionRef(value: unknown): value is { sessionRef: string } {
  return !!value && typeof value === 'object' && 'sessionRef' in value &&
    typeof value.sessionRef === 'string' && TOKEN32.test(value.sessionRef);
}

function freshCheck(item: { sessionRef: string }, now: number): item is LeaseCheck {
  const check = item as Partial<LeaseCheck>;
  return Object.keys(check).length === 4 &&
    typeof check.proof === 'string' && TOKEN48.test(check.proof) &&
    typeof check.requestedAt === 'number' && Number.isSafeInteger(check.requestedAt) &&
    check.requestedAt >= now - 15_000 && check.requestedAt <= now + 5000 &&
    typeof check.lastActivityAt === 'number' && Number.isSafeInteger(check.lastActivityAt) &&
    check.lastActivityAt >= 0 && check.lastActivityAt <= check.requestedAt;
}

async function verifiedCheck(master: CryptoKey, item: { sessionRef: string }, now: number) {
  if (!freshCheck(item, now)) return null;
  const key = await importHmac(new Uint8Array(await deriveRenewalKey(master, item.sessionRef)), ['sign', 'verify']);
  const message = ['mikd/chat/lease-request/v3', item.sessionRef, item.requestedAt, item.lastActivityAt].join('\0');
  const valid = await crypto.subtle.verify('HMAC', key, base64urlToBuffer(item.proof), encoder.encode(message));
  return valid ? { item, key } : null;
}

export async function checkChatLeases(sessions: SessionService, input: Record<string, unknown>): Promise<AuthResult> {
  const items = input.checks;
  if (Object.keys(input).length !== 1 || !Array.isArray(items) || items.length === 0 || items.length > 16 ||
      !items.every(hasSessionRef) || new Set(items.map(item => item.sessionRef)).size !== items.length)
    return { status: 422, body: { error: 'invalid_check' } };
  const encoded = sessions.env.MIKDATA_CHAT_LEASE_MASTER_KEY;
  if (!encoded || !TOKEN32.test(encoded)) return { status: 503, body: { error: 'chat_unavailable' } };
  const now = Date.now();
  const master = await importHmac(base64urlToBuffer(encoded), ['sign']);
  const verified = await Promise.all(items.map(item => verifiedCheck(master, item, now)));
  const rows = await sessions.storage.chatSessions(verified.flatMap(v => v ? [v.item.sessionRef] : []));
  const results = await Promise.all(verified.map(async (check, i) => {
    const { sessionRef } = items[i];
    if (!check) return { sessionRef, status: 403 };
    const { key, item } = check;
    try {
      const lease = await checkedLease(sessions, rows.get(sessionRef), item);
      const status = lease ? 200 : 401;
      const fields = ['mikd/chat/lease-result/v3', item.proof, status];
      if (lease) fields.push(lease.playerUuid, lease.authenticatedAt, lease.checkedAt, lease.expiresAt, lease.playerName);
      const mac = bufferToBase64url(await crypto.subtle.sign('HMAC', key, encoder.encode(fields.join('\0'))));
      return { sessionRef, status, ...(lease && { lease }), mac };
    } catch {
      return { sessionRef, status: 503 };
    }
  }));
  return { status: 200, body: { results } };
}

async function checkedLease(sessions: SessionService, current: ChatLogin | undefined, check: LeaseCheck) {
  if (!activeChatLogin(current)) return null;
  let session = current.session;
  if (check.lastActivityAt > Date.parse(session.lastSeenAt)) {
    const touched = await sessions.touchSession(session, check.lastActivityAt);
    if (!touched) return null;
    session = touched;
  }
  // Replaying this request always uses its original lease horizon.
  const checkedAt = check.requestedAt;
  return {
    playerUuid: session.playerUuid, playerName: current.account.currentName,
    authenticatedAt: Date.parse(session.authenticatedAt), checkedAt,
    expiresAt: Math.min(checkedAt + 60_000, Date.parse(session.idleExpiresAt), Date.parse(session.absoluteExpiresAt)),
  };
}

export async function notifyChatRevocation(env: Env, sessionRefs: string[]): Promise<void> {
  if (!sessionRefs.length) return;
  try {
    const token = controlToken(env);
    if (!token) throw new Error('chat_unavailable');
    const response = await postChatControl(env, token, 'revoke', { sessionRefs }, 3000);
    if (!response.ok) throw new Error('chat_revocation_failed');
  } catch {
    // The stored session has already been revoked. Plugin authority expires within 60 seconds.
    console.warn('Web chat revocation notification unavailable');
  }
}
