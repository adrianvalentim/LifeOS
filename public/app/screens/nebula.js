// Nebula: ideas for a life, before any of them is a project. One page, one
// list, in order: the idea chosen for Now, three at most Next, then Later, then
// Someday. Nobody is asked to rate anything. Sorting shows one idea at a time,
// or two and asks which matters more, and the list puts itself in order.
import { contenders, hydrateNebula, insertAnswer, insertDone, insertIndex, placeMoves, SEATS, SHELVES, startInsert } from '../../nebula-model.js';
import * as act from '../actions.js';
import { agentName, attachContext } from '../agent-context.js';
import { run } from '../api.js';
import { paintSky, starGlyph } from '../components/sky.js';
import { cx, html, raw } from '../dom.js';
import { formatDate, normalize, plural, timeAgo } from '../format.js';
import { icon } from '../icons.js';
import { navigate } from '../router.js';
import { lookup, render, setPref, store } from '../store.js';
import { beginDrag } from '../ui/dnd.js';
import { openMenu } from '../ui/menu.js';
import { pickDate } from '../ui/pickers.js';
import { toast } from '../ui/toast.js';

export const SHELF = { now: 'Now', next: 'Next', later: 'Later', someday: 'Someday' };
const SHELF_NOTES = { next: 'three at most', later: 'they matter, in this order', someday: 'nice to have around, no pressure' };
const SIGNAL_LABELS = { opportunity: 'An opening', question: 'A question', connection: 'A connection', note: 'A note' };
const DEFAULT_AREAS = ['business', 'software', 'life'];
// What the person is asked about each new idea. Plain words, no scales.
const CHOICES = [
  { shelf: 'next', title: 'I want it soon', note: 'In the coming weeks' },
  { shelf: 'later', title: 'It matters, but not yet', note: 'Worth keeping in order' },
  { shelf: 'someday', title: 'It is just a nice idea', note: 'No pressure, no order' },
  { shelf: null, title: 'Let it go', note: 'You can always bring it back' },
];
const local = { drafts: {}, timers: {}, flow: null, painted: new WeakMap(), observer: null, focusRow: null };

const prefs = () => (store.prefs.nebula ||= { area: 'all' });
const today = () => store.state.meta.today;
const nebula = () => store.state.nebula;
const selectedId = () => (store.ui.route.section === 'nebula' ? store.ui.route.id : null);
const ideasOn = (shelf) => nebula().shelves[shelf].map((id) => lookup.nebula(id));
const seedOf = (id) => ([...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9973, 7)) / 100;

function matches(idea) {
  const area = nebula().areas.some((item) => item.name === prefs().area) ? prefs().area : 'all';
  const needle = normalize(store.ui.filter);
  return (area === 'all' || idea.area === area) && (!needle || normalize(`${idea.title} ${idea.area || ''} ${idea.why} ${idea.moment} ${idea.note}`).includes(needle));
}

// ——— Page ——————————————————————————————————————————————————————————————
function renderPage() {
  if (local.flow && !flowIsAlive()) local.flow = null;
  if (local.flow) return renderFlow();
  const { summary } = nebula();
  const idea = selectedId() ? lookup.nebula(selectedId()) : null;
  if (selectedId() && !idea) return html`<div class="screen-empty"><h2>That idea is not here</h2><p>It may have been deleted.</p><a class="button" href="/nebula">Back to Nebula</a></div>`;
  return html`<div class="${cx('screen nebula-screen scroll-y', idea && 'has-idea')}">
    <div class="nebula-body">
      <section class="nebula-main">
        <header class="nebula-head">
          <h1 class="display-sm">Nebula</h1>
          <form class="nebula-capture" data-nebula-capture>
            ${icon('plus', { size: 16 })}<input name="title" placeholder="A new idea…" maxlength="340" autocomplete="off" aria-label="New idea. Add #area to file it" value="${store.ui.drafts.nebula || ''}" data-quick-input="nebula"><small>#area files it</small><kbd>↵</kbd>
          </form>
        </header>
        ${summary.open ? renderNow() : html`<p class="nebula-empty">Write down every idea you are carrying, one per line. Then Nebula asks you a few short questions and tells you which one to begin.</p>`}
        ${summary.now + summary.next ? renderShelf('next') : ''}
        ${renderFresh()}
        ${summary.open > 7 || store.ui.filter ? renderTools() : ''}
        ${summary.now + summary.next ? '' : renderShelf('next')}
        ${renderShelf('later')}
        ${renderShelf('someday')}
        ${renderClosed()}
      </section>
      ${idea ? html`<aside class="nebula-panel" data-key="panel-${idea.id}">${renderIdea(idea)}</aside>` : ''}
    </div>
  </div>`;
}

function renderTools() {
  const { areas, summary } = nebula();
  return html`<div class="nebula-tools">
    <div class="chip-row" role="group" aria-label="Areas">${areas.length > 1 ? [{ name: 'all', total: summary.open }, ...areas].map((area) => html`<button type="button" class="${cx('filter-chip', prefs().area === area.name && 'is-active')}" data-action="nebula-area" data-area="${area.name}">${area.name} <b>${area.total}</b></button>`) : ''}</div>
    <label class="filter-field">${icon('search', { size: 14 })}<input type="search" placeholder="Find an idea" value="${store.ui.filter}" data-page-filter aria-label="Find an idea"><kbd>/</kbd></label>
  </div>`;
}

const plate = (seed, body, extra = '') => html`<canvas class="plate-sky" data-plate="${seed}" data-morph-ignore aria-hidden="true"></canvas>${body}${extra}`;

function renderNow() {
  const [idea] = ideasOn('now');
  if (!idea) {
    const pool = contenders(nebula().ideas);
    return html`<section class="now is-open" data-key="now-open" data-shelf="now">${plate(3, html`<div class="now-words">
      <h2 class="label">Now</h2>
      <p class="now-title">${pool.length ? 'Which one is it?' : 'Nothing here yet'}</p>
      <p class="now-why">${pool.length > 1 ? `${pool.length === 2 ? 'One short question' : 'Two or three short questions'} and you will know.` : pool.length ? 'There is only one candidate.' : 'Sort your new ideas first. It takes a moment each.'}</p>
      <div class="now-actions">${pool.length ? html`<button type="button" class="plate-button" data-action="nebula-choose">${pool.length > 1 ? 'Help me choose' : `Choose “${pool[0].title}”`}</button>` : html`<button type="button" class="plate-button" data-action="nebula-sort">Sort my ideas</button>`}</div>
    </div>`)}</section>`;
  }
  return html`<section class="now" data-key="now-${idea.id}" data-shelf="now">${plate(seedOf(idea.id), html`<div class="now-words">
      <h2 class="label">Now</h2>
      <a class="now-title" href="/nebula/${encodeURIComponent(idea.id)}">${idea.title}</a>
      ${idea.why.trim() ? html`<p class="now-why">${idea.why}</p>` : ''}
      ${renderFind(idea)}
      <label class="now-step"><span>First step</span><textarea rows="1" maxlength="1000" placeholder="The smallest one, an hour or less" data-nebula-field="firstStep" data-id="${idea.id}">${fieldValue(idea, 'firstStep')}</textarea></label>
      <div class="now-actions"><button type="button" class="plate-button" data-action="nebula-launch" data-id="${idea.id}" aria-haspopup="menu">Begin</button><button type="button" class="plate-link" data-action="nebula-think" data-id="${idea.id}">Think with ${agentName()}</button>${contenders(nebula().ideas).length > 1 ? html`<button type="button" class="plate-link" data-action="nebula-choose">Choose again</button>` : ''}</div>
    </div>`, html`<span class="now-star">${raw(starGlyph(idea.formed + 1, { size: 74 }))}</span>`)}</section>`;
}

// What an agent found, or a date that came, said in one line where the idea is.
function renderFind(idea) {
  const signal = idea.signals.filter((item) => !item.verdict).at(-1);
  if (signal) return html`<p class="find">${signal.from}: ${signal.text}</p>`;
  if (idea.calling === 'date') return html`<p class="find">You wanted this back on ${formatDate(idea.momentDate, { today: today() })}${idea.moment.trim() ? `: ${idea.moment}` : ''}</p>`;
  return '';
}

function renderFresh() {
  const fresh = ideasOn('fresh');
  if (!fresh.length) return '';
  return html`<section class="shelf is-fresh" data-key="shelf-fresh">
    <header><h2 class="label">New</h2><span>${plural(fresh.length, 'idea')} to place</span>${fresh.length > 1 ? html`<button type="button" class="button small is-primary" data-action="nebula-sort">Sort them one by one</button>` : ''}</header>
    <ol>${fresh.slice(0, 6).map((idea) => html`<li class="${cx('idea-row', selectedId() === idea.id && 'is-chosen')}" data-key="row-${idea.id}" data-draggable="nebula" data-idea-id="${idea.id}">
      <i class="row-rank" aria-hidden="true">·</i><a href="/nebula/${encodeURIComponent(idea.id)}" draggable="false" data-row>${idea.title}${renderFind(idea)}</a>
      <span class="row-place">${['next', 'later', 'someday'].map((shelf) => html`<button type="button" class="button tiny" data-action="nebula-place" data-id="${idea.id}" data-shelf-to="${shelf}">${SHELF[shelf]}</button>`)}</span>
    </li>`)}</ol>
    ${fresh.length > 6 ? html`<p class="shelf-more">and ${fresh.length - 6} more</p>` : ''}
  </section>`;
}

function renderShelf(shelf) {
  const all = ideasOn(shelf);
  const ideas = all.filter(matches);
  if (!nebula().summary.open || (!all.length && shelf === 'someday')) return '';
  return html`<section class="${cx('shelf', `is-${shelf}`)}" data-key="shelf-${shelf}" data-shelf="${shelf}">
    <header><h2 class="label">${SHELF[shelf]}</h2><span>${SHELF_NOTES[shelf]}</span></header>
    <ol>${ideas.map((idea) => html`<li class="${cx('idea-row', selectedId() === idea.id && 'is-chosen')}" data-key="row-${idea.id}" data-draggable="nebula" data-idea-id="${idea.id}">
      <i class="row-rank">${idea.rank || ''}</i>
      <a href="/nebula/${encodeURIComponent(idea.id)}" draggable="false" data-row aria-label="${idea.rank ? `${idea.rank}. ` : ''}${idea.title}">${idea.title}${renderFind(idea)}</a>
      <span class="row-area">${idea.area || ''}</span>
      <button type="button" class="icon-button small row-move" data-action="nebula-move" data-id="${idea.id}" aria-label="Move ${idea.title}" aria-haspopup="menu">${icon('more', { size: 15 })}</button>
    </li>`)}</ol>
    ${ideas.length ? '' : html`<p class="shelf-more">${all.length ? 'None that match' : shelf === 'next' ? 'Free seats. Drag an idea here, or sort the new ones.' : 'Nothing waiting'}</p>`}
  </section>`;
}

function renderClosed() {
  const closed = nebula().ideas.filter((idea) => idea.state !== 'open' && matches(idea)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (!closed.length) return '';
  const begun = closed.filter((idea) => idea.state === 'launched').length;
  return html`<details class="shelf is-closed" data-keep-open data-key="shelf-closed"><summary class="label">${[begun && `${begun} begun`, closed.length - begun && `${closed.length - begun} let go`].filter(Boolean).join(', ')}</summary>
    <ol>${closed.map((idea) => html`<li class="${cx('idea-row', selectedId() === idea.id && 'is-chosen')}" data-key="row-${idea.id}"><i class="row-rank"></i><a href="/nebula/${encodeURIComponent(idea.id)}" data-row>${idea.title}</a><span class="row-area">${idea.state === 'launched' ? `now a ${idea.launched.kind}` : ''}</span>${idea.state === 'resting' ? html`<button type="button" class="button tiny" data-action="nebula-wake" data-id="${idea.id}">Bring back</button>` : ''}</li>`)}</ol>
  </details>`;
}

export function mount() {
  local.observer ||= new ResizeObserver((entries) => { for (const entry of entries) paint(entry.target); });
  for (const canvas of document.querySelectorAll('canvas[data-plate]')) { local.observer.observe(canvas); paint(canvas); }
  if (local.focusRow && document.activeElement === document.body) document.querySelector(`[data-idea-id="${CSS.escape(local.focusRow)}"] [data-row]`)?.focus();
  if (!CSS.supports('field-sizing', 'content')) {
    for (const area of document.querySelectorAll('.nebula-screen textarea')) { area.style.height = 'auto'; area.style.height = `${area.scrollHeight}px`; }
  }
}
function paint(canvas) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const key = `${width}x${height}:${canvas.dataset.plate}`;
  if (!width || !height || local.painted.get(canvas) === key) return;
  local.painted.set(canvas, key);
  paintSky(canvas, { width, height, seed: Number(canvas.dataset.plate), star: { x: width - Math.min(120, width * 0.16), y: height * 0.42 } });
}

// ——— Sorting and choosing: one question on the screen at a time ————————————
// sort:   { kind, queue, at, idea, shelf, list, range } places every new idea.
// choose: { kind, pool, at, best } keeps the winner of each pair for Now.
function startSort() {
  const queue = nebula().shelves.fresh.slice().reverse();
  if (!queue.length) return;
  local.flow = { kind: 'sort', queue, at: 0, shelf: null };
  render();
}
function startChoose() {
  const pool = contenders(nebula().ideas).map((idea) => idea.id);
  if (!pool.length) return;
  if (pool.length === 1) { void place(pool[0], 'now'); return; }
  local.flow = { kind: 'choose', pool, at: 1, best: pool[0] };
  render();
}
function flowIsAlive() {
  const { flow } = local;
  const open = (id) => lookup.nebula(id)?.state === 'open';
  if (flow.kind === 'choose') return open(flow.best) && open(flow.pool[flow.at]);
  if (flow.shelf) return open(flow.queue[flow.at]) && flow.list.every(open);
  while (flow.at < flow.queue.length && (!open(flow.queue[flow.at]) || lookup.nebula(flow.queue[flow.at]).shelf)) flow.at += 1;
  return flow.at < flow.queue.length;
}
function pair() {
  const { flow } = local;
  return flow.kind === 'choose' ? [flow.best, flow.pool[flow.at]] : [flow.queue[flow.at], flow.list[insertIndex(flow.range)]];
}
function nextInQueue() { Object.assign(local.flow, { at: local.flow.at + 1, shelf: null }); if (!flowIsAlive()) local.flow = null; render(); }

function pickShelf(index) {
  const { flow } = local; const id = flow.queue[flow.at];
  const { shelf } = CHOICES[index];
  if (!shelf) { void run('nebula.rest', { ideaId: id }, { quiet: true }).catch(() => undefined); nextInQueue(); return; }
  const list = nebula().shelves[shelf];
  if (shelf === 'someday' || !list.length) { void place(id, shelf, { quiet: true }); nextInQueue(); return; }
  Object.assign(flow, { shelf, list, range: startInsert(list.length) });
  render();
}
function answerPair(side) {
  const { flow } = local;
  if (flow.kind === 'choose') {
    if (side === 1) flow.best = flow.pool[flow.at];
    flow.at += 1;
    if (flow.at >= flow.pool.length) { const { best } = flow; local.flow = null; void place(best, 'now', { quiet: true }); }
    render();
    return;
  }
  flow.range = insertAnswer(flow.range, side === 0 ? 'new' : side === 1 ? 'old' : 'close');
  if (!insertDone(flow.range)) { render(); return; }
  const id = flow.queue[flow.at]; const index = insertIndex(flow.range);
  // Behind all three in Next means first in line for it.
  if (SEATS[flow.shelf] && index >= SEATS[flow.shelf]) void place(id, 'later', { at: 'top', quiet: true });
  else void place(id, flow.shelf, { beforeId: flow.list[index] || null, quiet: true });
  nextInQueue();
}
function endFlow() { local.flow = null; render(); }

function renderFlow() {
  const { flow } = local;
  const choosing = flow.kind === 'choose';
  const total = choosing ? flow.pool.length - 1 : flow.queue.length;
  const top = html`<header class="flow-top"><span class="label">${choosing ? 'Choosing' : 'Sorting'} ${choosing ? flow.at : flow.at + 1} of ${total}</span><i class="flow-line"><b style="width:${((choosing ? flow.at - 1 : flow.at) / total * 100).toFixed(1)}%"></b></i><button type="button" class="button ghost small" data-action="flow-end">Stop here <kbd>esc</kbd></button></header>`;
  if (choosing || flow.shelf) {
    const [left, right] = pair().map((id) => lookup.nebula(id));
    const card = (idea, side) => html`<button type="button" class="duel" data-action="flow-pick" data-side="${side}" data-key="duel-${idea.id}">${plate(seedOf(idea.id), html`<span class="duel-title">${idea.title}</span>${idea.why.trim() ? html`<span class="duel-why">${idea.why}</span>` : ''}<kbd>${side ? '→' : '←'}</kbd>`)}</button>`;
    return html`<div class="screen nebula-flow" data-key="flow-pair">${top}<div class="flow-stage">
      <h1 class="flow-ask">${choosing ? 'If you could only do one of these?' : 'Which matters more?'}</h1>
      <div class="duels">${card(left, 0)}${card(right, 1)}</div>
      <button type="button" class="button ghost" data-action="flow-pick" data-side="2">Too close to call <kbd>↓</kbd></button>
    </div></div>`;
  }
  const idea = lookup.nebula(flow.queue[flow.at]);
  const more = [idea.why, idea.note].map((text) => text.trim()).filter(Boolean).join('\n\n');
  return html`<div class="screen nebula-flow" data-key="flow-place">${top}<div class="flow-stage">
    <h1 class="flow-title" data-key="flow-${idea.id}">${idea.title}</h1>
    ${more ? html`<p class="flow-more">${more.length > 260 ? `${more.slice(0, 258).trimEnd()}…` : more}</p>` : ''}
    <ol class="flow-choices">${CHOICES.map((choice, index) => html`<li><button type="button" data-action="flow-shelf" data-index="${index}"><kbd>${index + 1}</kbd><b>${choice.title}</b><span>${choice.note}</span></button></li>`)}</ol>
  </div></div>`;
}

// ——— One idea ——————————————————————————————————————————————————————————
const draftKey = (id, field) => `${id}.${field}`;
const fieldValue = (idea, field) => local.drafts[draftKey(idea.id, field)] ?? idea[field] ?? '';

function renderSignal(idea, signal) {
  let host = '';
  try { host = signal.url ? new URL(signal.url).hostname.replace(/^www\./, '') : ''; } catch { /* shown without a link */ }
  return html`<article class="${cx('signal', !signal.verdict && 'is-new', signal.verdict === 'dismissed' && 'is-dismissed')}" data-key="signal-${signal.id}">
    <p class="signal-from">${SIGNAL_LABELS[signal.kind]} from ${signal.from} <span>${timeAgo(signal.createdAt)}</span></p>
    <p class="signal-text">${signal.text}</p>
    ${signal.answer ? html`<p class="signal-answer">${signal.answer}</p>` : ''}
    <div class="signal-actions">${host ? html`<a class="link-chip" href="${signal.url}" target="_blank" rel="noopener noreferrer">${icon('external', { size: 12 })}${host}</a>` : ''}${!signal.verdict ? html`<button type="button" class="button tiny" data-action="signal-keep" data-id="${idea.id}" data-signal="${signal.id}">Keep</button><button type="button" class="button ghost tiny" data-action="signal-dismiss" data-id="${idea.id}" data-signal="${signal.id}">Not for me</button>` : ''}</div>
  </article>`;
}

function renderIdea(idea) {
  const launched = idea.state === 'launched';
  const piece = (label, body) => html`<section class="piece"><h3 class="label">${label}</h3>${body}</section>`;
  const area = (field, placeholder, rows = 1) => html`<textarea rows="${rows}" placeholder="${placeholder}" data-nebula-field="${field}" data-id="${idea.id}">${fieldValue(idea, field)}</textarea>`;
  const fresh = idea.signals.filter((signal) => !signal.verdict).reverse();
  const kept = idea.signals.filter((signal) => signal.verdict).reverse();
  return html`
    <div class="idea-top"><button type="button" class="prop-chip" data-action="nebula-set-area" data-id="${idea.id}" aria-haspopup="menu">${idea.area || 'File it under…'}</button><span class="spacer"></span><button type="button" class="icon-button small" data-action="nebula-menu" data-id="${idea.id}" aria-label="More" aria-haspopup="menu">${icon('more', { size: 15 })}</button><a class="icon-button small" href="/nebula" aria-label="Close">${icon('x', { size: 15 })}</a></div>
    <textarea class="idea-heading" rows="1" maxlength="300" aria-label="Idea" data-nebula-field="title" data-id="${idea.id}">${fieldValue(idea, 'title')}</textarea>
    ${launched ? html`<p class="idea-launched">Begun ${timeAgo(idea.launched.at)} as a ${idea.launched.kind}. <button type="button" class="link-button" data-action="nebula-open-launched" data-id="${idea.id}">Open it</button></p>` : html`<div class="segmented idea-shelf" role="group" aria-label="Priority">${SHELVES.map((shelf) => html`<button type="button" class="${idea.shelf === shelf ? 'is-active' : ''}" aria-pressed="${String(idea.shelf === shelf)}" data-action="nebula-place" data-id="${idea.id}" data-shelf-to="${shelf}">${SHELF[shelf]}</button>`)}</div>`}
    ${fresh.map((signal) => renderSignal(idea, signal))}
    ${piece('Why it matters', area('why', 'Why does this one pull you?', 2))}
    ${piece('First step', area('firstStep', 'The smallest one, an hour or less'))}
    ${piece('Its moment', html`${area('moment', 'What would have to be true? Your agents watch for it.', 2)}<button type="button" class="${cx('prop-chip', idea.calling === 'date' && 'overdue')}" data-action="nebula-date" data-id="${idea.id}">${icon('calendar', { size: 12 })}${idea.momentDate ? formatDate(idea.momentDate, { today: today() }) : 'Or a date to bring it back'}</button>`)}
    ${piece('Notes', area('note', 'Anything else', 3))}
    ${kept.length ? html`<details class="kept" data-keep-open><summary class="label">Earlier finds ${kept.length}</summary>${kept.map((signal) => renderSignal(idea, signal))}</details>` : ''}
    ${launched ? '' : html`<footer class="idea-foot">${idea.state === 'resting'
      ? html`<button type="button" class="button is-primary" data-action="nebula-wake" data-id="${idea.id}">Bring it back</button>`
      : html`<button type="button" class="button is-primary" data-action="nebula-launch" data-id="${idea.id}" aria-haspopup="menu">Begin</button><button type="button" class="button" data-action="nebula-think" data-id="${idea.id}">Think with ${agentName()}</button><button type="button" class="button ghost" data-action="nebula-rest" data-id="${idea.id}">Let it go</button>`}</footer>`}`;
}

// ——— Intents ———————————————————————————————————————————————————————————
const rebuilt = (change) => (state) => ({ ...state, nebula: hydrateNebula({ ideas: change(state.nebula.ideas) }, state.meta.today) });
const save = (id, patch) => run('nebula.update', { ideaId: id, ...patch }, { optimistic: rebuilt((ideas) => ideas.map((idea) => (idea.id === id ? { ...idea, ...patch } : idea))), quiet: true }).catch(() => undefined);

export async function place(id, shelf, { beforeId = null, at = 'bottom', quiet = false } = {}) {
  const idea = lookup.nebula(id);
  if (!idea || (idea.shelf === shelf && !beforeId && at === 'bottom' && !quiet)) return;
  const optimistic = rebuilt((ideas) => {
    const moves = new Map(placeMoves(ideas, id, shelf, { beforeId, at }).map(({ id: moved, ...spot }) => [moved, spot]));
    return ideas.map((item) => (moves.has(item.id) || item.id === id ? { ...item, ...moves.get(item.id), ...(item.id === id ? { state: 'open' } : {}) } : item));
  });
  await run('nebula.place', { ideaId: id, shelf, ...(beforeId ? { beforeIdeaId: beforeId } : { at }) }, { optimistic, quiet }).catch(() => undefined);
}

export async function submitCapture(form) {
  const input = form.elements.title;
  const typed = input.value.trim();
  if (!typed) return;
  const area = typed.match(/(?:^|\s)#([\p{L}\p{N}][\p{L}\p{N}_-]*)/u)?.[1];
  const title = typed.replace(/(?:^|\s)#[\p{L}\p{N}][\p{L}\p{N}_-]*/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!title) return;
  input.value = ''; store.ui.drafts.nebula = '';
  const result = await act.captureNebula({ title, ...(area ? { area } : {}) });
  if (!result && !input.value) { input.value = typed; store.ui.drafts.nebula = typed; }
}

export function startNebulaDrag(event, row) {
  const id = row.dataset.ideaId;
  let line = null; let target = null;
  const clear = () => { document.querySelectorAll('.is-drop-target').forEach((node) => node.classList.remove('is-drop-target')); line?.remove(); line = null; };
  beginDrag(event, {
    source: row,
    onMove: ({ target: element, y }) => {
      clear(); target = null;
      const shelf = element?.closest('[data-shelf]');
      if (!shelf) return;
      shelf.classList.add('is-drop-target');
      const name = shelf.dataset.shelf;
      if (name === 'now') { target = { shelf: name }; return; }
      const rows = [...shelf.querySelectorAll('[data-idea-id]')].filter((node) => node.dataset.ideaId !== id);
      const before = rows.find((node) => { const box = node.getBoundingClientRect(); return y < box.top + box.height / 2; });
      target = { shelf: name, beforeId: before?.dataset.ideaId || null };
      line = document.createElement('div');
      line.className = 'drop-line shelf-line';
      const box = shelf.getBoundingClientRect(); const last = rows.at(-1)?.getBoundingClientRect();
      line.style.top = `${(before ? before.getBoundingClientRect().top : last ? last.bottom : box.top + 34) - box.top}px`;
      shelf.append(line);
    },
    onDrop: () => { clear(); if (target) void place(id, target.shelf, { beforeId: target.beforeId, quiet: true }); },
    onCancel: clear,
  });
}

export function onNebulaInput(el) {
  if (!el.matches('[data-nebula-field]')) return false;
  const { id, nebulaField: field } = el.dataset; const key = draftKey(id, field);
  local.drafts[key] = el.value;
  clearTimeout(local.timers[key]);
  local.timers[key] = setTimeout(() => flush(id, field), 700);
  render();
  return true;
}
async function flush(id, field) {
  const key = draftKey(id, field);
  clearTimeout(local.timers[key]);
  const value = local.drafts[key];
  if (value === undefined) return;
  const idea = lookup.nebula(id);
  if (!idea || idea[field] === value || (field === 'title' && !value.trim())) { delete local.drafts[key]; render(); return; }
  // A failed save keeps the words on screen, to be sent again on the next edit.
  const result = await save(id, { [field]: field === 'title' ? value.replace(/\s+/g, ' ').trim() : value });
  if (result && local.drafts[key] === value) delete local.drafts[key];
  render();
}
export function onNebulaBlur(el) { if (el.matches('[data-nebula-field]')) void flush(el.dataset.id, el.dataset.nebulaField); }
export function flushNebula() {
  for (const key of Object.keys(local.drafts)) {
    const at = key.lastIndexOf('.');
    void flush(key.slice(0, at), key.slice(at + 1));
  }
}

export function onNebulaKey(event) {
  if (store.ui.route.section !== 'nebula') return false;
  const el = event.target; const { key } = event;
  const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
  const typing = el.closest?.('input, textarea, select, [contenteditable="true"]');
  const done = () => { event.preventDefault(); return true; };
  if (el.matches?.('[data-nebula-field="title"], .now-step textarea') && key === 'Enter') { el.blur(); return done(); }
  if (local.flow && plain && !typing) {
    if (key === 'Escape') { endFlow(); return done(); }
    if (local.flow.kind === 'choose' || local.flow.shelf) {
      const side = { ArrowLeft: 0, ArrowRight: 1, ArrowDown: 2 }[key];
      if (side !== undefined) { answerPair(side); return done(); }
    } else if (/^[1-4]$/.test(key)) { pickShelf(Number(key) - 1); return done(); }
    return false;
  }
  const row = el.closest?.('[data-row]');
  if (!typing && plain && (key === 'ArrowDown' || key === 'ArrowUp' || key === 'j' || key === 'k')) {
    const rows = [...document.querySelectorAll('.nebula-main [data-row]')].filter((node) => node.offsetParent);
    const at = rows.indexOf(row);
    rows[Math.max(0, Math.min(rows.length - 1, at < 0 ? 0 : at + (key === 'ArrowDown' || key === 'j' ? 1 : -1)))]?.focus();
    return rows.length ? done() : false;
  }
  const id = row?.closest('[data-idea-id]')?.dataset.ideaId;
  if (id && plain && /^[1-4]$/.test(key)) { keepFocus(id, place(id, SHELVES[Number(key) - 1])); return done(); }
  if (id && event.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) { nudge(id, key === 'ArrowUp' ? -1 : 1); return done(); }
  if (key !== 'Escape') return false;
  if (el.matches?.('.nebula-screen textarea, .nebula-capture input')) { el.blur(); return done(); }
  if (selectedId() && !store.ui.navOpen) { navigate('/nebula'); return done(); }
  return false;
}
function nudge(id, step) {
  const { shelf } = lookup.nebula(id);
  const list = nebula().shelves[shelf]; const at = list?.indexOf(id) ?? -1;
  if (at < 0 || at + step < 0 || at + step >= list.length) return;
  const beforeId = step < 0 ? list[at - 1] : list[at + 2] || null;
  keepFocus(id, place(id, shelf, { beforeId, quiet: true }));
}
// A row that moves in the page loses the keyboard, so mount() gives it back
// after every render until the move is saved.
function keepFocus(id, moving) {
  local.focusRow = id;
  void moving.then(() => setTimeout(() => { if (local.focusRow === id) local.focusRow = null; }, 100));
}

function moveMenu(el, id) {
  const idea = lookup.nebula(id);
  openMenu({ anchor: el, width: 210, title: 'Move to', items: [
    ...SHELVES.map((shelf, index) => ({ label: SHELF[shelf], checked: idea.shelf === shelf, shortcut: String(index + 1), run: () => place(id, shelf) })),
    { type: 'separator' },
    { label: `Top of ${SHELF[idea.shelf]}`, icon: 'chevron-up', disabled: nebula().shelves[idea.shelf]?.[0] === id, run: () => place(id, idea.shelf, { at: 'top', quiet: true }) },
    { label: 'Let it go', icon: 'moon', run: () => run('nebula.rest', { ideaId: id }).catch(() => undefined) },
  ] });
}

function launchMenu(el, id) {
  const go = (to, extra = {}) => async () => {
    const result = await run('nebula.launch', { ideaId: id, to, ...extra }).catch(() => null);
    if (result?.launched) act.openRecord(to === 'video' ? 'idea' : to, result.launched.id);
  };
  openMenu({ anchor: el, width: 250, title: 'What does it become?', items: [
    { label: 'A project', icon: 'projects', submenu: () => Object.entries(store.state.domains).map(([domain, value]) => ({ label: value.label, swatch: value.color, run: go('project', { domain }) })) },
    { label: 'A long video', icon: 'film', run: go('video', { videoType: 'long_video' }) },
    { label: 'A short', icon: 'film', run: go('video', { videoType: 'short' }) },
    { label: 'One task', icon: 'tasks', run: go('task') },
  ] });
}

export const actions = {
  'nebula-area': (el) => setPref('nebula.area', el.dataset.area),
  'nebula-sort': startSort,
  'nebula-choose': startChoose,
  'flow-shelf': (el) => pickShelf(Number(el.dataset.index)),
  'flow-pick': (el) => answerPair(Number(el.dataset.side)),
  'flow-end': endFlow,
  'nebula-place': (el) => place(el.dataset.id, el.dataset.shelfTo),
  'nebula-move': (el) => moveMenu(el, el.dataset.id),
  'nebula-rest': (el) => { const { id } = el.dataset; if (selectedId() === id) navigate('/nebula'); return run('nebula.rest', { ideaId: id }).catch(() => undefined); },
  'nebula-wake': (el) => run('nebula.rest', { ideaId: el.dataset.id, resting: false }).catch(() => undefined),
  'nebula-launch': (el) => { flushNebula(); launchMenu(el, el.dataset.id); },
  'nebula-open-launched': (el) => {
    const { launched } = lookup.nebula(el.dataset.id);
    const found = launched.kind === 'project' ? lookup.project(launched.id) : launched.kind === 'task' ? lookup.task(launched.id) : lookup.idea(launched.id);
    if (!found) { toast(`That ${launched.kind} was deleted since.`, { tone: 'quiet' }); return; }
    act.openRecord(launched.kind === 'video' ? 'idea' : launched.kind, launched.id);
  },
  'nebula-think': (el) => attachContext('nebula', el.dataset.id),
  'nebula-date': (el) => { const idea = lookup.nebula(el.dataset.id); pickDate({ anchor: el, value: idea.momentDate, onPick: (momentDate) => save(idea.id, { momentDate }) }); },
  'nebula-set-area': (el) => {
    const idea = lookup.nebula(el.dataset.id);
    const names = [...new Set([...nebula().areas.map((area) => area.name), ...DEFAULT_AREAS])];
    openMenu({
      anchor: el, width: 220, title: 'Area',
      search: { placeholder: 'Find or create…', create: (query) => ({ label: `Create “${query}”`, icon: 'plus', run: () => save(idea.id, { area: query.slice(0, 40) }) }) },
      items: [...names.map((name) => ({ label: name, checked: idea.area === name, run: () => save(idea.id, { area: name }) })), ...(idea.area ? [{ label: 'No area', icon: 'x', run: () => save(idea.id, { area: null }) }] : [])],
    });
  },
  'nebula-menu': (el) => {
    const { id } = el.dataset;
    openMenu({ anchor: el, width: 230, items: [
      { label: `Think with ${agentName()}`, icon: 'sparkle', run: () => attachContext('nebula', id) },
      { type: 'separator' },
      { label: 'Delete idea', icon: 'trash', danger: true, run: async () => { navigate('/nebula'); await run('nebula.delete', { ideaId: id }).catch(() => undefined); } },
    ] });
  },
  'signal-keep': (el) => run('nebula.answer', { ideaId: el.dataset.id, signalId: el.dataset.signal, verdict: 'kept' }, { quiet: true }).catch(() => undefined),
  'signal-dismiss': (el) => run('nebula.answer', { ideaId: el.dataset.id, signalId: el.dataset.signal, verdict: 'dismissed' }).catch(() => undefined),
};

export function presence() {
  const idea = selectedId() ? lookup.nebula(selectedId()) : null;
  return idea ? { title: idea.title, selected: { kind: 'nebula', id: idea.id, title: idea.title } } : { title: 'Nebula' };
}

export default { id: 'nebula', render: renderPage, actions, presence, mount, onLeave: () => { flushNebula(); local.flow = null; } };
