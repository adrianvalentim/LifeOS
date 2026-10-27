import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCodeAgent, cleanClaudeEnv, describeToolUse, parseTranscript, projectSlug } from '../src/claude-code-agent.mjs';

// A stand-in for the `claude` CLI that speaks its stream-json control
// protocol: answers initialize, streams a reply, asks permission for Bash,
// and reports the decision back as the tool result.
const FAKE_CLAUDE = `#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'person@example.com' })); process.exit(0); }
const out = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const sessionId = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
out({ type: 'system', subtype: 'init', session_id: sessionId, permissionMode: args[args.indexOf('--permission-mode') + 1], args });
let pending = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'control_request' && message.request.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [] } } });
  } else if (message.type === 'user') {
    out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking ' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'your week.' } } });
    out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Checking your week.' }] } });
    out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'ls data' } }] } });
    pending = 'perm1';
    out({ type: 'control_request', request_id: 'perm1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls data' }, permission_suggestions: [{ type: 'addRules' }] } });
  } else if (message.type === 'control_response' && message.response.request_id === pending) {
    const allowed = message.response.response.behavior === 'allow';
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool1', content: allowed ? 'lifeos.demo.json' : 'denied', is_error: !allowed } ] } });
    out({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: allowed ? 'Done.' : 'Understood.' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: sessionId });
  }
});
`;

// Answers initialize, then dies as soon as the next message starts arriving.
const CRASHING_CLAUDE = `#!/usr/bin/env node
if (process.argv[2] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
let initialized = false;
process.stdin.on('data', (chunk) => {
  if (initialized) process.exit(1);
  initialized = true;
  const message = JSON.parse(chunk.toString().split('\\n')[0]);
  process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } }) + '\\n');
});
`;

// A stand-in for `claude auth login`: prints the sign-in page and the code
// prompt like the real CLI, then finishes when "the browser" reaches its local
// callback (a file the test writes). Anything LifeOS writes to its stdin, or
// closing it, fails the sign-in: no part of a sign-in may pass through LifeOS.
const SIGN_IN_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const marker = process.env.FAKE_CLAUDE_SIGNED_IN;
const callback = process.env.FAKE_CLAUDE_CALLBACK;
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const signedIn = fs.existsSync(marker);
  process.stdout.write(JSON.stringify(signedIn ? { loggedIn: true, authMethod: 'claude.ai', email: 'person@example.com' } : { loggedIn: false, authMethod: 'none' }));
  process.exit(signedIn ? 0 : 1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.stdout.write('Opening browser to sign in…\\n');
  process.stdout.write("If the browser didn't open, visit: https://claude.example.com/authorize?code=true\\nPaste code here if prompted > ");
  process.stdin.on('data', () => { process.stderr.write('Something was typed at the code prompt.\\n'); process.exit(3); });
  process.stdin.on('end', () => { process.stderr.write('The code prompt was closed.\\n'); process.exit(4); });
  setInterval(() => {
    if (!fs.existsSync(callback)) return;
    if (fs.readFileSync(callback, 'utf8') === 'deny') { process.stderr.write('Sign-in was denied.\\n'); process.exit(1); }
    fs.writeFileSync(marker, 'yes');
    process.stdout.write('Login successful.\\n');
    process.exit(0);
  }, 20);
  return;
}
if (args[0] === 'auth' && args[1] === 'logout') {
  if (process.env.FAKE_CLAUDE_LOGOUT_FAILS) { process.stderr.write('Keychain is locked.\\n'); process.exit(1); }
  fs.rmSync(marker, { force: true });
  process.stdout.write('Successfully logged out from your Anthropic account.\\n');
  process.exit(0);
}
process.exit(2);
`;

async function setup(script = FAKE_CLAUDE) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lifeos-claude-'));
  const executable = path.join(dir, 'claude');
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  const agent = new ClaudeCodeAgent({ cwd: dir, executable, indexPath: path.join(dir, 'sessions.json'), env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(dir, 'config') }, mcpServer: null });
  const events = [];
  agent.subscribe((event) => events.push(event));
  return { dir, agent, events };
}

async function setupSignIn() {
  const { dir, agent, events } = await setup(SIGN_IN_CLAUDE);
  agent.env.FAKE_CLAUDE_SIGNED_IN = path.join(dir, 'signed-in');
  agent.env.FAKE_CLAUDE_CALLBACK = path.join(dir, 'callback');
  const browser = (outcome) => writeFile(agent.env.FAKE_CLAUDE_CALLBACK, outcome);
  return { dir, agent, events, browser };
}

function waitFor(events, predicate, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const found = events.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > timeout) return reject(new Error('Timed out waiting for event'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('Claude bridge streams a turn, routes approval to the person, and completes', async (t) => {
  const { dir, agent, events } = await setup();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });

  const account = await agent.account();
  assert.equal(account.loggedIn, true);

  const thread = await agent.startThread();
  assert.equal((await agent.listThreads())[0].id, thread.id);

  const turn = await agent.startTurn(thread.id, 'How is my week going?');
  assert.equal(turn.status, 'inProgress');
  assert.equal(turn.items[0].type, 'userMessage');

  const request = await waitFor(events, (event) => event.type === 'serverRequest');
  assert.equal(request.request.method, 'claude/canUseTool');
  assert.equal(request.request.params.command, 'ls data');

  const deltas = events.filter((event) => event.method === 'item/agentMessage/delta').map((event) => event.params.delta).join('');
  assert.equal(deltas, 'Checking your week.');
  // The streamed text and the final assistant block are the same item.
  const textItems = new Set(events.filter((event) => event.params?.item?.type === 'agentMessage').map((event) => event.params.item.id));
  assert.equal(textItems.size, 1);

  await assert.rejects(agent.startTurn(thread.id, 'again'), /still working/);
  await agent.respondToServerRequest(request.request.id, { decision: 'acceptForSession' });

  const done = await waitFor(events, (event) => event.method === 'turn/completed');
  assert.equal(done.params.turn.status, 'completed');
  const tool = done.params.turn.items.find((item) => item.type === 'commandExecution');
  assert.equal(tool.status, 'completed');
  assert.equal(tool.aggregatedOutput, 'lifeos.demo.json');
  assert.ok(events.some((event) => event.method === 'serverRequest/resolved'));
  assert.equal(agent.serverRequests.size, 0);

  const [listed] = await agent.listThreads();
  assert.equal(listed.preview, 'How is my week going?');
});

test('Claude bridge passes the person’s decline back to Claude', async (t) => {
  const { dir, agent, events } = await setup();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });
  const thread = await agent.startThread();
  await agent.startTurn(thread.id, 'List the data folder');
  const request = await waitFor(events, (event) => event.type === 'serverRequest');
  await agent.respondToServerRequest(request.request.id, { decision: 'decline' });
  const done = await waitFor(events, (event) => event.method === 'turn/completed');
  assert.equal(done.params.turn.items.find((item) => item.type === 'commandExecution').status, 'failed');
  assert.equal(done.params.turn.items.at(-1).text, 'Understood.');
});

test('Claude exiting mid-message fails the turn without taking the server down', async (t) => {
  const { dir, agent } = await setup(CRASHING_CLAUDE);
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });
  const thread = await agent.startThread();
  // Larger than a pipe buffer, so the write is still in flight when Claude exits (EPIPE).
  await assert.rejects(agent.startTurn(thread.id, 'x'.repeat(2_000_000)));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(agent.sessions.size, 0);
});

test('Claude bridge reloads past conversations from the session transcript', async (t) => {
  const { dir, agent } = await setup();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });
  const thread = await agent.startThread();
  await agent.updateIndex(thread.id, { started: true });
  const transcriptDir = path.join(dir, 'config', 'projects', projectSlug(dir));
  await mkdir(transcriptDir, { recursive: true });
  const lines = [
    { type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'Plan my day' } },
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here is a plan.' }] } },
    { type: 'assistant', uuid: 'a2', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__lifeos__tasks_list', input: { list: 'today' } }] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '3 tasks' }] } },
    { type: 'assistant', uuid: 'a3', isSidechain: true, message: { id: 'm9', role: 'assistant', content: [{ type: 'text', text: 'sub-agent chatter' }] } },
  ];
  await writeFile(path.join(transcriptDir, `${thread.id}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n'));
  const read = await agent.readThread(thread.id);
  assert.equal(read.turns.length, 1);
  const types = read.turns[0].items.map((item) => item.type);
  assert.deepEqual(types, ['userMessage', 'agentMessage', 'mcpToolCall']);
  assert.equal(read.turns[0].items[2].server, 'lifeos');
  assert.equal(read.turns[0].items[2].result, '3 tasks');
});

test('Claude helpers strip an embedding session and describe tool requests', () => {
  const env = cleanClaudeEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_TMPDIR: '/x', CLAUDE_CONFIG_DIR: '/c' });
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CODE_TMPDIR', 'CLAUDE_CONFIG_DIR', 'PATH']);
  assert.equal(describeToolUse('Bash', { command: 'npm test' }), 'npm test');
  assert.equal(describeToolUse('Edit', { file_path: '/a/b.js' }), 'Edit /a/b.js');
  assert.equal(projectSlug('/Volumes/atlas/LifeOS'), '-Volumes-atlas-LifeOS');
  assert.deepEqual(parseTranscript('not json\n'), []);
});

test('Claude sign-in reports the page, waits for the browser and ends signed in', async (t) => {
  const { dir, agent, events, browser } = await setupSignIn();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });

  assert.equal((await agent.account()).loggedIn, false);
  assert.equal(agent.loginState(), null);
  assert.equal(agent.submitLoginCode, undefined, 'LifeOS offers no way to relay a sign-in code');

  await agent.startLogin();
  assert.equal(agent.loginState().status, 'waiting');
  const page = await waitFor(events, (event) => event.type === 'login' && event.url);
  assert.equal(page.url, 'https://claude.example.com/authorize?code=true');
  assert.equal(agent.loginState().url, page.url);

  // The CLI sits at its code prompt with stdin open and untouched until the browser finishes.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(agent.loginState().status, 'waiting');
  await browser('ok');
  const done = await waitFor(events, (event) => event.type === 'login' && event.status === 'signedIn');
  assert.equal(done.account.email, 'person@example.com');
  assert.equal(agent.loginState(), null);
  assert.equal((await agent.account()).loggedIn, true);
});

test('Claude sign-in surfaces the CLI’s reason when the browser sign-in fails', async (t) => {
  const { dir, agent, events, browser } = await setupSignIn();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });

  await agent.startLogin();
  await waitFor(events, (event) => event.type === 'login' && event.url);
  await browser('deny');
  const failed = await waitFor(events, (event) => event.type === 'login' && event.status === 'failed');
  assert.equal(failed.error, 'Sign-in was denied.');
  assert.equal(agent.loginState(), null);
});

test('Claude sign-out ends live conversations, signs the CLI out and says so', async (t) => {
  const { dir, agent, events } = await setupSignIn();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(agent.env.FAKE_CLAUDE_SIGNED_IN, 'yes');
  assert.equal((await agent.account()).loggedIn, true);
  let ended = false;
  agent.sessions.set('thread-1', { threadId: 'thread-1', idleTimer: 0, child: { stdin: { end: () => { ended = true; } }, exitCode: 0, kill: () => undefined } });

  const account = await agent.logout();
  assert.equal(account.loggedIn, false);
  assert.ok(ended, 'a live conversation is ended, since its process keeps the old account');
  assert.equal(agent.sessions.size, 0);
  assert.ok(events.some((event) => event.type === 'login' && event.status === 'signedOut'));
  assert.equal((await agent.account()).loggedIn, false);
});

test('Claude sign-out reports the CLI’s reason when it cannot sign out', async (t) => {
  const { dir, agent, events } = await setupSignIn();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(agent.env.FAKE_CLAUDE_SIGNED_IN, 'yes');
  agent.env.FAKE_CLAUDE_LOGOUT_FAILS = '1';

  await assert.rejects(agent.logout(), /could not sign out: Keychain is locked\./);
  assert.ok(!events.some((event) => event.status === 'signedOut'));
  assert.equal((await agent.account({ refresh: true })).loggedIn, true);
});

test('Claude sign-in can be cancelled and is only started once at a time', async (t) => {
  const { dir, agent, events } = await setupSignIn();
  t.after(async () => { await agent.stop(); await rm(dir, { recursive: true, force: true }); });

  await agent.startLogin();
  const child = agent.login.child;
  await agent.startLogin();
  assert.equal(agent.login.child, child, 'a second press reuses the running sign-in');

  agent.cancelLogin();
  await waitFor(events, (event) => event.type === 'login' && event.status === 'cancelled');
  assert.equal(agent.loginState(), null);
  assert.ok(!events.some((event) => event.status === 'failed'));
});
