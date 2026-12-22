import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const SCOPES = ['connections:read', 'devices:create'];
const COOKIE = 'moat8_demo_session';
const MAX_BODY = 8192;
const SESSION_TTL = 30 * 86400_000;
const PUBLIC = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']]]);
const random = () => randomBytes(32).toString('base64url');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
class DemoError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const invalid = () => new DemoError(400, 'invalid_request', 'Check the request parameters.');
const upstreamError = () => new DemoError(502, 'upstream_failed', 'Moat8 could not complete the request.');
const reconnectError = () => new DemoError(401, 'reconnect_required', 'Disconnect and connect your account again.');
function exactFields(body, fields) {
  if (!object(body) || Object.keys(body).some(key => !fields.includes(key))) throw invalid();
}
function origin(value, label, requireHttps) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an absolute origin.`); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !['https:', 'http:'].includes(url.protocol) || (requireHttps && url.protocol !== 'https:')) throw new Error(`${label} must be ${requireHttps ? 'an HTTPS' : 'an HTTP(S)'} origin without a path.`);
  return url.origin;
}
export function readConfig(env = process.env) {
  for (const key of ['MOAT8_ORIGIN', 'MOAT8_CLIENT_ID', 'MOAT8_CLIENT_SECRET']) {
    if (!string(env[key], 8192) || /[\r\n\0]/.test(env[key])) throw new Error(`${key} is required and must not contain control characters.`);
  }
  const moat8Origin = origin(env.MOAT8_ORIGIN, 'MOAT8_ORIGIN', false);
  if (!moat8Origin.startsWith('https:') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(moat8Origin).hostname)) throw new Error('HTTP MOAT8_ORIGIN is allowed only on loopback.');
  const demoOrigin = origin(env.DEMO_ORIGIN || 'https://localhost:5188', 'DEMO_ORIGIN', true);
  if (Boolean(env.DEMO_HTTPS_CERT) !== Boolean(env.DEMO_HTTPS_KEY)) throw new Error('DEMO_HTTPS_CERT and DEMO_HTTPS_KEY must be provided together.');
  return {moat8Origin, clientId: env.MOAT8_CLIENT_ID, clientSecret: env.MOAT8_CLIENT_SECRET, demoOrigin,
    callbackUrl: `${demoOrigin}/oauth/callback`, port: Number(new URL(demoOrigin).port || 443),
    httpsCert: env.DEMO_HTTPS_CERT || undefined, httpsKey: env.DEMO_HTTPS_KEY || undefined};
}
async function readBounded(stream, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += Buffer.byteLength(chunk);
    if (size > max) throw invalid();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function jsonBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new DemoError(415, 'json_required', 'Use application/json.');
  if (Number(request.headers['content-length']) > MAX_BODY) throw invalid();
  try { return JSON.parse(await readBounded(request, MAX_BODY)); } catch (error) { if (error instanceof DemoError) throw error; throw invalid(); }
}
function formComponent(value) { return new URLSearchParams({value}).toString().slice(6); }
function tokenResponse(value, requestedScopes) {
  if (!object(value) || !string(value.access_token, 8192) || !string(value.refresh_token, 8192) || !/^bearer$/i.test(value.token_type || '') || !Number.isSafeInteger(value.expires_in) || value.expires_in <= 0 || value.expires_in > SESSION_TTL / 1000) throw upstreamError();
  const scopes = value.scope === undefined ? requestedScopes : typeof value.scope === 'string' ? value.scope.split(' ') : [];
  if (!scopes.length || scopes.some(scope => !requestedScopes.includes(scope)) || /[^\x21-\x7e]/.test(value.access_token) || /[^\x21-\x7e]/.test(value.refresh_token)) throw upstreamError();
  return {accessToken: value.access_token, refreshToken: value.refresh_token, expiresAt: Date.now() + value.expires_in * 1000, scopes};
}
function normalizedName(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid();
  const name = value.trim().replaceAll(/\s+/g, ' ');
  if (name.length > 80) throw invalid();
  return name || undefined;
}

export function createDemoServer(config, {fetch: fetchImpl = globalThis.fetch} = {}) {
  // shortcut: sessions and credentials live in memory for this local demo; use durable encrypted storage before hosting it.
  const sessions = new Map();
  const basic = `Basic ${Buffer.from(`${formComponent(config.clientId)}:${formComponent(config.clientSecret)}`).toString('base64')}`;
  async function upstream(path, options = {}, expectJson = true) {
    let response;
    try {
      response = await fetchImpl(`${config.moat8Origin}${path}`, {...options, redirect: 'error', signal: AbortSignal.timeout(15_000)});
      if (!response.ok) throw new DemoError(response.status === 401 ? 401 : response.status === 403 ? 403 : 502, response.status === 401 ? 'reconnect_required' : response.status === 403 ? 'scope_required' : 'upstream_failed', response.status === 401 ? 'Disconnect and connect your account again.' : response.status === 403 ? 'This action needs a scope your account has not granted.' : 'Moat8 could not complete the request.');
      if (!expectJson) { await response.body?.cancel(); return; }
      const text = await readBounded(response.body, 1024 * 1024);
      return JSON.parse(text);
    } catch (error) { if (error instanceof DemoError && error.code !== 'invalid_request') throw error; throw upstreamError(); }
  }
  const oauth = (path, body, expectJson = true) => upstream(`/api/oauth/${path}`, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded', authorization: basic}, body: new URLSearchParams(body).toString()}, expectJson);
  function sessionFor(request, response) {
    const raw = request.headers.cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(`${COOKIE}=`)) || [];
    let id = raw.length === 1 ? raw[0].slice(COOKIE.length + 1) : null;
    let session = id && sessions.get(id);
    if (session?.expiresAt <= Date.now()) { sessions.delete(id); session = undefined; }
    if (!session) {
      for (const [key, value] of sessions) if (value.expiresAt <= Date.now()) sessions.delete(key);
      if (sessions.size >= 100) throw new DemoError(503, 'session_limit', 'Too many demo sessions. Restart the local demo to clear them.');
      id = random();
      session = {expiresAt: Date.now() + SESSION_TTL, tokens: null, pending: null, tail: Promise.resolve(), needsReconnect: false};
      sessions.set(id, session);
      response.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}${config.demoOrigin.startsWith('https:') ? '; Secure' : ''}`);
    }
    return session;
  }
  function serialize(session, work) {
    const next = session.tail.then(work);
    session.tail = next.catch(() => {});
    return next;
  }
  async function access(session, scope) {
    if (!session.tokens || session.needsReconnect) throw reconnectError();
    if (!session.tokens.scopes.includes(scope)) throw new DemoError(403, 'scope_required', `Connect with the ${scope} scope.`);
    if (session.tokens.expiresAt <= Date.now() + 30_000) {
      try {
        const value = await oauth('token', {grant_type: 'refresh_token', refresh_token: session.tokens.refreshToken, resource: `${config.moat8Origin}/api/platform`});
        session.tokens = tokenResponse(value, session.tokens.scopes);
      } catch { session.needsReconnect = true; throw reconnectError(); }
    }
    return session.tokens.accessToken;
  }
  async function platform(session, path, scope, body) {
    const token = await access(session, scope);
    try { return await upstream(`/api/platform/${path}`, {method: body === undefined ? 'GET' : 'POST', headers: {authorization: `Bearer ${token}`, ...(body === undefined ? {} : {'content-type': 'application/json'})}, ...(body === undefined ? {} : {body: JSON.stringify(body)})}); }
    catch (error) { if (error.status === 401) session.needsReconnect = true; throw error; }
  }
  const json = (response, status, data) => { response.statusCode = status; response.setHeader('Content-Type', 'application/json; charset=utf-8'); response.end(JSON.stringify(data)); };
  const redirect = (response, target) => { response.statusCode = 303; response.setHeader('Location', target); response.end(); };
  async function route(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const url = new URL(request.url, config.demoOrigin);
    if (request.method === 'GET' && PUBLIC.has(url.pathname)) {
      const [file, type] = PUBLIC.get(url.pathname);
      response.setHeader('Content-Type', type);
      response.end(readFileSync(new URL(`./public/${file}`, import.meta.url)));
      return;
    }
    if (request.method !== 'GET' && request.method !== 'POST') throw new DemoError(405, 'method_not_allowed', 'Method not allowed.');
    if (request.method === 'POST' && request.headers.origin !== config.demoOrigin) throw new DemoError(403, 'origin_rejected', 'Open the demo at its configured origin.');
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/oauth/callback') throw new DemoError(404, 'not_found', 'Route not found.');
    const body = request.method === 'POST' ? await jsonBody(request) : undefined;
    const session = sessionFor(request, response);
    if (request.method === 'GET' && url.pathname === '/api/session') {
      const connected = Boolean(session.tokens && !session.needsReconnect);
      return json(response, 200, {connected, can_disconnect: Boolean(session.tokens), origin: config.moat8Origin, callback_url: config.callbackUrl, scopes: connected ? session.tokens.scopes : [], expires_at: connected ? new Date(session.tokens.expiresAt).toISOString() : null});
    }
    return serialize(session, async () => {
      if (request.method === 'POST' && url.pathname === '/api/connect') {
        exactFields(body, ['scopes']);
        if (!Array.isArray(body.scopes) || body.scopes.length < 1 || body.scopes.length > 2 || new Set(body.scopes).size !== body.scopes.length || body.scopes.some(scope => !SCOPES.includes(scope))) throw invalid();
        if (session.tokens) throw new DemoError(409, 'already_connected', 'Disconnect the current account before connecting another.');
        const state = random(), verifier = random();
        session.pending = {state, verifier, scopes: body.scopes, expiresAt: Date.now() + 600_000};
        const authorize = new URL(`${config.moat8Origin}/api/oauth/authorize`);
        authorize.search = new URLSearchParams({response_type: 'code', client_id: config.clientId, redirect_uri: config.callbackUrl, scope: body.scopes.join(' '), resource: `${config.moat8Origin}/api/platform`, state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'}).toString();
        return json(response, 200, {url: authorize.href});
      }
      if (request.method === 'GET' && url.pathname === '/oauth/callback') {
        const pending = session.pending;
        if (!pending || pending.expiresAt <= Date.now() || url.searchParams.getAll('state').length !== 1 || !equal(url.searchParams.get('state'), pending.state)) return redirect(response, '/?error=invalid_state');
        session.pending = null;
        if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1 || !string(url.searchParams.get('code'), 8192) || url.searchParams.getAll('iss').length > 1 || (url.searchParams.has('iss') && url.searchParams.get('iss') !== `${config.moat8Origin}/api/oauth`)) return redirect(response, '/?error=authorization_failed');
        try {
          const value = await oauth('token', {grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: config.callbackUrl, code_verifier: pending.verifier, resource: `${config.moat8Origin}/api/platform`});
          session.tokens = tokenResponse(value, pending.scopes);
          session.needsReconnect = false;
          return redirect(response, '/?connected=1');
        } catch { return redirect(response, '/?error=authorization_failed'); }
      }
      if (request.method === 'GET' && url.pathname === '/api/connections') {
        const value = await platform(session, 'connections', 'connections:read');
        if (!object(value) || !Array.isArray(value.connections) || value.connections.some(row => !object(row) || !uuid(row.id) || typeof row.source_type !== 'string' || typeof row.name !== 'string' || !['active', 'needs_reconnect'].includes(row.status))) throw upstreamError();
        return json(response, 200, {connections: value.connections.map(({id, source_type, name, status}) => ({id, source_type, name, status}))});
      }
      if (request.method === 'POST' && url.pathname === '/api/setup-codes') {
        exactFields(body, ['device_name']);
        const deviceName = normalizedName(body.device_name);
        const value = await platform(session, 'setup-codes', 'devices:create', deviceName === undefined ? {} : {device_name: deviceName});
        if (!object(value) || !string(value.code, 64) || !iso(value.expires_at) || value.sources !== 'all') throw upstreamError();
        return json(response, 200, {code: value.code, expires_at: value.expires_at, sources: value.sources});
      }
      if (request.method === 'POST' && url.pathname === '/api/redeem') {
        exactFields(body, ['code', 'device_name', 'client_name', 'client_version', 'platform']);
        if (!string(body.code, 64) || body.code.length < 12 || !string(body.device_name, 120)) throw invalid();
        if (!session.tokens || session.needsReconnect) throw reconnectError();
        if (!session.tokens.scopes.includes('devices:create')) throw new DemoError(403, 'scope_required', 'Connect with the devices:create scope.');
        const headers = {'content-type': 'application/json'};
        for (const [field, suffix, max] of [['client_name', 'name', 80], ['client_version', 'version', 40], ['platform', 'platform', 60]]) {
          if (body[field] === undefined || body[field] === '') continue;
          if (!string(body[field], max) || /[^\x20-\x7e\x80-\xff]/.test(body[field])) throw invalid();
          headers[`x-moat8-client-${suffix}`] = body[field];
        }
        let value;
        try { value = await upstream('/api/device/redeem', {method: 'POST', headers, body: JSON.stringify({code: body.code, device_name: body.device_name})}); }
        catch (error) { if (error.status === 401) throw new DemoError(401, 'setup_code_rejected', 'Setup code was not accepted. It may be expired, mistyped, or already used.'); throw error; }
        if (!object(value) || !string(value.access_token, 8192) || !uuid(value.vault_id)) throw upstreamError();
        return json(response, 200, {access_token: value.access_token, vault_id: value.vault_id});
      }
      if (request.method === 'POST' && url.pathname === '/api/disconnect') {
        exactFields(body, []);
        session.pending = null;
        if (session.tokens) await oauth('revoke', {token: session.tokens.refreshToken, token_type_hint: 'refresh_token'}, false);
        session.tokens = null;
        session.needsReconnect = false;
        return json(response, 200, {revoked: true});
      }
      throw new DemoError(404, 'not_found', 'Route not found.');
    });
  }
  const handler = (request, response) => { route(request, response).catch(error => { if (!response.headersSent) json(response, error instanceof DemoError ? error.status : 500, {error: error instanceof DemoError ? error.code : 'request_failed', message: error instanceof DemoError ? error.message : 'The demo could not complete the request.'}); else response.end(); }); };
  const server = config.httpsCert && config.httpsKey ? https.createServer({cert: readFileSync(config.httpsCert), key: readFileSync(config.httpsKey)}, handler) : http.createServer(handler);
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const config = readConfig();
    createDemoServer(config).listen(config.port, '127.0.0.1', () => {
      console.log(`Platform demo: ${config.demoOrigin}\nRegister this exact OAuth callback: ${config.callbackUrl}`);
      if (!config.httpsCert) console.log(`HTTP listener: http://127.0.0.1:${config.port} — put your local HTTPS proxy in front of it.`);
    }).on('error', () => { console.error('Could not start the demo listener. Check its port and TLS files.'); process.exitCode = 1; });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
