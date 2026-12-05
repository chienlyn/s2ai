// Hermes dashboard /api/ws protocol fixture — JSON-RPC 2.0 frames over WebSocket.
// Replays ONLY wire shapes verified in docs/plans/2026-10-21-hermes-bots-protocol-evidence.md
// and tui_gateway contracts (commit bd0affe). It is a protocol replayer, not an authority:
// no invented turn-settle frames, no request ids inside event frames.
//
// Control surface (all optional, env):
//   HERMES_FIXTURE_LOG      — path; every inbound frame appended as JSONL
//   HERMES_FIXTURE_PRELOAD  — JSON: {"profiles":[{name,ui_meta,soul,provider,model}],
//                             "sessions":[{"profile","title","hidden","messages":[{role,text}]}]}
//   HERMES_FIXTURE_FLAGS    — comma list:
//       drop-create            first profiles.create per name: create profile, then close
//                              the connection without sending the result frame
//       submit-noresult-landed prompt.submit writes the turn + streams events but the
//                              result frame is never sent (lost-response reconcile case)
//       null-persist           message.complete carries persisted_turn:null
//       foreign-complete       an extra message.complete with a foreign user_row_id
//                              precedes the real one
//       queued                 prompt.submit answers {status:"queued"} (no user_row_id)
//       hang-turn              turn streams forever, never emits message.complete
//       inject-approval        mid-turn server→client "approval" request frame
//       inject-clarify         mid-turn server→client "clarify" request frame
//       inject-unsupported     mid-turn server→client "sudo" request frame
//       epoch-bump             every (re)connect reports replay_epoch+1
//       ping                   send one gateway.ping request after gateway.ready
//       HTTP401                reject the WebSocket upgrade with HTTP 401. No
//                              socket, no gateway.ready. JSONL:
//                              {dir:"http-reject",status:401,upgradeAttempts:N}
//       JSON-RPC4401           upgrade succeeds and gateway.ready is sent, then
//                              the first profiles.list on that socket gets a
//                              JSON-RPC error code 4401 (not a WS close code)
//                              and only that socket closes. JSONL:
//                              {dir:"rpc-auth",code:4401,profilesListAuthRejects:N}
//                              A later connection is rejected the same way.
//       WS-CLOSE4401           upgrade and gateway.ready succeed, then the
//       WS-CLOSE4401-ONCE       first connection only: after gateway.ready,
//                              close the socket with WebSocket code 4401.
//                              JSONL: {dir:"ws-close",code:4401,wsCloseAuthRejects:N}
//                              socket closes with WebSocket close code 4401
//                              (not JSON-RPC). JSONL:
//                              {dir:"ws-close",code:4401,wsCloseAuthRejects:N}
//       WS-CLOSE4403           same, but close code 4403 (host/peer guard).
//                              JSONL: {dir:"ws-close",code:4403,wsCloseGuardRejects:N}
//       DIAL-UNAVAILABLE       reject every WebSocket upgrade with HTTP 503.
//                              No socket and no gateway.ready. JSONL:
//                              {dir:"http-reject",status:503,upgradeAttempts:N}
//       DIAL-UNAVAILABLE-ONCE  reject only the first upgrade with HTTP 503.
//       READY-HANG             upgrade and gateway.ready succeed, but
//                              profiles.list never answers on that socket.
//                              JSONL: {dir:"ready-hang",readyHangSockets:N}
//       RECONNECT-DIAL-UNAVAILABLE after the first successful connection,
//                              reject every later WebSocket upgrade with HTTP 503.
//                              JSONL: {dir:"http-reject",status:503,upgradeAttempts:N}
//       RECONNECT-READY-HANG     after the first successful connection,
//                              later sockets accept gateway.ready but never
//                              answer profiles.list. JSONL:
//                              {dir:"ready-hang",readyHangSockets:N}
//       drop-after-submit      prompt.submit is logged, then no result frame and
//                              no message.complete; only that socket closes.
//                              JSONL: {dir:"submit-drop",promptSubmitDrops:N}
//       resume-fail            session.resume returns JSON-RPC 4001. No session
//                              is minted and no prompt.submit is sent by the
//                              fixture. Other methods are unchanged.
//   HERMES_FIXTURE_GUARD     — comma list of model names that trigger the synchronous
//                              expensive-model confirm_required on profiles.configure
//   HERMES_FIXTURE_INSTALL_ID — install_id reported by profiles.list (default "inst-fixture")
//   HERMES_FIXTURE_PORT       — fixed port; default 0 (ephemeral, printed to stdout)
//
// Prints {"port":N} on stdout when listening.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { WebSocketServer } = require('ws');

const flags = new Set((process.env.HERMES_FIXTURE_FLAGS || '').split(',').filter(Boolean));
const guardedModels = new Set((process.env.HERMES_FIXTURE_GUARD || '').split(',').filter(Boolean));
const installId = process.env.HERMES_FIXTURE_INSTALL_ID || 'inst-fixture';
const logPath = process.env.HERMES_FIXTURE_LOG || '';
const KNOWN_API_KEY_SLUGS = new Set(('openai-api,lmstudio,copilot,gemini,zai,kimi-coding,kimi-coding-cn,' +
  'stepfun,arcee,gmi,actual,minimax,anthropic,alibaba,alibaba-coding-plan,minimax-cn,deepseek,xai,' +
  'nvidia,ai-gateway,opencode-zen,opencode-go,kilocode,huggingface,xiaomi,tencent-tokenhub,' +
  'tencent-tokenplan,ollama-cloud,azure-foundry').split(','));

const log = rec => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(rec) + '\n'); };

// ---- durable fixture state (survives reconnects; remote authority analogue) ----
const profiles = new Map();   // name -> {name, soul, provider, model, description, ui_meta, ui_meta_revisions,
                              //           disabled_skills, enabled_toolsets, enabled_mcp_servers, config:{}}
const sessions = new Map();   // runtime session_id -> live session
let storedSeq = 0, runtimeSeq = 0, rowSeq = 0, srqSeq = 0, replayEpoch = 1;
const liveTurns = new Map();  // runtime session_id -> {running, timers:[]}
let upgradeAttempts = 0, profilesListAuthRejects = 0, promptSubmitDrops = 0;
let wsCloseAuthRejects = 0, wsCloseGuardRejects = 0, readyHangSockets = 0;

function preload() {
  if (!process.env.HERMES_FIXTURE_PRELOAD) return;
  const data = JSON.parse(process.env.HERMES_FIXTURE_PRELOAD);
  for (const p of data.profiles || []) {
    profiles.set(p.name, {
      name: p.name, soul: p.soul || '', provider: p.provider || '', model: p.model || '',
      description: p.description || '', ui_meta: p.ui_meta || {}, ui_meta_revisions: p.ui_meta_revisions || {},
      disabled_skills: [], enabled_toolsets: null, enabled_mcp_servers: null, config: {},
    });
  }
  for (const s of data.sessions || []) {
    const stored = `st-${++storedSeq}`;
    const sess = {
      runtime: `rt-${++runtimeSeq}`, stored, profile: s.profile, title: s.title || '',
      hidden: !!s.hidden, transcript: [], events: [], seq: 0, live: false, closed: false,
    };
    for (const m of s.messages || []) {
      const row = { role: m.role, text: m.text || '', row_id: ++rowSeq, timestamp: Date.now() / 1000 };
      if (m.partial) row.partial = true;
      if (m.display_kind) row.display_kind = m.display_kind;
      if (m.display_metadata) row.display_metadata = m.display_metadata;
      sess.transcript.push(row);
    }
    sessions.set(sess.runtime, sess);
  }
}
preload();

function profileRow(p) {
  const row = {
    name: p.name, path: `/profiles/${p.name}`, is_default: false,
    model: p.model || null, provider: p.provider || null, description: p.description,
    display_name: '', skill_count: 0, previous_names: [], role: null,
    ui_meta_revisions: p.ui_meta_revisions, has_avatar: false,
  };
  if (p.ui_meta && Object.keys(p.ui_meta).length) row.ui_meta = p.ui_meta;
  return row;
}

function snapshot(sess) {
  return {
    session_id: sess.runtime, stored_session_id: sess.stored, session_key: sess.stored,
    message_count: sess.transcript.length, messages: sess.transcript,
    info: { title: sess.title, profile: sess.profile }, resumed: sess.runtime,
  };
}

function pushEvent(sess, type, payload) {
  const params = { type, session_id: sess.runtime, seq: ++sess.seq, payload };
  sess.events.push(params);
  for (const ws of sess.clients || []) sendFrame(ws, { jsonrpc: '2.0', method: 'event', params });
}

function sendFrame(ws, frame) {
  if (ws.readyState === 1) ws.send(JSON.stringify(frame));
}

function findSession(params) {
  // session_id may be a runtime id, a stored id, or an exact title (resume contract).
  for (const s of sessions.values()) {
    if (s.runtime === params.session_id || s.stored === params.session_id || s.title === params.session_id) return s;
  }
  return null;
}

function emitComplete(sess, status, userRowId) {
  const persisted = flags.has('null-persist') ? null :
    { row_ids: userRowId ? [userRowId, ++rowSeq] : [], complete: true, user_row_id: userRowId ?? null,
      final_assistant_row_id: rowSeq };
  const text = 'fixture answer';
  pushEvent(sess, 'message.complete', { text, status, persisted_turn: persisted });
  if (status === 'complete' && userRowId) {
    sess.transcript.push({ role: 'assistant', text, row_id: rowSeq, timestamp: Date.now() / 1000 });
  }
}

function runTurn(sess, userRowId, userText) {
  const turn = { running: true };
  liveTurns.set(sess.runtime, turn);
  pushEvent(sess, 'message.start', {});
  const timers = [];
  turn.timers = timers;
  timers.push(setTimeout(() => pushEvent(sess, 'message.delta', { text: 'fixture ' }), 15));
  timers.push(setTimeout(() => pushEvent(sess, 'message.delta', { text: 'answer' }), 30));
  if (flags.has('inject-approval')) {
    const rid = `srq-${++srqSeq}`;
    timers.push(setTimeout(() => {
      for (const ws of sess.clients) sendFrame(ws, {
        jsonrpc: '2.0', id: rid, method: 'approval',
        params: { session_id: sess.runtime, request_id: rid, command: 'rm -rf /tmp/x',
          description: 'fixture approval', choices: ['once', 'session', 'always', 'deny'], tool_name: 'shell' } });
    }, 35));
  }
  if (flags.has('inject-clarify')) {
    const rid = `srq-${++srqSeq}`;
    timers.push(setTimeout(() => {
      for (const ws of sess.clients) sendFrame(ws, {
        jsonrpc: '2.0', id: rid, method: 'clarify',
        params: { session_id: sess.runtime, questions: [
          { qid: 'q1', question: 'pick one', choices: ['a', 'b'], multi_select: false },
          { qid: 'q2', question: 'free text' }] } });
    }, 35));
  }
  if (flags.has('inject-unsupported')) {
    const rid = `srq-${++srqSeq}`;
    timers.push(setTimeout(() => {
      for (const ws of sess.clients) sendFrame(ws, {
        jsonrpc: '2.0', id: rid, method: 'sudo', params: { session_id: sess.runtime, reason: 'fixture' } });
    }, 35));
  }
  if (flags.has('foreign-complete')) {
    timers.push(setTimeout(() => pushEvent(sess, 'message.complete', {
      text: 'foreign turn', status: 'complete',
      persisted_turn: { row_ids: [900001, 900002], complete: true, user_row_id: 900001,
        final_assistant_row_id: 900002 } }), 45));
  }
  if (!flags.has('hang-turn')) {
    timers.push(setTimeout(() => {
      emitComplete(sess, 'complete', userRowId);
      liveTurns.delete(sess.runtime);
    }, 60));
  }
}

function handleRpc(ws, frame) {
  const { id, method, params = {} } = frame;
  const ok = result => sendFrame(ws, { jsonrpc: '2.0', id, result });
  const err = (code, message) => sendFrame(ws, { jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'client.capabilities':
      return ok({ server_requests: ['clarify', 'approval', 'sudo', 'secret'], declines_not_shown: true });
    case 'ping': return ok({ ok: true });
    case 'profiles.list': {
      if (flags.has('READY-HANG') || (flags.has('RECONNECT-READY-HANG') && connCount > 1)) {
        return;
      }
      if (flags.has('JSON-RPC4401')) {
        profilesListAuthRejects += 1;
        log({ dir: 'rpc-auth', code: 4401, profilesListAuthRejects });
        err(4401, 'unauthorized');
        ws.close();
        return;
      }
      const all = [...profiles.values()].map(profileRow);
      return ok({ profiles: all, bot_mode_protocol: true, install_id: installId });
    }
    case 'profiles.describe': {
      const p = profiles.get(params.profile || params.name);
      if (!p) return err(4064, 'profile unavailable');
      return ok({
        name: p.name, description: p.description, soul: p.soul,
        model: { provider: p.provider || '', default: p.model || '' },
        skills: [], toolsets: [], toolsets_pinned: p.enabled_toolsets != null,
        mcp_servers: (p.enabled_mcp_servers || []).map(name => ({ name, enabled: true })),
      });
    }
    case 'profiles.create': {
      const name = params.name;
      if (!name) return err(4061, 'name required');
      if (profiles.has(name) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return err(4062, 'name conflict');
      const p = {
        name, soul: params.soul || '', provider: params.provider || '', model: params.model || '',
        description: params.description || '', ui_meta: {}, ui_meta_revisions: {},
        disabled_skills: [], enabled_toolsets: null, enabled_mcp_servers: null, config: {},
      };
      profiles.set(name, p);
      if (flags.has('drop-create')) { ws.close(); return; } // response lost in transit
      return ok({
        ok: true, name, path: `/profiles/${name}`,
        soul_written: !!params.soul, model_set: !!(params.model || params.provider),
        mirrored: { env: !!params.mirror_credentials, auth: !!params.mirror_credentials,
          model_inherited: false, voice: false },
      });
    }
    case 'profiles.configure': {
      const p = profiles.get(params.profile || params.name);
      if (!p) return err(4064, 'profile unavailable');
      const applied = {};
      if (params.ui_meta) {
        let conflict = null;
        for (const [k, v] of Object.entries(params.ui_meta)) {
          const expect = params.ui_meta_expected_revisions && params.ui_meta_expected_revisions[k];
          if (expect != null && (p.ui_meta_revisions[k] || 0) !== expect) {
            (applied.ui_meta_conflicts ||= {})[k] = { expected: expect, actual: p.ui_meta_revisions[k] || 0 };
            conflict = true;
          }
        }
        if (!conflict) {
          for (const [k, v] of Object.entries(params.ui_meta)) {
            p.ui_meta_revisions[k] = (p.ui_meta_revisions[k] || 0) + 1;
            if (v === null) delete p.ui_meta[k]; else p.ui_meta[k] = v;
          }
          applied.ui_meta = true;
          applied.ui_meta_revisions = { ...p.ui_meta_revisions };
          if (applied.ui_meta_conflicts) applied.ui_meta = false;
        } else applied.ui_meta = false;
      }
      if (params.soul != null) { p.soul = params.soul; applied.soul = true; }
      if (params.description != null) { p.description = params.description; applied.description = true; }
      if (params.disabled_skills != null) { p.disabled_skills = [...params.disabled_skills]; applied.skills = true; }
      if (params.enabled_toolsets != null) { p.enabled_toolsets = [...params.enabled_toolsets]; applied.toolsets = true; }
      if (params.enabled_mcp_servers != null) { p.enabled_mcp_servers = [...params.enabled_mcp_servers]; applied.mcp_servers = true; }
      let confirm_required, confirm_message;
      if ((params.model || params.provider) && guardedModels.has(params.model || '') &&
          !(params.confirm_expensive_model === true || params.confirm_expensive_model === 'true')) {
        confirm_required = true;
        confirm_message = `model "${params.model}" requires confirmation`;
      } else if (params.model != null || params.provider != null) {
        if (params.model != null) p.model = params.model;
        if (params.provider != null) p.provider = params.provider;
        applied.model = true;
      }
      const result = { ok: Object.values(applied).every(v => v !== false), applied };
      if (confirm_required) { result.confirm_required = true; result.confirm_message = confirm_message; result.ok = false; }
      return ok(result);
    }
    case 'config.set': {
      const p = profiles.get(params.profile);
      if (!p) return err(4064, 'profile unavailable');
      if (params.key !== 'approvals.mode' || !['manual', 'smart', 'off'].includes(params.value)) {
        return err(4000, 'unknown config key');
      }
      p.config['approvals.mode'] = params.value;
      return ok({ ok: true, key: params.key, value: params.value });
    }
    case 'model.save_key': {
      const slug = (params.slug || '').trim();
      if (!slug || !(params.api_key || '').trim()) return err(4001, 'slug and api_key are required');
      if (!KNOWN_API_KEY_SLUGS.has(slug)) return err(4002, `unknown provider: ${slug}`);
      return ok({ slug, authenticated: true });
    }
    case 'session.create': {
      const sess = {
        runtime: `rt-${++runtimeSeq}`, stored: `st-${++storedSeq}`,
        profile: params.profile || '', title: params.title || '', hidden: !!params.hidden,
        transcript: (params.messages || []).map(m => ({ role: m.role, text: m.text || '', row_id: ++rowSeq, timestamp: Date.now() / 1000 })),
        events: [], seq: 0, live: true, closed: false, clients: [ws],
      };
      sessions.set(sess.runtime, sess);
      return ok({ session_id: sess.runtime, stored_session_id: sess.stored,
        message_count: sess.transcript.length, messages: sess.transcript, info: { title: sess.title } });
    }
    case 'session.list': {
      const rows = [...sessions.values()]
        .filter(s => !s.closed && (!params.title || s.title === params.title) &&
          (!params.profile || s.profile === params.profile) &&
          (params.include_hidden || !s.hidden))
        .map(s => ({ id: s.stored, resolved_id: s.stored, title: s.title, preview: '',
          started_at: 0, message_count: s.transcript.length, source: 'chat' }));
      return ok({ sessions: rows });
    }
    case 'session.resume': {
      if (flags.has('resume-fail')) return err(4001, 'session not found');
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      sess.live = true;
      (sess.clients ||= []).push(ws);
      return ok(snapshot(sess));
    }
    case 'session.title': {
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      if (params.title != null) sess.title = params.title;
      return ok({ title: sess.title });
    }
    case 'session.history': {
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      return ok({ count: sess.transcript.length, messages: sess.transcript });
    }
    case 'session.events.since': {
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      const last = params.last_seen || 0;
      return ok({
        events: sess.events.filter(e => e.seq > last), latest_seq: sess.seq,
        truncated: false, epoch: replayEpoch, open_requests: [],
      });
    }
    case 'session.interrupt': {
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      const turn = liveTurns.get(sess.runtime);
      if (!turn) return ok({ status: 'not_interrupted' });
      for (const t of turn.timers) clearTimeout(t);
      liveTurns.delete(sess.runtime);
      emitComplete(sess, 'interrupted', turn.userRowId ?? null);
      return ok({ status: 'interrupted' });
    }
    case 'session.close': {
      const sess = findSession(params);
      if (!sess) return ok({ closed: false });
      sess.live = false;
      return ok({ closed: true });
    }
    case 'session.delete': {
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      if (sess.live) return err(4023, 'session is live');
      sess.closed = true;
      sessions.delete(sess.runtime);
      return ok({ deleted: sess.stored });
    }
    case 'prompt.submit': {
      const sess = findSession(params);
      if (!sess) return err(4001, 'session not found');
      if (flags.has('drop-after-submit')) {
        promptSubmitDrops += 1;
        log({ dir: 'submit-drop', promptSubmitDrops });
        ws.close();
        return;
      }
      if (liveTurns.has(sess.runtime) || flags.has('queued')) {
        return ok({ status: 'queued' });
      }
      if (flags.has('queued-stream')) {
        // Submit returns queued (our prompt is NOT the running turn) yet the
        // session still streams another turn's delta+complete — the client
        // must surface those as session-scoped, never as our turn's delta.
        const foreignRow = ++rowSeq;
        sess.transcript.push({ role: 'user', text: params.text || '', row_id: foreignRow, timestamp: Date.now() / 1000 });
        setTimeout(() => {
          pushEvent(sess, 'message.delta', { text: 'foreign turn delta' });
          emitComplete(sess, 'complete', 900001);
        }, 30);
        return ok({ status: 'queued' });
      }
      const userRowId = ++rowSeq;
      sess.transcript.push({ role: 'user', text: params.text || '', row_id: userRowId, timestamp: Date.now() / 1000 });
      if (flags.has('complete-before-response')) {
        // Terminal evidence lands BEFORE the submit response carries the
        // row id — the client must buffer and pair on response arrival.
        runTurn(sess, userRowId, params.text);
        const turn = liveTurns.get(sess.runtime);
        if (turn) turn.userRowId = userRowId;
        setTimeout(() => {
          sendFrame(ws, { jsonrpc: '2.0', id, result: { status: 'streaming', user_row_id: userRowId } });
        }, 120);
        return; // result frame deliberately delayed past message.complete
      }
      runTurn(sess, userRowId, params.text);
      const turn = liveTurns.get(sess.runtime);
      if (turn) turn.userRowId = userRowId;
      if (flags.has('submit-noresult-landed')) return; // landed, response lost
      return ok({ status: 'streaming', user_row_id: userRowId });
    }
    case 'approval.pending': return ok({ approvals: [] });
    case 'approval.received': return ok({ acknowledged: true });
    case 'approval.respond': return ok({ resolved: 1 });
    case 'clarify.lock': return ok({ status: 'ok', remaining: [] });
    case 'request.answer': return ok({ status: 'ok' });
    default: return err(-32601, 'unknown method');
  }
}

const server = http.createServer();
const wss = new WebSocketServer({
  noServer: true,
  verifyClient: (info, cb) => {
    if (flags.has('HTTP401')) {
      upgradeAttempts += 1;
      log({ dir: 'http-reject', status: 401, upgradeAttempts });
      return cb(false, 401, 'Unauthorized');
    }
    if (flags.has('DIAL-UNAVAILABLE')
        || (flags.has('DIAL-UNAVAILABLE-ONCE') && upgradeAttempts === 0)
        || (flags.has('RECONNECT-DIAL-UNAVAILABLE') && connCount >= 1)) {
      upgradeAttempts += 1;
      log({ dir: 'http-reject', status: 503, upgradeAttempts });
      return cb(false, 503, 'Service Unavailable');
    }
    cb(true);
  },
});
let connCount = 0;
let firstWs = null;
server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
wss.on('connection', ws => {
  connCount++;
  const myConn = connCount;
  if (flags.has('close-on-second-conn') && myConn === 1) firstWs = ws;
  if (flags.has('close-on-second-conn') && myConn >= 2 && firstWs) {
    // Old-socket teardown arriving AFTER the new conn is live — the client's
    // stale reader must not disturb current state.
    const old = firstWs; firstWs = null;
    setTimeout(() => {
      if (flags.has('WS-CLOSE4401')) {
        wsCloseAuthRejects += 1;
        log({ dir: 'ws-close', code: 4401, wsCloseAuthRejects });
        old.close(4401, 'unauthorized');
      } else {
        old.close();
      }
    }, 60);
  }
  ws.on('message', raw => {
    let frame;
    try { frame = JSON.parse(raw.toString()); } catch { return; }
    log({ dir: 'in', frame });
    if (frame.method === 'gateway.ping') {
      return sendFrame(ws, { jsonrpc: '2.0', id: frame.id, result: { ok: true } });
    }
    if (frame.method) return handleRpc(ws, frame);
    // response frame to a server→client request (or stray)
    log({ dir: 'in-response', frame });
  });
  const epoch = flags.has('epoch-bump') ? ++replayEpoch : replayEpoch;
  sendFrame(ws, { jsonrpc: '2.0', method: 'event',
    params: { type: 'gateway.ready', payload: { skin: {}, change_events: true, heartbeat: true, replay_epoch: epoch } } });
  if (flags.has('ping')) {
    sendFrame(ws, { jsonrpc: '2.0', id: `srv-ping-${++srqSeq}`, method: 'gateway.ping', params: {} });
  }
  if (flags.has('WS-CLOSE4401-ONCE') && myConn === 1) {
    wsCloseAuthRejects += 1;
    log({ dir: 'ws-close', code: 4401, wsCloseAuthRejects });
    setTimeout(() => ws.close(4401, 'unauthorized'), 20);
  }
  if (flags.has('WS-CLOSE4403')) {
    wsCloseGuardRejects += 1;
    log({ dir: 'ws-close', code: 4403, wsCloseGuardRejects });
    setTimeout(() => ws.close(4403, 'host guard rejected'), 20);
  } else if (flags.has('READY-HANG') || (flags.has('RECONNECT-READY-HANG') && myConn > 1)) {
    readyHangSockets += 1;
    log({ dir: 'ready-hang', readyHangSockets });
  }
  if (flags.has('drop-once') && myConn === 1) {
    // First connection drops shortly after ready — exercises the client's
    // automatic reconnect + conversation resync path.
    setTimeout(() => ws.close(), 250);
  }
});

const port = Number(process.env.HERMES_FIXTURE_PORT || 0);
server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ port: server.address().port }));
});
