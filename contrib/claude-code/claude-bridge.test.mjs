import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  PROTOCOL, childEnvironment, claudeArgs, createBridge, emptyMessage, initProblem, renderContent, renderSystem,
  requestProblem, summarize, toMessage,
} from './claude-bridge.mjs';

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
const TOKEN = 'test-token-0123456789abcdef';

// A request shaped like those LangChain4j's Anthropic client sends in a jtroubleshoot tool loop.
function toolLoopRequest(model = 'sonnet', extraMessages = []) {
  return {
    model,
    max_tokens: 1024,
    temperature: 0.7,
    system: [{ type: 'text', text: 'You are a JVM thread-dump specialist agent.' }],
    tools: [
      {
        name: 'fetchThreadDumpContext',
        description: 'Fetch more thread-dump context from the current artifact.',
        input_schema: { type: 'object', properties: { artifactRef: { type: 'string' }, selectorQuery: { type: 'string' } }, required: ['artifactRef', 'selectorQuery'] },
      },
      {
        name: 'computeThreadDumpView',
        description: 'Compute a focused thread-dump view.',
        input_schema: { type: 'object', properties: { artifactRef: { type: 'string' }, request: { type: 'string' } }, required: ['artifactRef', 'request'] },
      },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Analyze the following thread dump diagnostic data: ...' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'computeThreadDumpView', input: { artifactRef: '', request: 'deadlock-summary' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Found one Java-level deadlock: "worker-1" waits for <0x1>' }] },
      ...extraMessages,
    ],
  };
}

async function withBridge(options, body) {
  const spawned = [];
  const records = [];
  const bridge = createBridge({
    token: TOKEN,
    claudeCommand: [process.execPath, FAKE_CLAUDE],
    environment: { PATH: '/usr/bin:/bin', HOME: '/tmp', ANTHROPIC_API_KEY: 'placeholder', CLAUDECODE: '1' },
    log: (record) => records.push(record),
    onSpawn: (pid) => spawned.push(pid),
    ...options,
  });
  const port = await bridge.listen(0);
  try {
    await body({ url: `http://127.0.0.1:${port}/v1/messages`, bridge, spawned, records });
  } finally {
    await bridge.close();
  }
}

function post(url, request, { token = TOKEN, signal } = {}) {
  const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (token !== null) headers['x-api-key'] = token;
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(request), signal });
}

async function until(condition, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await sleep(20);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('the system prompt is the application prompt, the reply protocol and the rules of the request', () => {
  assert.equal(renderSystem(toolLoopRequest()), `You are a JVM thread-dump specialist agent.\n\n${PROTOCOL}\n- Keep "text" within about 1024 tokens.`);
  assert.equal(renderSystem({ system: 'Plain system text' }), `Plain system text\n\n${PROTOCOL}`);
  assert.equal(renderSystem({}), PROTOCOL);
  assert.match(renderSystem({ ...toolLoopRequest(), tool_choice: { type: 'any' } }), /requires at least one tool call/);
  assert.match(renderSystem({ ...toolLoopRequest(), tool_choice: { type: 'tool', name: 'fetchThreadDumpContext' } }), /requires a call of fetchThreadDumpContext/);
  assert.doesNotMatch(renderSystem({ system: 'No tools', tool_choice: { type: 'any' } }), /requires/);
});

test('the conversation renders as the tools and one block per message, ending with the last message', () => {
  const blocks = renderContent(toolLoopRequest());

  assert.equal(blocks.length, 4);
  assert.ok(blocks.every((block) => block.type === 'text' && block.text.length > 0));
  assert.match(blocks[0].text, /^<application_tools>\n/);
  assert.match(blocks[0].text, /"name": "fetchThreadDumpContext"/);
  assert.equal(blocks[1].text, '<message role="user">\nAnalyze the following thread dump diagnostic data: ...\n</message>');
  assert.equal(
    blocks[2].text,
    '<message role="assistant">\n<tool_call id="toolu_1" name="computeThreadDumpView">{"artifactRef":"","request":"deadlock-summary"}</tool_call>\n</message>',
  );
  assert.equal(
    blocks[3].text,
    '<message role="user">\n<tool_result id="toolu_1" name="computeThreadDumpView">\nFound one Java-level deadlock: "worker-1" waits for <0x1>\n</tool_result>\n</message>',
  );
});

test('the next request of a tool loop starts with the whole user turn of the previous one, under the same system prompt', () => {
  const firstRequest = toolLoopRequest();
  const nextRequest = toolLoopRequest('sonnet', [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'fetchThreadDumpContext', input: { artifactRef: '', selectorQuery: 'thread=worker-1' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: '"worker-1" #12 BLOCKED' }] }] },
  ]);
  const first = renderContent(firstRequest);
  const next = renderContent(nextRequest);

  assert.deepEqual(next.slice(0, first.length), first);
  assert.equal(next.length, 6);
  assert.match(next[5].text, /<tool_result id="toolu_2" name="fetchThreadDumpContext">\n"worker-1" #12 BLOCKED\n<\/tool_result>/);
  assert.equal(renderSystem(nextRequest), renderSystem(firstRequest));
});

test('a request without tools asks for text only', () => {
  const noTools = renderContent({ model: 'sonnet', messages: [{ role: 'user', content: 'Summarize.' }] });
  assert.match(noTools[0].text, /offers no tools/);
  assert.deepEqual(noTools.map((block) => block.text).slice(1), ['<message role="user">\nSummarize.\n</message>']);
});

test('a structured reply becomes tool_use blocks for offered tools or a text answer', () => {
  const request = toolLoopRequest();
  const calls = toMessage({
    request,
    usage: { input_tokens: 3, output_tokens: 11, cache_read_input_tokens: 5 },
    structured: {
      text: '',
      tool_calls: [
        { name: 'fetchThreadDumpContext', input: { artifactRef: '', selectorQuery: 'thread=main' } },
        { name: 'notOffered', input: {} },
        { name: 'computeThreadDumpView', input: '{"request":"deadlock-summary"}' },
      ],
    },
  });
  assert.equal(calls.stop_reason, 'tool_use');
  assert.deepEqual(calls.content.map((block) => [block.type, block.name, block.input]), [
    ['tool_use', 'fetchThreadDumpContext', { artifactRef: '', selectorQuery: 'thread=main' }],
    ['tool_use', 'computeThreadDumpView', { request: 'deadlock-summary' }],
  ]);
  assert.ok(calls.content.every((block) => block.id.startsWith('toolu_bridge_')));
  assert.deepEqual(calls.usage, { input_tokens: 3, output_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 5 });
  assert.equal(calls.model, 'sonnet');

  const answer = toMessage({ request, usage: null, structured: { text: ' Summary:\nDeadlock. ', tool_calls: [{ name: 'notOffered', input: {} }] } });
  assert.equal(answer.stop_reason, 'end_turn');
  assert.deepEqual(answer.content, [{ type: 'text', text: 'Summary:\nDeadlock.' }]);

  assert.deepEqual(emptyMessage('sonnet').content, []);
});

test('claude gets only the basic, proxy and Claude login variables', () => {
  const environment = Object.fromEntries([
    'PATH', 'HOME', 'LC_ALL', 'HTTPS_PROXY', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT', 'GITHUB_TOKEN', 'ENV_FILE',
  ].map((name) => [name, 'placeholder']));

  assert.deepEqual(Object.keys(childEnvironment(environment)).sort(), [
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'HOME', 'HTTPS_PROXY', 'LC_ALL', 'PATH',
  ]);
});

test('the headless run keeps user settings but drops customizations, tools and MCP servers', () => {
  const args = claudeArgs({ model: 'sonnet', effort: 'low', budgetUsd: 2, system: 'system text', sessionId: 'session-1' });
  const after = (flag) => args[args.indexOf(flag) + 1];

  for (const flag of ['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.equal(after('--tools'), '');
  assert.equal(after('--setting-sources'), 'user');
  assert.equal(after('--model'), 'sonnet');
  assert.equal(after('--effort'), 'low');
  assert.equal(after('--system-prompt'), 'system text');
  assert.equal(after('--max-budget-usd'), '2');
  assert.deepEqual(JSON.parse(after('--json-schema')).required, ['text', 'tool_calls']);
  assert.ok(!claudeArgs({ model: 'sonnet', budgetUsd: 2, system: 's', sessionId: 'x' }).includes('--effort'));
});

test('an init record off the subscription or with more than the reply tool stops the run', () => {
  const locked = { apiKeySource: 'none', tools: ['StructuredOutput'], mcp_servers: [] };

  assert.equal(initProblem(locked), null);
  assert.match(initProblem({ ...locked, apiKeySource: 'ANTHROPIC_API_KEY' }), /not the Claude subscription/);
  assert.match(initProblem({ ...locked, apiKeySource: undefined }), /unknown credential/);
  assert.match(initProblem({ ...locked, served_by_anthropic: false }), /not served by Anthropic/);
  assert.match(initProblem({ ...locked, tools: ['StructuredOutput', 'Bash'] }), /StructuredOutput only/);
  assert.match(initProblem({ ...locked, mcp_servers: [{ name: 'db', status: 'connected' }] }), /MCP servers/);
});

test('a request must be a non-streaming message request with a plain model name', () => {
  assert.equal(requestProblem(toolLoopRequest()), null);
  assert.match(requestProblem({ ...toolLoopRequest(), stream: true }), /streaming/);
  assert.match(requestProblem({ ...toolLoopRequest(), model: '--dangerously-skip-permissions' }), /model/);
  assert.match(requestProblem({ ...toolLoopRequest(), messages: [] }), /messages/);
  assert.match(requestProblem([]), /JSON object/);
});

test('a request runs claude once with the rendered conversation on stdin, in a scratch directory it removes', async () => {
  await withBridge({}, async ({ url, records }) => {
    const response = await post(url, toolLoopRequest('fake-echo'));
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.equal(message.type, 'message');
    assert.equal(message.stop_reason, 'end_turn');
    const echo = JSON.parse(message.content[0].text);

    assert.equal(echo.args[echo.args.indexOf('--model') + 1], 'fake-echo');
    assert.ok(echo.args.includes('--safe-mode'));
    const line = JSON.parse(echo.stdin);
    assert.equal(line.type, 'user');
    assert.equal(line.message.content.length, 4);
    assert.match(echo.args[echo.args.indexOf('--system-prompt') + 1], /Keep "text" within about 1024 tokens\.$/);
    assert.ok(echo.variables.includes('PATH'));
    assert.ok(!echo.variables.includes('ANTHROPIC_API_KEY'));
    assert.ok(!echo.variables.includes('CLAUDECODE'));
    assert.ok(!existsSync(echo.cwd));
    assert.equal(records.length, 1);
    assert.equal(records[0].ok, true);
    assert.equal(records[0].apiKeySource, 'none');
    assert.equal(records[0].claudeModel, 'fake-echo');
    assert.equal(records[0].committedEarly, false);
  });
});

test('tool calls come back as tool_use blocks for the application to run', async () => {
  await withBridge({}, async ({ url, records }) => {
    const message = await (await post(url, toolLoopRequest('fake-tool'))).json();

    assert.equal(message.stop_reason, 'tool_use');
    assert.deepEqual(message.content.map((block) => block.name), ['fetchThreadDumpContext', 'computeThreadDumpView']);
    assert.deepEqual(message.content[1].input, { request: 'deadlock-summary' });
    assert.equal(records[0].toolCalls, 2);
  });
});

test('requests without the run token, of another kind or with a bad model never start claude', async () => {
  await withBridge({}, async ({ url, spawned }) => {
    assert.equal((await post(url, toolLoopRequest(), { token: 'wrong-token-0123456789abcde' })).status, 401);
    assert.equal((await post(url, toolLoopRequest(), { token: null })).status, 401);
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await post(url.replace('/v1/messages', '/v1/models'), toolLoopRequest())).status, 404);
    assert.equal((await post(url, { ...toolLoopRequest(), stream: true })).status, 400);
    const badModel = await post(url, { ...toolLoopRequest(), model: '--dangerously-skip-permissions' });
    assert.equal(badModel.status, 400);
    assert.equal((await badModel.json()).error.type, 'invalid_request_error');
    assert.deepEqual(spawned, []);
  });
});

test('a run that signs in with an API key or offers more tools is stopped and refused', async () => {
  await withBridge({}, async ({ url, records }) => {
    const started = Date.now();
    const apiKey = await post(url, toolLoopRequest('fake-api-key'));
    assert.equal(apiKey.status, 502);
    assert.match((await apiKey.json()).error.message, /not the Claude subscription/);

    const extraTool = await post(url, toolLoopRequest('fake-extra-tool'));
    assert.equal(extraTool.status, 502);
    assert.match((await extraTool.json()).error.message, /StructuredOutput only/);
    // Both fakes answer after 5 s; the refusals came from stopping them at their init records.
    assert.ok(Date.now() - started < 4_500);
    assert.equal(records[0].apiKeySource, 'ANTHROPIC_API_KEY');
  });
});

test('a usage limit of the subscription is a 429 rate limit error', async () => {
  await withBridge({}, async ({ url, records }) => {
    const response = await post(url, toolLoopRequest('fake-limit'));
    assert.equal(response.status, 429);
    const body = await response.json();
    assert.equal(body.error.type, 'rate_limit_error');
    assert.match(body.error.message, /usage limit/);
    assert.equal(records[0].ok, false);
  });
});

test('a slow run gets its headers early and spaces until the JSON body', async () => {
  await withBridge({ commitAfterMs: 100, heartbeatMs: 50 }, async ({ url, records }) => {
    const response = await post(url, toolLoopRequest('fake-slow'));
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /^ +\{/);
    assert.deepEqual(JSON.parse(text).content, [{ type: 'text', text: 'late answer' }]);
    assert.equal(records[0].committedEarly, true);
  });
});

test('a run that fails after early headers answers with an empty message', async () => {
  await withBridge({ commitAfterMs: 100, heartbeatMs: 50 }, async ({ url, records }) => {
    const response = await post(url, toolLoopRequest('fake-slow-fail'));
    assert.equal(response.status, 200);
    const message = JSON.parse(await response.text());
    assert.deepEqual(message.content, []);
    assert.equal(message.stop_reason, 'end_turn');
    assert.equal(records[0].ok, false);
    assert.match(records[0].error, /without a result/);
  });
});

test('claude is stopped when the client goes away', async () => {
  await withBridge({}, async ({ url, bridge, spawned, records }) => {
    const abort = new AbortController();
    const pending = post(url, toolLoopRequest('fake-hang'), { signal: abort.signal }).catch((error) => error);
    await until(() => spawned.length === 1);
    abort.abort();

    assert.equal((await pending).name, 'AbortError');
    await until(() => !alive(spawned[0]) && bridge.activeChildren() === 0);
    await until(() => records.length === 1);
    assert.equal(records[0].status, 499);
  });
});

test('the summary tells calls, failures, the served model, credential, tokens and the list-price equivalent', () => {
  const text = summarize([
    { model: 'sonnet', claudeModel: 'claude-sonnet-5-5', ok: true, status: 200, ms: 12_400, apiKeySource: 'none', inputTokens: 10, cacheCreationTokens: 100, cacheReadTokens: 1_000, outputTokens: 50, costUsd: 0.12 },
    { model: 'sonnet', claudeModel: null, ok: false, status: 429, error: 'Claude AI usage limit reached|1796911200', ms: 2_000, apiKeySource: 'none', costUsd: null },
  ]);

  assert.match(text, /2 model call\(s\), 1 failed; model sonnet \(claude-sonnet-5-5\); Claude subscription; 14 s; tokens in 1110 \(cache read 1000\), out 50; list-price equivalent \$0\.12/);
  assert.match(text, /failed call: 429 Claude AI usage limit reached/);
  assert.match(summarize([{ model: 'claude-opus-5-5', claudeModel: 'claude-opus-5-5', ok: true, apiKeySource: 'none' }]), /model claude-opus-5-5; Claude subscription/);
  assert.equal(summarize([]), null);
});
