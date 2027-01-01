'use strict';

// Tests scripts/card-queue.js as a session would run it: from another folder,
// by its full path. The board is the real pi-server/server.js on a temporary
// database, behind a small proxy that records every call and can break one.
// Never touches the Pi.
//
// Run with plain node: node scripts/card-queue.test.js
// The server needs express, which lives in the Pi image and not in this repo's
// node_modules. Install it in any other folder and point NODE_PATH at it:
//   npm install express@4     (in, say, C:\Temp\express)
//   $env:NODE_PATH='C:\Temp\express\node_modules'; node scripts/card-queue.test.js

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(__dirname, 'card-queue.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'card-queue-'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${ok || detail === undefined ? '' : `\n      got: ${JSON.stringify(detail)}`}`);
  if (ok) passed++; else failed++;
}

// --- test boards ------------------------------------------------------------

const card = (letter, extra = {}) => ({
  session_letter: letter, title: `Session ${letter}: Card ${letter}`, prompt_guide: `Do ${letter}.\nSecond line.`, ...extra,
});
const board = (slug, phases) => ({ project: { name: slug.toUpperCase(), slug }, phases });
const phase = (name, short_name, ...subs) => ({
  name, short_name, subphases: subs.map((cards, i) => ({ name: `${name} sub ${i + 1}`, cards })),
});

const BOARDS = [
  // Letters stored out of order on purpose
  board('order', [phase('Phase 1', 'p1', [card('AA'), card('T10'), card('Z'), card('T2')]), phase('Phase 2', 'p2', [card('B')])]),
  board('other', [phase('Phase 1', 'p1', [card('Q')])]),
  board('kinds', [
    phase('Phase 1', 'p1', [
      card('A', { resource: 'none' }), card('B', { resource: 'tbc' }), card('C', { resource: 'anthropic_api' }),
      card('D', { is_placeholder: true }), card('E', { prompt_guide: null }), card('F'),
    ]),
    phase('Phase 2', 'p2', [
      card('G', { external_dependencies: [{ project_slug: 'other', card_letter: 'Q' }] }),
      card('H', { depends_on_cards: ['F'] }),
      card('I', { depends_on_cards: ['F'], resource: 'none' }),
    ]),
    phase('Phase 3', 'p3', []),
  ]),
  board('notes', [phase('Phase 1', 'p1', [card('A'), card('B'), card('C'), card('D')])]),
  board('manual', [phase('Phase 1', 'p1', [card('A', { resource: 'none', status: 'In Progress' }), card('B')])]),
];

// --- plumbing ---------------------------------------------------------------

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

let serverUrl;
async function call(method, url, body) {
  const res = await fetch(serverUrl + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  return res.json();
}

const calls = [];
let fault = null; // { match, action: 'fail' | 'ignore' | 'drop' }
const proxy = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const line = `${req.method} ${req.url}`;
    calls.push(line);
    const broken = fault && fault.match.test(line) ? fault.action : null;
    if (broken === 'drop') return req.socket.destroy();
    res.setHeader('Content-Type', 'application/json');
    if (broken === 'fail') { res.statusCode = 400; return res.end('{"error":"made to fail"}'); }
    if (broken === 'ignore') return res.end('{"updated":true}');
    const up = await fetch(serverUrl + req.url, {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
    });
    res.statusCode = up.status;
    res.end(await up.text());
  });
});

let proxyUrl;
function run(args, url = proxyUrl) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: tmp, env: { ...process.env, KANBAN_API_URL: url } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function runBroken(match, action, args) {
  fault = { match, action };
  const result = await run(args);
  fault = null;
  return result;
}

async function getCard(slug, letter) {
  const { id } = (await call('GET', '/projects')).find((p) => p.slug === slug);
  const project = await call('GET', `/projects/${id}`);
  return project.phases.flatMap((p) => p.subphases.flatMap((s) => s.cards)).find((c) => c.session_letter === letter);
}
const setStatus = async (slug, letter, status) => call('PATCH', `/cards/${(await getCard(slug, letter)).id}/status`, { status });

// A refusal: non-zero, one line, nothing on stdout, and the reason in it
const refused = (r, pattern) => r.code !== 0 && r.out === '' && r.err.trim().split('\n').length === 1 && pattern.test(r.err);
const DATE = '\\[\\d{4}-\\d{2}-\\d{2}\\]';

// --- tests ------------------------------------------------------------------

async function tests() {
  let r;

  console.log('\nnext: order and phases');
  const seen = [];
  for (let i = 0; i < 5; i++) {
    r = await run(['next', 'order']);
    const letter = (r.out.match(/^Card (\S+):/) || [])[1];
    seen.push(letter);
    if (letter) await setStatus('order', letter, 'Done');
  }
  check('T2 before T10, Z before AA, then the next phase', seen.join() === 'T2,T10,Z,AA,B', seen);
  r = await run(['next', 'order']);
  check('a finished project says so', r.code === 0 && /ORDER is finished: all 5 cards are Done/.test(r.out), r);
  await setStatus('order', 'B', 'Not Started');
  r = await run(['next', 'order', '--phase', 'p1']);
  check('a finished phase says so', r.code === 0 && /ORDER, Phase 1 is finished: all 4/.test(r.out), r);
  r = await run(['next', 'order', '--phase', 'phase 2']);
  check('--phase takes the full name', r.code === 0 && /^Card B: Card B\n/.test(r.out), r);
  check('the full prompt is shown', r.out.includes('--- prompt ---\nDo B.\nSecond line.\n--- end of prompt ---'), r.out);
  r = await run(['next', 'order', '--phase', 'p9']);
  check('an unknown phase is an error', refused(r, /No phase of ORDER is called "p9"/), r);
  r = await run(['next', 'kinds', '--phase', 'p3']);
  check('an empty phase says it has no cards', r.code === 0 && /has no cards/.test(r.out), r);

  console.log('\nnext: cards left out and blocked');
  r = await run(['next', 'kinds']);
  check('skips to the first card it may take', /^Card F:/.test(r.out), r);
  for (const [letter, why] of [['A', 'manual card'], ['B', 'not decided'], ['C', 'paid API'], ['D', 'placeholder'], ['E', 'no prompt']]) {
    check(`lists ${letter} as left out (${why})`, new RegExp(`\\n  ${letter}: .*${why}`).test(r.out), r.out);
  }
  r = await run(['next', 'kinds', '--phase', 'p2']);
  check('nothing to take: each remaining card has its reason', r.code === 0 && /3 of 3 not done/.test(r.out)
    && /G: .*Waiting on external: other\/Q/.test(r.out) && /H: .*Waiting on card: F/.test(r.out)
    && /I: .*Waiting on card: F; manual card/.test(r.out), r);

  console.log('\nstart');
  for (const letter of ['A', 'B', 'C', 'D', 'E']) {
    r = await run(['start', 'kinds', letter]);
    check(`refuses ${letter}, a kind left out`, refused(r, /isn't one for this script/), r);
  }
  r = await run(['start', 'kinds', 'H']);
  check('refuses a card blocked on this board', refused(r, /blocked: Waiting on card: F/), r);
  r = await run(['start', 'kinds', 'G']);
  check('refuses a card blocked by another board', refused(r, /blocked: Waiting on external: other\/Q/), r);
  check('the refused cards have not moved', (await Promise.all(['A', 'B', 'C', 'D', 'E', 'G', 'H'].map((l) => getCard('kinds', l)))).every((c) => c.status === 'Not Started'));
  r = await run(['start', 'kinds', 'f']);
  check('starts a card (lower-case letter accepted)', r.code === 0 && (await getCard('kinds', 'F')).status === 'In Progress', r);
  r = await run(['start', 'kinds', 'F']);
  check('refuses a card already started', refused(r, /it is In Progress/), r);
  await setStatus('other', 'Q', 'Done');
  r = await run(['start', 'kinds', 'G']);
  check('refuses while another card is In Progress', refused(r, /card F: Card F is still In Progress/), r);
  r = await run(['next', 'kinds']);
  check('next shows the started card, marked', r.code === 0 && /^Card F:.*\nState: already started/.test(r.out) && r.out.includes('Do F.'), r);
  r = await run(['next', 'kinds', '--phase', 'p2']);
  check('next in another phase refuses while it is In Progress', refused(r, /F: Card F is In Progress.*Phase 1/), r);
  r = await run(['next', 'manual']);
  check("next doesn't hand over a started manual card", refused(r, /A: Card A is In Progress.*manual card/), r);

  console.log('\nfinish');
  r = await run(['finish', 'kinds', 'F']);
  check('needs a note', r.code !== 0 && /needs --note/.test(r.err), r);
  r = await run(['finish', 'kinds', 'F', '--note', '  ']);
  check('refuses an empty note', r.code !== 0 && /needs --note/.test(r.err), r);
  r = await run(['finish', 'kinds', 'G', '--note', 'x']);
  check('refuses a card not In Progress', refused(r, /it is Not Started, not In Progress/), r);
  await call('PATCH', `/cards/${(await getCard('kinds', 'F')).id}/notes`, { notes: 'Nick wrote this.\nKeep it £.' });
  r = await run(['finish', 'kinds', 'F', '--note', 'Built it.']);
  let c = await getCard('kinds', 'F');
  check('moves the card to Done', r.code === 0 && c.status === 'Done' && Boolean(c.completed_at), r);
  check('keeps the existing notes and adds the dated one', new RegExp(`^Nick wrote this\\.\\nKeep it £\\.\\n\\n${DATE} Finished by Claude Code, not yet checked by Nick\\. Built it\\.$`).test(c.notes), c.notes);
  r = await run(['start', 'kinds', 'G']);
  check('a card unblocked on another board can start', r.code === 0, r);
  r = await run(['start', 'kinds', 'F']);
  check('refuses to start a Done card', refused(r, /it is Done/), r);

  console.log('\nnote');
  r = await run(['note', 'notes', 'A', 'First "quoted" note']);
  c = await getCard('notes', 'A');
  check('adds a dated note to an empty field', r.code === 0 && new RegExp(`^${DATE} First "quoted" note$`).test(c.notes), c.notes);
  r = await run(['note', 'notes', 'A', 'Second']);
  c = await getCard('notes', 'A');
  check('a second note goes after the first', new RegExp(`^${DATE} First "quoted" note\\n\\n${DATE} Second$`).test(c.notes), c.notes);
  check("note doesn't move the card", c.status === 'Not Started');
  r = await run(['note', 'notes', 'A', ' ']);
  check('refuses an empty note', r.code !== 0 && /needs a text/.test(r.err), r);

  console.log('\nwhen the board misbehaves');
  r = await runBroken(/^PATCH .*status/, 'ignore', ['start', 'notes', 'B']);
  check("a start that didn't take is an error", refused(r, /didn't move: the board still says Not Started/), r);
  await run(['start', 'notes', 'B']);
  r = await runBroken(/^PATCH .*notes/, 'fail', ['finish', 'notes', 'B', '--note', 'x']);
  c = await getCard('notes', 'B');
  check('a failed note leaves the card In Progress', refused(r, /made to fail/) && c.status === 'In Progress' && !c.notes, { r, c });
  r = await runBroken(/^PATCH .*notes/, 'ignore', ['finish', 'notes', 'B', '--note', 'x']);
  c = await getCard('notes', 'B');
  check("a note that didn't take leaves the card In Progress", refused(r, /didn't save as sent/) && c.status === 'In Progress', { r, c });
  calls.length = 0;
  r = await runBroken(/^PATCH .*notes/, 'drop', ['finish', 'notes', 'B', '--note', 'x']);
  check('a dropped write says it is unsure, and is not retried', refused(r, /may or may not have been saved/) && calls.filter((l) => l.startsWith('PATCH')).length === 1, { r, calls });
  r = await runBroken(/^PATCH .*status/, 'fail', ['finish', 'notes', 'B', '--note', 'Real note']);
  c = await getCard('notes', 'B');
  check('a failed move says the note was saved', refused(r, /made to fail.*Its note was saved/) && c.status === 'In Progress' && /Real note/.test(c.notes), { r, c });
  const gone = `http://127.0.0.1:${await freePort()}`;
  for (const args of [['next', 'notes'], ['start', 'notes', 'C'], ['finish', 'notes', 'B', '--note', 'x'], ['note', 'notes', 'A', 'x']]) {
    r = await run(args, gone);
    check(`${args[0]}: an unreachable board is a one-line error`, refused(r, /Can't reach the board/), r);
  }

  console.log('\nbad input');
  for (const args of [['next', 'nope'], ['start', 'nope', 'A'], ['finish', 'nope', 'A', '--note', 'x'], ['note', 'nope', 'A', 'x']]) {
    r = await run(args);
    check(`${args[0]}: unknown project`, refused(r, /no project with the slug "nope"/), r);
  }
  for (const args of [['start', 'notes', 'ZZ'], ['finish', 'notes', 'ZZ', '--note', 'x'], ['note', 'notes', 'ZZ', 'x']]) {
    r = await run(args);
    check(`${args[0]}: unknown letter`, refused(r, /NOTES has no card ZZ/), r);
  }
  calls.length = 0;
  for (const args of [[], ['delete', 'notes', 'A'], ['constructor'], ['next'], ['next', 'notes', 'A'], ['start', 'notes', 'A', '--force'], ['note', 'notes', 'A', 'two', 'words'], ['next', 'notes', '--phase']]) {
    r = await run(args);
    check(`refuses: ${args.join(' ') || '(nothing)'}`, r.code !== 0 && /Usage:/.test(r.err), r);
  }
  check('bad usage never reaches the board', calls.length === 0, calls);
}

async function main() {
  const port = await freePort();
  serverUrl = `http://127.0.0.1:${port}`;
  // Electron's Node, because better-sqlite3 is built for it
  const server = spawn(require('electron'), [path.join(ROOT, 'pi-server', 'server.js')], {
    cwd: tmp,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', KANBAN_API_PORT: String(port), KANBAN_DB_PATH: path.join(tmp, 'test.db') },
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const closed = new Promise((resolve) => server.on('close', resolve));

  const allCalls = new Set();
  const push = calls.push.bind(calls);
  calls.push = (line) => { allCalls.add(line.replace(/\d+/g, ':id')); return push(line); };

  try {
    let up = false;
    for (let i = 0; i < 100 && !up && server.exitCode === null; i++) {
      up = await fetch(`${serverUrl}/health`).then((r) => r.ok, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    if (!up) throw new Error(`the test server didn't start (is express on NODE_PATH?):\n${log}`);
    for (const b of BOARDS) await call('POST', '/projects/import', b);
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

    await tests();

    const allowed = ['GET /projects', 'GET /projects/:id', 'GET /projects/:id/workable', 'GET /cards/:id', 'GET /cards/:id/blocked', 'PATCH /cards/:id/status', 'PATCH /cards/:id/notes'];
    console.log('');
    check('across every test, only the seven allowed calls were made', [...allCalls].sort().join() === allowed.slice().sort().join(), [...allCalls]);
  } finally {
    proxy.close();
    proxy.closeAllConnections();
    server.kill();
    await closed;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
