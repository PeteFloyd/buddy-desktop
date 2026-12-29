import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => part?.text ?? '').join('\n');
  return JSON.stringify(content ?? null);
}

// MCP may append a warning after its JSON text block. Decode the first complete
// JSON value without discarding the original message retained as evidence.
function decode(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { /* It may contain text blocks. */ }
  const start = value.search(/[\[{]/u);
  if (start < 0) return value;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < value.length; index++) {
    const char = value[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') {
      if (--depth === 0) {
        try { return JSON.parse(value.slice(start, index + 1)); } catch { return value; }
      }
    }
  }
  return value;
}

function field(value, key) {
  const parsed = decode(value);
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  if (Object.hasOwn(parsed, key)) return parsed[key];
  for (const child of Object.values(parsed)) {
    const found = field(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function validate(value, schema, path = 'args') {
  if (schema === false) throw new Error(`${path} is forbidden by incoming schema`);
  if (!schema || typeof schema !== 'object') return;
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) throw new Error(`${path} differs from incoming const`);
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) throw new Error(`${path} is not in incoming enum`);
  if (schema.anyOf || schema.oneOf) {
    const options = schema.anyOf ?? schema.oneOf;
    const matches = options.filter(option => {
      try { validate(value, option, path); return true; } catch { return false; }
    }).length;
    if (matches === 0 || (schema.oneOf && matches !== 1)) throw new Error(`${path} does not match incoming alternatives`);
  }
  for (const part of schema.allOf ?? []) validate(value, part, path);
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (types.length && !types.includes(actual) && !(actual === 'number' && Number.isInteger(value) && types.includes('integer'))) {
    throw new Error(`${path} must have incoming type ${types.join('|')}`);
  }
  if (actual === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} required by incoming schema`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (schema.properties?.[key] !== undefined) validate(child, schema.properties[key], `${path}.${key}`);
      else if (schema.additionalProperties === false) throw new Error(`${path}.${key} not in incoming schema`);
      else if (typeof schema.additionalProperties === 'object') validate(child, schema.additionalProperties, `${path}.${key}`);
    }
  } else if (actual === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(`${path} has too few items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(`${path} has too many items`);
    value.forEach((item, index) => validate(item, schema.items, `${path}[${index}]`));
  } else if (actual === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) throw new Error(`${path} is too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) throw new Error(`${path} is too long`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) throw new Error(`${path} does not match incoming pattern`);
  } else if (actual === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(`${path} is below incoming minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(`${path} is above incoming maximum`);
  }
}

function resolveArgs(value, jobId) {
  if (value === '$jobId') {
    if (!jobId) throw new Error('No real sync_start jobId has been received in this plan');
    return jobId;
  }
  if (Array.isArray(value)) return value.map(item => resolveArgs(item, jobId));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolveArgs(child, jobId)]));
  return value;
}

function sendCompletion(res, body, { content = null, toolCall }, model) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const reason = toolCall ? 'tool_calls' : 'stop';
  if (body.stream === true) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    const chunk = (delta, finishReason = null) => res.write(`data: ${JSON.stringify({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
    chunk({ role: 'assistant', content: '' });
    if (toolCall) {
      chunk({ tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: { name: toolCall.function.name, arguments: '' } }] });
      chunk({ tool_calls: [{ index: 0, function: { arguments: toolCall.function.arguments } }] });
    } else chunk({ content });
    chunk({}, reason);
    res.end('data: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCall ? { tool_calls: [toolCall] } : {}) }, finish_reason: reason }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
  }
}

export function createModelController({ record, redact, model }) {
  let plan = null;
  const ids = new Set();
  const snapshot = () => plan === null ? null : redact({
    id: plan.id, status: plan.status, completed: plan.status === 'completed', failed: plan.status === 'failed',
    expectedModel: model, step: plan.step, totalSteps: plan.steps.length, results: plan.results, requests: plan.requests,
    ...(plan.error ? { error: plan.error } : {}),
  });
  function install(input) {
    if (plan && !['completed', 'failed'].includes(plan.status)) throw new Error(`Plan ${plan.id} is still active`);
    if (!input || typeof input.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u.test(input.id)) throw new Error('Plan id must be a short, unique identifier');
    if (ids.has(input.id)) throw new Error('Plan id already used');
    if (!Array.isArray(input.steps)) throw new Error('Plan steps must be an array');
    const steps = input.steps.map(step => {
      if (!step || typeof step.match !== 'string' || step.match === '') throw new Error('Each step needs an incoming tool name or suffix');
      if (step.args !== undefined && (!step.args || typeof step.args !== 'object' || Array.isArray(step.args))) throw new Error('Step args must be an object');
      if (step.until !== undefined && step.until !== 'terminal') throw new Error('Only until:terminal is supported');
      if (step.until && !/(?:^|__)sync_status$/u.test(step.match)) throw new Error('until:terminal is only for sync_status');
      if (step.maxCalls !== undefined && (!Number.isInteger(step.maxCalls) || step.maxCalls < 1 || step.maxCalls > 1200)) throw new Error('maxCalls must be 1..1200');
      return structuredClone({ ...step, args: step.args ?? {} });
    });
    if (input.answer !== undefined && typeof input.answer !== 'string') throw new Error('answer must be a string');
    ids.add(input.id);
    plan = { id: input.id, steps, answer: input.answer ?? '', status: 'pending', step: 0, results: [], requests: [], pending: null, calls: 0, jobId: undefined, controller: new AbortController() };
    record('model-plan', { id: plan.id, steps });
    return snapshot();
  }
  const fail = (current, message) => {
    current.status = 'failed';
    current.error = message;
    record('model-plan-failed', { id: current.id, step: current.step, error: message });
  };
  function abort(reason = 'Stopped by validation runner') {
    if (typeof reason !== 'string' || reason.trim() === '') throw new Error('Abort reason must be nonempty');
    if (plan && !['completed', 'failed'].includes(plan.status)) {
      fail(plan, `Aborted: ${reason}`);
      plan.controller.abort();
    }
    return snapshot();
  }
  async function handle(body, res) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const userText = textOf(messages.findLast(message => message.role === 'user')?.content);
    // The shipped first-prompt title provider forwards the original user text,
    // including our id. Identify its actual system instruction and JSON frame.
    const titleRequest = !(body.tools?.length > 0)
      && userText.startsWith('Generate the session title from this JSON array of human messages:\n');
    const current = plan;
    record('model-input-summary', {
      id: current?.id,
      toolCount: body.tools?.length ?? 0,
      messages: messages.map(message => {
        const content = textOf(message.content);
        return { role: message.role, characters: content.length, prefix: content.slice(0, 180), containsPlanId: current ? content.includes(current.id) : false };
      }),
    });
    // Host reminders use user roles after the human prompt; they must not hide the current scenario.
    const requested = current && messages.some(message => message.role === 'user' && textOf(message.content).includes(`[${current.id}]`));
    if (body.model !== model) {
      // Do not turn a wrong default into a response labelled with the expected fixture model.
      // Unknown model strings are untrusted; retain a fixed reason without echoing their contents.
      record('model-rejected', { id: requested ? current.id : undefined, reason: body.model === undefined ? 'missing_model' : 'unexpected_model', titleRequest });
      if (requested && !titleRequest && !['completed', 'failed'].includes(current.status)) fail(current, 'Incoming model does not match the controlled model catalog');
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'model_not_found', message: 'Requested model is not in the controlled model catalog' } }));
      return;
    }
    if (titleRequest || !current || !requested) {
      record('model-auxiliary', { model: body.model, planned: false, titleRequest });
      sendCompletion(res, body, { content: '山桥成品验收' }, model);
      return;
    }
    if (current.busy) throw new Error(`Concurrent request for active plan ${current.id}`);
    current.busy = true;
    try {
      if (current.status === 'failed') {
        sendCompletion(res, body, { content: `[${current.id}] FAILED: ${redact(current.error)}` }, model);
        return;
      }
      if (current.status === 'completed') {
        sendCompletion(res, body, { content: current.finalAnswer }, model);
        return;
      }
      current.status = 'running';
      const tools = (Array.isArray(body.tools) ? body.tools : []).filter(tool => tool.type === 'function' && typeof tool.function?.name === 'string').map(tool => tool.function);
      const receipt = { model: body.model, step: current.step, stream: body.stream === true };
      current.requests.push(receipt);
      record('model-request', { id: current.id, ...receipt, tools: tools.map(tool => ({ name: tool.name, parameters: tool.parameters })) });
      if (current.pending) {
        const pending = current.pending;
        const received = messages.filter(message => message.role === 'tool' && message.tool_call_id === pending.id);
        if (received.length !== 1) throw new Error(`Expected exactly one real tool reply for ${pending.name}; got ${received.length}`);
        const content = received[0].content;
        const payload = decode(textOf(content));
        const result = { step: current.step, callId: pending.id, name: pending.name, args: pending.args, content, payload };
        current.results.push(result);
        record('tool-result', { id: current.id, ...result });
        current.pending = null;
        if (field(payload, 'isError') === true) throw new Error(`Real tool ${pending.name} returned isError=true`);
        if (/(?:^|__)sync_start$/u.test(pending.name)) {
          const jobId = field(payload, 'jobId');
          if (typeof jobId !== 'string' || jobId === '') throw new Error('Real sync_start reply did not contain jobId');
          current.jobId = jobId;
        }
        const step = current.steps[current.step];
        if (step.until === 'terminal') {
          const state = field(payload, 'state');
          if (state === 'succeeded') { current.step++; current.calls = 0; }
          else if (state === 'running' || state === 'pending' || state === 'queued') {
            if (current.calls >= (step.maxCalls ?? 240)) throw new Error(`sync_status did not succeed in ${current.calls} real calls`);
            await delay(250, undefined, { signal: current.controller.signal });
          } else throw new Error(`Real sync_status state is ${String(state)}, not succeeded/running/pending/queued`);
        } else { current.step++; current.calls = 0; }
      }
      if (current.step === current.steps.length) {
        // An optional answer is only a greeting for a tool-free chat. Retrieval
        // answers are the actual tool replies, never caller-supplied findings.
        const content = current.results.length
          ? `[${current.id}] 完成：以下为真实工具回包。\n\n${current.results.map(result => `${result.name}\n${textOf(result.content)}`).join('\n\n')}`
          : `[${current.id}] 完成（普通聊天，无工具调用）。${current.answer ? `\n${current.answer}` : ''}`;
        current.finalAnswer = redact(content);
        current.status = 'completed';
        record('model-plan-completed', { id: current.id, calls: current.results.length, answer: current.finalAnswer });
        sendCompletion(res, body, { content: current.finalAnswer }, model);
        return;
      }
      const step = current.steps[current.step];
      const exact = tools.filter(tool => tool.name === step.match);
      const matches = exact.length ? exact : tools.filter(tool => tool.name.endsWith(`__${step.match}`));
      if (matches.length !== 1) throw new Error(`Tool ${step.match} is ${matches.length ? 'ambiguous' : 'not loaded in incoming tools'}`);
      const tool = matches[0];
      const args = resolveArgs(step.args, current.jobId);
      validate(args, tool.parameters ?? {});
      const callId = `call_${randomUUID().replaceAll('-', '')}`;
      current.pending = { id: callId, name: tool.name, args };
      current.calls++;
      record('tool-call', { id: current.id, step: current.step, callId, name: tool.name, args });
      sendCompletion(res, body, { toolCall: { id: callId, type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) } } }, model);
    } catch (error) {
      if (current.status !== 'failed') fail(current, error instanceof Error ? error.message : String(error));
      if (!res.headersSent) sendCompletion(res, body, { content: `[${current.id}] FAILED: ${redact(current.error)}` }, model);
      else res.destroy(error);
    } finally {
      current.busy = false;
    }
  }
  return { install, snapshot, handle, abort };
}
