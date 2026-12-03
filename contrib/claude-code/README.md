# jtroubleshoot on a Claude subscription, through Claude Code

`jtroubleshoot-claude` runs jtroubleshoot with its AI answered by the Claude Code CLI on your machine, signed in
with your own Claude subscription, instead of an Anthropic API key. It is an optional, local alternative to the
built-in Anthropic provider; jtroubleshoot itself is unchanged.

## How it works

`claude-bridge.mjs` is a small local stand-in for the Anthropic Messages API (`POST /v1/messages` on 127.0.0.1).
The launcher starts it for one run, points the Anthropic provider at it through a private `ENV_FILE`, runs
`bin/jtroubleshoot --provider anthropic` with your arguments and stops the bridge afterwards.

Each request becomes one headless `claude -p` run of the unmodified Claude Code CLI:

- customizations are off (`--safe-mode`: no hooks, MCP servers, CLAUDE.md or plugins), while user settings such
  as an HTTPS proxy still apply;
- the run has no tools besides its structured reply. jtroubleshoot's tools are described in the prompt, and the
  calls the model asks for go back to jtroubleshoot as `tool_use` blocks, which it runs as usual;
- a run that is not signed in with a Claude subscription, for example one that picked up an `ANTHROPIC_API_KEY`,
  is stopped and refused.

The bridge never reads, stores or forwards Claude credentials: Claude Code signs in through its own login. The key
between jtroubleshoot and the bridge is a random token for the run, which keeps other local processes out.

## Requirements

- Claude Code signed in with your Claude subscription (run `claude`, then `/login`); tested with 2.1.335
- Node.js 20 or newer
- a built jtroubleshoot (`mvn clean package`)

## Usage

```bash
contrib/claude-code/jtroubleshoot-claude status
contrib/claude-code/jtroubleshoot-claude analyze samples/thread_dump_deadlock.txt
contrib/claude-code/jtroubleshoot-claude --model opus analyze gc.log nmt.txt pmap.txt
```

- `ANTHROPIC_MODEL_NAME` sets the model when `--model` is not given. The default `sonnet` is a Claude Code alias
  for its current Sonnet model.
- `JTROUBLESHOOT_CLAUDE_EFFORT=low|medium|high|xhigh|max` sets Claude's effort.
- `JTROUBLESHOOT_LAUNCHER` points at another jtroubleshoot launcher, for example the one of a packaged bundle.
- The private env file replaces `jtroubleshoot.env` for the run; other settings can still come from environment
  variables.

At the end the launcher prints what the run used, for example:

```
claude-bridge: 1 model call(s), 0 failed; model sonnet (claude-sonnet-5-5); Claude subscription; 71 s; tokens in 18440 (cache read 0), out 10700; list-price equivalent $0.18
```

A call takes about a minute and counts against your plan's usage limits. The list-price figure is what Claude
Code reports for the tokens, not a charge.

## Terms

This is meant for your own, individual use: on your machine, with your own Claude subscription signed in through
Claude Code's own login. Anthropic's [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
page describes what subscription plans allow; check it before relying on this.

## Tests

```bash
node --test contrib/claude-code/claude-bridge.test.mjs
```

The tests run `fixtures/fake-claude.mjs` instead of Claude Code and make no model calls.
