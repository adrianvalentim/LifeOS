// Nebula: ideas for a life, before any of them is a project. The sky is a
// chart to decide with: left to right is how big an idea is, bottom to top how
// hard it pulls, and a star grows as the idea is thought through. Beside it,
// one question at a time, what agents found, and what to begin next.
import { hydrateNebula, PIECES } from '../../nebula-model.js';
import * as act from '../actions.js';
import { agentName, attachContext } from '../agent-context.js';
import { run } from '../api.js';
import { constellation, paintSky, placeLabels, starGlyph } from '../components/sky.js';
import { cx, html, raw } from '../dom.js';
import { addDays, formatDate, normalize, plural, timeAgo } from '../format.js';
import { icon } from '../icons.js';
import { navigate } from '../router.js';
import { lookup, render, setPref, store } from '../store.js';
import { openMenu } from '../ui/menu.js';
import { pickDate } from '../ui/pickers.js';
import { toast } from '../ui/toast.js';

export const PHASE = { dust: 'Dust', forming: 'Forming', ready: 'Ready to launch', resting: 'Resting', launched: 'Launched' };
const PIECE_LABELS = { why: 'Why it pulls you', place: 'Where it sits', moment: 'Its moment', step: 'First step' };
const SIGNAL_LABELS = { opportunity: 'An opening', question: 'A question', connection: 'A connection', note: 'A note' };
const DEFAULT_AREAS = ['business', 'software', 'life'];
const local = { width: 0, height: 0, skyKey: '', skipped: new Set(), drafts: {}, timers: {}, moved: null, observer: null, dragging: false };

const prefs = () => (store.prefs.nebula ||= { view: 'sky', area: 'all', edition: 'night' });
const today = () => store.state.meta.today;
const selectedId = () => (store.ui.route.section === 'nebula' ? store.ui.route.id : null);
const effortWord = (value) => (value <= 9 ? 'a day or so' : value <= 20 ? 'a week' : value <= 38 ? 'a few weeks' : value <= 60 ? 'a season' : value <= 84 ? 'a year' : 'several years');
const gravityWord = (value) => (value <= 18 ? 'barely' : value <= 38 ? 'a little' : value <= 60 ? 'steadily' : value <= 82 ? 'hard' : 'relentlessly');
const toPlate = ({ effort, gravity }) => ({ left: 5 + effort * 0.9, top: 9 + (100 - gravity) * 0.81 });
const fromPlate = (left, top) => ({
  effort: Math.round(Math.max(0, Math.min(100, (left - 5) / 0.9))),
  gravity: Math.round(Math.max(0, Math.min(100, 100 - (top - 9) / 0.81))),
});

function matches(idea) {
  const area = prefs().area;
  const needle = normalize(store.ui.filter);
  return (area === 'all' || idea.area === area) && (!needle || normalize(`${idea.title} ${idea.area || ''} ${idea.why} ${idea.moment} ${idea.note}`).includes(needle));
}

// ——— Page ——————————————————————————————————————————————————————————————
function render_() {
  const { nebula } = store.state;
  const view = prefs().view;
  const idea = selectedId() ? lookup.nebula(selectedId()) : null;
  const { summary } = nebula;
  if (selectedId() && !idea) return html`<div class="screen-empty"><h2>That idea is not here</h2><p>It may have been deleted.</p><a class="button" href="/nebula">Back to Nebula</a></div>`;
  return html`<div class="${cx('screen nebula-screen scroll-y', idea && 'has-idea')}">
    <header class="page-head wide nebula-head">
      <div class="page-title"><div><h1 class="display-sm">Nebula</h1><p>${summary.open ? html`${plural(summary.open, 'idea')}${summary.ready ? ` · ${summary.ready} ready to launch` : ''}${summary.launched ? ` · ${summary.launched} launched` : ''}` : 'Where ideas gather until one of them ignites'}</p></div></div>
      <form class="nebula-capture" data-nebula-capture>
        ${icon('plus', { size: 16 })}<input name="title" placeholder="What if…" maxlength="340" autocomplete="off" aria-label="New idea. Add #area to file it" value="${store.ui.drafts.nebula || ''}" data-quick-input="nebula"><small>#area files it</small><kbd>↵</kbd>
      </form>
    </header>
    <div class="nebula-bar">
      <div class="chip-row" role="group" aria-label="Areas">
        ${[{ name: 'all', total: summary.open }, ...nebula.areas].map((area) => html`<button type="button" class="${cx('filter-chip', prefs().area === area.name && 'is-active')}" data-action="nebula-area" data-area="${area.name}">${area.name} <b>${area.total}</b></button>`)}
      </div>
      <div class="page-tools">
        <label class="filter-field">${icon('search', { size: 14 })}<input type="search" placeholder="Find an idea" value="${store.ui.filter}" data-page-filter aria-label="Find an idea"><kbd>/</kbd></label>
        ${view === 'sky' ? html`<button type="button" class="icon-button small" data-action="nebula-edition" title="${prefs().edition === 'night' ? 'Print the sky on paper' : 'Print the sky at night'}" aria-label="Change the sky’s edition">${icon(prefs().edition === 'night' ? 'sun' : 'moon', { size: 15 })}</button>` : ''}
        <div class="segmented" role="group" aria-label="Layout">
          <button type="button" class="${view === 'sky' ? 'is-active' : ''}" data-action="nebula-view" data-view="sky">Sky</button>
          <button type="button" class="${view === 'list' ? 'is-active' : ''}" data-action="nebula-view" data-view="list">List</button>
        </div>
      </div>
    </div>
    <div class="nebula-body">
      <section class="nebula-main">${view === 'sky' ? renderSky(nebula) : renderList(nebula)}</section>
      <aside class="nebula-panel" data-key="${idea ? `panel-${idea.id}` : 'panel'}">${idea ? renderIdea(idea) : renderDesk(nebula)}</aside>
    </div>
  </div>`;
}

// ——— The sky ———————————————————————————————————————————————————————————
function plateStars(nebula) {
  return nebula.ideas.filter((idea) => idea.state === 'open' && idea.pieces.place).map((idea) => {
    const { left, top } = toPlate(idea);
    const text = idea.title.length > 42 ? `${idea.title.slice(0, 40).trimEnd()}…` : idea.title;
    return { idea, id: idea.id, left, top, x: left / 100 * local.width, y: top / 100 * local.height, mass: idea.gravity / 100, text, dim: !matches(idea) };
  });
}

function renderSky(nebula) {
  const stars = local.width ? plateStars(nebula) : [];
  const dust = nebula.ideas.filter((idea) => idea.state === 'open' && !idea.pieces.place && matches(idea)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const sides = placeLabels(stars.filter((star) => !star.dim), local.width, local.height);
  const groups = nebula.areas.map((area) => ({ name: area.name, stars: stars.filter((star) => star.idea.area === area.name) })).filter((group) => group.stars.length > 1);
  const chosen = selectedId();
  return html`<div class="${cx('sky', `is-${prefs().edition}`)}" data-sky>
      <canvas class="sky-dust" data-morph-ignore aria-hidden="true"></canvas>
      <svg class="sky-lines" width="${local.width}" height="${local.height}" aria-hidden="true">
        ${groups.map((group) => html`<g class="${cx(prefs().area === group.name && 'is-lit', prefs().area !== 'all' && prefs().area !== group.name && 'is-dim')}">${constellation(group.stars).map(({ from, to, length }) => {
          const gap = Math.min(13, length / 3); const ux = (to.x - from.x) / (length || 1); const uy = (to.y - from.y) / (length || 1);
          return raw(`<line x1="${(from.x + ux * gap).toFixed(1)}" y1="${(from.y + uy * gap).toFixed(1)}" x2="${(to.x - ux * gap).toFixed(1)}" y2="${(to.y - uy * gap).toFixed(1)}"/>`);
        })}</g>`)}
      </svg>
      <span class="sky-axis is-top">pulls hard</span><span class="sky-axis is-bottom">pulls faintly</span>
      <ol class="sky-scale" aria-hidden="true">${[[4, 'a day'], [15, 'a week'], [30, 'weeks'], [50, 'a season'], [74, 'a year'], [97, 'years']].map(([at, label]) => html`<li style="left:${5 + at * 0.9}%">${label}</li>`)}</ol>
      ${stars.map((star) => html`<a class="${cx('star', `phase-${star.idea.phase}`, `label-${sides.get(star.id) || 'right'}`, sides.get(`${star.id}:quiet`) && 'is-quiet', star.dim && 'is-dim', chosen === star.id && 'is-chosen', (star.idea.waiting || star.idea.calling) && 'is-calling', star.idea.quietDays > 45 && 'is-cool')}" href="/nebula/${encodeURIComponent(star.id)}" draggable="false" data-star="${star.id}" data-key="star-${star.id}" style="left:${star.left.toFixed(2)}%;top:${star.top.toFixed(2)}%" aria-label="${star.idea.title}. ${PHASE[star.idea.phase]}">${raw(starGlyph(star.idea.formed))}<span>${star.text}</span></a>`)}
      ${!stars.length && local.width ? html`<p class="sky-empty">${dust.length ? 'Drag an idea up from the dust. High if it pulls you, left if it is small.' : 'An empty sky. Write the first idea above.'}</p>` : ''}
    </div>
    ${dust.length ? html`<div class="dust"><p class="label">Dust <span>drag one into the sky to place it</span></p><div class="dust-specks">${dust.map((idea) => html`<a class="${cx('speck', chosen === idea.id && 'is-chosen', idea.waiting && 'is-calling')}" href="/nebula/${encodeURIComponent(idea.id)}" draggable="false" data-star="${idea.id}" data-key="speck-${idea.id}"><i></i>${idea.title}</a>`)}</div></div>` : ''}`;
}

export function mount() {
  const plate = document.querySelector('[data-sky]');
  if (plate) {
    if (local.observed !== plate) {
      local.observer?.disconnect();
      local.observer = new ResizeObserver(() => measure(plate));
      local.observer.observe(plate);
      local.observed = plate;
      local.skyKey = '';
    }
    measure(plate);
    const stars = plateStars(store.state.nebula);
    const key = JSON.stringify([local.width, local.height, prefs().edition, stars.map((star) => [star.idea.effort, star.idea.gravity])]);
    if (local.width && key !== local.skyKey && !local.dragging) {
      local.skyKey = key;
      paintSky(plate.querySelector('canvas'), { stars, width: local.width, height: local.height, edition: prefs().edition });
    }
  }
  if (!CSS.supports('field-sizing', 'content')) {
    for (const area of document.querySelectorAll('.nebula-panel textarea')) { area.style.height = 'auto'; area.style.height = `${area.scrollHeight}px`; }
  }
}
function measure(plate) {
  const { clientWidth: width, clientHeight: height } = plate;
  if (width === local.width && height === local.height) return;
  Object.assign(local, { width, height });
  render();
}

// Dragging a star is how an idea is weighed: no form, only a place.
export function startStarDrag(event, source) {
  const plate = document.querySelector('[data-sky]');
  if (!plate) return;
  const id = source.dataset.star;
  const start = { x: event.clientX, y: event.clientY };
  const inSky = source.classList.contains('star');
  let ghost = null; let at = null;
  const move = (e) => {
    if (!at && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 5) return;
    const box = plate.getBoundingClientRect();
    if (!at) {
      local.dragging = true;
      document.body.classList.add('is-placing');
      if (!inSky) {
        ghost = document.createElement('div');
        ghost.className = 'star is-ghost';
        ghost.innerHTML = starGlyph(1);
        plate.append(ghost);
        ghost.setAttribute('data-persist', '');
        source.classList.add('is-source');
      }
    }
    const left = (e.clientX - box.left) / box.width * 100; const top = (e.clientY - box.top) / box.height * 100;
    const outside = left < -3 || left > 103 || top < -6 || top > 106;
    at = { ...fromPlate(left, top), outside };
    const spot = toPlate(at);
    const node = ghost || source;
    node.style.left = `${spot.left}%`; node.style.top = `${spot.top}%`;
    node.hidden = Boolean(ghost && outside);
    node.dataset.reading = `${effortWord(at.effort)}, pulls ${gravityWord(at.gravity)}`;
    node.classList.add('is-moving');
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    document.body.classList.remove('is-placing');
    if (!at) return;
    window.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); }, { capture: true, once: true });
    setTimeout(() => { local.dragging = false; render(); }, 0);
    ghost?.remove();
    source.classList.remove('is-source', 'is-moving');
    delete source.dataset.reading;
    if (!at.outside || inSky) place(id, at.effort, at.gravity);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

// ——— The desk: signals, one question, what to begin ————————————————————
function renderDesk(nebula) {
  const byId = new Map(nebula.ideas.map((idea) => [idea.id, idea]));
  const signals = nebula.ideas.filter((idea) => idea.state === 'open').flatMap((idea) => idea.signals.filter((signal) => !signal.verdict).map((signal) => ({ idea, signal }))).sort((a, b) => b.signal.createdAt.localeCompare(a.signal.createdAt));
  const pool = nebula.questions.filter((question) => !local.skipped.has(`${question.ideaId}:${question.piece}`));
  const question = pool[0] || nebula.questions[0];
  const next = nebula.next.slice(0, 3);
  if (!nebula.summary.open) return html`<div class="desk-empty"><p>Write an idea in one line and let it go. Nebula keeps it, asks you one good question about it now and then, and tells you when its moment comes.</p></div>`;
  return html`
    ${signals.length ? html`<section class="desk-block"><h2 class="label is-rubric">${plural(signals.length, 'signal')}</h2>${signals.slice(0, 1).map(({ idea, signal }) => renderSignal(idea, signal, { named: true }))}${signals.length > 1 ? html`<p class="desk-more">${signals.length - 1} more, on the stars that pulse</p>` : ''}</section>` : ''}
    ${question ? renderQuestion(byId.get(question.ideaId), question, pool.length > 1) : ''}
    ${next.length ? html`<section class="desk-block"><h2 class="label">Begin next</h2><ol class="begin">${next.map((item) => {
      const idea = byId.get(item.id);
      return html`<li data-key="next-${item.id}"><a href="/nebula/${encodeURIComponent(item.id)}">${idea.title}</a>${item.reasons.length ? html`<p>${item.reasons.join(' · ')}</p>` : ''}</li>`;
    })}</ol></section>` : ''}`;
}

function renderQuestion(idea, question, more) {
  const key = `${idea.id}:${question.piece}`;
  const another = more ? html`<button type="button" class="button ghost small" data-action="nebula-another" data-key-skip="${key}">Another</button>` : '';
  let body;
  if (question.piece === 'due') body = html`${idea.moment ? html`<blockquote>${idea.moment}</blockquote>` : ''}<div class="desk-actions"><button type="button" class="button small is-primary" data-action="nebula-launch" data-id="${idea.id}">${icon('bolt', { size: 13 })}Launch it</button><button type="button" class="button small" data-action="nebula-later" data-id="${idea.id}">Not yet</button>${another}</div>`;
  else if (question.piece === 'cooling') body = html`<div class="desk-actions"><button type="button" class="button small is-primary" data-action="nebula-burns" data-id="${idea.id}">It still burns</button><button type="button" class="button small" data-action="nebula-rest" data-id="${idea.id}">Let it rest</button>${another}</div>`;
  else if (question.piece === 'place') {
    const draft = local.drafts[key] || { effort: 40, gravity: 50 };
    body = html`${renderSliders(draft, key)}<div class="desk-actions"><button type="button" class="button small is-primary" data-action="nebula-answer" data-id="${idea.id}" data-piece="place">Place it</button>${another}</div>`;
  } else body = html`<textarea class="desk-answer" rows="2" placeholder="In your own words" data-nebula-answer="${key}" aria-label="${question.text}">${local.drafts[key] || ''}</textarea><div class="desk-actions"><button type="button" class="button small is-primary" data-action="nebula-answer" data-id="${idea.id}" data-piece="${question.piece}" ${String(local.drafts[key] || '').trim() ? '' : 'disabled'}>Keep <kbd>⌘↵</kbd></button>${another}</div>`;
  return html`<section class="desk-block desk-question" data-key="q-${key}"><h2 class="label">One question</h2><a class="desk-idea" href="/nebula/${encodeURIComponent(idea.id)}">${idea.title}</a><p class="desk-ask">${question.text}</p>${body}</section>`;
}

function renderSliders(value, key) {
  return html`<div class="sliders">
    <label><span>How big</span><input type="range" min="0" max="100" value="${value.effort ?? 40}" data-nebula-slide="effort" data-slide-key="${key}"><b>${value.effort === null ? 'not placed' : effortWord(value.effort)}</b></label>
    <label><span>How hard it pulls</span><input type="range" min="0" max="100" value="${value.gravity ?? 50}" data-nebula-slide="gravity" data-slide-key="${key}"><b>${value.gravity === null ? 'not placed' : gravityWord(value.gravity)}</b></label>
  </div>`;
}

function renderSignal(idea, signal, { named = false } = {}) {
  let host = '';
  try { host = signal.url ? new URL(signal.url).hostname.replace(/^www\./, '') : ''; } catch { /* shown without a link */ }
  return html`<article class="${cx('signal', !signal.verdict && 'is-new', signal.verdict === 'dismissed' && 'is-dismissed')}" data-key="signal-${signal.id}">
    <p class="signal-from">${SIGNAL_LABELS[signal.kind]} from ${signal.from} <span>${timeAgo(signal.createdAt)}</span></p>
    ${named ? html`<a class="signal-idea" href="/nebula/${encodeURIComponent(idea.id)}">${idea.title}</a>` : ''}
    <p class="signal-text">${signal.text}</p>
    ${signal.answer ? html`<p class="signal-answer">${signal.answer}</p>` : ''}
    <div class="desk-actions">${host ? html`<a class="link-chip" href="${signal.url}" target="_blank" rel="noopener noreferrer">${icon('external', { size: 12 })}${host}</a>` : ''}${!signal.verdict ? html`<button type="button" class="button tiny" data-action="signal-keep" data-id="${idea.id}" data-signal="${signal.id}">Keep</button><button type="button" class="button ghost tiny" data-action="signal-dismiss" data-id="${idea.id}" data-signal="${signal.id}">Not for me</button>` : ''}</div>
  </article>`;
}

// ——— One idea ——————————————————————————————————————————————————————————
const draftKey = (id, field) => `${id}.${field}`;
const fieldValue = (idea, field) => local.drafts[draftKey(idea.id, field)] ?? idea[field] ?? '';

function renderIdea(idea) {
  const closed = idea.state === 'launched';
  const piece = (name, body) => html`<section class="${cx('piece', idea.pieces[name] && 'is-formed')}"><h3 class="label">${PIECE_LABELS[name]}</h3>${body}</section>`;
  const area = (field, placeholder, rows = 1) => html`<textarea rows="${rows}" placeholder="${placeholder}" data-nebula-field="${field}" data-id="${idea.id}">${fieldValue(idea, field)}</textarea>`;
  const signals = [...idea.signals].sort((a, b) => Number(Boolean(a.verdict)) - Number(Boolean(b.verdict)) || b.createdAt.localeCompare(a.createdAt));
  return html`
    <div class="idea-top"><a class="crumb-back" href="/nebula">${icon('chevron-left', { size: 14 })}All ideas</a><button type="button" class="icon-button small" data-action="nebula-menu" data-id="${idea.id}" aria-label="More" aria-haspopup="menu">${icon('more', { size: 15 })}</button></div>
    <div class="idea-name">${raw(starGlyph(idea.formed, { size: 34 }))}<textarea class="idea-heading" rows="1" maxlength="300" aria-label="Idea" data-nebula-field="title" data-id="${idea.id}">${fieldValue(idea, 'title')}</textarea></div>
    <p class="idea-facts"><button type="button" class="prop-chip" data-action="nebula-set-area" data-id="${idea.id}" aria-haspopup="menu">${idea.area || 'File it under…'}</button><span>${PHASE[idea.phase]}${idea.state === 'open' && idea.formed < PIECES.length ? `, ${idea.formed} of ${PIECES.length}` : ''}</span></p>
    ${closed ? html`<p class="idea-launched">Launched ${timeAgo(idea.launched.at)} as a ${idea.launched.kind}. <button type="button" class="link-button" data-action="nebula-open-launched" data-id="${idea.id}">Open it</button></p>` : ''}
    ${signals.some((signal) => !signal.verdict) ? signals.filter((signal) => !signal.verdict).map((signal) => renderSignal(idea, signal)) : ''}
    ${piece('why', area('why', 'Why does this one pull you?', 2))}
    ${piece('place', renderSliders(local.drafts[`slide.${idea.id}`] || idea, `slide.${idea.id}`))}
    ${piece('moment', html`${area('moment', 'What would have to be true? Agents watch for this.', 2)}<button type="button" class="${cx('prop-chip', idea.calling === 'date' && 'overdue')}" data-action="nebula-date" data-id="${idea.id}">${icon('calendar', { size: 12 })}${idea.momentDate ? formatDate(idea.momentDate, { today: today() }) : 'Or a date to bring it back'}</button>`)}
    ${piece('step', area('firstStep', 'The smallest first step, an hour or less'))}
    <section class="piece is-note"><h3 class="label">Notes</h3>${area('note', 'Anything else', 3)}</section>
    ${signals.some((signal) => signal.verdict) ? html`<details class="kept" data-keep-open><summary class="label">Earlier signals ${signals.filter((signal) => signal.verdict).length}</summary>${signals.filter((signal) => signal.verdict).map((signal) => renderSignal(idea, signal))}</details>` : ''}
    ${closed ? '' : html`<footer class="idea-foot">${idea.state === 'resting'
      ? html`<button type="button" class="button is-primary" data-action="nebula-wake" data-id="${idea.id}">Wake it</button>`
      : html`<button type="button" class="${cx('button', idea.phase === 'ready' || idea.calling ? 'is-rubric' : 'is-primary')}" data-action="nebula-launch" data-id="${idea.id}" aria-haspopup="menu">${icon('bolt', { size: 14 })}Launch</button><button type="button" class="button" data-action="nebula-think" data-id="${idea.id}">${icon('sparkle', { size: 14 })}Think with ${agentName()}</button><button type="button" class="button ghost" data-action="nebula-rest" data-id="${idea.id}">Let it rest</button>`}</footer>`}`;
}

// ——— List ——————————————————————————————————————————————————————————————
function renderList(nebula) {
  const order = new Map(nebula.next.map((item, index) => [item.id, index]));
  const visible = nebula.ideas.filter(matches);
  const groups = [
    ['', visible.filter((idea) => idea.state === 'open').sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999) || b.createdAt.localeCompare(a.createdAt))],
    ['Resting', visible.filter((idea) => idea.state === 'resting')],
    ['Launched', visible.filter((idea) => idea.state === 'launched')],
  ].filter(([, ideas]) => ideas.length);
  if (!groups.length) return html`<p class="card-empty">No ideas here yet.</p>`;
  return groups.map(([label, ideas]) => html`${label ? html`<h2 class="label nebula-group">${label}</h2>` : ''}<ol class="nebula-list">${ideas.map((idea) => html`<li data-key="row-${idea.id}" class="${cx(selectedId() === idea.id && 'is-chosen', (idea.waiting || idea.calling) && 'is-calling')}"><a href="/nebula/${encodeURIComponent(idea.id)}">${raw(starGlyph(idea.formed, { size: 26 }))}<span class="row-title">${idea.title}</span><span class="row-moment">${idea.state === 'launched' ? `became a ${idea.launched.kind}` : idea.moment || ''}</span><span class="row-area">${idea.area || ''}</span><span class="row-size">${idea.effort !== null && idea.state === 'open' ? effortWord(idea.effort) : ''}</span></a></li>`)}</ol>`);
}

// ——— Intents ———————————————————————————————————————————————————————————
const patchLocal = (id, patch) => (state) => ({ ...state, nebula: hydrateNebula({ ideas: state.nebula.ideas.map((idea) => (idea.id === id ? { ...idea, ...patch } : idea)) }, state.meta.today) });
const save = (id, patch, options = {}) => run('nebula.update', { ideaId: id, ...patch }, { optimistic: patchLocal(id, patch), quiet: true, ...options }).catch(() => undefined);
const place = (id, effort, gravity) => save(id, { effort, gravity });

export async function submitCapture(form) {
  const input = form.elements.title;
  const raw_ = input.value.trim();
  if (!raw_) return;
  const area = raw_.match(/(?:^|\s)#([\p{L}\p{N}][\p{L}\p{N}_-]*)/u)?.[1] || (prefs().area !== 'all' ? prefs().area : null);
  const title = raw_.replace(/(?:^|\s)#[\p{L}\p{N}][\p{L}\p{N}_-]*/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!title) return;
  input.value = ''; store.ui.drafts.nebula = '';
  const result = await act.captureNebula({ title, ...(area ? { area } : {}) });
  if (!result) { input.value = raw_; store.ui.drafts.nebula = raw_; }
}

export function onNebulaInput(el) {
  if (el.matches('[data-nebula-answer]')) { local.drafts[el.dataset.nebulaAnswer] = el.value; render(); return true; }
  if (el.matches('[data-nebula-slide]')) {
    const key = el.dataset.slideKey; const id = key.startsWith('slide.') ? key.slice(6) : key.split(':')[0];
    const idea = lookup.nebula(id);
    const base = local.drafts[key] || { effort: idea.effort ?? 40, gravity: idea.gravity ?? 50 };
    local.drafts[key] = { ...base, [el.dataset.nebulaSlide]: Number(el.value) };
    if (key.startsWith('slide.')) {
      clearTimeout(local.timers[key]);
      local.timers[key] = setTimeout(async () => { const value = local.drafts[key]; await place(id, value.effort, value.gravity); if (local.drafts[key] === value) delete local.drafts[key]; render(); }, 350);
    }
    render();
    return true;
  }
  if (el.matches('[data-nebula-field]')) {
    const { id, nebulaField: field } = el.dataset; const key = draftKey(id, field);
    local.drafts[key] = el.value;
    clearTimeout(local.timers[key]);
    local.timers[key] = setTimeout(() => flush(id, field), 700);
    render();
    return true;
  }
  return false;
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
    if (at > 0 && !key.startsWith('slide.')) void flush(key.slice(0, at), key.slice(at + 1));
  }
}

export function onNebulaKey(event) {
  if (store.ui.route.section !== 'nebula') return false;
  const el = event.target;
  if (el.matches?.('[data-nebula-answer]') && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    el.closest('.desk-question').querySelector('[data-action="nebula-answer"]')?.click();
    return true;
  }
  if (el.matches?.('[data-nebula-field="title"]') && event.key === 'Enter') { event.preventDefault(); el.blur(); return true; }
  if (event.key !== 'Escape') return false;
  if (el.matches?.('.nebula-screen textarea, .nebula-capture input')) { event.preventDefault(); el.blur(); return true; }
  if (selectedId() && !store.ui.navOpen) { event.preventDefault(); navigate('/nebula'); return true; }
  return false;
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
  'nebula-view': (el) => setPref('nebula.view', el.dataset.view),
  'nebula-area': (el) => setPref('nebula.area', el.dataset.area),
  'nebula-edition': () => setPref('nebula.edition', prefs().edition === 'night' ? 'paper' : 'night'),
  'nebula-another': (el) => {
    local.skipped.add(el.dataset.keySkip);
    if (store.state.nebula.questions.every((question) => local.skipped.has(`${question.ideaId}:${question.piece}`))) local.skipped.clear();
    render();
  },
  'nebula-answer': async (el) => {
    const { id, piece } = el.dataset; const key = `${id}:${piece}`;
    const value = local.drafts[key];
    if (piece === 'place') await place(id, value?.effort ?? 40, value?.gravity ?? 50);
    else if (!String(value || '').trim() || !await save(id, { [piece === 'step' ? 'firstStep' : piece]: value.trim() })) return;
    delete local.drafts[key];
    // The next question is about another idea; this one had its turn.
    for (const question of store.state.nebula.questions) if (question.ideaId === id) local.skipped.add(`${id}:${question.piece}`);
    render();
  },
  'nebula-later': (el) => openMenu({ anchor: el, width: 200, title: 'Bring it back', items: [['In a week', 7], ['In a month', 30], ['In three months', 91], ['In a year', 365]].map(([label, days]) => ({ label, icon: 'calendar', run: () => save(el.dataset.id, { momentDate: addDays(today(), days) }) })) }),
  'nebula-burns': (el) => run('nebula.visit', { ideaId: el.dataset.id }, { quiet: true }).catch(() => undefined),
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
    const names = [...new Set([...store.state.nebula.areas.map((area) => area.name), ...DEFAULT_AREAS])];
    openMenu({
      anchor: el, width: 220, title: 'Area',
      search: { placeholder: 'Find or create…', create: (query) => ({ label: `Create “${query}”`, icon: 'plus', run: () => save(idea.id, { area: query.slice(0, 40) }) }) },
      items: [...names.map((name) => ({ label: name, checked: idea.area === name, run: () => save(idea.id, { area: name }) })), ...(idea.area ? [{ label: 'No area', icon: 'x', run: () => save(idea.id, { area: null }) }] : [])],
    });
  },
  'nebula-menu': (el) => {
    const { id } = el.dataset; const idea = lookup.nebula(id);
    openMenu({ anchor: el, width: 230, items: [
      ...(idea.state === 'open' ? [{ label: 'Let it rest', icon: 'moon', run: () => actions['nebula-rest'](el) }] : []),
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

export default { id: 'nebula', render: render_, actions, presence, mount, onLeave: flushNebula };
