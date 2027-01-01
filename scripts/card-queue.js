'use strict';

/**
 * Card queue: lets a Claude Code session in any repo work through one
 * project's cards, and nothing else. The board's API has no login and can
 * delete cards and projects, so this script is the only thing such a session
 * should use. Guide: docs/card-queue.md. Tests: scripts/card-queue.test.js
 *
 * The only calls it can make are the seven in `api` below.
 */

const { compareSessionLetters } = require('../src/database/sessionLetters');

const BASE_URL = (process.env.KANBAN_API_URL || 'http://192.168.1.100:8300').replace(/\/+$/, '');
const TIMEOUT_MS = 15000;
const FINISHED_BY = 'Finished by Claude Code, not yet checked by Nick.';

const USAGE = `Usage:
  card-queue.js next <slug> [--phase "<name or short name>"]
  card-queue.js start <slug> <letter>
  card-queue.js finish <slug> <letter> --note "<text>"
  card-queue.js note <slug> <letter> "<text>"`;

// An expected refusal or failure: printed as one line, exit code 1.
class Stop extends Error {}

// --- the API, and only the parts of it these commands need ------------------

async function request(method, path, body) {
  const wrote = method !== 'GET';
  const unsure = wrote ? ' The change may or may not have been saved: look at the card before trying again.' : '';
  let res;
  let text;
  try {
    res = await fetch(BASE_URL + path, {
      method,
      headers: wrote ? { 'Content-Type': 'application/json' } : undefined,
      body: wrote ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    const why = (err.cause && (err.cause.code || err.cause.message)) || err.message;
    throw new Stop(`Can't reach the board at ${BASE_URL} (${why}).${unsure}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Stop(`The board gave an unreadable answer to ${method} ${path} (HTTP ${res.status}).${unsure}`);
  }
  if (!res.ok) {
    throw new Stop(`The board refused ${method} ${path} (HTTP ${res.status}): ${(data && data.error) || 'no reason given'}.`);
  }
  return data;
}

const api = {
  projects: () => request('GET', '/projects'),
  project: (id) => request('GET', `/projects/${Number(id)}`),
  workable: (id) => request('GET', `/projects/${Number(id)}/workable`),
  card: (id) => request('GET', `/cards/${Number(id)}`),
  blocked: (id) => request('GET', `/cards/${Number(id)}/blocked`),
  setStatus: (id, status) => request('PATCH', `/cards/${Number(id)}/status`, { status }),
  setNotes: (id, notes) => request('PATCH', `/cards/${Number(id)}/notes`, { notes }),
};

// --- reading the board ------------------------------------------------------

async function loadProject(slug) {
  const match = (await api.projects()).find((p) => p.slug === slug);
  if (!match) throw new Stop(`There is no project with the slug "${slug}".`);
  return api.project(match.id);
}

const cardsIn = (phases) =>
  phases.flatMap((phase) => phase.subphases.flatMap((sub) =>
    sub.cards
      .slice()
      .sort((a, b) => compareSessionLetters(a.session_letter, b.session_letter))
      .map((card) => ({ ...card, phase_name: phase.name, subphase_name: sub.name }))));

function findCard(project, letter) {
  const wanted = letter.trim().toUpperCase();
  const card = cardsIn(project.phases).find((c) => c.session_letter === wanted);
  if (!card) throw new Stop(`${project.name} has no card ${wanted}.`);
  return card;
}

function pickPhase(project, name) {
  const wanted = name.trim().toLowerCase();
  const is = (value) => (value || '').trim().toLowerCase() === wanted;
  const matches = project.phases.filter((p) => is(p.name) || is(p.short_name));
  if (wanted && matches.length === 1) return matches[0];
  const known = project.phases.map((p) => (p.short_name ? `"${p.name}" (${p.short_name})` : `"${p.name}"`)).join(', ');
  throw new Stop(`${matches.length > 1 && wanted ? 'More than one phase' : 'No phase'} of ${project.name} is called "${name}". Its phases: ${known || 'none'}.`);
}

// Why a card is never one for this script, or null if it is one.
function leftOutReason(card) {
  const reasons = [];
  if (card.resource === 'none') reasons.push('manual card, for a person');
  else if (card.resource === 'tbc') reasons.push('approach not decided yet');
  else if (card.resource === 'anthropic_api') reasons.push('uses the paid API');
  else if (card.resource !== 'claude_sub') reasons.push(`unknown resource "${card.resource}"`);
  if (card.is_placeholder) reasons.push('placeholder');
  if (!(card.prompt_guide || '').trim()) reasons.push('no prompt');
  return reasons.length ? reasons.join(', ') : null;
}

const label = (card) => {
  // Most titles already begin "Session A: ..."
  const title = card.title.replace(new RegExp(`^Session ${card.session_letter}\\s*:\\s*`, 'i'), '');
  return `${card.session_letter}: ${title}`;
};

// --- writing to the board ---------------------------------------------------

async function moveCard(card, status) {
  await api.setStatus(card.id, status);
  const now = (await api.card(card.id)).status;
  if (now !== status) {
    throw new Stop(`Card ${card.session_letter} didn't move: the board still says ${now}, not ${status}.`);
  }
}

function today() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// The route replaces the whole field, so read it fresh and add to the end.
async function addNote(card, text) {
  const before = (await api.card(card.id)).notes || '';
  const entry = `[${today()}] ${text.trim()}`;
  const wanted = before ? `${before}\n\n${entry}` : entry;
  await api.setNotes(card.id, wanted);
  if ((await api.card(card.id)).notes !== wanted) {
    throw new Stop(`The note on card ${card.session_letter} didn't save as sent: check the card's notes.`);
  }
}

// --- commands ---------------------------------------------------------------

async function next({ slug, phase: phaseName }) {
  const project = await loadProject(slug);
  const phase = phaseName === undefined ? null : pickPhase(project, phaseName);
  const scope = phase ? `${project.name}, ${phase.name}` : project.name;
  const inScope = cardsIn(phase ? [phase] : project.phases);

  const started = cardsIn(project.phases).filter((c) => c.status === 'In Progress');
  if (started.length) {
    const card = started.find((c) => !leftOutReason(c) && inScope.some((s) => s.id === c.id));
    if (!card) {
      const c = started[0];
      const why = leftOutReason(c) || `it is in ${c.phase_name}`;
      throw new Stop(`Card ${label(c)} is In Progress but isn't one to work on here (${why}). No other card can start until it is finished.`);
    }
    showCard(project, card, 'already started');
    const others = started.filter((c) => c.id !== card.id);
    if (others.length) console.log(`\nAlso In Progress: ${others.map(label).join('; ')}`);
    return;
  }

  const ids = new Set(inScope.map((c) => c.id));
  const workable = inQueueOrder((await api.workable(project.id)).filter((c) => ids.has(c.id)));
  const ready = workable.filter((c) => !leftOutReason(c));

  if (ready.length) {
    showCard(project, ready[0], 'not started');
    const leftOut = workable.filter((c) => leftOutReason(c));
    if (leftOut.length) {
      console.log('\nLeft out (not blocked, but not for this script):');
      for (const c of leftOut) console.log(`  ${label(c)} (${leftOutReason(c)})`);
    }
    return;
  }

  const remaining = inScope.filter((c) => c.status !== 'Done');
  if (!inScope.length) return console.log(`${scope} has no cards.`);
  if (!remaining.length) return console.log(`${scope} is finished: all ${inScope.length} cards are Done.`);

  console.log(`No card to work on in ${scope}. ${remaining.length} of ${inScope.length} not done:`);
  for (const c of remaining) {
    const reasons = [(await api.blocked(c.id)).reason, leftOutReason(c)].filter(Boolean);
    console.log(`  ${label(c)} (${reasons.join('; ') || 'just became workable: run next again'})`);
  }
}

// The route sorts by phase and subphase but not within a subphase.
function inQueueOrder(cards) {
  const subphases = [...new Set(cards.map((c) => c.subphase_id))];
  return cards.slice().sort((a, b) =>
    subphases.indexOf(a.subphase_id) - subphases.indexOf(b.subphase_id) ||
    compareSessionLetters(a.session_letter, b.session_letter));
}

function showCard(project, card, state) {
  console.log(`Card ${label(card)}`);
  console.log(`State: ${state}`);
  console.log(`Where: ${project.name} > ${card.phase_name} > ${card.subphase_name}`);
  console.log(`\n--- prompt ---\n${card.prompt_guide.trim()}\n--- end of prompt ---`);
}

async function start({ slug, letter }) {
  const project = await loadProject(slug);
  const card = findCard(project, letter);
  if (card.status !== 'Not Started') {
    throw new Stop(`Card ${card.session_letter} can't be started: it is ${card.status}.`);
  }
  const why = leftOutReason(card);
  if (why) throw new Stop(`Card ${card.session_letter} isn't one for this script (${why}).`);
  const other = cardsIn(project.phases).find((c) => c.status === 'In Progress');
  if (other) throw new Stop(`Card ${card.session_letter} can't be started: card ${label(other)} is still In Progress.`);
  const { blocked, reason } = await api.blocked(card.id);
  if (blocked) throw new Stop(`Card ${card.session_letter} is blocked: ${reason}. Leave it alone.`);

  await moveCard(card, 'In Progress');
  console.log(`Card ${label(card)} is now In Progress.`);
}

async function finish({ slug, letter, note: text }) {
  const card = findCard(await loadProject(slug), letter);
  if (card.status !== 'In Progress') {
    throw new Stop(`Card ${card.session_letter} can't be finished: it is ${card.status}, not In Progress.`);
  }
  // Note first: a card must never be Done without one.
  await addNote(card, `${FINISHED_BY} ${text.trim()}`);
  try {
    await moveCard(card, 'Done');
  } catch (err) {
    if (err instanceof Stop) err.message += ' Its note was saved.';
    throw err;
  }
  console.log(`Card ${label(card)} is now Done, and its note is saved.`);
}

async function note({ slug, letter, text }) {
  const card = findCard(await loadProject(slug), letter);
  await addNote(card, text);
  console.log(`Note added to card ${label(card)}. It is still ${card.status}.`);
}

// --- command line -----------------------------------------------------------

const COMMANDS = {
  next: { run: next, args: ['slug'], option: 'phase' },
  start: { run: start, args: ['slug', 'letter'] },
  finish: { run: finish, args: ['slug', 'letter'], option: 'note', required: true },
  note: { run: note, args: ['slug', 'letter', 'text'] },
};

function parse([name, ...rest]) {
  const command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
  if (!command) throw new Stop(`${name ? `Unknown command "${name}".` : 'No command given.'}\n${USAGE}`);
  const values = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) positional.push(rest[i]);
    else if (rest[i] === `--${command.option}` && values[command.option] === undefined && i + 1 < rest.length) {
      values[command.option] = rest[++i];
    } else throw new Stop(`Can't use "${rest[i]}" here.\n${USAGE}`);
  }
  if (positional.length !== command.args.length) {
    throw new Stop(`"${name}" takes ${command.args.map((a) => `<${a}>`).join(' ')}, but got ${positional.length} value(s). Text with spaces needs quotes, and can't contain double quotes in PowerShell.\n${USAGE}`);
  }
  command.args.forEach((arg, i) => { values[arg] = positional[i]; });
  for (const arg of [...command.args, ...(command.required ? [command.option] : [])]) {
    if (!(values[arg] || '').trim()) throw new Stop(`"${name}" needs ${arg === 'note' ? '--note "<text>"' : `a ${arg}`}.\n${USAGE}`);
  }
  return () => command.run(values);
}

(async () => {
  try {
    await parse(process.argv.slice(2))();
  } catch (err) {
    console.error(err instanceof Stop ? err.message : err);
    process.exitCode = 1;
  }
})();
