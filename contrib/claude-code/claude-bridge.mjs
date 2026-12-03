#!/usr/bin/env node
// claude-bridge: a local stand-in for the Anthropic Messages API (POST /v1/messages) that answers every request
// through the user's own Claude Code login (`claude -p`), so a tool that speaks the API runs on the Claude
// subscription. Here that tool is jtroubleshoot, whose LangChain4j Anthropic provider the `jtroubleshoot-claude`
// launcher points at this bridge.
//
// The bridge holds no credential. Claude Code signs in by itself, and a run must report apiKeySource "none"
// (the subscription) or it is refused. The request's x-api-key is only the per-run token of the launcher,
// which keeps other local processes out.
//
// Each request is one headless run with customizations off (--safe-mode: no hooks, MCP servers, CLAUDE.md or
// plugins) but user settings on, so routing such as an HTTPS proxy in ~/.claude/settings.json still applies.
// The run's only tool is StructuredOutput: the application's tools are described in the prompt, the model
// asks for them in its structured reply, and the bridge returns those as tool_use blocks for the application
// to run.
//
// LangChain4j's HTTP client stops waiting after 60 s but only until the response headers arrive, so a run
// that takes longer gets its 200 headers early and a space every few seconds until the JSON body; a failure
// after that point is answered with an empty message, which jtroubleshoot treats as no analysis.
//
//   node claude-bridge.mjs --token-file F --port-file F --log F [--effort E] [--budget-usd N] [--max-concurrent N]
//   node claude-bridge.mjs --summary LOG

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// The model's whole reply: the final text, or the application tool calls it wants run first.
export const REPLY_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'The reply text; empty when the reply only calls tools.' },
    tool_calls: {
      type: 'array',
      description: 'Application tools to run before the final reply; empty for the final reply.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          input: { type: 'object', description: 'Arguments matching the input_schema of the tool.' },
        },
        required: ['name', 'input'],
      },
    },
  },
  required: ['text', 'tool_calls'],
};

export const PROTOCOL = `Reply protocol of this session
- You are the model behind a chat API request sent by a local application. The user turn holds the conversation so far: the application's messages, your earlier replies and tool calls, and the tool results the application sent back. Write the assistant's next reply.
- Your only tool here is StructuredOutput. Call it exactly once, with your whole reply. The application's tools are not callable in this session: never call them directly.
- To use an application tool, list each call in "tool_calls" with its "name" and an "input" object that matches its input_schema, and leave "text" empty. The application runs the calls and sends their results in its next request. Put calls that do not depend on each other in the same reply.
- When you have the answer, put it in "text" and leave "tool_calls" empty. "text" must follow the application's instructions on content and format.
- Never invent tool results, and never say that a tool ran unless its result is in the conversation.`;

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 3_000;

// What the claude child may see: the system's basics, proxies and certificates, and where Claude Code keeps
// its own login. Nothing else passes, so an ANTHROPIC_API_KEY, a base URL or a provider switch of the caller
// cannot move the run off the subscription, and the caller's agent session variables stay out.
const KEPT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'TZ', 'TERM', 'NO_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
]);

export function childEnvironment(environment = process.env) {
  const kept = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined && (KEPT.has(name) || name.startsWith('LC_'))) kept[name] = value;
  }
  return kept;
}

export function claudeArgs({ model, effort = null, budgetUsd, system, sessionId }) {
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--safe-mode', '--setting-sources', 'user', '--strict-mcp-config', '--tools', '',
    '--permission-prompts', 'none', '--no-session-persistence', '--session-id', sessionId,
    '--model', model, '--system-prompt', system, '--json-schema', JSON.stringify(REPLY_SCHEMA),
    '--max-budget-usd', String(budgetUsd),
  ];
  if (effort) args.push('--effort', effort);
  return args;
}

// Why a run's init record must stop it: another credential than the subscription, a tool besides the
// structured reply, or an MCP server. Null when the run may go on.
export function initProblem(record) {
  if (record.apiKeySource !== 'none') {
    return `refused: Claude Code signed in with ${record.apiKeySource ?? 'an unknown credential'}, not the Claude subscription`;
  }
  if (record.served_by_anthropic === false) return 'refused: the run is not served by Anthropic';
  const tools = Array.isArray(record.tools) ? record.tools : null;
  if (!tools || tools.length !== 1 || tools[0] !== 'StructuredOutput') {
    return `refused: the run offered the tools ${JSON.stringify(tools)}, expected StructuredOutput only`;
  }
  if (Array.isArray(record.mcp_servers) && record.mcp_servers.length > 0) return 'refused: the run started MCP servers';
  return null;
}

export function requestProblem(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return 'the body must be a JSON object';
  if (request.stream === true) return 'streaming is not supported by the bridge';
  if (typeof request.model !== 'string' || !MODEL.test(request.model)) return 'model must be a Claude model name or alias';
  if (!Array.isArray(request.messages) || request.messages.length === 0) return 'messages must be a non-empty array';
  return null;
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n\n');
}

function attribute(value) {
  return String(value ?? '').replace(/[&"<>]/g, (character) => `&#${character.charCodeAt(0)};`);
}

function offeredTools(request) {
  return Array.isArray(request.tools) ? request.tools.filter((tool) => typeof tool?.name === 'string') : [];
}

// The application's system prompt, the reply protocol and the rules of this request. The rules stand here, not
// after the conversation, so the user turn ends with the last message: Claude Code writes its prompt cache at
// the end of the turn, and the next request of the same tool loop starts with this whole turn and reads it.
export function renderSystem(request) {
  const rules = [PROTOCOL];
  const tools = offeredTools(request);
  const choice = request.tool_choice;
  if (tools.length > 0 && choice?.type === 'any') rules.push('- The application requires at least one tool call in this reply.');
  if (tools.length > 0 && choice?.type === 'tool' && typeof choice.name === 'string') rules.push(`- The application requires a call of ${choice.name} in this reply.`);
  if (Number.isInteger(request.max_tokens) && request.max_tokens > 0) rules.push(`- Keep "text" within about ${request.max_tokens} tokens.`);
  const own = textOf(request.system).trim();
  return own ? `${own}\n\n${rules.join('\n')}` : rules.join('\n');
}

// The conversation as text blocks: the application's tools, then one block per message and nothing after the
// last, so that the next request of the same tool loop starts with all blocks of this one (see renderSystem).
export function renderContent(request) {
  const tools = offeredTools(request);
  const blocks = [{
    type: 'text',
    text: tools.length > 0
      ? `<application_tools>\n${JSON.stringify(tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })), null, 1)}\n</application_tools>`
      : 'The application offers no tools for this request: answer in "text" and leave "tool_calls" empty.',
  }];
  const toolNames = new Map();
  for (const message of request.messages) {
    const parts = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message?.content) ? message.content : [];
    const lines = [];
    for (const part of parts) {
      switch (part?.type) {
        case 'text':
          lines.push(String(part.text ?? ''));
          break;
        case 'tool_use':
          toolNames.set(part.id, part.name);
          lines.push(`<tool_call id="${attribute(part.id)}" name="${attribute(part.name)}">${JSON.stringify(part.input ?? {})}</tool_call>`);
          break;
        case 'tool_result':
          lines.push(`<tool_result id="${attribute(part.tool_use_id)}" name="${attribute(toolNames.get(part.tool_use_id))}"${part.is_error ? ' error="true"' : ''}>\n${textOf(part.content)}\n</tool_result>`);
          break;
        case 'thinking':
        case 'redacted_thinking':
          break;
        default:
          lines.push(`[${attribute(part?.type ?? 'unknown')} content omitted by the bridge]`);
      }
    }
    const role = message?.role === 'assistant' ? 'assistant' : 'user';
    blocks.push({ type: 'text', text: `<message role="${role}">\n${lines.join('\n')}\n</message>` });
  }
  return blocks;
}

export function userLine(content, sessionId) {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: sessionId })}\n`;
}

function count(value) {
  return Number.isFinite(value) ? value : 0;
}

function usageOf(usage) {
  return {
    input_tokens: count(usage?.input_tokens),
    output_tokens: count(usage?.output_tokens),
    cache_creation_input_tokens: count(usage?.cache_creation_input_tokens),
    cache_read_input_tokens: count(usage?.cache_read_input_tokens),
  };
}

function inputObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: the call goes out without arguments and the tool reports what it misses.
    }
  }
  return {};
}

const messageId = () => `msg_bridge_${randomBytes(12).toString('hex')}`;

// The structured reply as an Anthropic message. Calls of tools the request did not offer are dropped.
export function toMessage({ structured, request, usage }) {
  const offered = new Set(offeredTools(request).map((tool) => tool.name));
  const calls = [];
  for (const call of Array.isArray(structured?.tool_calls) ? structured.tool_calls : []) {
    if (!offered.has(call?.name)) continue;
    calls.push({ type: 'tool_use', id: `toolu_bridge_${randomBytes(12).toString('hex')}`, name: call.name, input: inputObject(call.input) });
  }
  const text = typeof structured?.text === 'string' ? structured.text.trim() : '';
  const content = text ? [{ type: 'text', text }, ...calls] : calls;
  return {
    id: messageId(), type: 'message', role: 'assistant', model: request.model, content,
    stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null, usage: usageOf(usage),
  };
}

// The answer to a run that failed after the headers went out: no text and no calls, so the application sees
// an empty reply instead of a parse error that its client would retry.
export function emptyMessage(model) {
  return { id: messageId(), type: 'message', role: 'assistant', model, content: [], stop_reason: 'end_turn', stop_sequence: null, usage: usageOf(null) };
}

function errorBody(type, message) {
  return JSON.stringify({ type: 'error', error: { type, message } });
}

function firstLine(value) {
  return typeof value === 'string' ? value.trim().split('\n')[0].slice(0, 500) : '';
}

function stderrTail(stderr) {
  const line = stderr.trim().split('\n').at(-1);
  return line ? `: ${line.slice(0, 300)}` : '';
}

function outcomeOf({ init, result, problem, stderr, code }) {
  const base = {
    apiKeySource: init?.apiKeySource ?? null,
    claudeModel: typeof init?.model === 'string' ? init.model : null,
    usage: result?.usage ?? null,
    costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null,
  };
  if (problem) return { ...base, ok: false, ...problem };
  if (!init) return { ...base, ok: false, status: 502, type: 'api_error', error: `claude ended without an init record (exit ${code})${stderrTail(stderr)}` };
  if (!result) return { ...base, ok: false, status: 502, type: 'api_error', error: `claude ended without a result (exit ${code})${stderrTail(stderr)}` };
  if (result.subtype !== 'success' || result.is_error) {
    if (typeof result.subtype === 'string' && result.subtype.includes('budget')) {
      return { ...base, ok: false, status: 502, type: 'api_error', error: 'claude stopped at the per-call budget limit (--budget-usd)' };
    }
    const text = firstLine(result.result) || `claude ended with ${result.subtype ?? 'an error'}`;
    const limited = /usage limit|rate limit|hit your limit|limit reached/i.test(text);
    return { ...base, ok: false, status: limited ? 429 : 502, type: limited ? 'rate_limit_error' : 'api_error', error: text };
  }
  const structured = result.structured_output;
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) {
    return { ...base, ok: false, status: 502, type: 'api_error', error: 'claude returned no structured reply' };
  }
  return { ...base, ok: true, structured };
}

function signalGroup(pid, signal) {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

function readBody(request, limit) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        rejectBody(Object.assign(new Error(`the body is larger than ${limit} bytes`), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    request.on('error', rejectBody);
  });
}

export function createBridge({
  token,
  claudeCommand = ['claude'],
  environment = process.env,
  effort = null,
  budgetUsd = 2,
  maxConcurrent = 2,
  commitAfterMs = 45_000,
  heartbeatMs = 10_000,
  runTimeoutMs = 15 * 60_000,
  log = () => {},
  onSpawn = () => {},
}) {
  if (typeof token !== 'string' || token.length < 16) throw new Error('the bridge token must have at least 16 characters');
  if (effort !== null && !EFFORTS.has(effort)) throw new Error(`effort must be one of ${[...EFFORTS].join(', ')}`);
  const expected = Buffer.from(token);
  const children = new Set();
  const waiting = [];
  let active = 0;

  const acquire = () => new Promise((resolveSlot) => {
    if (active < maxConcurrent) {
      active += 1;
      resolveSlot();
    } else {
      waiting.push(resolveSlot);
    }
  });
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  const authorized = (header) => {
    const given = Buffer.from(typeof header === 'string' ? header : '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const runClaude = (request, signal) => new Promise((resolveRun) => {
    const sessionId = randomUUID();
    const args = claudeArgs({ model: request.model, effort, budgetUsd, system: renderSystem(request), sessionId });
    const cwd = mkdtempSync(join(tmpdir(), 'claude-bridge-'));
    const child = spawn(claudeCommand[0], [...claudeCommand.slice(1), ...args], {
      cwd, env: childEnvironment(environment), stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });
    children.add(child);
    if (child.pid !== undefined) onSpawn(child.pid);
    let init = null;
    let result = null;
    let problem = null;
    let stderr = '';
    let pending = 2;
    const stop = (reason) => {
      problem ??= reason;
      signalGroup(child.pid, 'SIGTERM');
      setTimeout(() => signalGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(() => stop({ status: 504, type: 'api_error', error: `claude gave no reply within ${Math.round(runTimeoutMs / 60_000)} min` }), runTimeoutMs);
    const onAbort = () => stop({ status: 499, type: 'api_error', error: 'the client closed the request' });
    signal.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      pending -= 1;
      if (pending > 0) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      children.delete(child);
      rmSync(cwd, { recursive: true, force: true });
      resolveRun(outcomeOf({ init, result, problem, stderr, code: child.exitCode }));
    };
    child.on('error', (error) => {
      problem ??= { status: 502, type: 'api_error', error: `cannot start ${claudeCommand[0]}: ${error.message}` };
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4_000);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        return;
      }
      if (record.type === 'system' && record.subtype === 'init') {
        init = record;
        const refusal = initProblem(record);
        if (refusal) stop({ status: 502, type: 'api_error', error: refusal });
      } else if (record.type === 'result') {
        result = record;
      }
    });
    lines.on('close', done);
    child.on('close', done);
    child.stdin.on('error', () => undefined);
    if (signal.aborted) onAbort();
    child.stdin.end(userLine(renderContent(request), sessionId));
  });

  const handle = async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://bridge').pathname;
    if (req.method !== 'POST' || !/\/messages\/?$/.test(path)) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(errorBody('not_found_error', 'The bridge serves POST /v1/messages only.'));
      return;
    }
    if (!authorized(req.headers['x-api-key'])) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(errorBody('authentication_error', 'Unknown bridge token.'));
      return;
    }
    let request;
    try {
      request = JSON.parse(await readBody(req, MAX_BODY_BYTES));
    } catch (error) {
      res.writeHead(error.status ?? 400, { 'content-type': 'application/json' }).end(errorBody('invalid_request_error', error.message));
      return;
    }
    const invalid = requestProblem(request);
    if (invalid) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(errorBody('invalid_request_error', invalid));
      return;
    }

    const started = Date.now();
    const abort = new AbortController();
    let finished = false;
    let committed = false;
    let heartbeat = null;
    res.on('close', () => {
      if (!finished) abort.abort();
    });
    const commit = setTimeout(() => {
      if (finished || res.destroyed) return;
      committed = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(' ');
      heartbeat = setInterval(() => res.write(' '), heartbeatMs);
    }, commitAfterMs);

    await acquire();
    let outcome;
    try {
      outcome = abort.signal.aborted
        ? { ok: false, status: 499, type: 'api_error', error: 'the client closed the request', apiKeySource: null, usage: null, costUsd: null }
        : await runClaude(request, abort.signal);
    } finally {
      release();
    }
    finished = true;
    clearTimeout(commit);
    clearInterval(heartbeat);

    const message = outcome.ok ? toMessage({ structured: outcome.structured, request, usage: outcome.usage }) : null;
    if (!res.destroyed && !res.writableEnded) {
      if (message) {
        if (!committed) res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(message));
      } else if (committed) {
        res.end(JSON.stringify(emptyMessage(request.model)));
      } else {
        res.writeHead(outcome.status, { 'content-type': 'application/json' }).end(errorBody(outcome.type, outcome.error));
      }
    }
    const usage = usageOf(outcome.usage);
    log({
      at: new Date(started).toISOString(),
      model: request.model,
      claudeModel: outcome.claudeModel ?? null,
      ok: outcome.ok,
      status: outcome.ok ? 200 : outcome.status,
      ...(outcome.ok ? {} : { error: outcome.error }),
      ms: Date.now() - started,
      toolCalls: message ? message.content.filter((block) => block.type === 'tool_use').length : 0,
      committedEarly: committed,
      apiKeySource: outcome.apiKeySource,
      inputTokens: usage.input_tokens,
      cacheCreationTokens: usage.cache_creation_input_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      outputTokens: usage.output_tokens,
      costUsd: outcome.costUsd,
    });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      if (!res.writableEnded) res.end(errorBody('api_error', `bridge failure: ${error.message}`));
    });
  });

  return {
    server,
    listen: (port = 0) => new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, '127.0.0.1', () => resolveListen(server.address().port));
    }),
    close: () => new Promise((resolveClose) => {
      for (const child of children) {
        signalGroup(child.pid, 'SIGTERM');
        setTimeout(() => signalGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref();
      }
      server.close(() => resolveClose());
      server.closeAllConnections();
    }),
    activeChildren: () => children.size,
  };
}

// What the run used, from the bridge log: calls, failures, model, credential, time, tokens and the list-price
// equivalent Claude Code reports (a subscription counts it against the plan's limits instead of billing it).
export function summarize(records) {
  if (records.length === 0) return null;
  const total = (key) => records.reduce((sum, record) => sum + (Number.isFinite(record[key]) ? record[key] : 0), 0);
  const failed = records.filter((record) => !record.ok);
  const models = [...new Set(records.map((record) => record.model))].join(', ');
  // The model Claude Code resolved the requested name or alias to.
  const served = [...new Set(records.map((record) => record.claudeModel).filter(Boolean))].join(', ');
  const sources = [...new Set(records.map((record) => record.apiKeySource ?? 'unknown'))];
  const auth = sources.length === 1 && sources[0] === 'none' ? 'Claude subscription' : `credential ${sources.join(', ')}`;
  const tokensIn = total('inputTokens') + total('cacheCreationTokens') + total('cacheReadTokens');
  const lines = [
    `claude-bridge: ${records.length} model call(s), ${failed.length} failed; model ${models}${served && served !== models ? ` (${served})` : ''}; ${auth}; `
      + `${Math.round(total('ms') / 1000)} s; tokens in ${tokensIn} (cache read ${total('cacheReadTokens')}), out ${total('outputTokens')}; `
      + `list-price equivalent $${total('costUsd').toFixed(2)}`,
  ];
  for (const error of new Set(failed.map((record) => `${record.status} ${record.error}`))) lines.push(`claude-bridge: failed call: ${error}`);
  return lines.join('\n');
}

function readLog(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter((line) => line.trim()).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function parseOptions(argv) {
  const options = {};
  const names = new Set(['--token-file', '--port-file', '--log', '--effort', '--budget-usd', '--max-concurrent', '--summary']);
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    if (!names.has(name) || argv[index + 1] === undefined) throw new Error(`unknown option or missing value: ${name}`);
    options[name.slice(2)] = argv[index + 1];
  }
  return options;
}

async function main(argv) {
  const options = parseOptions(argv);
  if (options.summary) {
    const text = summarize(readLog(options.summary));
    if (text) console.log(text);
    return;
  }
  for (const required of ['token-file', 'port-file', 'log']) {
    if (!options[required]) throw new Error(`--${required} is required`);
  }
  const bridge = createBridge({
    token: readFileSync(options['token-file'], 'utf8').trim(),
    effort: options.effort ?? null,
    budgetUsd: options['budget-usd'] === undefined ? 2 : Number(options['budget-usd']),
    maxConcurrent: options['max-concurrent'] === undefined ? 2 : Number(options['max-concurrent']),
    log: (record) => appendFileSync(options.log, `${JSON.stringify(record)}\n`, { mode: 0o600 }),
  });
  const port = await bridge.listen(0);
  const portFile = resolve(options['port-file']);
  writeFileSync(`${portFile}.tmp`, String(port), { mode: 0o600 });
  renameSync(`${portFile}.tmp`, portFile);
  const shutdown = () => {
    bridge.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`claude-bridge: ${error.message}`);
    process.exit(1);
  });
}
