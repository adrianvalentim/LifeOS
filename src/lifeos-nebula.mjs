// Nebula writes. Each runs in the shared locked, validated, journaled store
// transaction. Launching creates the project, video or task in the same
// transaction, so one Undo takes both back.
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_STORE_PATH,
  buildValidatedState,
  insertCreationIdea,
  insertTask,
  mutateStore,
  normalizeText,
  removeCreationIdea,
  resolveNow,
} from './lifeos-data.mjs';
import { insertProject } from './lifeos-manage.mjs';
import { MAX_SIGNALS, NEBULA_FIELDS, nebulaFields, placeMoves, signalFields } from '../public/nebula-model.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireIdea(store, id) {
  const idea = store.nebula.ideas.find((item) => item.id === id);
  if (!idea) throw new Error('Nebula idea not found.');
  return idea;
}
// An area typed again in another case joins the one that exists.
function sameArea(store, area) {
  if (!area) return area;
  return store.nebula.ideas.find((idea) => idea.area && normalizeText(idea.area) === normalizeText(area))?.area || area;
}
const touch = (idea, now) => {
  idea.updatedAt = new Date(Math.max(now.getTime(), new Date(idea.updatedAt).getTime() + 1)).toISOString();
};
async function transact(input, storePath, mutator) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => mutator(current, now), storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}
function newIdea(store, input, now) {
  const timestamp = now.toISOString();
  const fields = nebulaFields(input);
  const idea = { id: input.id || randomUUID(), ...fields, area: sameArea(store, fields.area), shelf: null, order: 0, state: 'open', launched: null, signals: [], createdAt: timestamp, updatedAt: timestamp, visitedAt: timestamp };
  store.nebula.ideas.push(idea);
  if (input.shelf) applyPlace(store, idea.id, input.shelf);
  return idea;
}
function applyPlace(store, id, shelf, position) {
  for (const { id: moved, ...place } of placeMoves(store.nebula.ideas, id, shelf, position)) Object.assign(requireIdea(store, moved), place);
}

export const captureNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  if (input.id && !UUID.test(input.id)) throw new Error('Invalid idea ID.');
  const existing = input.id && store.nebula.ideas.find((idea) => idea.id === input.id);
  return { idea: existing || newIdea(store, input, now) };
});

export const updateNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  const patch = Object.fromEntries(NEBULA_FIELDS.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
  const fields = nebulaFields({ ...idea, ...patch });
  fields.area = patch.area === undefined ? idea.area : sameArea({ nebula: { ideas: store.nebula.ideas.filter((item) => item !== idea) } }, fields.area);
  if (NEBULA_FIELDS.some((key) => fields[key] !== idea[key])) {
    Object.assign(idea, fields);
    touch(idea, now);
  }
  return { idea };
});

// Priority is a place. Moving one idea makes room for it in the same write.
export const placeNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  if (idea.state === 'launched') throw new Error('This idea was already launched.');
  if (input.beforeIdeaId) requireIdea(store, input.beforeIdeaId);
  const before = new Map(store.nebula.ideas.map((item) => [item.id, item.shelf]));
  applyPlace(store, idea.id, input.shelf, { beforeId: input.beforeIdeaId, at: input.at });
  idea.state = 'open';
  idea.visitedAt = now.toISOString();
  const madeRoom = store.nebula.ideas.filter((item) => item !== idea && item.shelf !== before.get(item.id)).map((item) => ({ id: item.id, title: item.title, shelf: item.shelf }));
  return { idea, madeRoom };
});

export const restNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  if (idea.state === 'launched') throw new Error('This idea was already launched.');
  idea.state = input.resting === false ? 'open' : 'resting';
  idea.shelf = null; // brought back, it is weighed again
  touch(idea, now);
  return { idea };
});

export const visitNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  idea.visitedAt = now.toISOString();
  return { idea };
});

export const deleteNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store) => {
  const idea = requireIdea(store, input.ideaId);
  store.nebula.ideas = store.nebula.ideas.filter((item) => item !== idea);
  return { idea };
});

// Agents run again and again, so the same find is only ever left once.
export const signalNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  if (idea.state === 'launched') throw new Error('This idea was already launched.');
  const fields = signalFields(input);
  const existing = idea.signals.find((signal) => (fields.url && signal.url === fields.url) || normalizeText(signal.text) === normalizeText(fields.text));
  if (existing) return { idea, signal: existing, alreadyLeft: true };
  if (idea.signals.length >= MAX_SIGNALS) {
    const index = idea.signals.findIndex((signal) => signal.verdict === 'dismissed');
    if (index < 0) throw new Error(`An idea can hold at most ${MAX_SIGNALS} signals.`);
    idea.signals.splice(index, 1);
  }
  const signal = { id: randomUUID(), ...fields, createdAt: now.toISOString(), verdict: null, answer: '' };
  idea.signals.push(signal);
  return { idea, signal };
});

export const answerNebulaSignal = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  const signal = idea.signals.find((item) => item.id === input.signalId);
  if (!signal) throw new Error('Signal not found.');
  const answer = String(input.answer ?? signal.answer).trim();
  if (answer.length > 4000) throw new Error('A reply must be 4000 characters or fewer.');
  signal.verdict = input.verdict ?? 'kept';
  signal.answer = answer;
  idea.visitedAt = now.toISOString();
  return { idea, signal };
});

export const launchNebulaIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const idea = requireIdea(store, input.ideaId);
  if (idea.state === 'launched') throw new Error('This idea was already launched.');
  const title = input.title || idea.title;
  const story = [idea.why.trim(), idea.note.trim()].filter(Boolean).join('\n\n');
  const shorten = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  let record;
  if (input.to === 'project') {
    record = insertProject(store, {
      name: shorten(title, 120), note: shorten(story, 4000), status: input.status || 'next_up',
      ...(input.domain ? { domain: input.domain } : {}),
      ...(idea.firstStep.trim() ? { nextAction: shorten(idea.firstStep.replace(/\s+/g, ' ').trim(), 300) } : {}),
    }, now);
  } else if (input.to === 'video') {
    record = insertCreationIdea(store, { title, type: input.videoType || 'long_video', markdown: shorten([story, idea.firstStep.trim() && `First step: ${idea.firstStep.trim()}`].filter(Boolean).join('\n\n'), 200_000) }, randomUUID(), now);
  } else if (input.to === 'task') {
    record = insertTask(store, { title, notes: shorten([story, idea.firstStep.trim()].filter(Boolean).join('\n\n'), 4000) }, now);
  } else throw new Error('Choose project, video or task.');
  idea.state = 'launched';
  idea.shelf = null;
  idea.launched = { kind: input.to, id: record.id, at: now.toISOString() };
  touch(idea, now);
  return { idea, launched: { kind: input.to, id: record.id, title: record.title || record.name } };
});

// Brings an idea over from Videos: its writing comes along as the note.
export const adoptVideoIdea = (input, storePath = DEFAULT_STORE_PATH) => transact(input, storePath, (store, now) => {
  const { idea: video } = removeCreationIdea(store, input.videoId, now);
  return { idea: newIdea(store, { title: video.title, note: video.markdown, area: input.area }, now) };
});
