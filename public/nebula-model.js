// The shape and the arithmetic of Nebula: ideas for a life, before any of them
// is a project. Pure functions only. Phase, readiness, order and the question
// to ask are always derived from what the person wrote, never stored.
export const NEBULA_STATES = ['open', 'resting', 'launched'];
export const SIGNAL_KINDS = ['opportunity', 'question', 'connection', 'note'];
export const LAUNCH_TARGETS = ['project', 'video', 'task'];
export const PIECES = ['why', 'place', 'moment', 'step'];
export const MAX_SIGNALS = 60;
const DAY_MS = 86_400_000;
const COOLING_DAYS = 45;

const QUESTIONS = {
  why: 'Why does this one pull you?',
  place: 'How big is it, and how hard does it pull?',
  moment: 'What would have to be true for this to be its moment?',
  step: 'What is the smallest first step, one you could finish in an hour?',
};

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
const degree = (value, label) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new Error(`${label} must be a number from 0 to 100.`);
  return Math.round(value * 10) / 10;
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
    gravity: degree(input.gravity, 'Gravity'),
    effort: degree(input.effort, 'Effort'),
  };
}
export const NEBULA_FIELDS = ['title', 'note', 'area', 'why', 'moment', 'momentDate', 'firstStep', 'gravity', 'effort'];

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

export function hydrateIdea(idea, today) {
  const pieces = {
    why: Boolean(idea.why.trim()),
    place: idea.gravity !== null && idea.effort !== null,
    moment: Boolean(idea.moment.trim() || idea.momentDate),
    step: Boolean(idea.firstStep.trim()),
  };
  const formed = PIECES.filter((key) => pieces[key]).length;
  const phase = idea.state !== 'open' ? idea.state : formed === 0 ? 'dust' : formed === PIECES.length ? 'ready' : 'forming';
  const waiting = idea.state === 'open' ? idea.signals.filter((signal) => !signal.verdict).length : 0;
  const touched = idea.visitedAt > idea.updatedAt ? idea.visitedAt : idea.updatedAt;
  const quietDays = Math.max(0, Math.floor((Date.parse(`${today}T23:59:59Z`) - Date.parse(touched)) / DAY_MS));
  const opportunity = idea.signals.some((signal) => signal.kind === 'opportunity' && signal.verdict !== 'dismissed');
  const calling = idea.state !== 'open' ? null : idea.momentDate && idea.momentDate <= today ? 'date' : opportunity ? 'opportunity' : null;
  return { ...idea, pieces, formed, phase, waiting, quietDays, calling, missing: PIECES.filter((key) => !pieces[key]) };
}

// What to begin next: strong pull first, small before vast, thought-through
// before vague, and anything whose moment has come ahead of the rest.
export function launchOrder(ideas) {
  return ideas
    .filter((idea) => idea.state === 'open' && idea.pieces.place)
    .map((idea) => ({
      id: idea.id,
      score: Math.round(idea.gravity * 0.55 + (100 - idea.effort) * 0.25 + idea.formed * 5 + (idea.calling ? 30 : 0)),
      reasons: [
        idea.calling === 'date' ? 'its date has come' : idea.calling === 'opportunity' ? 'an agent found an opening' : null,
        idea.gravity >= 66 ? 'pulls hard' : null,
        idea.effort <= 25 ? 'small' : idea.effort <= 45 ? 'a few weeks at most' : null,
        idea.formed === PIECES.length ? 'fully thought through' : idea.pieces.step ? 'you know the first step' : null,
      ].filter(Boolean),
    }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

// One idea, one question. Ideas whose moment came are asked about first, then
// the missing piece of whatever pulls hardest and was left alone the longest.
export function questionsFor(ideas) {
  const open = ideas.filter((idea) => idea.state === 'open');
  const out = [];
  for (const idea of open) {
    if (idea.calling === 'date') {
      out.push({ ideaId: idea.id, piece: 'due', text: idea.moment.trim() ? 'You said this would be its moment. Is it?' : 'Its date has come. Is it time?', weight: 1000 });
      continue;
    }
    const weight = (idea.gravity ?? 45) + Math.min(60, idea.quietDays * 3) + (idea.formed ? 12 : 0);
    if (idea.missing.length) out.push({ ideaId: idea.id, piece: idea.missing[0], text: QUESTIONS[idea.missing[0]], weight });
    else if (idea.quietDays >= COOLING_DAYS) out.push({ ideaId: idea.id, piece: 'cooling', text: 'You have not touched this in a while. Does it still burn?', weight });
  }
  return out.sort((a, b) => b.weight - a.weight || a.ideaId.localeCompare(b.ideaId)).map(({ weight, ...question }) => question);
}

export function hydrateNebula(nebula, today) {
  const ideas = nebula.ideas.map((idea) => hydrateIdea(idea, today));
  const open = ideas.filter((idea) => idea.state === 'open');
  const areas = new Map();
  for (const idea of open) if (idea.area) areas.set(idea.area, (areas.get(idea.area) || 0) + 1);
  const count = (phase) => ideas.filter((idea) => idea.phase === phase).length;
  return {
    ideas,
    questions: questionsFor(ideas),
    next: launchOrder(ideas),
    areas: [...areas].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
    summary: {
      open: open.length, dust: count('dust'), forming: count('forming'), ready: count('ready'),
      resting: count('resting'), launched: count('launched'),
      waiting: open.reduce((sum, idea) => sum + idea.waiting, 0),
    },
  };
}
