#!/usr/bin/env node
// Stands in for `claude -p` in the bridge tests. The bridge passes the child only a fixed set of variables,
// so the scenario travels as the --model value.
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const usage = { input_tokens: 3, cache_creation_input_tokens: 7, cache_read_input_tokens: 5, output_tokens: 11 };

const emit = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const init = (fields = {}) => emit({ type: 'system', subtype: 'init', apiKeySource: 'none', tools: ['StructuredOutput'], mcp_servers: [], model, ...fields });
const result = (structured, fields = {}) => emit({
  type: 'result', subtype: 'success', is_error: false, structured_output: structured, usage, total_cost_usd: 0.01, duration_ms: 20, ...fields,
});

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdin += chunk;
});
process.stdin.on('end', () => {
  switch (model) {
    case 'fake-echo':
      init();
      result({ text: JSON.stringify({ args, stdin, cwd: process.cwd(), variables: Object.keys(process.env).sort() }), tool_calls: [] });
      break;
    case 'fake-tool':
      init();
      result({
        text: '',
        tool_calls: [
          { name: 'fetchThreadDumpContext', input: { artifactRef: '', selectorQuery: 'thread=main' } },
          { name: 'notOffered', input: {} },
          { name: 'computeThreadDumpView', input: '{"request":"deadlock-summary"}' },
        ],
      });
      break;
    case 'fake-api-key':
      init({ apiKeySource: 'ANTHROPIC_API_KEY' });
      setTimeout(() => result({ text: 'answered on an API key', tool_calls: [] }), 5_000);
      break;
    case 'fake-extra-tool':
      init({ tools: ['StructuredOutput', 'Bash'] });
      setTimeout(() => result({ text: 'answered with Bash available', tool_calls: [] }), 5_000);
      break;
    case 'fake-limit':
      init();
      result(null, { is_error: true, result: 'Claude AI usage limit reached|1796911200' });
      break;
    case 'fake-slow':
      init();
      setTimeout(() => result({ text: 'late answer', tool_calls: [] }), 600);
      break;
    case 'fake-slow-fail':
      init();
      setTimeout(() => process.exit(1), 600);
      break;
    case 'fake-hang':
      init();
      setInterval(() => undefined, 1_000);
      break;
    default:
      process.exit(2);
  }
});
