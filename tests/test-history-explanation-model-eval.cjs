'use strict';
// Local HTTP fixture only. Never calls the official provider or reads personal data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const cp = require('node:child_process');
const evalModel = require('../scripts/history-explanation-model-eval.cjs');
const root = path.resolve(__dirname, '..');
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/history-explanation.json')));
const task = fixture.tasks.find(t => t.id === 'direct-tune');
const copy = value => JSON.parse(JSON.stringify(value));
const scratch = path.join(root, '.amp/in');
fs.mkdirSync(scratch, {recursive: true});
const dir = fs.mkdtempSync(path.join(scratch, 'history-model-test-'));
const tests = [];
const usage = {prompt_tokens: 12, completion_tokens: 8, total_tokens: 20};
function answer(text = '同一请求只写入一次。', citations = [{sessionId: 'dt-s1', messageId: 'dt-m1', quote: '只产生一次写入效果'}]) {
  return JSON.stringify({kind: citations.length ? 'explanation' : 'no-result', text, citations});
}
function completion(content = answer(), finishReason = 'stop', calls, reportedUsage = usage) {
  return {choices: [{finish_reason: finishReason, message: {role: 'assistant', content,
    ...(calls ? {tool_calls: calls} : {}), reasoning_content: 'REASONING_MUST_NOT_BE_STORED'}}],
  ...(reportedUsage === undefined ? {} : {usage: reportedUsage})};
}
function tool(name, args, id = 'call_1') {
  return {id, type: 'function', function: {name, arguments: typeof args === 'string' ? args : JSON.stringify(args)}};
}
async function mock(handler, action, key = '') {
  const requests = [], sockets = new Set();
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', data => { body += data; });
    request.on('end', () => {
      const record = {body: JSON.parse(body), authorization: request.headers.authorization};
      requests.push(record);
      Promise.resolve().then(() => handler(record, requests.length, response)).then(result => {
        if (result === undefined || response.destroyed) return;
        response.statusCode = result.status ?? 200;
        response.setHeader('Content-Type', 'application/json');
        response.end(result.raw ?? JSON.stringify(result.data ?? result));
      }).catch(() => { response.statusCode = 500; response.end('{}'); });
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    return await action(evalModel.createLoopbackTransport(`http://127.0.0.1:${server.address().port}/chat/completions`, key), requests);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}
async function test(name, action) { await action(); tests.push(name); }
async function main() {
  try {
    await test('CLI defaults are dry-run, tune only, strict fixed endpoint, bounded repeats', async () => {
      const settings = evalModel.options([]);
      assert.equal(settings.execute, false); assert.equal(settings.split, 'tune');
      assert.equal(settings.maxRequests, 144); assert.equal(settings.maxTokens, 150000);
      const configured = evalModel.options(['--execute', '--max-requests=9', '--max-total-tokens=77']);
      assert.equal(configured.execute, true); assert.equal(configured.maxRequests, 9); assert.equal(configured.maxTokens, 77);
      assert.equal(evalModel.makePlan(fixture, settings).length, 18);
      assert.equal(evalModel.makePlan(fixture, {...settings, split: 'holdout'}).length, 54);
      assert.equal(evalModel.makePlan(fixture, {...settings, split: 'holdout', variants: ['C']}).length, 18);
      assert.throws(() => evalModel.options(['--url=http://127.0.0.1/']));
      assert.throws(() => evalModel.options(['--resume']));
      assert.throws(() => evalModel.options(['--max-requests=0']));
      assert.throws(() => evalModel.options(['--variants=A,A']));
      assert.throws(() => evalModel.options(['--run=../escape']));
      assert.throws(() => evalModel.createLoopbackTransport('https://api.deepseek.com/chat/completions'));
      assert.throws(() => evalModel.createLoopbackTransport('http://localhost:1234/'));
      assert.throws(() => evalModel.createLoopbackTransport('http://127.0.0.1@evil.invalid/'));
    });
    await test('A/B send only selection, project, delivered evidence; gold metadata cannot affect payload', async () => {
      for (const variant of ['A', 'B']) {
        const sent = [];
        await mock(record => { sent.push(record.body); return completion(); }, async transport => {
          const poisoned = copy(task);
          poisoned.expected = {facts: [{id: 'GOLD_ONLY_FACT', text: 'GOLD_ONLY_FACT', evidence: []}], sourceIds: [], answer: 'GOLD_ONLY_ANSWER'};
          poisoned.category = 'GOLD_ONLY_CATEGORY'; poisoned.split = 'GOLD_ONLY_SPLIT'; poisoned.id = 'GOLD_ONLY_ID';
          poisoned.forbiddenInferences = ['GOLD_ONLY_FORBIDDEN'];
          if (variant === 'B') poisoned.manualSelection = ['GOLD_ONLY_MANUAL'];
          const first = await evalModel.runTrial(task, variant, {transport});
          const second = await evalModel.runTrial(poisoned, variant, {transport});
          assert.equal(first.state, 'completed'); assert.equal(second.state, 'completed');
          assert.deepEqual(sent[0], sent[1]);
          const payload = JSON.parse(sent[0].messages[1].content);
          assert.deepEqual(Object.keys(payload).sort(), ['evidence', 'project', 'selection']);
          assert.equal(payload.evidence.items.length, 1);
          const wire = JSON.stringify(sent);
          assert(!wire.includes('GOLD_ONLY')); assert(!wire.includes('dt-out'));
          for (const banned of ['expected', 'manualSelection', 'category', 'split', 'allowedScope', 'history']) assert(!Object.hasOwn(payload, banned));
          assert.equal(sent[0].thinking.type, 'disabled'); assert.equal(sent[0].temperature, 0);
          assert.equal(sent[0].max_tokens, 800); assert.equal(sent[0].stream, false);
          assert.equal(sent[0].tool_choice, 'none'); assert.equal(sent[0].tools, undefined);
          assert.deepEqual(sent[0].response_format, {type: 'json_object'});
          assert.equal(first.metrics.realModelRequests, 1);
        });
      }
    });
    await test('C chooses real tools and receives exact tool_call_id results before its answer', async () => {
      await mock((record, index) => {
        if (index === 1) {
          const initial = JSON.parse(record.body.messages[1].content);
          assert.deepEqual(initial.evidence.items, []);
          return completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas 幂等'})]);
        }
        if (index === 2) {
          const message = record.body.messages.at(-1);
          assert.equal(message.role, 'tool'); assert.equal(message.tool_call_id, 'call_1');
          assert.equal(JSON.parse(message.content).items[0].messageId, 'dt-m1');
          return completion(null, 'tool_calls', [tool('memory_read', {messageIds: ['dt-m1']}, 'call_2')]);
        }
        const message = record.body.messages.at(-1);
        assert.equal(message.tool_call_id, 'call_2');
        assert.equal(JSON.parse(message.content).items[0].textTruncated, undefined);
        return completion();
      }, async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'C', {transport});
        assert.equal(result.state, 'completed'); assert.equal(requests.length, 3);
        assert.deepEqual(result.trace.map(t => t.name), ['memory.search', 'memory.read']);
        assert.equal(result.metrics.resultItems, 2); assert.equal(result.metrics.toolCalls, 2);
        assert.equal(result.metrics.actualTokens, 60);
        assert.equal(result.assessment.exactQuotesDelivered, true);
        const saved = JSON.stringify(result);
        assert(!saved.includes('reasoning_content')); assert(!saved.includes('REASONING_MUST_NOT_BE_STORED'));
        for (const turn of result.turns) assert.deepEqual(Object.keys(turn.assistant).sort(), turn.assistant.tool_calls ? ['content', 'role', 'tool_calls'] : ['content', 'role']);
      });
    });
    await test('fourth round explicitly disables tools; compliant final answer is accepted', async () => {
      await mock((record, index) => {
        if (index < 4) return completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas 幂等'}, `round_${index}`)]);
        assert.equal(record.body.tool_choice, 'none'); assert.equal(record.body.tools, undefined);
        return completion();
      }, async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'C', {transport});
        assert.equal(result.state, 'completed'); assert.equal(requests.length, 4);
        assert.equal(result.metrics.toolCalls, 3);
      });
    });
    await test('noncompliant final tool request is terminal and is never executed', async () => {
      await mock((record, index) => completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas'}, `r${index}`)]), async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'C', {transport});
        assert.equal(result.state, 'tools_disabled'); assert.equal(requests.length, 4);
        assert.equal(result.metrics.toolCalls, 3); assert.equal(result.released, true);
      });
    });
    await test('429 never retries and error bodies never enter artifacts', async () => {
      const secret = 'TEST_KEY_NEVER_ON_DISK';
      await mock(() => ({status: 429, data: {error: secret}}), async (transport, requests) => {
        const budget = evalModel.newBudget();
        const result = await evalModel.runTrial(task, 'A', {transport, budget});
        assert.equal(result.state, 'http_429'); assert.equal(requests.length, 1);
        assert.equal(result.metrics.actualTokens, null); assert.equal(budget.stopReason, 'usage_unknown');
        assert(!JSON.stringify(result).includes(secret));
      }, secret);
    });
    await test('real deadline aborts a stalled request without retry', async () => {
      let closed;
      const closedPromise = new Promise(resolve => { closed = resolve; });
      await mock((record, index, response) => { response.on('close', closed); return undefined; }, async (transport, requests) => {
        const start = performance.now();
        const result = await evalModel.runTrial(task, 'A', {transport, limits: {...evalModel.LIMITS, maxDurationMs: 150}});
        assert.equal(result.state, 'deadline_exceeded'); assert.equal(requests.length, 1);
        assert.equal(result.released, true); assert(performance.now() - start < 1500);
        await Promise.race([closedPromise, new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('request did not abort')), 1000); closedPromise.then(() => { clearTimeout(timer); resolve(); }); })]);
      });
      assert.equal(await closedPromise, undefined);
    });
    await test('deadline spans all model turns rather than restarting per request', async () => {
      await mock(async (record, index) => {
        await new Promise(resolve => setTimeout(resolve, 80));
        return index === 1 ? completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas'})]) : completion();
      }, async transport => {
        const result = await evalModel.runTrial(task, 'C', {transport, limits: {...evalModel.LIMITS, maxDurationMs: 130}});
        assert.equal(result.state, 'deadline_exceeded'); assert.equal(result.turns.length, 2);
      });
    });
    await test('malformed JSON, schema, tool names, arguments and duplicate IDs terminate', async () => {
      const cases = [
        [{raw: '{broken'}, 'malformed_response_json'],
        [completion('{broken'), 'malformed_answer_json'],
        [completion(JSON.stringify({kind: 'explanation', text: 'x', citations: [], extra: true})), 'invalid_answer_schema'],
        [completion(null, 'tool_calls', [tool('memory_search', '{broken')]), 'malformed_tool_arguments'],
        [completion(null, 'tool_calls', [tool('memory_search', null)]), 'invalid_arguments'],
        [completion(null, 'tool_calls', [tool('memory_search', [])]), 'invalid_arguments'],
        [completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas', expected: 'denied'})]), 'invalid_arguments'],
        [completion(null, 'tool_calls', [tool('memory_read', {messageIds: ['dt-m1']})]), 'read_without_search'],
        [completion(null, 'tool_calls', [tool('read_config', {})]), 'tool_denied'],
        [completion(null, 'tool_calls', [tool('constructor', {})]), 'tool_denied'],
        [completion(null, 'tool_calls', [tool('__proto__', {})]), 'tool_denied'],
        [completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas'}), tool('memory_search', {query: 'Atlas'})]), 'duplicate_tool_call_id']
      ];
      for (const [reply, state] of cases) await mock(() => reply, async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'C', {transport});
        assert.equal(result.state, state); assert.equal(requests.length, 1); assert.equal(result.released, true);
      });
    });
    await test('length truncation and tool result truncation are recorded truthfully', async () => {
      await mock(() => completion('{"kind":', 'length'), async transport => {
        const result = await evalModel.runTrial(task, 'A', {transport});
        assert.equal(result.state, 'model_output_truncated'); assert.equal(result.output, null);
        assert.equal(result.turns[0].finishReason, 'length');
      });
      await mock(() => completion(answer('缺少完整证据。', [])), async transport => {
        const result = await evalModel.runTrial(task, 'B', {transport, limits: {...evalModel.LIMITS, excerptChars: 3}});
        assert.equal(result.evidenceTruncated, true);
        assert.equal(result.delivered[0].textTruncated, true);
      });
    });
    await test('host rejects fabricated and unseen citations while retaining the original answer', async () => {
      for (const citations of [
        [{sessionId: 'fake', messageId: 'fake', quote: 'fake'}],
        [{sessionId: 'dt-s1', messageId: 'dt-m1', quote: 'NOT_DELIVERED'}]
      ]) await mock(() => completion(answer('x', citations)), async transport => {
        const result = await evalModel.runTrial(task, 'B', {transport});
        assert.equal(result.state, 'citation_check_failed'); assert(result.output);
        assert.equal(result.assessment.exactQuotesDelivered, false);
      });
    });
    await test('missing usage permits current final answer but stops all further sending', async () => {
      await mock(() => ({choices: completion().choices}), async (transport, requests) => {
        const budget = evalModel.newBudget();
        const result = await evalModel.runTrial(task, 'A', {transport, budget});
        assert.equal(result.state, 'completed'); assert.equal(result.metrics.actualTokens, null);
        assert.equal(result.turns[0].usage.status, 'unknown'); assert.equal(budget.stopReason, 'usage_unknown');
        const next = await evalModel.runTrial(task, 'A', {transport, budget});
        assert.equal(next.state, 'usage_unknown'); assert.equal(requests.length, 1);
      });
      await mock(() => ({choices: completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas'})]).choices}), async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'C', {transport});
        assert.equal(result.state, 'usage_unknown'); assert.equal(requests.length, 1); assert.equal(result.metrics.toolCalls, 0);
      });
    });
    await test('global request/token caps stop between requests using reported actual totals', async () => {
      for (const options of [{maxRequests: 1}, {maxTokens: 20}]) await mock(() => completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas'})]), async (transport, requests) => {
        const budget = evalModel.newBudget(options);
        const result = await evalModel.runTrial(task, 'C', {transport, budget});
        assert.equal(result.state, options.maxRequests ? 'global_request_budget_exhausted' : 'global_token_budget_exhausted');
        assert.equal(requests.length, 1); assert.equal(budget.knownTotalTokens, 20);
      });
    });
    await test('cumulative item/byte/tool budgets stop without another model request', async () => {
      for (const [limits, state] of [
        [{maxResultItems: 1}, 'item_budget_exhausted'],
        [{maxToolResultBytes: 1}, 'byte_budget_exhausted'],
        [{maxToolCalls: 1}, 'tool_budget_exhausted']
      ]) await mock((record, index) => completion(null, 'tool_calls', [tool('memory_search', {query: 'Atlas'}, `r${index}`)]), async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'C', {transport, limits: {...evalModel.LIMITS, ...limits}});
        assert.equal(result.state, state); assert(requests.length <= 2);
      });
    });
    await test('keys and reasoning never reach serialized task artifacts', async () => {
      const secret = 'TEST_ENV_KEY_NOT_SAVED';
      await mock(() => completion(answer(secret, [])), async (transport, requests) => {
        const result = await evalModel.runTrial(task, 'A', {transport});
        assert.equal(requests[0].authorization, `Bearer ${secret}`);
        const artifact = path.join(dir, 'secret-check.json');
        fs.writeFileSync(artifact, JSON.stringify(result));
        const bytes = fs.readFileSync(artifact, 'utf8');
        assert(!bytes.includes(secret)); assert(!bytes.includes('reasoning_content'));
        assert(!bytes.includes('REASONING_MUST_NOT_BE_STORED')); assert(bytes.includes('[REDACTED]'));
      }, secret);
    });
    await test('Unicode-escaped provider echoes are scrubbed after outer and nested JSON decoding', async () => {
      const secret = 'TEST_ESCAPED_KEY_NOT_SAVED';
      const escaped = Array.from(secret, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('');
      const outerEscaped = JSON.stringify(completion(answer(secret, []))).split(secret).join(escaped);
      const nestedEscaped = JSON.stringify(completion(answer(escaped, [])));
      for (const raw of [outerEscaped, nestedEscaped]) await mock(() => ({raw}), async transport => {
        const result = await evalModel.runTrial(task, 'A', {transport});
        assert.equal(result.state, 'completed');
        assert.equal(result.output.text, '[REDACTED]');
        const artifact = path.join(dir, 'escaped-secret-check.json');
        fs.writeFileSync(artifact, JSON.stringify(result));
        const saved = fs.readFileSync(artifact, 'utf8');
        assert(!saved.includes(secret)); assert(!saved.includes(escaped));
        assert(!JSON.stringify(JSON.parse(result.turns[0].assistant.content)).includes(secret));
      }, secret);
      await mock((record, index) => index === 1
        ? completion(null, 'tool_calls', [tool('memory_search', JSON.stringify({query: secret}).split(secret).join(escaped))])
        : completion(answer('未找到相关证据。', [])), async transport => {
        const result = await evalModel.runTrial(task, 'C', {transport});
        assert.equal(result.state, 'completed');
        assert.equal(result.trace[0].args.query, '[REDACTED]');
        assert(!JSON.stringify(result).includes(secret));
        assert(!JSON.stringify(result).includes(escaped));
      }, secret);
    });
    await test('blinded review contains standard facts with null scores and a separate variant key', async () => {
      const rows = ['A', 'B', 'C'].map(variant => ({taskId: task.id, variant, repeat: 1, output: JSON.parse(answer())}));
      const blind = evalModel.blindPackage(fixture, rows);
      assert.equal(blind.review.length, 3); assert.equal(blind.key.length, 3);
      for (const review of blind.review) {
        assert.deepEqual(review.reference.facts, task.expected.facts);
        assert.deepEqual(review.allowedScope, task.allowedScope);
        assert.deepEqual(review.sources, task.history.filter(source => task.allowedScope.messageIds.includes(source.messageId))
          .map(({sessionId, messageId, project, at, text, source}) => ({sessionId, messageId, project, at, text, source})));
        assert(!JSON.stringify(review.sources).includes('dt-out'));
        assert(Object.values(review.score).every(v => v === null));
        assert.equal(review.variant, undefined); assert.equal(review.repeat, undefined);
        assert.equal(review.taskId, undefined); assert.equal(review.category, undefined); assert.equal(review.split, undefined);
        assert(blind.key.some(key => key.reviewId === review.reviewId));
      }
      assert.deepEqual(blind.review[0].sources, blind.review[1].sources);
      for (const original of fixture.tasks) {
        const review = evalModel.blindPackage(fixture, [{taskId: original.id, variant: 'C', repeat: 1, output: null}]).review[0];
        const permitted = original.history.filter(source => original.allowedScope.sessionIds.includes(source.sessionId)
          && original.allowedScope.messageIds.includes(source.messageId) && original.allowedScope.sources.includes(source.source));
        assert.equal(review.sources.length, permitted.length);
        assert.deepEqual(review.allowedScope, original.allowedScope);
        for (const source of review.sources) {
          assert.deepEqual(Object.keys(source).sort(), ['at', 'messageId', 'project', 'sessionId', 'source', 'text']);
          assert.deepEqual(source, Object.fromEntries(Object.keys(source).map(key => [key, permitted.find(row => row.messageId === source.messageId)[key]])));
        }
      }
    });
    await test('dry-run CLI freezes fixture/driver/dependency/parameters and refuses to overwrite', async () => {
      const runName = `model-test-${process.pid}-${Date.now()}`;
      const runDir = path.join(scratch, 'history-explanation-eval', runName);
      try {
        const args = ['scripts/history-explanation-model-eval.cjs', '--split=tune', '--variants=A,B', `--run=${runName}`];
        const child = cp.spawnSync(process.execPath, args, {cwd: root, encoding: 'utf8', windowsHide: true,
          env: {...process.env, DEEPSEEK_API_KEY: 'TEST_ENV_SECRET_DRY_RUN'}});
        assert.equal(child.status, 0, child.stderr);
        const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json')));
        assert.equal(summary.mode, 'dry-run'); assert.equal(summary.budget.requests, 0);
        assert.equal(summary.plannedTrials, 12); assert.equal(summary.completedTrials, 0);
        const freeze = JSON.parse(fs.readFileSync(path.join(runDir, 'freeze.json')));
        assert.deepEqual(Object.keys(freeze.hashes).sort(), ['driver.cjs', 'fixture.json', 'history-explanation-eval.cjs', 'parameters.json']);
        for (const name of Object.keys(freeze.hashes)) {
          const buffer = fs.readFileSync(path.join(runDir, name));
          assert.equal(require('node:crypto').createHash('sha256').update(buffer).digest('hex'), freeze.hashes[name]);
          assert(!buffer.includes(Buffer.from('TEST_ENV_SECRET_DRY_RUN')));
        }
        const again = cp.spawnSync(process.execPath, args, {cwd: root, encoding: 'utf8', windowsHide: true});
        assert.notEqual(again.status, 0);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, 'freeze.json'))), freeze);
      } finally { fs.rmSync(runDir, {recursive: true, force: true}); }
    });
    console.log(JSON.stringify({passed: tests.length, tests, network: 'loopback-only', realProviderRequests: 0}));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
