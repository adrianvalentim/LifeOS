// Nebula: what is derived, what agents may leave, and how an idea becomes
// something real and comes back with one undo.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCommand } from '../src/commands/index.mjs';
import { DEMO_STORE_PATH, readStore } from '../src/lifeos-data.mjs';
import { hydrateNebula, launchOrder, questionsFor, validateNebula } from '../public/nebula-model.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lifeos-nebula-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'lifeos.json');
  await writeFile(storePath, await readFile(DEMO_STORE_PATH), { mode: 0o600 });
  const run = (name, input = {}, extra = {}) => runCommand(name, input, { storePath, source: 'test', ...extra });
  const idea = async (id) => (await readStore(storePath)).nebula.ideas.find((item) => item.id === id);
  return { storePath, run, idea };
}
const AT = '2026-08-01T12:00:00.000Z';
const make = (id, extra = {}) => ({ id, title: id, note: '', area: null, why: '', moment: '', momentDate: null, firstStep: '', gravity: null, effort: null, state: 'open', launched: null, signals: [], createdAt: AT, updatedAt: AT, visitedAt: AT, ...extra });
const whole = { why: 'Because', gravity: 60, effort: 20, moment: 'A free month', firstStep: 'Call Ana' };

test('a store from before Nebula opens with no ideas and keeps its schema version', async (t) => {
  const { storePath, run } = await fixture(t);
  const raw = JSON.parse(await readFile(storePath, 'utf8'));
  delete raw.nebula;
  await writeFile(storePath, JSON.stringify(raw));
  const store = await readStore(storePath);
  assert.deepEqual(store.nebula, { ideas: [] });
  assert.equal(store.schemaVersion, raw.schemaVersion);
  await run('nebula.capture', { title: 'First' });
  assert.equal((await readStore(storePath)).nebula.ideas.length, 1);
});

test('phase, order and the question are derived from what was written', () => {
  const today = '2026-08-22';
  const nebula = hydrateNebula({ ideas: [
    make('dust'), make('forming', { why: 'Because' }), make('ready', whole),
    make('due', { ...whole, gravity: 10, effort: 90, momentDate: '2026-08-20' }),
    make('resting', { ...whole, state: 'resting' }),
  ] }, today);
  assert.deepEqual(Object.fromEntries(nebula.ideas.map((idea) => [idea.id, idea.phase])), { dust: 'dust', forming: 'forming', ready: 'ready', due: 'ready', resting: 'resting' });
  assert.deepEqual(nebula.ideas.find((idea) => idea.id === 'forming').missing, ['place', 'moment', 'step']);
  assert.equal(nebula.questions[0].piece, 'due', 'an idea whose date came is asked about first');
  assert.ok(!nebula.questions.some((question) => question.ideaId === 'resting'));
  assert.deepEqual(nebula.next.map((item) => item.id).sort(), ['due', 'ready'], 'only placed, open ideas compete');

  const rank = (ideas) => launchOrder(hydrateNebula({ ideas }, today).ideas).map((item) => item.id);
  assert.deepEqual(rank([make('faint', { gravity: 20, effort: 20 }), make('strong', { gravity: 90, effort: 20 })]), ['strong', 'faint']);
  assert.deepEqual(rank([make('vast', { gravity: 60, effort: 95 }), make('small', { gravity: 60, effort: 10 })]), ['small', 'vast']);
  assert.equal(questionsFor(hydrateNebula({ ideas: [make('old', { ...whole, visitedAt: '2026-05-01T12:00:00.000Z', updatedAt: '2026-05-01T12:00:00.000Z' })] }, today).ideas)[0].piece, 'cooling');
});

test('capture and update clean their input, join areas and refuse nonsense', async (t) => {
  const { run, idea } = await fixture(t);
  const first = (await run('nebula.capture', { title: '  A   repair café ', area: 'Life' })).result.idea;
  assert.equal(first.title, 'A repair café');
  const second = (await run('nebula.capture', { title: 'Another', area: 'life' })).result.idea;
  assert.equal(second.area, 'Life', 'an area typed in another case joins the existing one');
  const placed = await run('nebula.update', { idea: 'A repair café', gravity: 70, effort: 20 });
  assert.equal(placed.label, 'Placed “A repair café”');
  assert.equal((await idea(first.id)).area, 'Life', 'fields left out stay');
  await assert.rejects(run('nebula.update', { ideaId: first.id, gravity: 140 }));
  await assert.rejects(run('nebula.update', { ideaId: first.id, momentDate: '2026-02-31' }));
  await assert.rejects(run('nebula.update', { idea: 'Nothing like it', why: 'x' }));
  assert.throws(() => validateNebula({ ideas: [make('a'), make('a')] }), /duplicate/i);
  assert.throws(() => validateNebula({ ideas: [make('a', { state: 'launched' })] }), /launch/);
});

test('an agent reads what to watch for, leaves a find once, and learns the answer', async (t) => {
  const { run, idea } = await fixture(t);
  const { id } = (await run('nebula.capture', { title: 'Science night', moment: 'A grant opens' })).result.idea;
  const watch = (await run('nebula.watch')).result;
  assert.equal(watch.watching.find((item) => item.id === id).moment, 'A grant opens');
  assert.ok(Array.isArray(watch.busyWith));

  const find = { ideaId: id, kind: 'opportunity', text: 'A grant opened today.', url: 'https://example.com/grant' };
  const left = (await run('nebula.signal', find, { actor: 'Codex' })).result;
  assert.equal(left.signal.from, 'Codex');
  const again = (await run('nebula.signal', { ...find, text: 'The same grant, said differently.' })).result;
  assert.equal(again.alreadyLeft, true);
  assert.equal((await idea(id)).signals.length, 1);
  await assert.rejects(run('nebula.signal', { ideaId: id, kind: 'note', text: 'x', url: 'javascript:alert(1)' }), /web address/);

  assert.equal((await run('nebula.list')).result.ideas.find((item) => item.id === id).calling, 'opportunity');
  await run('nebula.answer', { ideaId: id, signalId: left.signal.id, verdict: 'dismissed', answer: 'Too far away' });
  const after = (await run('nebula.watch')).result.watching.find((item) => item.id === id);
  assert.deepEqual([after.signals[0].verdict, after.signals[0].answer], ['dismissed', 'Too far away']);
  assert.equal((await run('nebula.list')).result.ideas.find((item) => item.id === id).calling, null);
});

for (const to of ['project', 'video', 'task']) {
  test(`launching as a ${to} carries the idea over, and one undo takes both back`, async (t) => {
    const { storePath, run, idea } = await fixture(t);
    const before = await readStore(storePath);
    const { id } = (await run('nebula.capture', { title: 'Build a sundial', note: 'Brass.', ...whole })).result.idea;
    const { launched } = (await run('nebula.launch', { ideaId: id, to })).result;
    const store = await readStore(storePath);
    if (to === 'project') {
      const project = store.projects.find((item) => item.id === launched.id);
      assert.equal(project.status, 'next_up');
      assert.match(project.note, /Because[\s\S]*Brass/);
    } else if (to === 'video') {
      assert.match(store.creation.ideas.find((item) => item.id === launched.id).markdown, /Because[\s\S]*Brass[\s\S]*Call Ana/);
    } else assert.match(store.tasks.items.find((item) => item.id === launched.id).notes, /Because[\s\S]*Call Ana/);
    assert.equal((await idea(id)).state, 'launched');
    await assert.rejects(run('nebula.launch', { ideaId: id, to }), /already launched/);

    await run('history.undo');
    const restored = await readStore(storePath);
    assert.equal(restored.nebula.ideas.find((item) => item.id === id).state, 'open');
    assert.equal(restored.projects.length, before.projects.length);
    assert.equal(restored.creation.ideas.length, before.creation.ideas.length);
    assert.equal(restored.tasks.items.filter((item) => !item.trashedAt).length, before.tasks.items.filter((item) => !item.trashedAt).length);
  });
}

test('a launch that cannot happen changes nothing', async (t) => {
  const { storePath, run, idea } = await fixture(t);
  const name = (await readStore(storePath)).projects[0].name;
  const { id } = (await run('nebula.capture', { title: name })).result.idea;
  await assert.rejects(run('nebula.launch', { ideaId: id, to: 'project' }), /already exists/);
  assert.equal((await idea(id)).state, 'open');
});

test('ideas rest, wake, are deleted and restored, and move over from Videos', async (t) => {
  const { storePath, run, idea } = await fixture(t);
  const { id } = (await run('nebula.capture', { title: 'Learn to sail' })).result.idea;
  await run('nebula.rest', { ideaId: id });
  assert.ok(!(await run('nebula.list')).result.ideas.some((item) => item.id === id));
  await run('nebula.rest', { ideaId: id, resting: false });
  assert.equal((await idea(id)).state, 'open');
  await run('nebula.delete', { ideaId: id });
  assert.equal(await idea(id), undefined);
  await run('history.undo');
  assert.equal((await idea(id)).title, 'Learn to sail');

  const video = (await run('creation.create', { title: 'Not really a video', markdown: '# Plan', type: 'short', date: '2026-09-01' })).result.idea;
  const moved = (await run('nebula.adopt', { videoId: video.id, area: 'life' })).result.idea;
  let store = await readStore(storePath);
  assert.equal((await idea(moved.id)).note, '# Plan');
  assert.ok(!store.creation.ideas.some((item) => item.id === video.id));
  assert.ok(store.tasks.items.find((item) => item.id === video.taskId).trashedAt, 'its dated task goes to Trash');
  await run('history.undo');
  store = await readStore(storePath);
  assert.ok(store.creation.ideas.some((item) => item.id === video.id));
  assert.equal(await idea(moved.id), undefined);
});

test('search and the overview include Nebula', async (t) => {
  const { run } = await fixture(t);
  await run('nebula.capture', { title: 'Zeppelin tours' });
  assert.match(JSON.stringify((await run('search', { query: 'zeppelin' })).result), /"kind":"nebula"/);
  assert.equal((await run('overview')).result.nebula.open, 1);
});
