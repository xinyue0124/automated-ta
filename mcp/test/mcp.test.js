// End-to-end tests: an MCP client talks to this server, which calls the real backend API
// (started in-process) on a real Postgres with pgvector (DATABASE_URL), like backend/test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClient } from '../src/client.js';
import { createServer } from '../src/server.js';

process.env.JWT_SECRET ||= 'test-secret';
process.env.EMBEDDING_PROVIDER ||= 'mock';
process.env.RETRIEVAL_MODE ||= 'hybrid'; // no reranker model download in tests
delete process.env.OPENAI_API_KEY; // the TA gives its demo reply, which quotes the retrieved notes

const backend = new URL('../../backend/', import.meta.url);
const { default: pool } = await import(new URL('src/config/database.js', backend));
const { createApp } = await import(new URL('src/app.js', backend));

const run = Date.now();
let http;
let baseUrl;
let alice;
let bob;

async function api(path, { token, ...init } = {}) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    ...init,
    headers: { ...init.headers, ...(token && { Authorization: `Bearer ${token}` }) }
  });
  return { status: res.status, body: await res.json() };
}

async function signUp(name) {
  const res = await api('/auth/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `mcp-${name}-${run}@example.com`, password: 'secret123', fullName: name })
  });
  assert.equal(res.status, 201);
  return res.body.token;
}

async function upload(token, name, text) {
  const form = new FormData();
  form.append('file', new Blob([text], { type: 'text/markdown' }), name);
  const res = await api('/files/upload', { method: 'POST', body: form, token });
  assert.equal(res.status, 201);
  for (let i = 0; i < 100; i++) {
    const { body } = await api('/files', { token });
    if (body.documents.find((d) => d.id === res.body.document.id)?.processed) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${name} was not processed`);
}

async function connect(token) {
  const server = createServer(createClient({ baseUrl, token }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}

before(async () => {
  await pool.query(await readFile(new URL('db/init.sql', backend), 'utf8'));
  http = createApp({ authRateLimitMax: 1000 }).listen(0);
  await new Promise((r) => http.once('listening', r));
  baseUrl = `http://127.0.0.1:${http.address().port}`;
  alice = await signUp('alice');
  bob = await signUp('bob');
  await upload(alice, 'syllabus.md', 'Late homework loses ten percent per day. The zebrafish lab is due in week four.');
});

after(async () => {
  http.close();
  await pool.end();
});

test('the server lists its three tools with input schemas', async () => {
  const client = await connect(alice);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['ask_ta', 'list_documents', 'search_notes']);
  const search = tools.find((t) => t.name === 'search_notes');
  assert.deepEqual(search.inputSchema.required, ['query']);
  assert.equal(search.annotations.readOnlyHint, true);
});

test('search_notes returns the passage and the file it came from', async () => {
  const client = await connect(alice);
  const res = await client.callTool({ name: 'search_notes', arguments: { query: 'zebrafish lab due date' } });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(res.structuredContent.results[0].filename, 'syllabus.md');
  assert.match(res.structuredContent.results[0].content, /zebrafish/);
  assert.match(res.content[0].text, /^\[1\] syllabus\.md/);
});

test("search_notes never returns another student's notes", async () => {
  const client = await connect(bob);
  const res = await client.callTool({ name: 'search_notes', arguments: { query: 'zebrafish lab due date' } });
  assert.ok(!res.isError);
  assert.deepEqual(res.structuredContent.results, []);
});

test('invalid arguments are rejected before any API call', async () => {
  const client = await connect(alice);
  const res = await client.callTool({ name: 'search_notes', arguments: { query: 'x', limit: 50 } });
  assert.equal(res.isError, true);
});

test('ask_ta answers from the notes and continues the same conversation', async () => {
  const client = await connect(alice);
  const first = await client.callTool({ name: 'ask_ta', arguments: { question: 'What is the late homework policy?' } });
  assert.ok(!first.isError, first.content[0].text);
  assert.match(first.structuredContent.answer, /ten percent per day/);
  const sessionId = first.structuredContent.session_id;

  const second = await client.callTool({ name: 'ask_ta', arguments: { question: 'And when is the lab due?', session_id: sessionId } });
  assert.equal(second.structuredContent.session_id, sessionId);

  const { body } = await api(`/chat/sessions/${sessionId}/messages`, { token: alice });
  assert.deepEqual(body.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
});

test("ask_ta cannot write into another student's conversation", async () => {
  const mine = await (await connect(alice)).callTool({ name: 'ask_ta', arguments: { question: 'Hello?' } });
  const res = await (await connect(bob)).callTool({
    name: 'ask_ta',
    arguments: { question: 'Hello?', session_id: mine.structuredContent.session_id }
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /404/);
});

test('list_documents shows the uploaded files', async () => {
  const res = await (await connect(alice)).callTool({ name: 'list_documents', arguments: {} });
  assert.deepEqual(res.structuredContent.documents.map((d) => [d.filename, d.processed]), [['syllabus.md', true]]);
});

test('an invalid token gives a clear tool error', async () => {
  const res = await (await connect('not-a-token')).callTool({ name: 'search_notes', arguments: { query: 'policy' } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /token is missing, invalid or expired/);
});

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));

test('the stdio entry point serves the tools to a real MCP client', async () => {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { AUTOMATED_TA_URL: baseUrl, AUTOMATED_TA_TOKEN: alice, PATH: process.env.PATH }
  }));
  const res = await client.callTool({ name: 'list_documents', arguments: {} });
  assert.match(res.content[0].text, /syllabus\.md/);
  await client.close();
});

test('the stdio entry point exits with a message when the token is not set', async () => {
  const child = spawn(process.execPath, [entry], { env: { PATH: process.env.PATH } });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 1);
  assert.match(stderr, /AUTOMATED_TA_TOKEN is not set/);
});
