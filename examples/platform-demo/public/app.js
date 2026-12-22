'use strict';

const $ = (id) => document.getElementById(id);
let session = { connected: false, scopes: [] };

function notice(id, text = '') {
  $(id).textContent = text;
  $(id).hidden = !text;
}

function displayDate(value) {
  return value ? new Date(value).toLocaleString('en-GB') : 'not set';
}

function clearResults() {
  $('connections').replaceChildren();
  $('connections-table').hidden = true;
  $('setup-result').hidden = true;
  $('token-result').hidden = true;
  for (const id of ['setup-code', 'redeem-code', 'device-token']) $(id).value = '';
}

function renderSession(data) {
  session = data;
  const connected = data.connected;
  const canDisconnect = Boolean(connected || data.can_disconnect);
  $('status').textContent = connected ? 'Account connected' : canDisconnect ? 'Authorization unavailable. Disconnect the application before connecting again' : 'Account not connected';
  $('status-dot').classList.toggle('connected', connected);
  if (data.origin) $('origin').textContent = data.origin;
  if (data.callback_url) $('callback').textContent = data.callback_url;
  $('connect').disabled = canDisconnect;
  $('disconnect').hidden = !canDisconnect;
  $('grant').hidden = !connected;
  $('grant').textContent = `Access: ${data.scopes.join(', ') || 'none'}. Expires: ${displayDate(data.expires_at)}.`;
  const canRead = connected && data.scopes.includes('connections:read');
  const canCreate = connected && data.scopes.includes('devices:create');
  $('refresh').disabled = !canRead;
  $('setup-fields').disabled = !canCreate;
  $('redeem-fields').disabled = !canCreate;
  if (!connected) clearResults();
  if (!canRead) {
    $('connections-table').hidden = true;
    $('connections-empty').hidden = false;
    $('connections-empty').textContent = 'Connect an account with connections:read access.';
  }
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && data.error === 'reconnect_required') renderSession({ ...session, connected: false, can_disconnect: Boolean(session.connected || session.can_disconnect), scopes: [] });
    throw new Error(data.message || data.error || `API error: ${response.status}`);
  }
  return data;
}

async function run(button, action) {
  notice('error');
  notice('message');
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    notice('error', error.message);
  } finally {
    button.disabled = false;
    // A 401 may have removed the grant while the request was in flight.
    $('refresh').disabled = !(session.connected && session.scopes.includes('connections:read'));
    $('connect').disabled = Boolean(session.connected || session.can_disconnect);
  }
}

async function loadConnections() {
  const data = await api('/api/connections');
  $('connections').replaceChildren();
  for (const connection of data.connections) {
    const row = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = connection.name || connection.id;
    const id = document.createElement('small');
    id.textContent = connection.id;
    name.append(id);
    row.append(name);
    for (const value of [connection.source_type, connection.status]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    $('connections').append(row);
  }
  $('connections-table').hidden = data.connections.length === 0;
  $('connections-empty').hidden = data.connections.length !== 0;
  $('connections-empty').textContent = 'This account has no Connections yet.';
}

$('connect-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run($('connect'), async () => {
    const scopes = [...document.querySelectorAll('input[name="scopes"]:checked')].map((input) => input.value);
    if (!scopes.length) throw new Error('Choose at least one scope.');
    const { url } = await api('/api/connect', { scopes });
    window.location.assign(url);
  });
});

$('disconnect').addEventListener('click', () => run($('disconnect'), async () => {
  await api('/api/disconnect', {});
  renderSession({ ...session, connected: false, can_disconnect: false, scopes: [] });
  notice('message', 'Application disconnected. The authorization and all its Application Devices are revoked.');
}));

$('refresh').addEventListener('click', () => run($('refresh'), loadConnections));

$('setup-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(event.submitter, async () => {
    const name = $('setup-name').value.trim();
    const data = await api('/api/setup-codes', name ? { device_name: name } : {});
    $('setup-code').value = data.code;
    $('redeem-code').value = data.code;
    if (name) $('device-name').value = name;
    $('setup-expiry').textContent = `Expires: ${displayDate(data.expires_at)}. Sources: ${data.sources}.`;
    $('setup-result').hidden = false;
  });
});

$('redeem-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(event.submitter, async () => {
    const code = $('redeem-code').value.trim();
    const device_name = $('device-name').value.trim();
    if (!code || !device_name) throw new Error('Enter the Setup code and a Device name.');
    const body = { code, device_name };
    for (const [field, id] of [['client_name', 'client-name'], ['client_version', 'client-version'], ['platform', 'client-platform']]) {
      const value = $(id).value.trim();
      if (value) body[field] = value;
    }
    const data = await api('/api/redeem', body);
    $('device-token').value = data.access_token;
    $('vault-id').textContent = `Vault ID: ${data.vault_id}`;
    $('token-result').hidden = false;
    $('redeem-code').value = '';
    $('setup-code').value = '';
    $('setup-result').hidden = true;
    notice('message', 'Device registered. Save the token below.');
    $('device-token').focus();
  });
});

$('copy-token').addEventListener('click', () => run($('copy-token'), async () => {
  try {
    await navigator.clipboard.writeText($('device-token').value);
    notice('message', 'Token copied.');
  } catch {
    $('device-token').focus();
    $('device-token').select();
    notice('message', 'Token selected. Copy it with Ctrl+C / ⌘C.');
  }
}));

async function initialize() {
  const params = new URLSearchParams(window.location.search);
  const callbackError = params.get('error');
  if (callbackError) notice('error', `Authorization not completed: ${callbackError}`);
  else if (params.get('connected')) notice('message', 'Authorization completed. Account connected.');
  if (params.has('error') || params.has('connected')) history.replaceState(null, '', '/');
  try {
    const data = await api('/api/session');
    renderSession(data);
    if (data.connected && data.scopes.includes('connections:read')) await loadConnections();
  } catch (error) {
    $('status').textContent = 'Could not load the status';
    notice('error', error.message);
  }
}

initialize();
