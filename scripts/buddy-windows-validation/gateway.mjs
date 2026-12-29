import { createServer as createHttpServer } from 'node:http';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createModelController } from './gateway-model.mjs';
import { SYNTHETIC_PORT, SYNTHETIC_SSO } from './synthetic-sso.mjs';

const CALLBACK = 'http://127.0.0.1:3000/callback';
const MODEL = 'DeepSeek-V4.1-Flash-1017';
const KB = 'JQH2WC';
const POLICY_DOCUMENTS = [
  { docId: 'policy-approval-a', chunkId: 'shared-chunk-001', filename: '验收制度甲.pdf', citationId: 'POLICY-A',
    content: '制度编号 HQ-APPROVAL-A-7301：差旅申请须经部门负责人审批。甲制度原文只属于第三页，不得替换为乙制度。', pages: [3] },
  { docId: 'policy-approval-b', chunkId: 'shared-chunk-001', filename: '验收制度乙.pdf', citationId: 'POLICY-B',
    content: '制度编号 HQ-APPROVAL-B-8402：设备采购须经资产管理部门审批。乙制度原文只属于第八页，不得替换为甲制度。', pages: [8] },
];

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function bodyText(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new Error('Controlled upstream request exceeds 1 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function createRedactor(root, secrets) {
  const sensitiveKey = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|password_hash|access_token|refresh_token|id_token|token|hqToken|hq_token|apiKey|api_key|client_secret|clientSecret|proof|state_hash|proof_hash|session_hash)$/iu;
  function string(value) {
    let result = value;
    for (const secret of secrets) if (secret) result = result.replaceAll(secret, '[REDACTED]');
    for (const path of [root, root.replaceAll('\\', '/'), root.replaceAll('\\', '\\\\')]) result = result.replaceAll(path, '<VALIDATION_ROOT>');
    return result
      .replace(/\bBearer\s+[^\s"'<>]+/giu, 'Bearer [REDACTED]')
      .replace(/([?&](?:code|state|proof|access_token|token)=)[^&\s"'<>]+/giu, '$1[REDACTED]')
      .replace(/("(?:password|access_token|refresh_token|token|hqToken|apiKey|client_secret|proof|authorization)"\s*:\s*")[^"\r\n]*(")/giu, '$1[REDACTED]$2');
  }
  function redact(value) {
    if (typeof value === 'string') return string(value);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, sensitiveKey.test(key) ? '[REDACTED]' : redact(child)]));
    return value;
  }
  return redact;
}

/**
 * Start the unpacked, unchanged auth gateway plus controlled external services.
 * The desktop must open the IdP in the system browser; this module never opens a
 * browser, calls the desktop callback, or performs a desktop login itself.
 *
 * control.idp('success'|'cancel'|'hold', {userIndex: 0|1})
 * control.hq('match'|'denied'|'empty'|'fault')
 * control.plan({id, steps:[{match,args,until?:'terminal',maxCalls?:number}],answer?})
 * control.snapshot().plan: {id,status,completed,failed,step,results,error?}
 * Put the unique plan id in the UI prompt. For sync use args:{jobId:'$jobId'};
 * until:'terminal' polls real sync_status replies until state is 'succeeded'.
 */
export async function startGateway({ root = process.env.VALIDATION_ROOT, evidence, ssoMode = 'server_delegated', syntheticInstaller = false } = {}) {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Gateway validation requires Node 24 or newer for native TypeScript and node:sqlite');
  if (!root || !process.env.VALIDATION_ROOT) throw new Error('VALIDATION_ROOT is required');
  if (!process.env.GATEWAY_ROOT) throw new Error('GATEWAY_ROOT must name the unpacked original gateway');
  if (!['server_delegated', 'desktop_direct_demo'].includes(ssoMode)) throw new Error('Invalid SSO validation mode');
  const direct = ssoMode === 'desktop_direct_demo';
  if (syntheticInstaller && !direct) throw new Error('Synthetic internal installer requires desktop direct mode');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  root = realpathSync(root);
  if (root !== realpathSync(process.env.VALIDATION_ROOT)) throw new Error('root must equal VALIDATION_ROOT');
  const expectedEvidence = join(root, 'evidence');
  evidence = resolve(evidence ?? expectedEvidence);
  if (evidence !== expectedEvidence) throw new Error('Gateway evidence must be VALIDATION_ROOT/evidence');
  mkdirSync(evidence, { recursive: true, mode: 0o700 });
  if (realpathSync(evidence) !== expectedEvidence) throw new Error('Evidence directory must not redirect outside VALIDATION_ROOT');
  const gatewayRoot = realpathSync(process.env.GATEWAY_ROOT);
  if (!inside(root, gatewayRoot) || inside(evidence, gatewayRoot) || gatewayRoot === evidence) throw new Error('GATEWAY_ROOT must be under VALIDATION_ROOT, outside evidence');
  const entry = realpathSync(join(gatewayRoot, 'src', 'server.ts'));
  if (!inside(gatewayRoot, entry)) throw new Error('Gateway entry must remain inside GATEWAY_ROOT');
  const { createServer, AuthStore } = await import(pathToFileURL(entry).href);
  if (typeof createServer !== 'function' || typeof AuthStore !== 'function') throw new Error('Original gateway must export createServer and AuthStore');

  const privateRoot = mkdtempSync(join(root, 'gateway-private-'));
  chmodSync(privateRoot, 0o700);
  const secrets = new Set();
  const secret = () => { const value = randomBytes(32).toString('base64url'); secrets.add(value); return value; };
  const redact = createRedactor(root, secrets);
  const evidenceFile = join(evidence, 'gateway.jsonl');
  let sequence = 0;
  const record = (event, details = {}) => appendFileSync(evidenceFile, `${JSON.stringify(redact({ at: new Date().toISOString(), sequence: ++sequence, event, ...details }))}\n`, { mode: 0o600 });
  const upstreamKey = secret();
  const clientSecret = syntheticInstaller ? SYNTHETIC_SSO.SSO_CLIENT_SECRET : secret();
  secrets.add(clientSecret);
  const clientId = syntheticInstaller ? SYNTHETIC_SSO.SSO_CLIENT_ID : 'buddy-windows-validation';
  const directIdentities = [0, 1].map(index => ({ uid: `validation-direct-staff-${index + 1}`, loginname: `validation-direct-user-${index + 1}`, displayName: `成品验收直连用户${index + 1}` }));
  const codes = new Map();
  const accessTokens = new Map();
  const held = new Map();
  const hqTokens = new Map();
  let idpMode = 'success';
  let idpUser = 0;
  let hqMode = 'match';
  let searchCount = 0;
  let store;
  let gateway;
  let upstream;
  const events = { entry: 0, authorize: 0, token: 0, userInfo: 0, gatewayCompanyFetch: 0, directStart: 0, directComplete: 0, delegatedStart: 0, delegatedComplete: 0, hqSearch: 0, hqRead: 0 };
  const model = createModelController({ record, redact, model: MODEL });
  let users;
  const policyDocuments = structuredClone(POLICY_DOCUMENTS);

  function redirectFor(mode, state, userIndex) {
    const url = new URL(CALLBACK);
    url.searchParams.set('state', state);
    if (mode === 'success') {
      const code = secret();
      codes.set(code, { userIndex, expires: Date.now() + 60_000 });
      url.searchParams.set('code', code);
    }
    return url.href;
  }
  function html(res, script, message) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>山桥受控身份验证</title><body><h1>山桥 Windows 成品验收</h1><p>${message}</p><script>${script}</script></body></html>`);
  }
  async function handleUpstream(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/coohub-entry' && req.method === 'GET') {
      const authorize = new URL('/idp/oauth2/authorize', `http://${req.headers.host}`);
      authorize.search = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: CALLBACK, state: 'entry-fixed-state' }).toString();
      events.entry++;
      record('coohub-entry', { expectedCaller: direct ? 'desktop-main' : 'gateway', mode: idpMode });
      res.writeHead(302, { location: authorize.href });
      res.end();
      return;
    }
    if (url.pathname === '/idp/oauth2/authorize' && req.method === 'GET') {
      const state = url.searchParams.get('state');
      if (url.searchParams.get('client_id') !== clientId || url.searchParams.get('response_type') !== 'code'
        || url.searchParams.get('redirect_uri') !== CALLBACK || !state) {
        json(res, 400, { error: 'invalid_authorize_request' }); return;
      }
      secrets.add(state);
      events.authorize++;
      record('idp-authorize', { mode: idpMode, userIndex: idpUser, browser: req.headers['user-agent'], fetchMode: req.headers['sec-fetch-mode'] });
      if (idpMode !== 'hold') {
        html(res, `location.replace(${JSON.stringify(redirectFor(idpMode, state, idpUser))});`, idpMode === 'success' ? '授权完成，正在返回山桥。' : '已取消授权，正在返回山桥。');
      } else {
        const ticket = secret();
        held.set(ticket, { state, userIndex: idpUser });
        html(res, `async function poll(){try{const r=await fetch(${JSON.stringify(`/idp/pending/${ticket}`)},{cache:'no-store'});if(!r.ok)return;const v=await r.json();if(v.redirect){location.replace(v.redirect);return;}setTimeout(poll,250);}catch{document.body.append('身份验证连接已关闭。');}}poll();`, '授权已暂缓；请返回山桥取消，或等待验收控制器继续。');
      }
      return;
    }
    if (url.pathname.startsWith('/idp/pending/') && req.method === 'GET') {
      const ticket = url.pathname.slice('/idp/pending/'.length);
      const attempt = held.get(ticket);
      if (!attempt) { json(res, 404, { error: 'unknown_attempt' }); return; }
      if (idpMode === 'hold') { json(res, 200, { pending: true }); return; }
      held.delete(ticket);
      record('idp-held-release', { mode: idpMode, userIndex: attempt.userIndex });
      json(res, 200, { redirect: redirectFor(idpMode, attempt.state, attempt.userIndex) });
      return;
    }
    if (url.pathname === '/idp/oauth2/getToken' && req.method === 'POST') {
      const body = new URLSearchParams(await bodyText(req));
      const code = body.get('code');
      const authorized = codes.get(code);
      if (body.get('client_id') !== clientId || body.get('client_secret') !== clientSecret || body.get('redirect_uri') !== CALLBACK
        || body.get('grant_type') !== 'authorization_code' || !authorized || authorized.expires < Date.now()) {
        record('idp-token-rejected'); json(res, 400, { error: 'invalid_grant' }); return;
      }
      codes.delete(code);
      const token = secret();
      accessTokens.set(token, authorized.userIndex);
      events.token++;
      record('idp-token', { userIndex: authorized.userIndex });
      json(res, 200, { access_token: token, uid: direct ? directIdentities[authorized.userIndex].uid : `validation-staff-${authorized.userIndex + 1}` });
      return;
    }
    if (url.pathname === '/idp/oauth2/getUserInfo' && req.method === 'GET') {
      const userIndex = accessTokens.get(url.searchParams.get('access_token'));
      if (userIndex === undefined || url.searchParams.get('client_id') !== clientId || url.searchParams.get('uid') !== (direct ? directIdentities[userIndex].uid : `validation-staff-${userIndex + 1}`)) {
        json(res, 401, { error: 'invalid_token' }); return;
      }
      events.userInfo++;
      record('idp-userinfo', { userIndex });
      json(res, 200, direct ? { loginName: directIdentities[userIndex].loginname, displayName: directIdentities[userIndex].displayName } : { loginName: users[userIndex].username, displayName: users[userIndex].displayName });
      return;
    }
    if (url.pathname.startsWith('/api/industrial-knowledge/')) {
      const userIndex = hqTokens.get(req.headers.authorization);
      if (userIndex === undefined) { record('hq-credential-rejected'); json(res, 401, { error: 'invalid_staff_session' }); return; }
      const isSearch = url.pathname === '/api/industrial-knowledge/search-preview' && req.method === 'POST';
      const chunk = /^\/api\/industrial-knowledge\/bases\/([^/]+)\/documents\/([^/]+)\/chunks\/([^/]+)$/u.exec(url.pathname);
      if (!isSearch && !(chunk && req.method === 'GET')) { json(res, 404, { error: 'not_found' }); return; }
      const request = isSearch ? JSON.parse(await bodyText(req)) : null;
      if (isSearch && (JSON.stringify(request.knowledge_base_ids) !== JSON.stringify([KB]) || typeof request.query !== 'string')) {
        json(res, 400, { error: 'invalid_search' }); return;
      }
      const document = chunk ? policyDocuments.find(doc => doc.docId === decodeURIComponent(chunk[2]) && doc.chunkId === decodeURIComponent(chunk[3])) : null;
      if (chunk && (decodeURIComponent(chunk[1]) !== KB || !document)) { json(res, 404, { error: 'document_not_found' }); return; }
      events[isSearch ? 'hqSearch' : 'hqRead']++;
      record(isSearch ? 'hq-search' : 'hq-read', { mode: hqMode, userIndex, ...(isSearch ? { query: request.query } : { docId: document.docId, chunkId: document.chunkId, pages: document.pages }) });
      if (hqMode === 'denied') { json(res, 403, { error: 'permission_denied' }); return; }
      if (hqMode === 'fault') { json(res, 503, { error: 'controlled_hq_outage' }); return; }
      if (isSearch) {
        const passages = hqMode === 'empty' ? [] : policyDocuments.map(doc => ({
          citation_id: doc.citationId, doc_id: doc.docId, chunk_id: doc.chunkId, filename: doc.filename,
          content: doc.content, pages: doc.pages, rank_score: 0.95, content_truncated: false,
        }));
        json(res, 200, { retrieval_id: `validation-retrieval-${++searchCount}`, status: passages.length ? 'success' : 'empty', query: request.query, passages });
      } else json(res, 200, { id: document.chunkId, doc_id: document.docId, content: document.content, pages: document.pages });
      return;
    }
    if (url.pathname === '/v1/models' || url.pathname === '/v1/chat/completions') {
      if (req.headers.authorization !== `Bearer ${upstreamKey}`) { json(res, 401, { error: 'invalid_upstream_key' }); return; }
      if (url.pathname === '/v1/models' && req.method === 'GET') {
        record('model-catalog');
        json(res, 200, { object: 'list', data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'validation' }] });
      } else if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        await model.handle(JSON.parse(await bodyText(req)), res);
      } else json(res, 405, { error: 'method_not_allowed' });
      return;
    }
    json(res, 404, { error: 'not_found' });
  }

  try {
    store = new AuthStore(join(privateRoot, 'auth.sqlite'));
    users = [0, 1].map(index => {
      const password = secret();
      const user = store.createUser({ username: `validation-user-${index + 1}`, password, displayName: `成品验收用户${index + 1}` });
      if (!store.bindSsoIdentity('crec-idp', `validation-staff-${index + 1}`, user.username)) throw new Error('Cannot bind validation user');
      const hqToken = secret();
      hqTokens.set(`Bearer ${hqToken}`, index);
      store.setPolicyBinding(user.id, { hqToken, kbId: KB });
      return { ...user, password };
    });
    upstream = createHttpServer((req, res) => {
      void handleUpstream(req, res).catch(error => {
        record('upstream-error', { error: error instanceof Error ? error.message : String(error) });
        if (!res.headersSent) json(res, 500, { error: 'validation_upstream_failure' });
        else res.destroy(error);
      });
    });
    const upstreamOrigin = await listen(upstream, syntheticInstaller ? SYNTHETIC_PORT : 0);
    const env = {
      UPSTREAM_BASE_URL: `${upstreamOrigin}/v1`, UPSTREAM_API_KEY: upstreamKey,
      ...(direct ? { SSO_DESKTOP_DIRECT_DEMO: '1', SSO_AUTO_CREATE: '1' } : {
        SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret, SSO_REDIRECT_URI: CALLBACK,
        SSO_ENTRY_URL: `${upstreamOrigin}/coohub-entry`,
        SSO_AUTHORIZE_URL: `${upstreamOrigin}/idp/oauth2/authorize`, SSO_TOKEN_URL: `${upstreamOrigin}/idp/oauth2/getToken`,
        SSO_USERINFO_URL: `${upstreamOrigin}/idp/oauth2/getUserInfo`,
      }),
      POLICY_HQ_BASE_URL: upstreamOrigin, POLICY_KB_ID: KB,
    };
    gateway = createServer(store, { env, log: message => record('gateway-log', { message }), fetch: async (input, init) => {
      const url = new URL(input);
      if (url.pathname === '/coohub-entry' || url.pathname.startsWith('/idp/oauth2/') || url.hostname === 'tyrz.crec.cn' || url.pathname.includes('-interfaceMethod-externalLoginCallback')) {
        events.gatewayCompanyFetch++;
        if (direct) throw new Error('Desktop-direct gateway attempted a company request');
      }
      if (url.origin !== upstreamOrigin) throw new Error('Validation gateway attempted an uncontrolled external request');
      return await fetch(input, init);
    } });
    gateway.on('request', (req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const counter = { '/api/auth/sso/desktop-direct/start': 'directStart', '/api/auth/sso/desktop-direct/complete': 'directComplete', '/api/auth/sso/start': 'delegatedStart', '/api/auth/sso/complete': 'delegatedComplete' }[path];
      if (counter) events[counter]++;
      const start = Date.now();
      res.once('finish', () => record('gateway-http', { method: req.method, path, status: res.statusCode, durationMs: Date.now() - start }));
    });
    const origin = await listen(gateway);
    record('gateway-started', { origin, runtime: process.version, platform: process.platform, arch: process.arch,
      nativeTypeScriptEntry: entry, controlledExternals: ['IdP', 'HQ', 'OpenAI'], desktopCallback: CALLBACK, ssoMode,
      users: users.map(({ id, username, displayName }) => ({ id, username, displayName })), policyDocuments });
    let closed = false;
    return {
      origin, users, policyDocuments: structuredClone(policyDocuments),
      // Main-only synthetic configuration. The UI runner writes it outside the evidence directory.
      desktopSsoConfig: direct ? {
        SSO_DESKTOP_DIRECT_DEMO: '1', SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret,
        SSO_ENTRY_URL: `${upstreamOrigin}/coohub-entry`, SSO_AUTHORIZE_URL: `${upstreamOrigin}/idp/oauth2/authorize`,
        SSO_TOKEN_URL: `${upstreamOrigin}/idp/oauth2/getToken`, SSO_USERINFO_URL: `${upstreamOrigin}/idp/oauth2/getUserInfo`,
      } : undefined,
      control: {
        directAccount({ userIndex = 0, bindPolicy = false } = {}) {
          if (!direct || !directIdentities[userIndex]) throw new Error('Invalid direct account fixture request');
          const accounts = store.listUsers().filter(user => user.displayName === directIdentities[userIndex].displayName);
          if (accounts.length > 1) throw new Error('Direct SSO created duplicate accounts');
          const account = accounts[0] ? store.findUser(accounts[0].username) : undefined;
          if (bindPolicy) {
            if (!account || users.some(user => user.id === account.id)) throw new Error('Direct SSO did not create a distinct account');
            const hqToken = secret();
            hqTokens.set(`Bearer ${hqToken}`, userIndex);
            store.setPolicyBinding(account.id, { hqToken, kbId: KB });
          }
          return { exists: !!account, distinctFromPasswordAccounts: !!account && users.every(user => user.id !== account.id), count: store.listUsers().length, policyFixtureBound: bindPolicy };
        },
        idp(mode, { userIndex = idpUser } = {}) {
          if (!['success', 'cancel', 'hold'].includes(mode)) throw new Error('Invalid IdP mode');
          if (userIndex !== 0 && userIndex !== 1) throw new Error('userIndex must be 0 or 1');
          idpMode = mode; idpUser = userIndex;
          record('control-idp', { mode, userIndex });
        },
        hq(mode) {
          if (!['match', 'denied', 'empty', 'fault'].includes(mode)) throw new Error('Invalid HQ mode');
          hqMode = mode;
          record('control-hq', { mode });
        },
        plan: model.install,
        abort: model.abort,
        snapshot() { return { idpMode, idpUser, hqMode, events: { ...events }, plan: model.snapshot() }; },
      },
      async close() {
        if (closed) return;
        closed = true;
        await Promise.all([stop(gateway), stop(upstream)]);
        store.close();
        codes.clear(); accessTokens.clear(); held.clear(); hqTokens.clear();
        rmSync(privateRoot, { recursive: true, force: true });
        record('gateway-closed', { privateStateRemoved: true });
        secrets.clear();
      },
    };
  } catch (error) {
    await Promise.all([stop(gateway), stop(upstream)]);
    store?.close();
    rmSync(privateRoot, { recursive: true, force: true });
    throw error;
  }
}
