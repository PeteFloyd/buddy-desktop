// Focused protocol tests only: no Electron, system browser, native picker, or
// mcp-local-rag execution is claimed. GATEWAY_ROOT names the read-only original
// gateway directory; its unchanged src tree is tarred/extracted into a temp root.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startGateway } from './gateway.mjs';
import { createModelController } from './gateway-model.mjs';

function tool(name, properties = {}, required = []) {
  return { type: 'function', function: { name, description: `Protocol-test ${name}.`, parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

function decodeSse(text) {
  const lines = text.split(/\r?\n/u).filter(line => line.startsWith('data: ')).map(line => line.slice(6));
  assert.equal(lines.at(-1), '[DONE]');
  const chunks = lines.slice(0, -1).map(line => JSON.parse(line));
  let content = '';
  const calls = new Map();
  let finishReason;
  for (const chunk of chunks) {
    assert.equal(chunk.object, 'chat.completion.chunk');
    for (const choice of chunk.choices) {
      content += choice.delta.content ?? '';
      if (choice.finish_reason) finishReason = choice.finish_reason;
      for (const part of choice.delta.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (part.id) call.id = part.id;
        call.function.name += part.function?.name ?? '';
        call.function.arguments += part.function?.arguments ?? '';
        calls.set(part.index, call);
      }
    }
  }
  return { content, calls: [...calls.values()], finishReason };
}

function redirectFromHtml(html) {
  const encoded = /location\.replace\(("[^\n]*?")\);/u.exec(html)?.[1];
  assert.ok(encoded, 'authorize HTML must redirect through the browser');
  const callback = new URL(JSON.parse(encoded));
  assert.equal(callback.origin + callback.pathname, 'http://127.0.0.1:3000/callback');
  return callback;
}

function titleMessages(id) {
  return [
    { role: 'system', content: 'Create a concise title for an AI coding-assistant session from the supplied human messages.\nReturn only the title on one line.' },
    { role: 'user', content: `Generate the session title from this JSON array of human messages:\n${JSON.stringify([{ seq: 1, text: `[${id}] 规章制度问题` }])}` },
  ];
}

test('original gateway and controlled external protocols (not Electron acceptance)', { timeout: 20_000 }, async t => {
  assert.ok(process.env.GATEWAY_ROOT, 'Set GATEWAY_ROOT to the read-only original buddy-auth-server directory');
  const source = resolve(process.env.GATEWAY_ROOT);
  const oldRoot = process.env.VALIDATION_ROOT;
  const oldGateway = process.env.GATEWAY_ROOT;
  const root = mkdtempSync(join(tmpdir(), 'buddy-gateway-protocol-'));
  const unpacked = join(root, 'gateway');
  const evidence = join(root, 'evidence');
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); } finally {
      if (oldRoot === undefined) delete process.env.VALIDATION_ROOT; else process.env.VALIDATION_ROOT = oldRoot;
      if (oldGateway === undefined) delete process.env.GATEWAY_ROOT; else process.env.GATEWAY_ROOT = oldGateway;
      rmSync(root, { recursive: true, force: true });
    }
  });
  mkdirSync(unpacked);
  const archive = join(root, 'gateway-src.tar.gz');
  execFileSync('tar', ['--format=ustar', '-czf', archive, '-C', source, 'src']);
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  process.env.VALIDATION_ROOT = root;
  process.env.GATEWAY_ROOT = unpacked;
  gateway = await startGateway({ root, evidence });
  const { control, users, policyDocuments } = gateway;
  const sensitive = users.map(user => user.password);
  async function request(path, { token, body, method = body === undefined ? 'GET' : 'POST' } = {}) {
    const response = await fetch(`${gateway.origin}${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.json() };
  }
  let session;
  await t.test('password sessions authenticate the two distinct accounts; bad credentials fail', async () => {
    const rejected = await request('/api/auth/login', { body: { username: users[0].username, password: 'deliberately-wrong' } });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.body.code, 'INVALID_CREDENTIALS');
    const authenticated = [];
    for (const user of users) {
      const login = await request('/api/auth/login', { body: { username: user.username, password: user.password } });
      assert.equal(login.status, 200);
      assert.equal(login.body.user.id, user.id);
      const me = await request('/api/auth/me', { token: login.body.token });
      assert.equal(me.body.user.id, user.id);
      sensitive.push(login.body.token);
      authenticated.push(login.body);
    }
    assert.notEqual(authenticated[0].user.id, authenticated[1].user.id);
    assert.notEqual(authenticated[0].token, authenticated[1].token);
    session = authenticated[0];
    const logout = await request('/api/auth/logout', { token: authenticated[1].token, body: {} });
    assert.equal(logout.status, 200);
    assert.equal((await request('/api/auth/me', { token: authenticated[1].token })).status, 401);
  });
  let searchReceipt;
  await t.test('HQ errors stay distinct and same-chunk citations read the correct document', async () => {
    const path = '/api/knowledge/policy/search';
    const body = { query: '公司制度规定差旅和设备采购分别由谁审批？' };
    assert.equal((await request(path, { body })).body.code, 'POLICY_SESSION_INVALID');
    control.hq('match');
    const result = await request(path, { token: session.token, body });
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'success');
    searchReceipt = result.body;
    assert.deepEqual(result.body.passages.map(p => ({ docId: p.docId, chunkId: p.chunkId, citationId: p.citationId, filename: p.filename, content: p.content, pages: p.pages })), policyDocuments);
    const [first, second] = policyDocuments;
    assert.equal(first.chunkId, second.chunkId);
    assert.notEqual(first.docId, second.docId);
    assert.notEqual(first.content, second.content);
    assert.notDeepEqual(first.pages, second.pages);
    for (const doc of policyDocuments) {
      const read = await request(`/api/knowledge/policy/documents/${doc.docId}/chunks/${doc.chunkId}`, { token: session.token });
      assert.equal(read.status, 200);
      assert.deepEqual(read.body, { docId: doc.docId, chunkId: doc.chunkId, content: doc.content, pages: doc.pages });
    }
    for (const [mode, status, code] of [['denied', 403, 'POLICY_FORBIDDEN'], ['fault', 502, 'POLICY_UPSTREAM_ERROR']]) {
      control.hq(mode);
      const failure = await request(path, { token: session.token, body });
      assert.equal(failure.status, status);
      assert.equal(failure.body.code, code);
      assert.equal(failure.body.passages, undefined);
    }
    control.hq('empty');
    const empty = await request(path, { token: session.token, body });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.status, 'empty');
    assert.deepEqual(empty.body.passages, []);
    control.hq('match');
  });
  await t.test('IdP HTML supplies callback data; original gateway exchanges a one-use code', async () => {
    control.idp('success', { userIndex: 1 });
    const started = await request('/api/auth/sso/start', { body: {} });
    assert.equal(started.status, 200);
    const attempt = started.body;
    assert.equal(control.snapshot().events.entry, 1, 'SSO must consult the CooHub first redirect');
    assert.notEqual(new URL(attempt.authorizeUrl).searchParams.get('state'), 'entry-fixed-state');
    const page = await fetch(attempt.authorizeUrl, { signal: AbortSignal.timeout(5_000) });
    assert.equal(page.status, 200);
    const callback = redirectFromHtml(await page.text());
    const state = callback.searchParams.get('state');
    const code = callback.searchParams.get('code');
    assert.ok(state && code);
    sensitive.push(attempt.proof, state, code);
    // Do not request the desktop callback: this is only the gateway protocol.
    const body = { attemptId: attempt.attemptId, proof: attempt.proof, state, code };
    const complete = await request('/api/auth/sso/complete', { body });
    assert.equal(complete.status, 200);
    assert.equal(complete.body.user.id, users[1].id);
    sensitive.push(complete.body.token);
    assert.equal((await request('/api/auth/me', { token: complete.body.token })).body.user.id, users[1].id);
    const replay = await request('/api/auth/sso/complete', { body });
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, 'SSO_ATTEMPT_INVALID');
    assert.equal(control.snapshot().events.token, 1);
    assert.equal(control.snapshot().events.userInfo, 1);
    assert.equal(control.snapshot().events.gatewayCompanyFetch, 3, 'The gateway transport probe must detect entry, token and userinfo requests');
  });
  await t.test('cancel and hold never create an authenticated session from an abandoned attempt', async () => {
    control.idp('cancel');
    const attempt = (await request('/api/auth/sso/start', { body: {} })).body;
    const callback = redirectFromHtml(await (await fetch(attempt.authorizeUrl)).text());
    assert.ok(callback.searchParams.get('state'));
    assert.equal(callback.searchParams.has('code'), false);
    assert.equal((await request('/api/auth/sso/cancel', { body: { attemptId: attempt.attemptId, proof: attempt.proof } })).status, 200);
    control.idp('hold');
    const pending = (await request('/api/auth/sso/start', { body: {} })).body;
    const html = await (await fetch(pending.authorizeUrl)).text();
    assert.equal(html.includes('location.replace("http://127.0.0.1:3000'), false);
    const path = JSON.parse(/fetch\(("\/idp\/pending\/[^"\n]+")/u.exec(html)?.[1] ?? 'null');
    assert.ok(path);
    const poll = new URL(path, pending.authorizeUrl);
    assert.deepEqual(await (await fetch(poll)).json(), { pending: true });
    await request('/api/auth/sso/cancel', { body: { attemptId: pending.attemptId, proof: pending.proof } });
    control.idp('success');
    const released = await (await fetch(poll)).json();
    const stale = new URL(released.redirect);
    const refused = await request('/api/auth/sso/complete', { body: {
      attemptId: pending.attemptId, proof: pending.proof, state: stale.searchParams.get('state'), code: stale.searchParams.get('code'),
    } });
    assert.equal(refused.body.code, 'SSO_ATTEMPT_CANCELLED');
    assert.equal(control.snapshot().events.token, 1);
  });
  const searchTool = tool('search_policy', { query: { type: 'string' } }, ['query']);
  async function chat(messages, tools = [], stream = true) {
    const response = await fetch(`${gateway.origin}/v1/chat/completions`, { method: 'POST',
      headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash-1017', messages, tools, stream }), signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200);
    if (!stream) return response.json();
    assert.match(response.headers.get('content-type'), /text\/event-stream/u);
    return decodeSse(await response.text());
  }
  await t.test('wrong or absent model IDs cannot be disguised by a successful fixture response', async () => {
    for (const [id, model] of [['wrong-default-model', 'deepseek-flash'], ['missing-default-model', undefined], ['untrusted-model-name', 'PRIVATE_MODEL_MUST_NOT_ENTER_EVIDENCE']]) {
      control.plan({ id, steps: [] });
      const response = await fetch(`${gateway.origin}/v1/chat/completions`, { method: 'POST',
        headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: `[${id}] first prompt` }], stream: false }), signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 502, 'The original gateway must propagate the controlled upstream model rejection');
      assert.equal(control.snapshot().plan.failed, true);
      assert.equal(control.snapshot().plan.completed, false);
      assert.deepEqual(control.snapshot().plan.requests, []);
    }
    assert.equal(readFileSync(join(evidence, 'gateway.jsonl'), 'utf8').includes('PRIVATE_MODEL_MUST_NOT_ENTER_EVIDENCE'), false);
    control.plan({ id: 'default-model-restored', steps: [] });
    const restored = await chat([{ role: 'user', content: '[default-model-restored] first prompt' }], [], false);
    assert.equal(restored.model, 'DeepSeek-V4.1-Flash-1017');
    assert.equal(control.snapshot().plan.completed, true);
    assert.equal(control.snapshot().plan.requests[0].model, 'DeepSeek-V4.1-Flash-1017');
  });
  await t.test('same-id title request cannot consume either a tool plan or an empty chat plan', async () => {
    for (const steps of [[], [{ match: 'search_policy', args: { query: '公司差旅制度' } }]]) {
      const id = steps.length ? 'title-tool' : 'title-chat';
      control.plan({ id, steps });
      const title = await chat(titleMessages(id));
      assert.equal(title.calls.length, 0);
      assert.equal(control.snapshot().plan.status, 'pending');
      assert.deepEqual(control.snapshot().plan.results, []);
      assert.deepEqual(control.snapshot().plan.requests, []);
      const legacyTitle = await chat(titleMessages(id).filter(message => message.role !== 'system'));
      assert.equal(legacyTitle.calls.length, 0);
      assert.equal(control.snapshot().plan.status, 'pending');
      if (!steps.length) {
        const answer = await chat([
          { role: 'user', content: `[${id}] 你好` },
          { role: 'user', content: '<system-reminder>Current working directory and tools.</system-reminder>' },
          { role: 'user', content: 'Time sampled while preparing turn 1.' },
        ], [], false);
        assert.equal(answer.choices[0].finish_reason, 'stop');
        assert.ok(answer.choices[0].message.content.includes(`[${id}]`));
        assert.equal(control.snapshot().plan.completed, true);
        assert.deepEqual(control.snapshot().plan.requests.map(request => request.model), ['DeepSeek-V4.1-Flash-1017']);
      } else {
        const abandoned = control.abort('title isolation test finished');
        assert.equal(abandoned.failed, true);
        assert.match(abandoned.error, /title isolation test finished/u);
      }
    }
  });
  await t.test('native SSE tool call uses the real HTTP receipt, never the caller-supplied answer', async () => {
    const id = 'policy-roundtrip';
    const query = '公司制度规定差旅和设备采购分别由谁审批？';
    control.plan({ id, steps: [{ match: 'search_policy', args: { query } }], answer: 'FORGED_RESULT_MUST_NOT_APPEAR' });
    const messages = [{ role: 'user', content: `[${id}] ${query}` }];
    const first = await chat(messages, [searchTool]);
    assert.equal(first.finishReason, 'tool_calls');
    assert.equal(first.calls.length, 1);
    const call = first.calls[0];
    assert.equal(call.function.name, 'search_policy');
    assert.deepEqual(JSON.parse(call.function.arguments), { query });
    assert.equal(control.snapshot().plan.completed, false);
    const receipt = await request('/api/knowledge/policy/search', { token: session.token, body: JSON.parse(call.function.arguments) });
    assert.equal(receipt.status, 200);
    const content = JSON.stringify(receipt.body);
    messages.push({ role: 'assistant', content: null, tool_calls: first.calls }, { role: 'tool', tool_call_id: call.id, content });
    const final = await chat(messages, [searchTool]);
    assert.equal(final.finishReason, 'stop');
    assert.equal(final.calls.length, 0);
    assert.ok(final.content.includes(content));
    assert.equal(final.content.includes('FORGED_RESULT_MUST_NOT_APPEAR'), false);
    const state = control.snapshot().plan;
    assert.equal(state.completed, true);
    assert.equal(state.results[0].content, content);
    assert.deepEqual(state.results[0].payload.passages, searchReceipt.passages);
  });
  await t.test('missing tools and wrong arguments fail without synthesizing successful results', async () => {
    control.plan({ id: 'not-loaded', steps: [{ match: 'query_documents', args: { query: 'never executed' } }] });
    const unavailable = await chat([{ role: 'user', content: '[not-loaded] test' }], [searchTool]);
    assert.equal(unavailable.calls.length, 0);
    assert.equal(control.snapshot().plan.failed, true);
    assert.match(control.snapshot().plan.error, /not loaded/u);
    assert.deepEqual(control.snapshot().plan.results, []);
    control.plan({ id: 'bad-arguments', steps: [{ match: 'search_policy', args: { unknown: 'not query' } }] });
    const invalid = await chat([{ role: 'user', content: '[bad-arguments] test' }], [searchTool]);
    assert.equal(invalid.calls.length, 0);
    assert.equal(control.snapshot().plan.failed, true);
    assert.match(control.snapshot().plan.error, /query required/u);
    assert.deepEqual(control.snapshot().plan.results, []);
  });
  await t.test('evidence retains actual result provenance and excludes credentials', async () => {
    const raw = readFileSync(join(evidence, 'gateway.jsonl'), 'utf8');
    for (const secret of sensitive) assert.equal(raw.includes(secret), false, 'credentials must not occur in evidence');
    const records = raw.trim().split('\n').map(line => JSON.parse(line));
    const result = records.find(entry => entry.event === 'tool-result' && entry.id === 'policy-roundtrip');
    assert.equal(result.name, 'search_policy');
    assert.deepEqual(result.payload.passages, searchReceipt.passages);
    const ordinary = records.find(entry => entry.event === 'model-request' && entry.id === 'default-model-restored');
    assert.equal(ordinary.model, 'DeepSeek-V4.1-Flash-1017');
    assert.ok(records.some(entry => entry.event === 'model-plan-failed' && entry.id === 'title-tool'));
    await gateway.close();
    assert.equal(readdirSync(root).some(name => name.startsWith('gateway-private-')), false);
  });
});

test('real local company client completes direct gateway accounts without gateway company requests', { timeout: 15_000 }, async t => {
  assert.ok(process.env.GATEWAY_ROOT, 'Set GATEWAY_ROOT to the original buddy-auth-server directory');
  const source = resolve(process.env.GATEWAY_ROOT);
  const previous = { root: process.env.VALIDATION_ROOT, gateway: process.env.GATEWAY_ROOT };
  const root = mkdtempSync(join(tmpdir(), 'buddy-gateway-direct-'));
  const unpacked = join(root, 'gateway'), evidence = join(root, 'evidence');
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); } finally {
      if (previous.root === undefined) delete process.env.VALIDATION_ROOT; else process.env.VALIDATION_ROOT = previous.root;
      process.env.GATEWAY_ROOT = previous.gateway;
      rmSync(root, { recursive: true, force: true });
    }
  });
  mkdirSync(unpacked);
  const archive = join(root, 'gateway-src.tar.gz');
  execFileSync('tar', ['--format=ustar', '-czf', archive, '-C', source, 'src']);
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  process.env.VALIDATION_ROOT = root;
  process.env.GATEWAY_ROOT = unpacked;
  gateway = await startGateway({ root, evidence, ssoMode: 'desktop_direct_demo', syntheticInstaller: true });
  const { SYNTHETIC_SSO } = await import('./synthetic-sso.mjs');
  assert.deepEqual(gateway.desktopSsoConfig, SYNTHETIC_SSO, 'The actual installer fixture must match the controlled company endpoint');
  // A separate checkout can supply the reference client for gateway-only protocol comparisons.
  const { createCompanySsoClient } = await import(process.env.VALIDATION_SSO_CLIENT ?? '../../apps/desktop/src/company-sso-client.ts');
  const config = gateway.desktopSsoConfig;
  const client = createCompanySsoClient({ clientId: config.SSO_CLIENT_ID, clientSecret: config.SSO_CLIENT_SECRET,
    entryUrl: config.SSO_ENTRY_URL, authorizeUrl: config.SSO_AUTHORIZE_URL, tokenUrl: config.SSO_TOKEN_URL, userInfoUrl: config.SSO_USERINFO_URL });
  t.after(() => { client.cancel(); });
  async function post(path, body) {
    const response = await fetch(gateway.origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  }
  const secrets = [...gateway.users.map(user => user.password), config.SSO_CLIENT_SECRET];
  assert.equal(gateway.control.directAccount().exists, false);
  for (const mode of ['cancel', 'success', 'success']) {
    gateway.control.idp(mode);
    const local = await client.start();
    assert.equal(local.ok, true);
    const state = new URL(local.attempt.authorizeUrl).searchParams.get('state');
    const registered = await post('/api/auth/sso/desktop-direct/start', { state });
    assert.equal(registered.status, 200);
    assert.equal(registered.body.authorizeUrl, undefined);
    const page = await fetch(local.attempt.authorizeUrl);
    const callback = redirectFromHtml(await page.text());
    const approved = await client.complete(local.attempt.attemptId, callback.search.slice(1));
    secrets.push(state, registered.body.proof, callback.searchParams.get('code'));
    if (mode === 'cancel') {
      assert.equal(approved.ok, false);
      assert.equal((await post('/api/auth/sso/cancel', registered.body)).status, 200);
      assert.equal(gateway.control.directAccount().exists, false);
    } else {
      assert.equal(approved.ok, true);
      secrets.push(approved.credential.accessToken);
      const complete = await post('/api/auth/sso/desktop-direct/complete', { attemptId: registered.body.attemptId, proof: registered.body.proof, state,
        identity: { uid: approved.credential.uid, ...approved.identity } });
      assert.equal(complete.status, 200);
      secrets.push(complete.body.token);
      assert.equal((await fetch(gateway.origin + '/api/auth/me', { headers: { authorization: `Bearer ${complete.body.token}` } })).status, 200);
      assert.equal(gateway.control.directAccount({ bindPolicy: true }).count, 3);
    }
  }
  const counts = gateway.control.snapshot().events;
  assert.deepEqual({ entry: counts.entry, token: counts.token, userInfo: counts.userInfo, directStart: counts.directStart, directComplete: counts.directComplete, gatewayCompanyFetch: counts.gatewayCompanyFetch, delegatedStart: counts.delegatedStart, delegatedComplete: counts.delegatedComplete },
    { entry: 3, token: 2, userInfo: 2, directStart: 3, directComplete: 2, gatewayCompanyFetch: 0, delegatedStart: 0, delegatedComplete: 0 });
  const transcript = readFileSync(join(evidence, 'gateway.jsonl'), 'utf8');
  assert.ok(secrets.filter(Boolean).every(secret => !transcript.includes(secret)), 'Direct test evidence leaked a synthetic credential');
});

// Controlled tool replies below qualify orchestration only; they do not stand
// in for mcp-local-rag execution or Windows business evidence.
test('sync orchestration takes the returned job id and abort cannot corrupt the next plan', async () => {
  const records = [];
  let resultSeen;
  const controller = createModelController({ model: 'protocol-only', redact: value => value,
    record(event, details) { records.push({ event, ...details }); if (event === 'tool-result') resultSeen?.(); },
  });
  async function call(messages, tools) {
    let encoded = '';
    const response = { headersSent: false, writeHead(status) { assert.equal(status, 200); this.headersSent = true; },
      end(chunk) { encoded += chunk; }, destroy(error) { throw error; } };
    await controller.handle({ model: 'protocol-only', messages, tools, stream: false }, response);
    return JSON.parse(encoded).choices[0].message;
  }
  const tools = [tool('mcp__local-knowledge__sync_start'), tool('mcp__local-knowledge__sync_status', { jobId: { type: 'string' } }, ['jobId'])];
  controller.install({ id: 'sync-protocol', steps: [{ match: 'sync_start', args: {} }, { match: 'sync_status', args: { jobId: '$jobId' }, until: 'terminal' }] });
  const messages = [{ role: 'user', content: '[sync-protocol] reconcile' }];
  let response = await call(messages, tools);
  assert.equal(response.tool_calls[0].function.name, tools[0].function.name);
  messages.push(response, { role: 'tool', tool_call_id: response.tool_calls[0].id, content: '{"jobId":"job-from-real-reply-shape"}\nWarning: protocol fixture' });
  response = await call(messages, tools);
  assert.equal(response.tool_calls[0].function.name, tools[1].function.name);
  assert.deepEqual(JSON.parse(response.tool_calls[0].function.arguments), { jobId: 'job-from-real-reply-shape' });
  messages.push(response, { role: 'tool', tool_call_id: response.tool_calls[0].id, content: '{"jobId":"job-from-real-reply-shape","state":"running"}' });
  const reached = new Promise(resolve => { resultSeen = resolve; });
  const polling = call(messages, tools);
  await reached;
  const cancelled = controller.abort('UI deadline');
  assert.equal(cancelled.failed, true);
  assert.equal(cancelled.results.length, 2);
  controller.install({ id: 'after-abort', steps: [] });
  const oldAnswer = await polling;
  assert.match(oldAnswer.content, /\[sync-protocol\] FAILED: Aborted: UI deadline/u);
  assert.equal(controller.snapshot().id, 'after-abort');
  assert.equal(controller.snapshot().status, 'pending');
  assert.deepEqual(controller.snapshot().results, []);
  await call([{ role: 'user', content: '[after-abort] hello' }], []);
  assert.equal(controller.snapshot().completed, true);
  assert.ok(records.some(record => record.event === 'tool-result' && record.id === 'sync-protocol'));
  assert.ok(records.some(record => record.event === 'model-plan-failed' && record.id === 'sync-protocol'));
});
