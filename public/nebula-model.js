// The shape and the arithmetic of Nebula: ideas for a life, before any of them
// is a project. Pure functions only. An idea's priority is its place: one idea
// Now, three at most Next, the rest Later in order, and Someday for the ones
// that are simply nice. Numbers, counts and what is missing are derived.
export const NEBULA_STATES = ['open', 'resting', 'launched'];
export const SIGNAL_KINDS = ['opportunity', 'question', 'connection', 'note'];
export const LAUNCH_TARGETS = ['project', 'video', 'task'];
export const SHELVES = ['now', 'next', 'later', 'someday'];
export const SEATS = { now: 1, next: 3 };
export const PIECES = ['why', 'moment', 'step'];
export const MAX_SIGNALS = 60;
const DAY_MS = 86_400_000;

const line = (value, max, label, required = false) => {
  const text = String(value ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (required && !text) throw new Error(`${label} is required.`);
  if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
  return text;
};
const block = (value, max, label) => {
  const text = String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n');
  if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
  return text;
};
const calendarDate = (value, label) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new Error(`${label} must be a real YYYY-MM-DD date.`);
  return value;
};
export function cleanSignalUrl(value) {
  if (value === null || value === undefined || value === '') return null;
  let url;
  try { url = new URL(String(value).trim()); } catch { throw new Error('A signal link must be a valid web address.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.href.length > 4000) throw new Error('A signal link must be a valid web address.');
  return url.href;
}

// The fields a person edits, cleaned. Used for writes and to validate reads.
export function nebulaFields(input) {
  const area = line(input.area, 40, 'Area');
  return {
    title: line(input.title, 300, 'Idea title', true),
    note: block(input.note, 200_000, 'Note'),
    area: area || null,
    why: block(input.why, 4000, 'Why it matters'),
    moment: block(input.moment, 2000, 'Its moment'),
    momentDate: calendarDate(input.momentDate, 'Moment date'),
    firstStep: block(input.firstStep, 1000, 'First step'),
  };
}
export const NEBULA_FIELDS = ['title', 'note', 'area', 'why', 'moment', 'momentDate', 'firstStep'];

export function signalFields(input) {
  const kind = input.kind ?? 'note';
  if (!SIGNAL_KINDS.includes(kind)) throw new Error('Unknown signal kind.');
  const text = block(input.text, 4000, 'Signal text').trim();
  if (!text) throw new Error('Signal text is required.');
  return { kind, text, url: cleanSignalUrl(input.url), from: line(input.from, 80, 'Signal sender') || 'Agent' };
}

export function validateNebula(nebula) {
  if (!nebula || !Array.isArray(nebula.ideas)) throw new Error('LifeOS data requires nebula.ideas.');
  const ids = new Set();
  const timestamp = (value) => typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
  for (const idea of nebula.ideas) {
    if (!idea || typeof idea.id !== 'string' || !idea.id || ids.has(idea.id)) throw new Error('Invalid or duplicate Nebula idea ID.');
    ids.add(idea.id);
    const fields = nebulaFields(idea);
    for (const key of NEBULA_FIELDS) if (idea[key] !== fields[key]) throw new Error(`Nebula idea ${idea.id} has invalid ${key}.`);
    if (idea.shelf !== null && !SHELVES.includes(idea.shelf)) throw new Error(`Nebula idea ${idea.id} has an unknown place.`);
    if (typeof idea.order !== 'number' || !Number.isFinite(idea.order)) throw new Error(`Nebula idea ${idea.id} has an invalid order.`);
    if (!NEBULA_STATES.includes(idea.state)) throw new Error(`Nebula idea ${idea.id} has an unknown state.`);
    if ((idea.state === 'launched') !== Boolean(idea.launched) || (idea.launched && (!LAUNCH_TARGETS.includes(idea.launched.kind) || !idea.launched.id || !timestamp(idea.launched.at)))) {
      throw new Error(`Nebula idea ${idea.id} has an invalid launch.`);
    }
    if (![idea.createdAt, idea.updatedAt, idea.visitedAt].every(timestamp)) throw new Error(`Nebula idea ${idea.id} needs valid timestamps.`);
    if (!Array.isArray(idea.signals) || idea.signals.length > MAX_SIGNALS) throw new Error(`Nebula idea ${idea.id} has invalid signals.`);
    const signalIds = new Set();
    for (const signal of idea.signals) {
      if (!signal || typeof signal.id !== 'string' || !signal.id || signalIds.has(signal.id)) throw new Error('Invalid or duplicate signal ID.');
      signalIds.add(signal.id);
      const clean = signalFields(signal);
      if (Object.keys(clean).some((key) => signal[key] !== clean[key]) || !timestamp(signal.createdAt)) throw new Error(`Signal ${signal.id} is invalid.`);
      if (![null, 'kept', 'dismissed'].includes(signal.verdict) || typeof signal.answer !== 'string') throw new Error(`Signal ${signal.id} has an invalid reply.`);
    }
  }
}

// The shelves as lists of ideas, best first. `fresh` holds what nobody has
// placed yet. Seats always hold: whoever does not fit leads the shelf below.
export function shelvesOf(ideas) {
  const open = ideas.filter((idea) => idea.state === 'open');
  const on = (shelf) => open.filter((idea) => idea.shelf === shelf).sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const now = on('now');
  const next = [...now.splice(SEATS.now), ...on('next')];
  const later = [...next.splice(SEATS.next), ...on('later')];
  return { now, next, later, someday: on('someday'), fresh: open.filter((idea) => !SHELVES.includes(idea.shelf)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
}

// Where everything goes when one idea moves. Returns only the ideas that
// change, as { id, shelf, order }. The idea that moved keeps its seat, and the
// last of the others makes room: Now steps down to Next, Next leads Later.
export function placeMoves(ideas, id, shelf, { beforeId = null, at = 'bottom' } = {}) {
  if (!SHELVES.includes(shelf)) throw new Error('Choose now, next, later or someday.');
  const shelves = shelvesOf(ideas.map((idea) => (idea.id === id ? { ...idea, state: 'resting' } : idea)));
  const lists = Object.fromEntries(SHELVES.map((name) => [name, shelves[name].map((idea) => idea.id)]));
  const target = lists[shelf];
  const before = beforeId ? target.indexOf(beforeId) : -1;
  target.splice(before >= 0 ? before : at === 'top' ? 0 : SEATS[shelf] ? Math.min(target.length, SEATS[shelf] - 1) : target.length, 0, id);
  for (const [from, to] of [['now', 'next'], ['next', 'later']]) {
    while (lists[from].length > SEATS[from]) {
      const index = lists[from].at(-1) === id ? lists[from].length - 2 : lists[from].length - 1;
      lists[to].unshift(...lists[from].splice(index, 1));
    }
  }
  const byId = new Map(ideas.map((idea) => [idea.id, idea]));
  const moves = [];
  for (const name of SHELVES) moves.push(...renumber(lists[name], name, byId, id));
  return moves;
}
// Keeps every order that is already right, so a move touches few records.
function renumber(ids, shelf, byId, movedId) {
  const moves = [];
  let last = -Infinity;
  for (const [index, id] of ids.entries()) {
    const idea = byId.get(id);
    if (id !== movedId && idea.shelf === shelf && idea.order > last) { last = idea.order; continue; }
    const following = ids.slice(index + 1).map((other) => byId.get(other)).find((other) => other.id !== movedId && other.shelf === shelf && other.order > last);
    let order = following ? (last === -Infinity ? following.order - 1 : (last + following.order) / 2) : last === -Infinity ? 1 : last + 1;
    if (!(order > last)) order = last + 1;
    last = order;
    if (idea.shelf !== shelf || idea.order !== order) moves.push({ id, shelf, order });
  }
  return moves;
}

// Finding an idea's place by asking "this or that?". Each answer halves what is
// left, and nobody is asked more than three times about one idea.
export const MAX_QUESTIONS = 3;
export const startInsert = (size) => ({ low: 0, high: size, asked: 0 });
export const insertDone = (range) => range.low >= range.high || range.asked >= MAX_QUESTIONS;
export const insertIndex = (range) => Math.floor((range.low + range.high) / 2);
export function insertAnswer(range, answer) {
  const middle = insertIndex(range);
  const asked = range.asked + 1;
  if (answer === 'close') return { low: middle + 1, high: middle + 1, asked };
  return answer === 'new' ? { low: range.low, high: middle, asked } : { low: middle + 1, high: range.high, asked };
}

// Who to weigh when there is no Now, or the person wants to choose again.
export function contenders(ideas) {
  const { now, next, later } = shelvesOf(ideas);
  const pool = [...now, ...next];
  return pool.length < 2 ? [...pool, ...later].slice(0, 3) : pool;
}

export function hydrateIdea(idea, today) {
  const pieces = {
    why: Boolean(idea.why.trim()),
    moment: Boolean(idea.moment.trim() || idea.momentDate),
    step: Boolean(idea.firstStep.trim()),
  };
  const waiting = idea.state === 'open' ? idea.signals.filter((signal) => !signal.verdict).length : 0;
  const touched = idea.visitedAt > idea.updatedAt ? idea.visitedAt : idea.updatedAt;
  const quietDays = Math.max(0, Math.floor((Date.parse(`${today}T23:59:59Z`) - Date.parse(touched)) / DAY_MS));
  const opportunity = idea.signals.some((signal) => signal.kind === 'opportunity' && signal.verdict !== 'dismissed');
  const calling = idea.state !== 'open' ? null : idea.momentDate && idea.momentDate <= today ? 'date' : opportunity ? 'opportunity' : null;
  return { ...idea, pieces, formed: PIECES.filter((key) => pieces[key]).length, waiting, quietDays, calling, missing: PIECES.filter((key) => !pieces[key]) };
}

export function hydrateNebula(nebula, today) {
  const ideas = nebula.ideas.map((idea) => hydrateIdea(idea, today));
  const shelves = shelvesOf(ideas);
  // The number beside an idea: 1 is Now, 2 to 4 are Next, and Later goes on.
  let rank = shelves.now.length ? 0 : 1;
  for (const shelf of SHELVES) for (const idea of shelves[shelf]) { idea.shelf = shelf; idea.rank = shelf === 'someday' ? null : (rank += 1); }
  for (const idea of ideas) idea.rank ??= null;
  const open = ideas.filter((idea) => idea.state === 'open');
  const areas = new Map();
  for (const idea of open) if (idea.area) areas.set(idea.area, (areas.get(idea.area) || 0) + 1);
  return {
    ideas,
    shelves: Object.fromEntries(Object.entries(shelves).map(([name, list]) => [name, list.map((idea) => idea.id)])),
    areas: [...areas].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
    summary: {
      open: open.length, unsorted: shelves.fresh.length, now: shelves.now.length, next: shelves.next.length,
      later: shelves.later.length, someday: shelves.someday.length,
      resting: ideas.filter((idea) => idea.state === 'resting').length, launched: ideas.filter((idea) => idea.state === 'launched').length,
      waiting: open.reduce((sum, idea) => sum + idea.waiting, 0),
    },
  };
}
