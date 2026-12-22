import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createDemoServer, readConfig } from '../server.mjs';

const config = {
  moat8Origin: 'https://vault.example',
  clientId: 'demo-client',
  clientSecret: 'server-only-secret',
  demoOrigin: 'https://localhost:5188',
  callbackUrl: 'https://localhost:5188/oauth/callback',
  port: 5188,
};
const scopes = ['connections:read', 'devices:create'];
const connectionId = '019aaa77-0900-7000-8000-000000000001';
const vaultId = '019aaa77-0900-7000-8000-000000000002';
const connections = [{ id: connectionId, source_type: 'box', name: 'Example Box', status: 'active' }];

async function fixture(t, options = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    const call = { url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body };
    calls.push(call);
    if (options.respond) {
      const response = await options.respond(call);
      if (response) return response;
    }
    if (url.pathname === '/api/oauth/token') {
      const form = new URLSearchParams(init.body);
      const refresh = form.get('grant_type') === 'refresh_token';
      return Response.json({
        access_token: refresh ? 'refreshed-access-token' : 'private-access-token',
        refresh_token: refresh ? 'rotated-refresh-token' : 'private-refresh-token',
        token_type: 'Bearer', expires_in: refresh ? 900 : options.expiresIn ?? 900,
        scope: scopes.join(' '),
      });
    }
    if (url.pathname === '/api/platform/connections') return Response.json({ connections });
    if (url.pathname === '/api/platform/setup-codes') {
      return Response.json({ code: 'ABCD-EFGH-JKLM', expires_at: '2030-01-01T00:00:00.000Z', sources: 'all' });
    }
    if (url.pathname === '/api/device/redeem') {
      return Response.json({ access_token: 'show-once-device-token', vault_id: vaultId });
    }
    if (url.pathname === '/api/oauth/revoke') return new Response('', { status: 200 });
    throw new Error(`Unexpected upstream request: ${url}`);
  };
  const server = await createDemoServer(config, { fetch: fetchImpl });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  function browser() {
    let cookie;
    return {
      async request(path, { method = 'GET', body, headers = {} } = {}) {
        const response = await fetch(`${base}${path}`, {
          method, redirect: 'manual',
          headers: {
            host: new URL(config.demoOrigin).host,
            ...(cookie ? { cookie } : {}),
            ...(method === 'POST' ? { origin: config.demoOrigin, 'content-type': 'application/json' } : {}),
            ...headers,
          },
          ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
        });
        const setCookie = response.headers.get('set-cookie');
        if (setCookie) cookie = setCookie.split(';')[0];
        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        return { status: response.status, headers: response.headers, data };
      },
    };
  }
  return { calls, browser };
}

async function begin(browser, requestedScopes = scopes) {
  assert.equal((await browser.request('/api/session')).status, 200);
  const result = await browser.request('/api/connect', { method: 'POST', body: { scopes: requestedScopes } });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return new URL(result.data.url);
}

async function authorize(browser) {
  const url = await begin(browser);
  const callback = await browser.request(`/oauth/callback?code=authorization-code&state=${url.searchParams.get('state')}`);
  assert.equal(callback.status, 303, JSON.stringify(callback.data));
  assert.equal(callback.headers.get('location'), '/?connected=1');
  return url;
}

test('environment config requires secrets and an HTTPS callback origin', () => {
  const env = {
    MOAT8_ORIGIN: config.moat8Origin, MOAT8_CLIENT_ID: config.clientId,
    MOAT8_CLIENT_SECRET: config.clientSecret, DEMO_ORIGIN: config.demoOrigin,
  };
  const parsed = readConfig(env);
  assert.equal(parsed.callbackUrl, config.callbackUrl);
  assert.equal(parsed.clientSecret, config.clientSecret);
  assert.throws(() => readConfig({ ...env, MOAT8_CLIENT_SECRET: '' }));
  assert.throws(() => readConfig({ ...env, DEMO_ORIGIN: 'http://localhost:5188' }));
  assert.throws(() => readConfig({ ...env, MOAT8_ORIGIN: 'https://vault.example/arbitrary-path' }));
});

test('OAuth binds state to the browser, exchanges S256 PKCE with Basic auth, and hides OAuth credentials', async (t) => {
  const f = await fixture(t);
  const owner = f.browser();
  const other = f.browser();
  const url = await begin(owner);
  assert.equal(url.origin + url.pathname, `${config.moat8Origin}/api/oauth/authorize`);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), config.clientId);
  assert.equal(url.searchParams.get('redirect_uri'), config.callbackUrl);
  assert.equal(url.searchParams.get('resource'), `${config.moat8Origin}/api/platform`);
  assert.equal(url.searchParams.get('scope'), scopes.join(' '));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('state').length >= 32);
  const callback = `/oauth/callback?code=authorization-code&state=${url.searchParams.get('state')}`;
  assert.notEqual((await other.request(callback)).headers.get('location'), '/?connected=1');
  assert.equal(f.calls.length, 0, 'another browser must not exchange the code');
  assert.equal((await owner.request(callback)).headers.get('location'), '/?connected=1');
  assert.equal(f.calls.length, 1);
  const exchange = f.calls[0];
  assert.equal(exchange.url.pathname, '/api/oauth/token');
  assert.equal(exchange.headers.get('authorization'), `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`);
  assert.match(exchange.headers.get('content-type'), /^application\/x-www-form-urlencoded/);
  const form = new URLSearchParams(exchange.body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('redirect_uri'), config.callbackUrl);
  assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  const session = await owner.request('/api/session');
  assert.equal(session.data.connected, true);
  for (const secret of [config.clientSecret, 'private-access-token', 'private-refresh-token', form.get('code_verifier')]) {
    assert.ok(!JSON.stringify(session.data).includes(secret), 'session response exposed an OAuth credential');
  }
  assert.equal((await owner.request('/api/connect', { method: 'POST', body: { scopes } })).status, 409);
  await owner.request(callback);
  assert.equal(f.calls.length, 1, 'callback replay must not exchange a code');
  assert.equal((await other.request('/api/session')).data.connected, false);
  assert.equal((await other.request('/api/connections')).status, 401);
});

test('denied consent consumes the pending state without exchanging tokens', async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  const url = await begin(browser);
  const state = url.searchParams.get('state');
  const denied = await browser.request(`/oauth/callback?error=access_denied&state=${state}`);
  assert.equal(denied.status, 303);
  assert.notEqual(denied.headers.get('location'), '/?connected=1');
  await browser.request(`/oauth/callback?code=late-code&state=${state}`);
  assert.equal(f.calls.length, 0);
  assert.equal((await browser.request('/api/session')).data.connected, false);
});

test('connection list and Device enrollment use the published wire contract and return a show-once Device token', async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await authorize(browser);
  assert.deepEqual((await browser.request('/api/connections')).data, { connections });
  const setup = await browser.request('/api/setup-codes', { method: 'POST', body: { device_name: 'Local demo device' } });
  assert.equal(setup.status, 200);
  assert.equal(setup.data.sources, 'all');
  const setupRequest = f.calls.find((call) => call.url.pathname.endsWith('/setup-codes'));
  assert.equal(setupRequest.headers.get('authorization'), 'Bearer private-access-token');
  assert.deepEqual(JSON.parse(setupRequest.body), { device_name: 'Local demo device' });
  const redeem = await browser.request('/api/redeem', { method: 'POST', body: {
    code: setup.data.code, device_name: 'Local demo device',
    client_name: 'Demo client', client_version: '1.2.3', platform: 'linux',
  } });
  assert.equal(redeem.status, 200, JSON.stringify(redeem.data));
  assert.deepEqual(redeem.data, { access_token: 'show-once-device-token', vault_id: vaultId });
  const redeemRequest = f.calls.find((call) => call.url.pathname === '/api/device/redeem');
  assert.deepEqual(JSON.parse(redeemRequest.body), { code: setup.data.code, device_name: 'Local demo device' });
  assert.equal(redeemRequest.headers.get('x-moat8-client-name'), 'Demo client');
  assert.equal(redeemRequest.headers.get('x-moat8-client-version'), '1.2.3');
  assert.equal(redeemRequest.headers.get('x-moat8-client-platform'), 'linux');
  assert.equal(redeemRequest.headers.has('authorization'), false);
  assert.ok(!JSON.stringify((await browser.request('/api/session')).data).includes('show-once-device-token'));
});

test('writes reject foreign origins, non-JSON and unsupported token creation parameters before upstream calls', async (t) => {
  const f = await fixture(t);
  const browser = f.browser();
  await authorize(browser);
  const initialCalls = f.calls.length;
  for (const request of [
    ['/api/disconnect', { body: {}, headers: { origin: 'https://attacker.example' } }],
    ['/api/disconnect', { body: {}, headers: { origin: '' } }],
    ['/api/setup-codes', { body: '{}', headers: { 'content-type': 'text/plain' } }],
    ['/api/setup-codes', { body: '{broken' }],
    ['/api/setup-codes', { body: { sources: [connectionId] } }],
    ['/api/setup-codes', { body: { filters: { extension: 'pdf' } } }],
    ['/api/setup-codes', { body: { device_name: 'x'.repeat(121) } }],
    ['/api/redeem', { body: { code: 'ABCD', device_name: '' } }],
    ['/api/redeem', { body: { code: 'ABCD', device_name: 'Demo', kind: 'standard' } }],
    ['/api/redeem', { body: { code: 'ABCD-EFGH-JKLM', device_name: 'Demo', client_name: 'bad\r\nheader' } }],
    ['/api/connect', { body: { scopes: ['admin'] } }],
  ]) {
    const result = await browser.request(request[0], { method: 'POST', ...request[1] });
    assert.ok(result.status >= 400 && result.status < 500, `${request[0]} unexpectedly returned ${result.status}`);
  }
  assert.equal(f.calls.length, initialCalls);
});

test('a rejected Setup code preserves the OAuth connection and its usable access token', async (t) => {
  const f = await fixture(t, { respond(call) {
    if (call.url.pathname === '/api/device/redeem') {
      return Response.json({ error: 'unauthorized', message: 'The setup code could not be redeemed' }, { status: 401 });
    }
  } });
  const browser = f.browser();
  await authorize(browser);
  const result = await browser.request('/api/redeem', { method: 'POST', body: {
    code: 'ABCD-EFGH-JKLM', device_name: 'Demo device',
  } });
  assert.equal(result.status, 401);
  assert.equal(result.data.error, 'setup_code_rejected');
  const session = await browser.request('/api/session');
  assert.equal(session.data.connected, true);
  assert.equal(session.data.can_disconnect, true);
  const listed = await browser.request('/api/connections');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data, { connections });
  assert.equal(f.calls.filter((call) => call.url.pathname === '/api/oauth/token').length, 1);
  assert.equal(f.calls.filter((call) => call.url.pathname === '/api/oauth/revoke').length, 0);
});

test('concurrent requests share one refresh and use the replacement access token', async (t) => {
  const f = await fixture(t, { expiresIn: 1 });
  const browser = f.browser();
  await authorize(browser);
  const results = await Promise.all([browser.request('/api/connections'), browser.request('/api/connections')]);
  assert.deepEqual(results.map((result) => result.status), [200, 200]);
  const refreshes = f.calls.filter((call) => call.url.pathname === '/api/oauth/token' && new URLSearchParams(call.body).get('grant_type') === 'refresh_token');
  assert.equal(refreshes.length, 1, 'rotating refresh credentials cannot be spent concurrently');
  assert.equal(new URLSearchParams(refreshes[0].body).get('refresh_token'), 'private-refresh-token');
  for (const call of f.calls.filter((call) => call.url.pathname === '/api/platform/connections')) {
    assert.equal(call.headers.get('authorization'), 'Bearer refreshed-access-token');
  }
  const disconnected = await browser.request('/api/disconnect', { method: 'POST', body: {} });
  assert.equal(disconnected.status, 200);
  const revoke = f.calls.find((call) => call.url.pathname === '/api/oauth/revoke');
  assert.equal(new URLSearchParams(revoke.body).get('token'), 'rotated-refresh-token');
  assert.equal(revoke.headers.get('authorization'), `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`);
  assert.equal((await browser.request('/api/session')).data.connected, false);
  assert.equal((await browser.request('/api/connections')).status, 401);
  assert.equal((await browser.request('/api/disconnect', { method: 'POST', body: {} })).status, 200);
  assert.equal(f.calls.filter((call) => call.url.pathname === '/api/oauth/revoke').length, 1);
});

test('a lost refresh response stops retries and keeps disconnect available for revocation', async (t) => {
  const f = await fixture(t, { expiresIn: 1, respond(call) {
    if (call.url.pathname === '/api/oauth/token' && new URLSearchParams(call.body).get('grant_type') === 'refresh_token') {
      throw new Error('Response was lost after the upstream spent the refresh token');
    }
  } });
  const browser = f.browser();
  await authorize(browser);
  assert.equal((await browser.request('/api/connections')).status, 401);
  assert.equal((await browser.request('/api/connections')).status, 401);
  const refreshes = f.calls.filter((call) => call.url.pathname === '/api/oauth/token' && new URLSearchParams(call.body).get('grant_type') === 'refresh_token');
  assert.equal(refreshes.length, 1, 'retrying a spent refresh token can revoke the authorization');
  const session = await browser.request('/api/session');
  assert.equal(session.data.connected, false);
  assert.equal(session.data.can_disconnect, true);
  assert.equal((await browser.request('/api/disconnect', { method: 'POST', body: {} })).status, 200);
  const revoke = f.calls.find((call) => call.url.pathname === '/api/oauth/revoke');
  assert.equal(new URLSearchParams(revoke.body).get('token'), 'private-refresh-token');
  assert.equal((await browser.request('/api/session')).data.can_disconnect, false);
  assert.equal((await browser.request('/api/connect', { method: 'POST', body: { scopes } })).status, 200);
});

test('upstream errors never reflect secrets or arbitrary upstream HTML into the browser', async (t) => {
  const f = await fixture(t, { respond(call) {
    if (call.url.pathname === '/api/platform/connections') {
      return new Response(`<script>${config.clientSecret} private-refresh-token</script>`, { status: 502, headers: { 'content-type': 'text/html' } });
    }
  } });
  const browser = f.browser();
  await authorize(browser);
  const result = await browser.request('/api/connections');
  assert.ok(result.status >= 400);
  assert.match(result.headers.get('content-type'), /application\/json/);
  assert.ok(!JSON.stringify(result.data).includes(config.clientSecret));
  assert.ok(!JSON.stringify(result.data).includes('<script>'));
});
