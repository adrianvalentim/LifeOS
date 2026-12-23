// Nebula: what is derived, what agents may leave, and how an idea becomes
// something real and comes back with one undo.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCommand } from '../src/commands/index.mjs';
import { DEMO_STORE_PATH, readStore } from '../src/lifeos-data.mjs';
import { contenders, hydrateNebula, insertAnswer, insertDone, insertIndex, placeMoves, shelvesOf, startInsert, validateNebula } from '../public/nebula-model.js';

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
const make = (id, extra = {}) => ({ id, title: id, note: '', area: null, why: '', moment: '', momentDate: null, firstStep: '', shelf: null, order: 0, state: 'open', launched: null, signals: [], createdAt: AT, updatedAt: AT, visitedAt: AT, ...extra });
const whole = { why: 'Because', moment: 'A free month', firstStep: 'Call Ana' };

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

const move = (ideas, id, shelf, position) => {
  const moves = new Map(placeMoves(ideas, id, shelf, position).map(({ id: moved, ...spot }) => [moved, spot]));
  return ideas.map((idea) => ({ ...idea, ...moves.get(idea.id) }));
};
const titles = (ideas) => Object.fromEntries(Object.entries(shelvesOf(ideas)).map(([name, list]) => [name, list.map((idea) => idea.id).join('')]));

test('one idea fits Now and three fit Next, and whoever is moved out steps down one place', () => {
  let ideas = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => make(id));
  for (const id of ['a', 'b', 'c']) ideas = move(ideas, id, 'next');
  assert.equal(titles(ideas).next, 'abc');
  ideas = move(ideas, 'd', 'next');
  assert.deepEqual([titles(ideas).next, titles(ideas).later], ['abd', 'c'], 'the idea just moved keeps its seat');
  ideas = move(ideas, 'e', 'now');
  ideas = move(ideas, 'f', 'now');
  assert.deepEqual(titles(ideas), { now: 'f', next: 'eab', later: 'dc', someday: '', fresh: '' });
  ideas = move(ideas, 'c', 'later', { beforeId: 'd' });
  assert.equal(titles(ideas).later, 'cd');
  ideas = move(ideas, 'd', 'later', { at: 'top' });
  assert.equal(titles(ideas).later, 'dc');
  assert.deepEqual(placeMoves(ideas, 'd', 'later', { beforeId: 'c' }).filter((item) => item.id !== 'd'), [], 'reordering touches only the idea that moved');
});

test('reordering survives hundreds of moves into the same gap', () => {
  let ideas = ['a', 'b', 'c', 'd'].map((id) => make(id));
  for (const id of ['a', 'b', 'c', 'd']) ideas = move(ideas, id, 'later');
  for (let index = 0; index < 300; index += 1) ideas = move(ideas, titles(ideas).later[3], 'later', { beforeId: titles(ideas).later[1] });
  assert.equal([...titles(ideas).later].sort().join(''), 'abcd');
  assert.equal(new Set(ideas.map((idea) => idea.order)).size, 4);
});

test('numbers follow the order, and seats hold even if a store has too many', () => {
  const nebula = hydrateNebula({ ideas: [
    make('one', { shelf: 'now', order: 1 }), make('two', { shelf: 'now', order: 2 }), make('three', { shelf: 'later', order: 1 }),
    make('nice', { shelf: 'someday', order: 1 }), make('new'), make('gone', { state: 'resting' }), make('due', { shelf: 'later', order: 2, momentDate: '2026-08-20' }),
  ] }, '2026-08-22');
  const rank = Object.fromEntries(nebula.ideas.map((idea) => [idea.id, idea.rank]));
  assert.deepEqual(rank, { one: 1, two: 2, three: 3, nice: null, new: null, gone: null, due: 4 });
  assert.deepEqual(nebula.shelves.fresh, ['new']);
  assert.equal(nebula.ideas.at(-1).calling, 'date');
  assert.deepEqual(contenders(nebula.ideas).map((idea) => idea.id), ['one', 'two']);
});

test('sorting asks at most three times and lands where the answers point', () => {
  for (const size of [1, 2, 3, 7, 80]) for (let truth = 0; truth <= size; truth += 1) {
    let range = startInsert(size);
    while (!insertDone(range)) range = insertAnswer(range, truth <= insertIndex(range) ? 'new' : 'old');
    assert.ok(range.asked <= 3);
    if (size <= 7) assert.equal(insertIndex(range), truth, `${truth} of ${size}`);
    else assert.ok(Math.abs(insertIndex(range) - truth) <= size / 8);
  }
  assert.equal(insertIndex(insertAnswer(startInsert(3), 'close')), 2, 'too close to call goes right behind');
});

test('capture and update clean their input, join areas and refuse nonsense', async (t) => {
  const { run, idea } = await fixture(t);
  const first = (await run('nebula.capture', { title: '  A   repair café ', area: 'Life' })).result.idea;
  assert.equal(first.title, 'A repair café');
  const second = (await run('nebula.capture', { title: 'Another', area: 'life' })).result.idea;
  assert.equal(second.area, 'Life', 'an area typed in another case joins the existing one');
  assert.equal((await run('nebula.update', { idea: 'A repair café', why: 'Things last' })).label, 'Shaped “A repair café”');
  assert.equal((await idea(first.id)).area, 'Life', 'fields left out stay');
  await assert.rejects(run('nebula.place', { ideaId: first.id, shelf: 'urgent' }));
  await assert.rejects(run('nebula.update', { ideaId: first.id, momentDate: '2026-02-31' }));
  await assert.rejects(run('nebula.update', { idea: 'Nothing like it', why: 'x' }));
  assert.throws(() => validateNebula({ ideas: [make('a'), make('a')] }), /duplicate/i);
  assert.throws(() => validateNebula({ ideas: [make('a', { state: 'launched' })] }), /launch/);
});

test('agents see the priorities, and moving one idea is one undoable write', async (t) => {
  const { run, idea } = await fixture(t);
  const ids = {};
  for (const title of ['A', 'B', 'C', 'D', 'E']) ids[title] = (await run('nebula.capture', { title })).result.idea.id;
  assert.equal((await run('nebula.next')).result.move.do, 'sort');
  for (const title of ['A', 'B', 'C']) await run('nebula.place', { ideaId: ids[title], shelf: 'next' });
  assert.equal((await run('nebula.next')).result.move.do, 'choose');
  const placed = await run('nebula.place', { idea: 'D', shelf: 'next', beforeIdeaId: ids.A });
  assert.equal(placed.label, 'Moved “D” to Next');
  assert.deepEqual(placed.result.madeRoom, [{ id: ids.C, title: 'C', shelf: 'later' }]);
  await run('history.undo');
  assert.deepEqual([(await idea(ids.D)).shelf, (await idea(ids.C)).shelf], [null, 'next']);

  await run('nebula.place', { ideaId: ids.B, shelf: 'now' });
  assert.equal((await run('nebula.next')).result.move.do, 'first_step');
  await run('nebula.update', { ideaId: ids.B, firstStep: 'Ring the hall' });
  const { now, next, unsorted, move: step } = (await run('nebula.next')).result;
  assert.deepEqual([now.title, next.map((item) => item.title), unsorted, step.do], ['B', ['A', 'C'], 2, 'begin']);
  assert.deepEqual((await run('nebula.list')).result.ideas.slice(0, 3).map((item) => [item.title, item.place, item.rank]), [['B', 'now', 1], ['A', 'next', 2], ['C', 'next', 3]]);
  assert.equal((await run('nebula.watch')).result.watching[0].title, 'B');
  assert.equal((await run('overview')).result.nebula.now.title, 'B');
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
