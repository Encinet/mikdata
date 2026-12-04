import { chatSessionScope } from '../../src/auth/tokens';
import { createHmac } from 'node:crypto';
import { expect, spyOn, test } from 'bun:test';
import worker from '../../src/index';
import { authCall, OTHER_UUID, PLAYER_UUID, seedSession, testAuthEnv, authFixture } from '../helpers/auth';

const CONNECTION = 'A'.repeat(43);
const CHANNEL_BINDING = 'B'.repeat(64);

function chatStore(onControl: (path: string, body: Record<string, unknown>, init?: RequestInit) => Response | Promise<Response>) {
  return authFixture({ VPC_SERVICE: {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.startsWith('/api/chat/'))
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + 'C'.repeat(42) + 'A');
      if (url.pathname === '/api/chat/binding') return new Response(null, { status: 204 });
      if (url.pathname.startsWith('/api/auth/accounts/')) return Response.json({ player: {
        uuid: url.pathname.split('/').at(-1), role: 'member', banned: false, credentialsChangedAt: 0,
      } });
      return onControl(url.pathname, JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>, init);
    },
  } as Fetcher });
}

function leaseCheck(grant: Record<string, unknown>, requestedAt = Date.now(), lastActivityAt = 0) {
  const sessionRef = String(grant.sessionRef);
  const proof = createHmac('sha384', Buffer.from(String(grant.renewalKey), 'base64url'))
    .update(['mikd/chat/lease-request/v3', sessionRef, requestedAt, lastActivityAt].join('\0')).digest('base64url');
  return { sessionRef, requestedAt, lastActivityAt, proof };
}

test('chat authorization binds the cookie session owner and does not expose the grant to the browser', async () => {
  let grant: Record<string, unknown> = {};
  const { store, values } = chatStore((path, body, init) => {
    expect(path).toBe('/api/chat/authorize'); grant = body;
    expect(init?.redirect).toBe('manual');
    return Response.json({ ok: true, lastActivityAt: 0 });
  });
  const { token, record } = await seedSession(values);
  record.idleExpiresAt = new Date(Date.now() + 12_000).toISOString();
  values.set(`session:${record.sidHash}`, record);
  const result = await authCall(store, { action: 'authorizeWebChat', sessionId: token, chatScope: await chatSessionScope(token), connectionId: CONNECTION, channelBinding: CHANNEL_BINDING,
    playerUuid: OTHER_UUID, sessionRef: 'attacker', role: 'custodian' });
  expect(result).toEqual({ status: 200, body: { ok: true } });
  expect(grant.playerUuid).toBe(PLAYER_UUID);
  expect(grant.sessionRef).toBe(record.sidHash);
  expect(grant.sessionRef).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(grant).not.toHaveProperty('sessionId');
  expect(grant.connectionId).toBe(CONNECTION);
  expect(grant.channelBinding).toBe(CHANNEL_BINDING);
  expect(Number(grant.expiresAt)).toBeLessThanOrEqual(Date.parse(record.idleExpiresAt));
  expect(Number(grant.expiresAt) - Number(grant.checkedAt)).toBeLessThanOrEqual(60_000);
});

test('chat authorization rejects anonymous sessions and invalid connection locators before plugin work', async () => {
  let calls = 0;
  const { store } = chatStore(() => { calls++; return Response.json({ ok: true }); });
  expect((await authCall(store, { action: 'authorizeWebChat', connectionId: CONNECTION, channelBinding: CHANNEL_BINDING })).status).toBe(401);
  expect((await authCall(store, { action: 'authorizeWebChat', connectionId: { id: CONNECTION } })).status).toBe(422);
  expect(calls).toBe(0);
});

test('chat renewal records activity only when the plugin confirms it', async () => {
  let lastActivityAt = 0;
  const { store, values } = chatStore(() => Response.json({ ok: true, lastActivityAt }));
  const { token, record } = await seedSession(values);
  record.lastSeenAt = new Date(Date.now() - 11 * 60_000).toISOString();
  values.set(`session:${record.sidHash}`, record);
  const renewal = {
    action: 'authorizeWebChat',
    sessionId: token,
    chatScope: await chatSessionScope(token),
    connectionId: CONNECTION,
    channelBinding: CHANNEL_BINDING,
  };
  for (let i = 0; i < 3; i++) {
    expect((await authCall(store, { ...renewal, lastActivityAt: Date.now() })).status).toBe(200);
  }
  expect(values.get(`session:${record.sidHash}`)).toEqual(record);

  lastActivityAt = Date.parse(record.lastSeenAt) + 1000;
  expect((await authCall(store, renewal)).status).toBe(200);
  expect(values.get(`session:${record.sidHash}`)).toEqual(record);
  lastActivityAt = Date.now() - 15_000;
  expect((await authCall(store, renewal)).status).toBe(200);
  const touched = values.get(`session:${record.sidHash}`) as typeof record;
  expect(Date.parse(touched.lastSeenAt)).toBe(lastActivityAt);
});

test('logout deletes authority before notifying every connection of that exact session', async () => {
  let expectedRef = '';
  const notifications: unknown[] = [];
  const { store, values } = chatStore((path, body, init) => {
    expect(path).toBe('/api/chat/revoke');
    expect(init?.redirect).toBe('manual');
    expect(values.has(`session:${expectedRef}`)).toBe(false);
    expect(values.sessions(PLAYER_UUID)).not.toContain(expectedRef);
    notifications.push(body.sessionRefs); return Response.json({ ok: true });
  });
  const own = await seedSession(values);
  expectedRef = own.record.sidHash;
  const other = await seedSession(values, 0, OTHER_UUID);
  expect((await authCall(store, { action: 'logout', sessionId: own.token })).status).toBe(200);
  expect(notifications).toEqual([[expectedRef]]);
  expect(values.has(`session:${other.record.sidHash}`)).toBe(true);
  await authCall(store, { action: 'logout', sessionId: own.token });
  await authCall(store, { action: 'logout', sessionId: 'A'.repeat(43) });
  expect(notifications).toEqual([[expectedRef]]);
});

test.each([503, 307])('plugin failure or redirect (%i) never reports chat authorization success', async (status) => {
  const { store, values } = chatStore(() => new Response(null, { status, headers: { Location: 'https://untrusted.invalid' } }));
  const { token } = await seedSession(values);
  expect((await authCall(store, { action: 'authorizeWebChat', sessionId: token, chatScope: await chatSessionScope(token), connectionId: CONNECTION, channelBinding: CHANNEL_BINDING })).status).toBe(503);
});

test('chat authorization is limited per account across browser sessions and client addresses', async () => {
  let calls = 0;
  const { store, values } = chatStore(() => { calls++; return Response.json({ ok: true, lastActivityAt: 0 }); });
  const first = await seedSession(values), second = await seedSession(values);
  for (let i = 0; i < 20; i++) expect((await authCall(store, {
    action: 'authorizeWebChat', sessionId: i % 2 ? first.token : second.token, chatScope: await chatSessionScope(i % 2 ? first.token : second.token),
    connectionId: CONNECTION, channelBinding: CHANNEL_BINDING, clientKey: `different-ip-${i}`,
  })).status).toBe(200);
  expect((await authCall(store, { action: 'authorizeWebChat', sessionId: first.token, chatScope: await chatSessionScope(first.token), connectionId: CONNECTION, channelBinding: CHANNEL_BINDING })).status).toBe(429);
  expect(calls).toBe(20);
});

test('third-party callers cannot use the private chat authorization endpoint', async () => {
  let calls = 0;
  const response = await worker.fetch(new Request('https://data.mcmik.top/me/chat/authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connectionId: CONNECTION, channelBinding: CHANNEL_BINDING }),
  }), testAuthEnv({ DB: { prepare: () => { calls++; throw new Error('must not reach store'); } } as unknown as D1Database }), {} as ExecutionContext);
  expect(response.status).toBe(403);
  expect(response.headers.has('Access-Control-Allow-Origin')).toBe(false);
  expect(calls).toBe(0);
});

test('CDN admission issues only mikd a session-scoped check proof, and logout ends renewal', async () => {
  let grant: Record<string, unknown> = {};
  const { store, values, hooks } = chatStore((_path, body) => { grant = body; return Response.json({ok:true}); });
  const { token } = await seedSession(values);
  const call = (path: string, body: unknown, headers: Record<string,string> = {}) => worker.fetch(
    new Request('https://data.mcmik.top/chat/' + path, {method:'POST', headers:{'content-type':'application/json', ...headers}, body:JSON.stringify(body)}),
    store.env, {waitUntil() {}} as unknown as ExecutionContext);
  const binding = {type: 'authorize', connectionId: CONNECTION, channelBinding: CHANNEL_BINDING};
  const cookie = '__Host-mik_sid=' + token;
  expect((await call('connect',binding,{cookie,origin:'https://outside.invalid'})).status).toBe(403);
  expect((await call('connect',binding,{origin:'https://mcmik.top','X-Mik-Session':token})).status).toBe(401);
  const identity = await worker.fetch(new Request('https://data.mcmik.top/auth/session', {
    headers: {cookie, 'sec-fetch-site':'same-origin'},
  }), store.env, store.ctx);
  const me = await identity.json() as { account: { playerUuid: string; chatScope: string } };
  expect(me).toMatchObject({ authenticated:true, account:{ playerUuid:PLAYER_UUID } });
  expect(me.account.chatScope).toMatch(/^[A-Za-z0-9_-]{64}$/);
  expect(me.account.chatScope).not.toBe(token);
  const replacement = await seedSession(values);
  const stale = await call('connect', { ...binding, chatScope: me.account.chatScope }, {
    cookie: '__Host-mik_sid=' + replacement.token, origin: 'https://mcmik.top',
  });
  expect(stale.status).toBe(403);
  expect(await stale.json()).toEqual({ error: 'session_changed' });
  expect(grant).toEqual({});
  const accepted = await call('connect', { ...binding, chatScope: me.account.chatScope }, {cookie,origin:'https://mcmik.top'});
  expect(await accepted.json()).toEqual({ok:true});
  expect((await call('connect', {type:'verifyEndpoint', chatScope:me.account.chatScope}, {cookie,origin:'https://mcmik.top'})).status).toBe(422);
  const proof = leaseCheck(grant);
  expect(grant.renewalKey).toMatch(/^[A-Za-z0-9_-]{64}$/);
  expect((await call('check',proof)).status).toBe(422);
  const lease = await call('check', {checks:[proof]});
  expect(lease.status).toBe(200);
  expect(await lease.json()).toMatchObject({results:[{status:200, lease:{playerUuid:PLAYER_UUID,authenticatedAt:grant.authenticatedAt}}]});
  await authCall(store, {action:'logout', sessionId:token});
  expect(await (await call('check', {checks:[proof]})).json()).toMatchObject({results:[{status:401}]});
  const other = await seedSession(values, 0, OTHER_UUID);
  const headers = {cookie: '__Host-mik_sid=' + other.token, origin: 'https://mcmik.top'};
  expect((await call('connect', binding, headers)).status).toBe(422);
  const current = { ...binding, chatScope: await chatSessionScope(other.token) };
  expect((await call('connect', { ...current, clientPublicKey: 'obsolete' }, headers)).status).toBe(422);
  expect((await call('connect', current, headers)).status).toBe(200);
  const valid = leaseCheck(grant);
  const invalid = { ...valid, sessionRef: 'x'.repeat(42) + 'A' };
  const reads: string[] = [];
  hooks.before = sql => { reads.push(sql); };
  const batch = await call('check', { checks: [valid, invalid, proof] });
  hooks.before = undefined;
  expect(reads).toHaveLength(1);
  expect(reads[0]).toContain('JOIN players');
  expect(reads[0]).not.toContain('auth_passkeys');
  expect(await batch.json()).toEqual({ results: [
    { sessionRef: valid.sessionRef, status: 200, lease: expect.objectContaining({ playerUuid: OTHER_UUID }), mac: expect.any(String) },
    { sessionRef: invalid.sessionRef, status: 403 },
    { sessionRef: proof.sessionRef, status: 401, mac: expect.any(String) },
  ] });
  const malformed = await call('check', {checks: [valid, {...invalid, proof: 'malformed'}]});
  expect(await malformed.json()).toMatchObject({results: [{status: 200}, {status: 403}]});
  for (const checks of [[], [valid, valid], Array(17).fill(valid)])
    expect((await call('check', { checks })).status).toBe(422);
});

test('admission requires the current login and limits one account across sessions before contacting mikd', async () => {
  const calls: unknown[] = [];
  const ticket = 'A'.repeat(43);
  const { store, values, hooks } = chatStore((path, body) => {
    expect(path).toBe('/api/chat/admit');
    calls.push(body);
    return Response.json({ ticket, privateField: 'not for the browser' });
  });
  const first = await seedSession(values), second = await seedSession(values);
  const call = (cookie: string, body: unknown) => worker.fetch(new Request('https://data.mcmik.top/chat/connect', {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin: 'https://mcmik.top', cookie },
    body: JSON.stringify(body),
  }), store.env, store.ctx);
  const request = {type: 'admit', chatScope: await chatSessionScope(first.token)};
  const cookie = '__Host-mik_sid=' + first.token;
  const reads: string[] = [];
  hooks.before = sql => { reads.push(sql); };
  expect((await call('', request)).status).toBe(401);
  expect((await call(cookie, {chatScope: request.chatScope})).status).toBe(422);
  expect((await call(cookie, {...request, sessionRef: first.record.sidHash})).status).toBe(422);
  expect((await call(cookie, {...request, chatScope: await chatSessionScope(second.token)})).status).toBe(403);
  expect(reads).toEqual([]);
  expect(calls).toEqual([]);
  hooks.before = undefined;
  for (let i = 0; i < 20; i++) {
    const login = i % 2 ? first : second;
    const res = await call('__Host-mik_sid=' + login.token, {type:'admit', chatScope: await chatSessionScope(login.token)});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ticket});
    expect(calls.at(-1)).toEqual({sessionRef: login.record.sidHash});
  }
  expect((await call(cookie, request)).status).toBe(429);
  expect(calls).toHaveLength(20);
});

test('lease checks apply the edge limit before parsing and unverified batches do no database work', async () => {
  const { store, hooks } = chatStore(() => { throw Error('Unexpected private request'); });
  const check = (body: string) => new Request('https://data.mcmik.top/chat/check', {
    method:'POST', headers:{'content-type':'application/json'}, body,
  });
  const reads: string[] = [];
  hooks.before = sql => { reads.push(sql); };
  const proof = { sessionRef: 'A'.repeat(43), renewalToken: 'A'.repeat(64) };
  const res = await worker.fetch(check(JSON.stringify({ checks: [proof] })), store.env, store.ctx);
  expect(await res.json()).toEqual({ results:[{sessionRef: proof.sessionRef, status:403}] });
  const env = { ...store.env, AUTH_SESSION_CHECK_IP_RATE_LIMITER: { limit: async () => ({ success: false }) } } as typeof store.env;
  expect((await worker.fetch(check('invalid json'), env, store.ctx)).status).toBe(429);
  expect(reads).toEqual([]);
});

test('an unbound connection cannot refresh stale Paper policy', async () => {
  const calls: string[] = [];
  const { store, values } = authFixture({ VPC_SERVICE: { fetch: async (url: URL) => {
    calls.push(url.pathname);
    return new Response(null, { status: 409 });
  } } as unknown as Fetcher });
  const { token } = await seedSession(values);
  const result = await authCall(store, {action:'authorizeWebChat', sessionId:token, connectionId:CONNECTION,
    channelBinding:CHANNEL_BINDING, chatScope: await chatSessionScope(token)});
  expect(result.status).toBe(409);
  expect(calls).toEqual(['/api/chat/binding']);
});

test('a renewal authenticates the activity, request horizon and decision across Rust and Web Crypto', async () => {
  const { store, values, hooks } = chatStore(() => { throw Error('unexpected private call'); });
  const sessionRef = 'A'.repeat(43);
  const requestedAt = 1_800_000_000_000;
  const clock = spyOn(Date, 'now').mockReturnValue(requestedAt);
  const request = { sessionRef, requestedAt, lastActivityAt: requestedAt - 9,
    proof: 'KBJCKMyuxdTPPnpVx-gOMjCgwFnoiK4RRbUOeNxtXDG42igsAVr4BOlsMPCltEKo' };
  const check = async (item: object) => {
    const res = await worker.fetch(new Request('https://data.mcmik.top/chat/check', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ checks: [item] }),
    }), store.env, store.ctx);
    return (await res.json() as { results: Record<string, unknown>[] }).results[0];
  };
  try {
    expect(await check(request)).toEqual({ sessionRef, status: 401,
      mac: 'utZ8-oa8XFtZWdHLgaNWZVPcAwRA2i7z-Exp3umPAsePofPlc35rVcllBZhHSlot' });
    const uuid = '00000000-0000-4000-a000-000000000001';
    const { record } = await seedSession(values, 100_000, uuid);
    values.set('session:' + sessionRef, { ...record, sidHash: sessionRef, lastSeenAt: new Date(requestedAt - 720_000).toISOString() });
    values.set('account:' + uuid, { playerUuid: uuid, currentName: '玩家🎵', role: 'member' });
    const result = await check(request);
    expect(result).toMatchObject({ status: 200, lease: { checkedAt: requestedAt, expiresAt: requestedAt + 60_000 },
      mac: 'dihxkVqjtgxqD2EImEFwi6kJxcLkAHndXaXhGbLhHtjd3LKzCv1Vmn9SSybuLbzh' });
    const stored = values.get('session:' + sessionRef) as typeof record;
    expect(Date.parse(stored.lastSeenAt)).toBe(request.lastActivityAt);
    clock.mockReturnValue(requestedAt + 10_000);
    expect(await check(request)).toEqual(result);
    expect(values.get('session:' + sessionRef)).toEqual(stored);
    const sql: string[] = [];
    hooks.before = statement => { sql.push(statement); };
    for (const altered of [
      { ...request, lastActivityAt: 0 }, { ...request, requestedAt: requestedAt + 1 },
      { ...request, sessionRef: 'B'.repeat(42) + 'A' },
      leaseCheck({ sessionRef, renewalKey: 'A'.repeat(64) }, requestedAt),
      { sessionRef, renewalToken: 'A'.repeat(64) },
    ]) expect((await check(altered)).status).toBe(403);
    clock.mockReturnValue(requestedAt + 15_001);
    expect((await check(request)).status).toBe(403);
    clock.mockReturnValue(requestedAt - 5001);
    expect((await check(request)).status).toBe(403);
    expect(sql).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

test('browser session reads spend only the edge allowance for guests', async () => {
  const { store, hooks } = chatStore(() => { throw Error('unexpected private call'); });
  const sql: string[] = [];
  hooks.before = statement => { sql.push(statement); };
  const get = (cookie: string) => worker.fetch(new Request('https://data.mcmik.top/auth/session', { headers: { cookie } }),
    store.env, store.ctx);
  for (const cookie of ['', '__Host-mik_sid=broken', '__Host-mik_sid=' + 'B'.repeat(43),
    '__Host-mik_sid=' + CONNECTION + '; __Host-mik_sid=' + CONNECTION]) {
    const result = await get(cookie);
    expect(await result.json()).toEqual({ authenticated: false });
    expect(result.headers.get('set-cookie')).toContain('Max-Age=0');
  }
  expect(sql).toEqual([]);
  expect(await (await get('__Host-mik_sid=' + CONNECTION)).json()).toEqual({ authenticated: false });
  expect(sql).toHaveLength(1);
  expect(sql[0]).toContain('SELECT');
  const env = { ...store.env, WEBAUTHN_ORIGIN: 'https://preview.example', AUTH_SESSION_CHECK_IP_RATE_LIMITER: {
    limit: async () => ({ success: false }),
  } } as typeof store.env;
  const read = (origin: string, site: string) => worker.fetch(new Request('https://data.mcmik.top/auth/session', {
    headers: { cookie: '__Host-mik_sid=' + CONNECTION, origin, 'sec-fetch-site': site },
  }), env, store.ctx);
  expect((await read('https://other.example', 'same-origin')).status).toBe(403);
  expect((await read('https://preview.example', 'cross-site')).status).toBe(403);
  expect((await read('https://preview.example', 'same-origin')).status).toBe(429);
  expect(sql).toHaveLength(1);
});

test('missing, malformed or reused chat credentials reject new authorization before private or database work', async () => {
  const { store, values, hooks } = chatStore(() => { throw Error('unexpected private call'); });
  const { token } = await seedSession(values);
  const request = { action: 'authorizeWebChat', sessionId: token, connectionId: CONNECTION,
    channelBinding: CHANNEL_BINDING, chatScope: await chatSessionScope(token) };
  let reads = 0;
  hooks.before = () => { reads++; };
  for (const overrides of [
    { MIKDATA_TO_MIKD_CHAT_TOKEN: undefined },
    { MIKDATA_TO_MIKD_CHAT_TOKEN: 'invalid' },
    { MIKDATA_TO_MIKD_CHAT_TOKEN: store.env.MIKDATA_CHAT_LEASE_MASTER_KEY },
    { MIKDATA_CHAT_LEASE_MASTER_KEY: undefined },
    { MIKDATA_CHAT_LEASE_MASTER_KEY: 'invalid' },
  ]) {
    const result = await authCall({ ...store, env: { ...store.env, ...overrides } }, request);
    expect(result).toEqual({ status: 503, body: { error: 'chat_unavailable' } });
  }
  expect(reads).toBe(0);
});

test('issued chat leases can be checked while the private API token is unavailable', async () => {
  let grant: Record<string, unknown> = {};
  const { store, values, hooks } = chatStore((path, body) => {
    expect(path).toBe('/api/chat/authorize');
    grant = body;
    return Response.json({ ok: true });
  });
  const { token, record } = await seedSession(values);
  expect((await authCall(store, { action: 'authorizeWebChat', sessionId: token, connectionId: CONNECTION,
    channelBinding: CHANNEL_BINDING, chatScope: await chatSessionScope(token) })).status).toBe(200);

  const check = (env: typeof store.env) => worker.fetch(new Request('https://data.mcmik.top/chat/check', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ checks: [leaseCheck(grant)] }),
  }), env, store.ctx);

  for (const controlToken of [undefined, 'invalid', 'D'.repeat(42) + 'A']) {
    const response = await check({ ...store.env, MIKDATA_TO_MIKD_CHAT_TOKEN: controlToken });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ results: [{ sessionRef: record.sidHash, status: 200 }] });
  }

  const sql: string[] = [];
  hooks.before = statement => { sql.push(statement); };
  const response = await check({ ...store.env, MIKDATA_CHAT_LEASE_MASTER_KEY: undefined });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'chat_unavailable' });
  expect(sql).toEqual([]);
});
