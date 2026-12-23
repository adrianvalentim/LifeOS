import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractWebLinks } from '../public/web-links.js';
import { hydrateNebula, validateNebula } from '../public/nebula-model.js';
import { appendHistory, diffStores, operationContext } from './lifeos-history.mjs';
import { assertLocalTaskWrite, readTaskAuthority } from './task-authority.mjs';
import { createOnlineTaskCoordinator, taskRepositoryFor } from './task-online.mjs';
import {
  DEFAULT_STORE_PATH,
  DEMO_STORE_PATH,
  ROOT_DIR,
  backUpStore,
  initializeDefaultStore,
} from './lifeos-storage.mjs';

export { DEFAULT_STORE_PATH, DEMO_STORE_PATH, ROOT_DIR } from './lifeos-storage.mjs';
export const CURRENT_SCHEMA_VERSION = 11;
export const CREATION_STATUSES = ['to_do', 'next_up', 'doing', 'done', 'dropped'];
export const ACTIVITY_TYPES = [
  'deep_work',
  'shallow_work',
  'admin',
  'research',
  'creative',
  'communication',
];
export const PROJECT_STATUSES = ['to_do', 'next_up', 'doing', 'paused', 'done', 'dropped'];
export const READING_STATUSES = ['to_read', 'next_up', 'reading', 'finished', 'dropped'];
export const TASK_STATUSES = ['open', 'completed'];
export const TASK_PRIORITIES = ['none', 'low', 'medium', 'high'];
export const TASK_TRASH_RETENTION_DAYS = 30;

const HEALTH_ORDER = { critical: 0, attention: 1, healthy: 2 };
const ACTIVE_PROJECT_STATUSES = new Set(['to_do', 'next_up', 'doing']);
const DEEP_ACTIVITY_TYPES = new Set(['deep_work', 'research', 'creative']);
const SHALLOW_ACTIVITY_TYPES = new Set(['shallow_work', 'communication']);
const PRODUCTION_ACTIVITY_TYPES = new Set(['creative', 'deep_work', 'communication']);
const READING_STATUS_ORDER = Object.fromEntries(READING_STATUSES.map((status, index) => [status, index]));
const TASK_STATUS_ORDER = Object.fromEntries(TASK_STATUSES.map((status, index) => [status, index]));
const MAX_TASK_TAGS = 12;
const DAY_MS = 86_400_000;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const TASK_AUTHORITY = Symbol('task-authority');
async function attachTaskAuthority(store, storePath, status = {}) {
  const authority = await readTaskAuthority(storePath);
  if (authority) Object.defineProperty(store, TASK_AUTHORITY, { value: { source: authority.source, phase: authority.phase, mode: authority.mode, ...status } });
  return store;
}

async function readLocalStore(storePath) {
  const raw = await readFile(storePath, 'utf8');
  let store;
  try {
    store = JSON.parse(raw);
  } catch (error) {
    throw new Error(`LifeOS data is not valid JSON: ${error.message}`);
  }
  const migrated = migrateStore(store);
  validateStore(migrated);
  return migrated;
}
async function onlineCoordinator(storePath, authority) {
  return createOnlineTaskCoordinator({ storePath, repository: await taskRepositoryFor(storePath, authority),
    readLocal: () => readLocalStore(storePath), writeLocal: store => writeLocalStore(store, storePath), validateLocal: validateStore });
}
export async function readStore(storePath = DEFAULT_STORE_PATH, { initialize = true } = {}) {
  if (initialize && isDefaultStorePath(storePath)) await initializeDefaultStore();
  const authority = await readTaskAuthority(storePath);
  if (authority?.mode === 'online' && authority.phase === 'active') {
    const release = await acquireStoreLock(storePath);
    try {
      const { store, ...status } = await (await onlineCoordinator(storePath, authority)).read();
      return attachTaskAuthority(store, storePath, status);
    } finally { await release(); }
  }
  return attachTaskAuthority(await readLocalStore(storePath), storePath);
}

export async function writeStore(store, storePath = DEFAULT_STORE_PATH) {
  const migrated = migrateStore(store);
  validateStore(migrated);
  await assertLocalTaskWrite(storePath, migrated.tasks);
  return attachTaskAuthority(await writeLocalStore(migrated, storePath), storePath);
}
async function writeLocalStore(store, storePath) {
  const migrated = migrateStore(store);
  validateStore(migrated);
  const directory = path.dirname(storePath);
  const filename = path.basename(storePath);
  const tempPath = path.join(directory, `.${filename}.${process.pid}.${randomUUID()}.tmp`);
  const backupPath = `${storePath}.bak`;

  await mkdir(directory, { recursive: true });
  try {
    await copyFile(storePath, backupPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  await writeFile(tempPath, `${JSON.stringify(migrated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await rename(tempPath, storePath);
  } catch (error) {
    if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
    await unlink(storePath).catch((unlinkError) => {
      if (unlinkError.code !== 'ENOENT') throw unlinkError;
    });
    await rename(tempPath, storePath);
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
  return migrated;
}

export async function mutateStore(mutator, storePath = DEFAULT_STORE_PATH, { backupTimeoutMs = 0 } = {}) {
  if (isDefaultStorePath(storePath)) await initializeDefaultStore();
  const release = await acquireStoreLock(storePath);
  let result;
  let store;
  // A command runs inside an operation context; its exact record changes are
  // journaled for Undo and the Activity feed while the lock is still held.
  const operation = operationContext.getStore();
  let before = null;
  try {
    const authority = await readTaskAuthority(storePath);
    const onlineTasks = authority?.mode === 'online' && authority.phase === 'active';
    if (operation) operation.onlineTasks = onlineTasks;
    const journaled = operation
      ? async (current) => { before = structuredClone(current); return mutator(current); }
      : mutator;
    if (onlineTasks) {
      const changed = await (await onlineCoordinator(storePath, authority)).mutate(journaled);
      result = changed.result;
      store = await attachTaskAuthority(changed.store, storePath, { online: changed.online, revision: changed.revision });
    } else {
      store = await attachTaskAuthority(await readLocalStore(storePath), storePath);
      result = await journaled(store);
      store = await writeStore(store, storePath);
    }
    if (operation && before) {
      const patch = diffStores(before, store);
      if (patch) {
        const label = typeof operation.label === 'function' ? operation.label(result) : operation.label;
        operation.recordedLabel = label;
        const entry = await appendHistory(storePath, {
          command: operation.command,
          label,
          source: operation.source || 'app',
          actor: operation.actor || null,
          undoOf: operation.undoOf || null,
          redoOf: operation.redoOf || null,
          coalesceKey: typeof operation.coalesceKey === 'function' ? operation.coalesceKey(result) : operation.coalesceKey || null,
          patch,
        }).catch((error) => {
          console.warn(`LifeOS could not journal a change for Undo: ${error.message}`);
          return null;
        });
        if (entry) (operation.recorded ||= []).push(entry.id);
      }
    }
  } finally {
    await release();
  }

  if (!isDefaultStorePath(storePath)) return { result, store, backup: { configured: false, ok: null } };
  let backup;
  try { backup = await backUpStore(store, { timeoutMs: backupTimeoutMs }); }
  catch (error) { backup = { configured: true, ok: false, error: error.message }; }
  if (backup.ok === false) console.warn(`LifeOS cloud backup failed: ${backup.error}`);
  return { result, store, backup };
}

function isDefaultStorePath(storePath) {
  return path.resolve(storePath) === path.resolve(DEFAULT_STORE_PATH);
}

export function migrateStore(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const store = structuredClone(input);
  const version = Number(store.meta?.schemaVersion || 1);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new Error(`LifeOS data uses unsupported schema version ${version}.`);
  }
  if (!store.reading || typeof store.reading !== 'object' || Array.isArray(store.reading)) {
    store.reading = { books: [] };
  }
  if (!Array.isArray(store.reading.books)) store.reading.books = [];
  if (version < 4) {
    for (const book of store.reading.books) {
      if (!Array.isArray(book.tags)) book.tags = [];
    }
  }
  if (version < 5) {
    for (const project of store.projects || []) {
      if (PROJECT_STATUSES.includes(project.status)) continue;
      const legacyStatus = normalizeText(project.status);
      if (legacyStatus === 'active') project.status = 'next_up';
      else if (['complete', 'completed', 'finished', 'done'].includes(legacyStatus)) project.status = 'done';
      else if (['todo', 'to do', 'planned', 'backlog'].includes(legacyStatus)) project.status = 'to_do';
      else if (['doing', 'in progress'].includes(legacyStatus)) project.status = 'doing';
      else project.status = 'dropped';
    }
  }
  if (version < 6) {
    if (!store.categories || typeof store.categories !== 'object' || Array.isArray(store.categories)) {
      store.categories = {};
    }
    for (const project of store.projects || []) {
      if (!Array.isArray(project.categoryIds)) project.categoryIds = [];
    }
    for (const entry of store.timeEntries || []) {
      if (!Array.isArray(entry.categoryIds)) entry.categoryIds = [];
    }
    if (store.activeSession && !Array.isArray(store.activeSession.categoryIds)) {
      store.activeSession.categoryIds = [];
    }
  }
  if (version < 7) {
    if (!store.tasks || typeof store.tasks !== 'object' || Array.isArray(store.tasks)) {
      store.tasks = { items: [] };
    }
    if (!Array.isArray(store.tasks.items)) store.tasks.items = [];
  }
  if (version < 8) {
    for (const task of store.tasks?.items || []) {
      if (typeof task.notes !== 'string') task.notes = '';
    }
  }
  if (version < 9) {
    for (const task of store.tasks?.items || []) {
      if (!TASK_PRIORITIES.includes(task.priority)) task.priority = 'none';
      if (!Array.isArray(task.tags)) task.tags = [];
    }
  }
  if (version < 10) {
    for (const task of store.tasks?.items || []) {
      task.trashedAt = null;
    }
  }
  if (version < 11 && store.creation === undefined) store.creation = { ideas: [] };
  // Nebula is additive: a store without it simply has no ideas there yet, so
  // agents still running the previous code keep working on the same schema.
  if (store.nebula === undefined) store.nebula = { ideas: [] };
  for (const idea of Array.isArray(store.nebula?.ideas) ? store.nebula.ideas : []) {
    if (idea && idea.shelf === undefined) { idea.shelf = null; idea.order = 0; delete idea.gravity; delete idea.effort; }
  }
  // Milestones gained stable IDs for editing. Derived from content and position
  // so repeated reads agree until the next supported write persists them.
  if (Array.isArray(store.milestones)) {
    store.milestones.forEach((milestone, index) => {
      if (milestone && typeof milestone === 'object' && !milestone.id) {
        milestone.id = `milestone-${String(milestone.date || 'undated')}-${index + 1}`;
      }
    });
  }
  if (store.meta) store.meta.schemaVersion = CURRENT_SCHEMA_VERSION;
  return store;
}

export function validateStore(store) {
  if (!store || typeof store !== 'object' || Array.isArray(store)) {
    throw new Error('LifeOS data must be a JSON object.');
  }
  if (!store.meta || !store.meta.timezone) throw new Error('LifeOS data requires meta.timezone.');
  if (!store.domains || typeof store.domains !== 'object') throw new Error('LifeOS data requires domains.');
  if (!store.categories || typeof store.categories !== 'object' || Array.isArray(store.categories)) {
    throw new Error('LifeOS data requires categories.');
  }
  if (!store.settings?.weeklyPlanByDomain) throw new Error('LifeOS data requires settings.weeklyPlanByDomain.');
  if (!Array.isArray(store.projects)) throw new Error('LifeOS data requires a projects array.');
  if (!Array.isArray(store.timeEntries)) throw new Error('LifeOS data requires a timeEntries array.');
  if (!store.reading || !Array.isArray(store.reading.books)) {
    throw new Error('LifeOS data requires reading.books.');
  }
  if (!store.tasks || !Array.isArray(store.tasks.items)) {
    throw new Error('LifeOS data requires tasks.items.');
  }
  validateCreation(store.creation);
  validateNebula(store.nebula);

  const categoryIds = new Set();
  const categoryLabels = new Set();
  for (const [categoryId, category] of Object.entries(store.categories)) {
    const label = String(category?.label || '').trim();
    const normalizedLabel = normalizeText(label);
    if (!categoryId || !label || !normalizedLabel || categoryLabels.has(normalizedLabel)) {
      throw new Error(`Invalid or duplicate category: ${categoryId || '(missing id)'}.`);
    }
    categoryIds.add(categoryId);
    categoryLabels.add(normalizedLabel);
  }

  const projectIds = new Set();
  for (const project of store.projects) {
    if (!project?.id || !project.name || !project.domain) throw new Error('Every project needs id, name, and domain.');
    if (projectIds.has(project.id)) throw new Error(`Duplicate project id: ${project.id}`);
    if (!store.domains[project.domain]) throw new Error(`Unknown domain on ${project.name}: ${project.domain}`);
    if (!PROJECT_STATUSES.includes(project.status)) {
      throw new Error(`Project ${project.id} has unknown status ${project.status}.`);
    }
    validateCategoryIds(project.categoryIds, categoryIds, `Project ${project.id}`);
    projectIds.add(project.id);
  }

  const entryIds = new Set();
  for (const entry of store.timeEntries) {
    if (!entry?.id || !entry.date || !Number.isFinite(Number(entry.durationMinutes))) {
      throw new Error('Every time entry needs id, date, and durationMinutes.');
    }
    if (entryIds.has(entry.id)) throw new Error(`Duplicate time entry id: ${entry.id}`);
    if (entry.projectId && !projectIds.has(entry.projectId)) {
      throw new Error(`Time entry ${entry.id} references missing project ${entry.projectId}.`);
    }
    if (entry.domain && !store.domains[entry.domain]) {
      throw new Error(`Time entry ${entry.id} references missing domain ${entry.domain}.`);
    }
    validateCategoryIds(entry.categoryIds, categoryIds, `Time entry ${entry.id}`);
    if (!ACTIVITY_TYPES.includes(entry.activityType)) {
      throw new Error(`Time entry ${entry.id} has unknown activity type ${entry.activityType}.`);
    }
    entryIds.add(entry.id);
  }

  if (store.activeSession) {
    if (store.activeSession.projectId && !projectIds.has(store.activeSession.projectId)) {
      throw new Error(`Active session references missing project ${store.activeSession.projectId}.`);
    }
    if (store.activeSession.domain && !store.domains[store.activeSession.domain]) {
      throw new Error(`Active session references missing domain ${store.activeSession.domain}.`);
    }
    validateCategoryIds(store.activeSession.categoryIds, categoryIds, 'Active session');
  }

  const bookIds = new Set();
  for (const book of store.reading.books) {
    if (!book?.id || !book.title || !Array.isArray(book.authors)) {
      throw new Error('Every reading book needs id, title, and authors.');
    }
    if (bookIds.has(book.id)) throw new Error(`Duplicate reading book id: ${book.id}`);
    if (!READING_STATUSES.includes(book.status)) {
      throw new Error(`Reading book ${book.id} has unknown status ${book.status}.`);
    }
    if (!Number.isFinite(Number(book.sortOrder))) {
      throw new Error(`Reading book ${book.id} needs a finite sortOrder.`);
    }
    if (book.finishedAt != null && Number.isNaN(new Date(book.finishedAt).getTime())) {
      throw new Error(`Reading book ${book.id} has an invalid date read.`);
    }
    if (!Array.isArray(book.tags) || book.tags.length > 24) {
      throw new Error(`Reading book ${book.id} needs no more than 24 tags.`);
    }
    const normalizedTags = new Set();
    for (const tag of book.tags) {
      const cleanTag = String(tag || '').trim();
      const normalized = normalizeText(cleanTag);
      if (!cleanTag || cleanTag.length > 40 || !normalized || normalizedTags.has(normalized)) {
        throw new Error(`Reading book ${book.id} has invalid or duplicate tags.`);
      }
      normalizedTags.add(normalized);
    }
    bookIds.add(book.id);
  }

  const taskIds = new Set();
  const tasksById = new Map();
  for (const task of store.tasks.items) {
    const title = String(task?.title || '').trim();
    if (!task?.id || !title || title.length > 300) {
      throw new Error('Every task needs an id and a title no longer than 300 characters.');
    }
    if (typeof task.notes !== 'string' || task.notes.length > 20_000) {
      throw new Error(`Task ${task.id} needs notes no longer than 20000 characters.`);
    }
    if (taskIds.has(task.id)) throw new Error(`Duplicate task id: ${task.id}`);
    if (task.projectId != null && !projectIds.has(task.projectId)) {
      throw new Error(`Task ${task.id} references missing project ${task.projectId}.`);
    }
    if (!TASK_STATUSES.includes(task.status)) {
      throw new Error(`Task ${task.id} has unknown status ${task.status}.`);
    }
    if (!Number.isFinite(Number(task.sortOrder))) {
      throw new Error(`Task ${task.id} needs a finite sortOrder.`);
    }
    if (!TASK_PRIORITIES.includes(task.priority)) {
      throw new Error(`Task ${task.id} has unknown priority ${task.priority}.`);
    }
    validateTaskTags(task.tags, task.id);
    validateTaskTimestamp(task.createdAt, `Task ${task.id} createdAt`);
    validateTaskTimestamp(task.updatedAt, `Task ${task.id} updatedAt`);
    if (task.status === 'completed') {
      validateTaskTimestamp(task.completedAt, `Task ${task.id} completedAt`);
    } else if (task.completedAt != null) {
      throw new Error(`Open task ${task.id} cannot have completedAt.`);
    }
    if (!Object.hasOwn(task, 'trashedAt')) {
      throw new Error(`Task ${task.id} requires trashedAt.`);
    }
    if (task.trashedAt != null) {
      validateTaskTimestamp(task.trashedAt, `Task ${task.id} trashedAt`);
    }
    validateTaskSchedule(task.schedule, task.id);
    taskIds.add(task.id);
    tasksById.set(task.id, task);
  }
  for (const task of store.tasks.items) {
    if (task.parentTaskId == null) continue;
    const parent = tasksById.get(task.parentTaskId);
    if (!parent) throw new Error(`Task ${task.id} references missing parent task ${task.parentTaskId}.`);
    if (parent.id === task.id) throw new Error(`Task ${task.id} cannot be its own parent.`);
    if ((parent.projectId || null) !== (task.projectId || null)) {
      throw new Error(`Task ${task.id} must share its parent task's project.`);
    }
  }
  validateTaskHierarchy(tasksById);
  return store;
}

export function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function validateCategoryIds(values, knownIds, owner) {
  if (!Array.isArray(values) || values.length > 12) {
    throw new Error(`${owner} needs no more than 12 categoryIds.`);
  }
  const unique = new Set(values);
  if (unique.size !== values.length || values.some((categoryId) => !knownIds.has(categoryId))) {
    throw new Error(`${owner} has invalid, duplicate, or unknown categoryIds.`);
  }
}

function validateTaskTimestamp(value, label) {
  if (!value || Number.isNaN(new Date(value).getTime())) throw new Error(`${label} must be a valid timestamp.`);
}

function validateTaskTags(tags, taskId) {
  if (!Array.isArray(tags) || tags.length > MAX_TASK_TAGS) {
    throw new Error(`Task ${taskId} needs no more than ${MAX_TASK_TAGS} tags.`);
  }
  const normalizedTags = new Set();
  for (const tag of tags) {
    const cleanTag = String(tag || '').trim();
    const normalized = normalizeText(cleanTag);
    if (!cleanTag || cleanTag.length > 40 || !normalized || normalizedTags.has(normalized)) {
      throw new Error(`Task ${taskId} has invalid or duplicate tags.`);
    }
    normalizedTags.add(normalized);
  }
}

function validateTaskSchedule(schedule, taskId) {
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) {
    throw new Error(`Task ${taskId} requires a schedule object.`);
  }
  const dueDate = requireOptionalDateOnly(schedule.dueDate, `Task ${taskId} due date`);
  const startTime = requireOptionalTime(schedule.startTime, `Task ${taskId} start time`);
  requireOptionalTaskDuration(schedule.durationMinutes, `Task ${taskId} duration`);
  if (startTime && !dueDate) throw new Error(`Task ${taskId} start time requires a due date.`);
  if (schedule.recurrence !== null) {
    throw new Error(`Task ${taskId} recurrence is reserved for a future schema revision and must be null.`);
  }
}

function validateTaskHierarchy(tasksById) {
  const visited = new Set();
  const visiting = new Set();
  const visit = (task) => {
    if (visited.has(task.id)) return;
    if (visiting.has(task.id)) throw new Error(`Task hierarchy contains a cycle at ${task.id}.`);
    visiting.add(task.id);
    if (task.parentTaskId != null) visit(tasksById.get(task.parentTaskId));
    visiting.delete(task.id);
    visited.add(task.id);
  };
  for (const task of tasksById.values()) visit(task);
}

export function dateOnly(value = new Date(), timeZone = 'UTC') {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value)) {
    if (!value.includes('T')) return value.slice(0, 10);
    value = new Date(value);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  const parts = zonedParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function localTime(value = new Date(), timeZone = 'UTC') {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid time: ${value}`);
  const parts = zonedParts(date, timeZone);
  return `${parts.hour}:${parts.minute}`;
}

export function parseDateOnly(value) {
  const [year, month, day] = String(value).slice(0, 10).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

export function addDays(dateValue, amount) {
  return new Date(parseDateOnly(dateValue) + Number(amount) * DAY_MS).toISOString().slice(0, 10);
}

export function startOfWeek(dateValue) {
  const day = new Date(parseDateOnly(dateValue)).getUTCDay();
  return addDays(dateValue, -((day + 6) % 7));
}

export function daysUntil(dateValue, fromDateValue) {
  if (!dateValue) return null;
  return Math.ceil((parseDateOnly(dateValue) - parseDateOnly(fromDateValue)) / DAY_MS);
}

export function daysSince(dateTimeValue, nowValue) {
  if (!dateTimeValue) return null;
  const diff = new Date(nowValue).getTime() - new Date(dateTimeValue).getTime();
  return Math.max(0, diff / DAY_MS);
}

export function formatAgo(dateTimeValue, nowValue) {
  if (!dateTimeValue) return 'never';
  const diffHours = Math.max(0, (new Date(nowValue).getTime() - new Date(dateTimeValue).getTime()) / 36e5);
  if (diffHours < 1) return `${Math.max(1, Math.round(diffHours * 60))}m ago`;
  if (diffHours < 24) return `${Math.round(diffHours)}h ago`;
  return `${Math.round(diffHours / 24)}d ago`;
}

export function formatMinutes(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${String(m).padStart(2, '0')}`;
}

export function formatHours(hours) {
  return formatMinutes(Math.round((Number(hours) || 0) * 60));
}

export function findProject(store, query) {
  return projectMatches(store, query).at(0) || null;
}

export function requireProject(store, query) {
  const matches = projectMatches(store, query);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`Ambiguous project: ${query}. Matches: ${matches.map((project) => project.name).join(', ')}`);
  }
  throw new Error(`Project not found: ${query}`);
}

export function findTask(store, query) {
  return taskMatches(store, query).at(0) || null;
}

export function requireTask(store, query) {
  const matches = taskMatches(store, query);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`Ambiguous task: ${query}. Matches: ${matches.map((task) => task.title).join(', ')}`);
  }
  throw new Error(`Task not found: ${query}`);
}

export function findCategory(store, query) {
  const needle = normalizeText(query);
  if (!needle) return null;
  const categories = Object.entries(store.categories || {})
    .map(([id, category]) => ({ id, ...category }));
  const exact = categories.find((category) => (
    normalizeText(category.id) === needle || normalizeText(category.label) === needle
  ));
  if (exact) return exact;
  return categories.find((category) => normalizeText(category.label).includes(needle)) || null;
}

function ensureCategory(store, label) {
  const cleanLabel = String(label || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!normalizeText(cleanLabel)) throw new Error('A category name is required.');
  const existing = findCategory(store, cleanLabel);
  if (existing && normalizeText(existing.label) === normalizeText(cleanLabel)) return existing;

  const baseId = normalizeText(cleanLabel).replaceAll(' ', '-');
  let id = baseId;
  let suffix = 2;
  while (store.categories[id]) {
    id = `${baseId}-${suffix}`;
    suffix += 1;
  }
  store.categories[id] = { label: cleanLabel };
  return { id, ...store.categories[id] };
}

export function parseDurationToMinutes(input) {
  const text = String(input || '').toLowerCase().replace(/,/g, '.');
  let minutes = 0;
  const hourMatch = text.match(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours)\b/);
  if (hourMatch) minutes += Number(hourMatch[1]) * 60;
  const minuteMatch = text.match(/(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes)\b/);
  if (minuteMatch) minutes += Number(minuteMatch[1]);
  if (!minutes) {
    const bare = normalizeText(input).match(/\b(\d{1,3})\b/);
    if (bare) minutes = Number(bare[1]);
  }
  return minutes > 0 ? Math.round(minutes) : null;
}

export function inferActivityType(input) {
  const text = normalizeText(input);
  if (/\b(read|reading|research|paper|literature|background|study|studied)\b/.test(text)) return 'research';
  if (/\b(reply|call|meeting|async|message|communication|interview)\b/.test(text)) return 'communication';
  if (/\b(inbox|email|scheduling|admin|paperwork|ops|orders)\b/.test(text)) return 'admin';
  if (/\b(edit|editing|draft|write|writing|script|cut|color|film|create|creative)\b/.test(text)) return 'creative';
  if (/\b(shallow|triage)\b/.test(text)) return 'shallow_work';
  return 'deep_work';
}

export function inferProjectFromText(store, input) {
  const text = normalizeText(input);
  const ranked = [...store.projects].sort((a, b) => normalizeText(b.name).length - normalizeText(a.name).length);
  return ranked.find((project) => {
    const name = normalizeText(project.name);
    const id = normalizeText(project.id);
    return text.includes(name) || text.includes(id);
  }) || null;
}

export function createTimeEntry(store, input) {
  const now = input.now ? new Date(input.now) : new Date();
  const durationMinutes = Number(input.durationMinutes ?? parseDurationToMinutes(input.rawInput ?? input.description));
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    throw new Error('A positive duration is required.');
  }

  const project = resolveProjectForEntry(store, input);
  const timeZone = store.meta.timezone;
  const date = input.date || dateOnly(now, timeZone);
  const time = input.time === null ? null : input.time || localTime(now, timeZone);
  const activityType = input.activityType || inferActivityType(`${input.rawInput || ''} ${input.description || ''}`);
  if (!ACTIVITY_TYPES.includes(activityType)) throw new Error(`Unknown activity type: ${activityType}`);
  const preservedDomain = project ? null : input.domain || null;
  if (preservedDomain && !store.domains[preservedDomain]) {
    throw new Error(`Unknown domain: ${preservedDomain}`);
  }

  return {
    id: input.id || randomUUID(),
    projectId: project?.id || null,
    ...(preservedDomain ? { domain: preservedDomain } : {}),
    categoryIds: [...new Set(input.categoryIds || [])],
    date,
    time,
    durationMinutes: Math.round(durationMinutes),
    activityType,
    description: input.description || cleanLogDescription(input.rawInput || ''),
    rawInput: input.rawInput || input.description || '',
    captureSource: input.source || 'codex_cli',
    createdAt: input.createdAt || now.toISOString(),
  };
}

export function applyTimeEntry(store, entry) {
  store.timeEntries.push(entry);
  store.timeEntries.sort((a, b) => entryTimestamp(a) - entryTimestamp(b));
  return entry;
}

export async function logTime(input, storePath = DEFAULT_STORE_PATH) {
  const { result: entry, store } = await mutateStore((current) => {
    const next = createTimeEntry(current, input);
    return applyTimeEntry(current, next);
  }, storePath);
  return { entry, state: buildValidatedState(store, { now: input.now, range: input.range }) };
}

export async function startSession(input, storePath = DEFAULT_STORE_PATH) {
  const { result: session, store } = await mutateStore((current) => {
    if (current.activeSession) throw new Error('A LifeOS session is already running. Stop it before starting another.');
    const project = resolveProjectForEntry(current, input);
    const startedAt = input.startedAt || new Date().toISOString();
    current.activeSession = {
      id: randomUUID(),
      projectId: project?.id || null,
      categoryIds: [...new Set(input.categoryIds || [])],
      activityType: input.activityType || inferActivityType(input.description || project?.name || ''),
      description: input.description || `Focused work on ${project?.name || 'general work'}`,
      rawInput: input.rawInput || input.description || '',
      startedAt,
    };
    return current.activeSession;
  }, storePath);
  return { session, state: buildValidatedState(store, { now: input.now }) };
}

export async function stopSession(input = {}, storePath = DEFAULT_STORE_PATH) {
  const { result, store } = await mutateStore((current) => {
    const session = current.activeSession;
    if (!session) throw new Error('There is no active LifeOS session to stop.');
    const stoppedAt = input.stoppedAt ? new Date(input.stoppedAt) : new Date();
    const elapsed = Math.max(1, Math.round((stoppedAt.getTime() - new Date(session.startedAt).getTime()) / 60_000));
    const startedAt = new Date(session.startedAt);
    const entry = createTimeEntry(current, {
      projectId: session.projectId,
      domain: session.domain,
      categoryIds: session.categoryIds,
      durationMinutes: input.durationMinutes || elapsed,
      activityType: input.activityType || session.activityType,
      description: input.description || session.description,
      rawInput: session.rawInput,
      source: 'lifeos_timer',
      date: dateOnly(startedAt, current.meta.timezone),
      time: localTime(startedAt, current.meta.timezone),
      createdAt: stoppedAt.toISOString(),
      now: stoppedAt,
    });
    applyTimeEntry(current, entry);
    current.activeSession = null;
    return { session, entry };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now: input.now || input.stoppedAt }) };
}

export async function setProjectStatus(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const status = requireProjectStatus(input.status);
  const { result: project, store } = await mutateStore((current) => {
    const existing = current.projects.find((candidate) => candidate.id === input.projectId);
    if (!existing) throw new Error(`Project not found: ${input.projectId}`);
    if (existing.status === status) return existing;
    existing.status = status;
    existing.statusChangedAt = now.toISOString();
    return existing;
  }, storePath);
  return { project, state: buildValidatedState(store, { now }) };
}

export async function addProjectCategory(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const project = current.projects.find((candidate) => candidate.id === input.projectId);
    if (!project) throw new Error(`Project not found: ${input.projectId}`);
    const category = ensureCategory(current, input.category);
    if (!project.categoryIds.includes(category.id)) project.categoryIds.push(category.id);
    return { project, category };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function deleteProject(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const projectIndex = current.projects.findIndex((candidate) => candidate.id === input.projectId);
    if (projectIndex < 0) throw new Error(`Project not found: ${input.projectId}`);
    const project = current.projects[projectIndex];
    if (current.challenge?.projectId === project.id) {
      throw new Error(`Project ${project.name} is used by the active challenge and cannot be deleted.`);
    }

    const referencedEntries = current.timeEntries.filter((entry) => entry.projectId === project.id);
    const activeSessionUsesProject = current.activeSession?.projectId === project.id;
    let preservedCategory = null;
    if (input.preserveCategory) preservedCategory = ensureCategory(current, input.preserveCategory);
    if (input.preserveHistory === true
      && (referencedEntries.length || activeSessionUsesProject)
      && project.categoryIds.length === 0
      && !preservedCategory) {
      preservedCategory = ensureCategory(current, project.name);
    }
    const preservedCategoryIds = [...new Set([
      ...project.categoryIds,
      ...(preservedCategory ? [preservedCategory.id] : []),
    ])];
    if ((referencedEntries.length || activeSessionUsesProject) && !preservedCategoryIds.length) {
      throw new Error(`Project ${project.name} still has time history. Use preserveCategory to retain it before deletion.`);
    }

    for (const entry of referencedEntries) {
      entry.projectId = null;
      entry.domain ||= project.domain;
      entry.categoryIds = [...new Set([...entry.categoryIds, ...preservedCategoryIds])];
    }
    if (activeSessionUsesProject) {
      current.activeSession.projectId = null;
      current.activeSession.domain = project.domain;
      current.activeSession.categoryIds = [...new Set([
        ...current.activeSession.categoryIds,
        ...preservedCategoryIds,
      ])];
    }
    const detachedTasks = current.tasks.items.filter((task) => task.projectId === project.id);
    for (const task of detachedTasks) {
      task.projectId = null;
      task.updatedAt = now.toISOString();
    }
    current.projects.splice(projectIndex, 1);
    return {
      project,
      preservedCategory,
      preservedEntryCount: referencedEntries.length,
      preservedActiveSession: Boolean(activeSessionUsesProject),
      detachedTaskCount: detachedTasks.length,
    };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export function buildCategoryStats(store, query, options = {}) {
  const copy = migrateStore(store);
  validateStore(copy);
  const category = findCategory(copy, query);
  if (!category) throw new Error(`Category not found: ${query}`);
  const now = resolveNow(options.now);
  const today = dateOnly(now, copy.meta.timezone);
  const range = ['week', 'month', 'quarter', 'year'].includes(options.range) ? options.range : 'week';
  const bounds = rangeBounds(range, today);
  const projectsById = new Map(copy.projects.map((project) => [project.id, project]));
  const entries = filterEntries(copy.timeEntries, bounds)
    .filter((entry) => entryCategoryIds(entry, projectsById.get(entry.projectId)).includes(category.id));
  const minutes = sumMinutes(entries);
  return {
    category,
    range,
    rangeLabel: rangeLabels(today)[range],
    bounds,
    entryCount: entries.length,
    totalMinutes: minutes,
    totalHours: round1(minutes / 60),
    totalLabel: formatMinutes(minutes),
    projects: copy.projects
      .filter((project) => project.categoryIds.includes(category.id))
      .map((project) => ({ id: project.id, name: project.name, status: project.status })),
  };
}

export async function createTask(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result: task, store } = await mutateStore((current) => insertTask(current, input, now), storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

// Used only inside a store transaction so project creation and capture are atomic.
export function insertTask(current, input, now) {
  const title = cleanTaskTitle(input.title);
  const parentTaskId = input.parentTaskId == null || input.parentTaskId === ''
    ? null
    : String(input.parentTaskId).trim();
  const schedule = normalizeTaskSchedule(input);
  const parent = parentTaskId
    ? current.tasks.items.find((candidate) => candidate.id === parentTaskId)
    : null;
  if (parentTaskId && !parent) throw new Error(`Parent task not found: ${parentTaskId}`);
  if (parent?.trashedAt) throw new Error('A task in Trash cannot receive new subtasks.');

  let projectId = normalizeTaskProjectId(current, input.projectId);
  if (parent) {
    if (input.projectId !== undefined && projectId !== (parent.projectId || null)) {
      throw new Error('A subtask must share its parent task\'s project.');
    }
    projectId = parent.projectId || null;
  }

  const timestamp = now.toISOString();
  const next = {
    id: input.id || randomUUID(),
    title,
    notes: cleanTaskNotes(input.notes),
    projectId,
    parentTaskId,
    status: 'open',
    priority: cleanTaskPriority(input.priority),
    tags: cleanTaskTags(input.tags),
    sortOrder: nextTaskSortOrder(current.tasks.items, parentTaskId),
    schedule,
    createdAt: input.createdAt || timestamp,
    updatedAt: timestamp,
    completedAt: null,
    trashedAt: null,
  };
  current.tasks.items.push(next);
  let ancestor = parent;
  while (ancestor) {
    if (ancestor.status === 'completed') {
      ancestor.status = 'open';
      ancestor.completedAt = null;
      ancestor.updatedAt = timestamp;
    }
    ancestor = ancestor.parentTaskId
      ? current.tasks.items.find((candidate) => candidate.id === ancestor.parentTaskId)
      : null;
  }
  return next;
}

export async function captureWebPage(input, storePath = DEFAULT_STORE_PATH) {
  if (!input || typeof input.url !== 'string' || input.url.length > 16_000
    || /[\u0000-\u0020\u007F]/u.test(input.url)) {
    throw new Error('This page does not have a valid web address.');
  }
  let url;
  try { url = new URL(input.url); } catch { throw new Error('This page does not have a valid web address.'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error('Open an ordinary HTTP or HTTPS webpage to save it.');
  }
  if (input.title !== undefined && typeof input.title !== 'string') throw new Error('Page title must be text.');
  const now = resolveNow(input.now);
  const { result, backup } = await mutateStore((current) => {
    // Keep the user's edits (including project, priority and due date) on a repeat click.
    const existing = current.tasks.items.find((task) => !task.trashedAt
      && extractWebLinks(task.notes).some((link) => link.url === url.href));
    if (existing) return {
      created: false, task: existing,
      project: current.projects.find((project) => project.id === existing.projectId) || null,
    };

    const candidates = current.projects.filter((project) => normalizeText(project.name) === 'web articles');
    if (candidates.length > 1) throw new Error('More than one project is named Web Articles. Rename one in LifeOS before capturing.');
    let project = candidates[0];
    if (!project) {
      const domain = ['learning', 'research', 'personal', 'general'].find((key) => current.domains[key])
        || Object.keys(current.domains)[0];
      if (!domain) throw new Error('LifeOS needs a domain before creating Web Articles.');
      const timestamp = now.toISOString();
      project = {
        id: current.projects.some((item) => item.id === 'web-articles') ? randomUUID() : 'web-articles',
        name: 'Web Articles', subtitle: 'Saved pages to read', domain, status: 'to_do',
        priority: 1, plannedHours: 0, deadline: null, progress: null, note: '', categoryIds: [],
        createdAt: timestamp, statusChangedAt: timestamp,
      };
      current.projects.push(project);
    }
    const task = insertTask(current, {
      title: input.title?.trim() || url.hostname,
      notes: url.href, projectId: project.id, priority: 'low', tags: [],
      dueDate: dateOnly(now, current.meta.timezone),
    }, now);
    return { created: true, task, project };
  }, storePath, { backupTimeoutMs: 2_000 });
  return { ...result, url: url.href, backup };
}

export async function updateTask(input, storePath = DEFAULT_STORE_PATH) {
  if (!Object.hasOwn(input, 'title') && !Object.hasOwn(input, 'notes')) {
    throw new Error('A task update requires a title or notes.');
  }
  const now = resolveNow(input.now);
  const { result: task, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'edited');
    if (input.ifUpdatedAt !== undefined && existing.updatedAt !== input.ifUpdatedAt) throw new Error('Task changed since it was read. Get the task again before editing.');
    const title = Object.hasOwn(input, 'title') ? cleanTaskTitle(input.title) : existing.title;
    const notes = Object.hasOwn(input, 'notes') ? cleanTaskNotes(input.notes) : existing.notes;
    if (existing.title !== title || existing.notes !== notes) {
      existing.title = title;
      existing.notes = notes;
      existing.updatedAt = now.toISOString();
    }
    return existing;
  }, storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

// One locked transaction for a task integration's multi-field edit. Keep the
// browser's narrow update routes unchanged and never persist derived state.
export async function editTask(input, storePath = DEFAULT_STORE_PATH) {
  const fields = ['title', 'notes', 'priority', 'tags', 'dueDate', 'startTime', 'durationMinutes'];
  if (!fields.some((key) => Object.hasOwn(input, key))) throw new Error('A task edit requires at least one field.');
  const now = resolveNow(input.now);
  const { result: task, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'edited');
    if (input.ifUpdatedAt !== undefined && existing.updatedAt !== input.ifUpdatedAt) {
      throw new Error('Task changed since it was read. Get the task again before editing.');
    }
    const patch = {};
    if (Object.hasOwn(input, 'title')) patch.title = cleanTaskTitle(input.title);
    if (Object.hasOwn(input, 'notes')) patch.notes = cleanTaskNotes(input.notes);
    if (Object.hasOwn(input, 'priority')) patch.priority = cleanTaskPriority(input.priority, { required: true });
    if (Object.hasOwn(input, 'tags')) patch.tags = cleanTaskTags(input.tags);
    if (['dueDate', 'startTime', 'durationMinutes'].some((key) => Object.hasOwn(input, key))) {
      patch.schedule = normalizeTaskSchedule({ ...existing.schedule, ...Object.fromEntries(
        ['dueDate', 'startTime', 'durationMinutes'].filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]),
      ) });
    }
    if (Object.entries(patch).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(existing[key]))) {
      Object.assign(existing, patch, { updatedAt: now.toISOString() });
    }
    return existing;
  }, storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

export async function trashTask(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    if (existing.trashedAt) throw new Error(`Task ${existing.title} is already in Trash.`);
    const timestamp = now.toISOString();
    const targets = [existing, ...taskDescendants(current.tasks.items, existing.id)];
    for (const task of targets) {
      task.trashedAt = timestamp;
      task.updatedAt = timestamp;
    }
    return { task: existing, trashedCount: targets.length };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function restoreTask(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    if (!existing.trashedAt) throw new Error(`Task ${existing.title} is not in Trash.`);

    const targets = new Map([
      [existing.id, existing],
      ...taskDescendants(current.tasks.items, existing.id).map((task) => [task.id, task]),
    ]);
    let ancestor = existing.parentTaskId
      ? current.tasks.items.find((candidate) => candidate.id === existing.parentTaskId)
      : null;
    while (ancestor?.trashedAt) {
      targets.set(ancestor.id, ancestor);
      ancestor = ancestor.parentTaskId
        ? current.tasks.items.find((candidate) => candidate.id === ancestor.parentTaskId)
        : null;
    }

    const timestamp = now.toISOString();
    let restoredCount = 0;
    for (const task of targets.values()) {
      if (!task.trashedAt) continue;
      task.trashedAt = null;
      task.updatedAt = timestamp;
      restoredCount += 1;
    }
    for (const task of targets.values()) {
      if (task.status !== 'open') continue;
      let parent = task.parentTaskId
        ? current.tasks.items.find((candidate) => candidate.id === task.parentTaskId)
        : null;
      while (parent) {
        if (parent.status === 'completed') {
          parent.status = 'open';
          parent.completedAt = null;
          parent.updatedAt = timestamp;
        }
        parent = parent.parentTaskId
          ? current.tasks.items.find((candidate) => candidate.id === parent.parentTaskId)
          : null;
      }
    }
    return { task: existing, restoredCount };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function deleteTask(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    if (!existing.trashedAt) throw new Error('A task must be in Trash before it can be permanently deleted.');
    const targets = taskSubtreeIds(current.tasks.items, existing.id);
    current.tasks.items = current.tasks.items.filter((task) => !targets.has(task.id));
    return { task: existing, deletedCount: targets.size };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function purgeExpiredTaskTrash(input = {}, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const snapshot = await readStore(storePath);
  // Remote task records are retained. Expired Trash stays hidden by derived
  // state/MCP; this integration never permanently removes cloud records.
  if (snapshot[TASK_AUTHORITY]?.mode === 'online') return { purgedCount: 0, state: buildValidatedState(snapshot, { now }) };
  if (!expiredTaskTrashIds(snapshot.tasks.items, now).size) {
    return { purgedCount: 0, state: buildValidatedState(snapshot, { now }) };
  }
  const { result, store } = await mutateStore((current) => {
    const targets = expiredTaskTrashIds(current.tasks.items, now);
    current.tasks.items = current.tasks.items.filter((task) => !targets.has(task.id));
    return { purgedCount: targets.size };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function setTaskCompletion(input, storePath = DEFAULT_STORE_PATH) {
  if (typeof input.completed !== 'boolean') throw new Error('Task completion must be true or false.');
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'completed or reopened');
    const timestamp = now.toISOString();
    const targets = input.completed
      ? [existing, ...taskDescendants(current.tasks.items, existing.id).filter((task) => !task.trashedAt)]
      : [existing];
    let affectedCount = 0;
    for (const task of targets) {
      const status = input.completed ? 'completed' : 'open';
      if (task.status === status) continue;
      task.status = status;
      task.completedAt = input.completed ? timestamp : null;
      task.updatedAt = timestamp;
      affectedCount += 1;
    }
    return { task: existing, affectedCount };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function setTaskProject(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'assigned');
    if (existing.parentTaskId) throw new Error('Only a top-level task can be assigned to a project.');
    const projectId = normalizeTaskProjectId(current, input.projectId);
    const targets = [existing, ...taskDescendants(current.tasks.items, existing.id)];
    const timestamp = now.toISOString();
    let affectedCount = 0;
    for (const task of targets) {
      if ((task.projectId || null) === projectId) continue;
      task.projectId = projectId;
      task.updatedAt = timestamp;
      affectedCount += 1;
    }
    return { task: existing, affectedCount };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

export async function setTaskPriority(input, storePath = DEFAULT_STORE_PATH) {
  const priority = cleanTaskPriority(input.priority, { required: true });
  const now = resolveNow(input.now);
  const { result: task, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'prioritized');
    if (existing.priority !== priority) {
      existing.priority = priority;
      existing.updatedAt = now.toISOString();
    }
    return existing;
  }, storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

export async function updateTaskTags(input, storePath = DEFAULT_STORE_PATH) {
  if (!Array.isArray(input.tags)) throw new Error('Task tags must be an array.');
  const tags = cleanTaskTags(input.tags);
  const now = resolveNow(input.now);
  const { result: task, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'tagged');
    if (existing.tags.join('\u0000') !== tags.join('\u0000')) {
      existing.tags = tags;
      existing.updatedAt = now.toISOString();
    }
    return existing;
  }, storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

export async function setTaskSchedule(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result: task, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'scheduled');
    const schedule = normalizeTaskSchedule({
      dueDate: Object.hasOwn(input, 'dueDate') ? input.dueDate : existing.schedule.dueDate,
      startTime: Object.hasOwn(input, 'startTime') ? input.startTime : existing.schedule.startTime,
      durationMinutes: Object.hasOwn(input, 'durationMinutes')
        ? input.durationMinutes
        : existing.schedule.durationMinutes,
    });
    if (JSON.stringify(existing.schedule) !== JSON.stringify(schedule)) {
      existing.schedule = schedule;
      existing.updatedAt = now.toISOString();
    }
    return existing;
  }, storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

export async function reorderTask(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const beforeTaskId = input.beforeTaskId === null || input.beforeTaskId === undefined
    ? null
    : String(input.beforeTaskId).trim();
  const { result: task, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'reordered');

    const keepParent = !Object.hasOwn(input, 'parentTaskId');
    const requestedParentId = keepParent
      ? existing.parentTaskId || null
      : input.parentTaskId === null || input.parentTaskId === undefined || input.parentTaskId === ''
        ? null
        : String(input.parentTaskId).trim();
    if (requestedParentId === existing.id) throw new Error('A task cannot be nested under itself.');

    const descendants = taskDescendants(current.tasks.items, existing.id);
    if (requestedParentId && descendants.some((task) => task.id === requestedParentId)) {
      throw new Error('A task cannot be nested under one of its own subtasks.');
    }
    const parent = requestedParentId
      ? current.tasks.items.find((candidate) => candidate.id === requestedParentId)
      : null;
    if (requestedParentId && !parent) throw new Error(`Parent task not found: ${requestedParentId}`);
    if (parent?.trashedAt) throw new Error('A task cannot be nested beneath a task in Trash.');

    const timestamp = now.toISOString();
    const projectId = parent ? parent.projectId || null : existing.projectId || null;
    if (existing.parentTaskId !== requestedParentId) {
      existing.parentTaskId = requestedParentId;
      existing.updatedAt = timestamp;
    }
    for (const member of [existing, ...descendants]) {
      if ((member.projectId || null) === projectId) continue;
      member.projectId = projectId;
      member.updatedAt = timestamp;
    }

    const siblings = current.tasks.items
      .filter((candidate) => (candidate.parentTaskId || null) === requestedParentId && candidate.id !== existing.id)
      .sort(compareTaskOrder);
    const targetIndex = beforeTaskId === null
      ? siblings.length
      : siblings.findIndex((candidate) => candidate.id === beforeTaskId);
    if (targetIndex < 0) throw new Error(`Task position target not found: ${beforeTaskId}`);
    siblings.splice(targetIndex, 0, existing);
    for (const [index, sibling] of siblings.entries()) {
      const sortOrder = index + 1;
      if (Number(sibling.sortOrder) === sortOrder) continue;
      sibling.sortOrder = sortOrder;
      sibling.updatedAt = timestamp;
    }
    return existing;
  }, storePath);
  return { task, state: buildValidatedState(store, { now }) };
}

export async function duplicateTask(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => {
    const existing = current.tasks.items.find((candidate) => candidate.id === input.taskId);
    if (!existing) throw new Error(`Task not found: ${input.taskId}`);
    requireUntrashedTask(existing, 'duplicated');
    const timestamp = now.toISOString();
    const childrenByParent = indexTasksByParent(current.tasks.items);
    const copies = [];
    const copySubtree = (source, parentTaskId) => {
      const copy = {
        ...structuredClone(source),
        id: randomUUID(),
        parentTaskId,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      copies.push(copy);
      for (const child of (childrenByParent.get(source.id) || []).filter((task) => !task.trashedAt)) {
        copySubtree(child, copy.id);
      }
      return copy;
    };
    const root = copySubtree(existing, existing.parentTaskId || null);
    current.tasks.items.push(...copies);

    const siblings = current.tasks.items
      .filter((candidate) => (candidate.parentTaskId || null) === (existing.parentTaskId || null) && candidate.id !== root.id)
      .sort(compareTaskOrder);
    const targetIndex = siblings.findIndex((candidate) => candidate.id === existing.id) + 1;
    siblings.splice(targetIndex, 0, root);
    for (const [index, sibling] of siblings.entries()) {
      const sortOrder = index + 1;
      if (Number(sibling.sortOrder) === sortOrder) continue;
      sibling.sortOrder = sortOrder;
      sibling.updatedAt = timestamp;
    }
    return { task: root, copiedCount: copies.length };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

function creationFields(input) {
  const title = String(input.title ?? '').trim();
  if (!title || title.length > 300) throw new Error('Idea title must contain 1 to 300 characters.');
  const markdown = input.markdown ?? '';
  if (typeof markdown !== 'string' || markdown.length > 200_000) throw new Error('Idea Markdown must be text no longer than 200000 characters.');
  const status = input.status ?? 'to_do';
  if (!CREATION_STATUSES.includes(status)) throw new Error('Unknown idea status.');
  let type = String(input.type ?? 'short').replace(/\s+/g, ' ').trim();
  if (/^shorts?$/i.test(type)) type = 'short';
  if (/^(long[_ ]vide[oó]|long[_ ]v[ií]deo)$/i.test(type)) type = 'long_video';
  if (!type || type.length > 40) throw new Error('Idea type must contain 1 to 40 characters.');
  const date = requireOptionalDateOnly(input.date, 'Idea date');
  return { title, markdown, status, type, date };
}

function validateCreation(creation) {
  if (!creation || !Array.isArray(creation.ideas)) throw new Error('LifeOS data requires creation.ideas.');
  const ids = new Set();
  const taskIds = new Set();
  for (const idea of creation.ideas) {
    if (!idea || typeof idea.id !== 'string' || !idea.id || ids.has(idea.id)) throw new Error('Invalid or duplicate idea ID.');
    const fields = creationFields(idea);
    for (const key of Object.keys(fields)) {
      if (idea[key] !== fields[key]) throw new Error(`Idea ${idea.id} has invalid ${key}.`);
    }
    if (!Number.isFinite(idea.sortOrder)) throw new Error('Idea needs a finite sortOrder.');
    validateTaskTimestamp(idea.createdAt, 'Idea createdAt');
    validateTaskTimestamp(idea.updatedAt, 'Idea updatedAt');
    if (idea.taskId !== null && (typeof idea.taskId !== 'string' || !idea.taskId || taskIds.has(idea.taskId))) throw new Error('Invalid or duplicate idea task link.');
    if (idea.taskId) taskIds.add(idea.taskId);
    ids.add(idea.id);
  }
}

// Only title, date, type and status flow into the task collection. Scripts stay
// local even when Tasks uses its cloud authority. Body edits never rewrite tasks.
function syncCreationTask(current, idea, previous, now) {
  const scheduled = idea.type === 'short' && idea.date && idea.status !== 'dropped';
  const wasScheduled = previous?.type === 'short' && previous.date && previous.status !== 'dropped';
  let task = current.tasks.items.find((item) => item.id === idea.taskId);
  let restored = false;
  const timestamp = now.toISOString();
  if (!scheduled) {
    if (wasScheduled && task && !task.trashedAt) {
      for (const item of [task, ...taskDescendants(current.tasks.items, task.id)]) {
        item.trashedAt = timestamp;
        item.updatedAt = timestamp;
      }
    }
    return;
  }
  if (previous && ['title', 'date', 'type', 'status'].every((key) => idea[key] === previous[key])) return;
  if (!task) {
    task = insertTask(current, { title: idea.title, dueDate: idea.date, tags: ['Creation', 'Shorts'] }, now);
    idea.taskId = task.id;
  } else if (task.trashedAt && !wasScheduled) {
    restored = true;
    // Re-scheduling recovers the original task identity, its subtree and parents.
    const targets = [task, ...taskDescendants(current.tasks.items, task.id)];
    let parent = current.tasks.items.find((item) => item.id === task.parentTaskId);
    while (parent?.trashedAt) {
      targets.push(parent);
      parent = current.tasks.items.find((item) => item.id === parent.parentTaskId);
    }
    for (const item of targets) { item.trashedAt = null; item.updatedAt = timestamp; }
    for (const item of targets) {
      if (item.status !== 'open') continue;
      let ancestor = current.tasks.items.find((candidate) => candidate.id === item.parentTaskId);
      while (ancestor) {
        ancestor.status = 'open'; ancestor.completedAt = null; ancestor.updatedAt = timestamp;
        ancestor = current.tasks.items.find((candidate) => candidate.id === ancestor.parentTaskId);
      }
    }
  }
  task.title = idea.title;
  task.schedule.dueDate = idea.date;
  if (!previous || !wasScheduled || previous.status !== idea.status) {
    const completed = idea.status === 'done';
    for (const item of completed
      ? [task, ...taskDescendants(current.tasks.items, task.id).filter((child) => !child.trashedAt)]
      : [task]) {
      item.status = completed ? 'completed' : 'open';
      item.completedAt = completed ? timestamp : null;
      item.updatedAt = timestamp;
    }
  }
  if (restored && task.status === 'open') {
    let ancestor = current.tasks.items.find((item) => item.id === task.parentTaskId);
    while (ancestor) {
      if (ancestor.status === 'completed') {
        ancestor.status = 'open'; ancestor.completedAt = null; ancestor.updatedAt = timestamp;
      }
      ancestor = current.tasks.items.find((item) => item.id === ancestor.parentTaskId);
    }
  }
  task.updatedAt = timestamp;
}

export function insertCreationIdea(current, input, id, now) {
  const next = { ...creationFields(input), id, taskId: null,
    sortOrder: Math.max(0, ...current.creation.ideas.map((item) => item.sortOrder)) + 1,
    createdAt: now.toISOString(), updatedAt: now.toISOString() };
  syncCreationTask(current, next, null, now);
  current.creation.ideas.push(next);
  return next;
}

export async function createCreationIdea(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const id = input.id || randomUUID();
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid idea ID.');
  const { result: idea, store } = await mutateStore((current) => (
    current.creation.ideas.find((item) => item.id === id) || insertCreationIdea(current, input, id, now)
  ), storePath);
  return { idea, state: buildValidatedState(store, { now }) };
}

export async function updateCreationIdea(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result: idea, store } = await mutateStore((current) => {
    const existing = current.creation.ideas.find((item) => item.id === input.ideaId);
    if (!existing) throw new Error('Idea not found.');
    if (!input.expectedUpdatedAt || input.expectedUpdatedAt !== existing.updatedAt) {
      throw new Error('This idea changed elsewhere. Your draft is kept here; reload the saved version before trying again.');
    }
    const previous = structuredClone(existing);
    const fields = creationFields({ ...existing, ...Object.fromEntries(
      ['title', 'markdown', 'status', 'type', 'date'].filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]),
    ) });
    Object.assign(existing, fields);
    // Monotonic versions prevent two quick writes from sharing a conflict token.
    existing.updatedAt = new Date(Math.max(now.getTime(), new Date(previous.updatedAt).getTime() + 1)).toISOString();
    syncCreationTask(current, existing, previous, now);
    return existing;
  }, storePath);
  return { idea, state: buildValidatedState(store, { now }) };
}

// Removes one idea. Its linked dated-Short task (if any) moves to recoverable
// Trash with its subtree; the Markdown is kept only in the Undo journal.
export function removeCreationIdea(current, ideaId, now) {
  const index = current.creation.ideas.findIndex((item) => item.id === ideaId);
  if (index < 0) throw new Error('Idea not found.');
  const [idea] = current.creation.ideas.splice(index, 1);
  const task = idea.taskId ? current.tasks.items.find((item) => item.id === idea.taskId) : null;
  let trashedCount = 0;
  if (task && !task.trashedAt) {
    const timestamp = now.toISOString();
    for (const item of [task, ...taskDescendants(current.tasks.items, task.id)]) {
      if (item.trashedAt) continue;
      item.trashedAt = timestamp;
      item.updatedAt = timestamp;
      trashedCount += 1;
    }
  }
  return { idea, trashedCount };
}

export async function deleteCreationIdea(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result, store } = await mutateStore((current) => removeCreationIdea(current, input.ideaId, now), storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

// Places an idea at an exact board position, optionally changing its status.
// A status change follows the same linked-task rules as an ordinary edit.
export async function moveCreationIdea(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const beforeIdeaId = input.beforeIdeaId == null || input.beforeIdeaId === '' ? null : String(input.beforeIdeaId);
  const { result: idea, store } = await mutateStore((current) => {
    const existing = current.creation.ideas.find((item) => item.id === input.ideaId);
    if (!existing) throw new Error('Idea not found.');
    const status = input.status === undefined ? existing.status : input.status;
    if (!CREATION_STATUSES.includes(status)) throw new Error('Unknown idea status.');
    if (status !== existing.status) {
      const previous = structuredClone(existing);
      existing.status = status;
      existing.updatedAt = new Date(Math.max(now.getTime(), new Date(previous.updatedAt).getTime() + 1)).toISOString();
      syncCreationTask(current, existing, previous, now);
    }
    const siblings = current.creation.ideas
      .filter((item) => item.status === status && item.id !== existing.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const target = beforeIdeaId === null ? siblings.length : siblings.findIndex((item) => item.id === beforeIdeaId);
    if (target < 0) throw new Error('Idea position target not found.');
    siblings.splice(target, 0, existing);
    // Keep orders globally unique and increasing so other columns are untouched.
    const orders = siblings.map((item) => item.sortOrder).sort((a, b) => a - b);
    const unique = orders.every((value, index) => index === 0 || value > orders[index - 1]);
    if (unique) siblings.forEach((item, index) => { item.sortOrder = orders[index]; });
    else {
      let next = Math.max(0, ...current.creation.ideas.map((item) => item.sortOrder)) + 1;
      for (const item of siblings) item.sortOrder = next++;
    }
    return existing;
  }, storePath);
  return { idea, state: buildValidatedState(store, { now }) };
}

const BULK_TASK_ACTIONS = ['complete', 'reopen', 'trash', 'restore', 'priority', 'due', 'move', 'addTag', 'removeTag'];

// One transaction (and one Undo step) for a multi-select edit.
export async function bulkUpdateTasks(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const action = String(input.action || '');
  if (!BULK_TASK_ACTIONS.includes(action)) throw new Error(`Bulk task action must be one of ${BULK_TASK_ACTIONS.join(', ')}.`);
  const ids = [...new Set(Array.isArray(input.taskIds) ? input.taskIds.map(String) : [])];
  if (!ids.length || ids.length > 500) throw new Error('Choose between 1 and 500 tasks.');
  const { result, store } = await mutateStore((current) => {
    const timestamp = now.toISOString();
    const byId = new Map(current.tasks.items.map((task) => [task.id, task]));
    const selected = ids.map((id) => {
      const task = byId.get(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      return task;
    });
    const touched = new Set();
    const touch = (task) => { task.updatedAt = timestamp; touched.add(task.id); };
    for (const task of selected) {
      if (action === 'restore') {
        if (!task.trashedAt) continue;
        for (const item of [task, ...taskDescendants(current.tasks.items, task.id)]) {
          if (!item.trashedAt) continue;
          item.trashedAt = null; touch(item);
        }
        let ancestor = task.parentTaskId ? byId.get(task.parentTaskId) : null;
        while (ancestor) {
          if (ancestor.trashedAt) { ancestor.trashedAt = null; touch(ancestor); }
          if (task.status === 'open' && ancestor.status === 'completed') {
            ancestor.status = 'open'; ancestor.completedAt = null; touch(ancestor);
          }
          ancestor = ancestor.parentTaskId ? byId.get(ancestor.parentTaskId) : null;
        }
        continue;
      }
      if (task.trashedAt) continue; // Other actions skip work already in Trash.
      if (action === 'complete' || action === 'reopen') {
        const completed = action === 'complete';
        const targets = completed
          ? [task, ...taskDescendants(current.tasks.items, task.id).filter((item) => !item.trashedAt)]
          : [task];
        for (const item of targets) {
          const status = completed ? 'completed' : 'open';
          if (item.status === status) continue;
          item.status = status;
          item.completedAt = completed ? timestamp : null;
          touch(item);
        }
      } else if (action === 'trash') {
        for (const item of [task, ...taskDescendants(current.tasks.items, task.id)]) {
          if (item.trashedAt) continue;
          item.trashedAt = timestamp; touch(item);
        }
      } else if (action === 'priority') {
        const priority = cleanTaskPriority(input.value, { required: true });
        if (task.priority !== priority) { task.priority = priority; touch(task); }
      } else if (action === 'due') {
        const schedule = normalizeTaskSchedule({ ...task.schedule, dueDate: input.value ?? null,
          startTime: input.value ? task.schedule.startTime : null });
        if (JSON.stringify(schedule) !== JSON.stringify(task.schedule)) { task.schedule = schedule; touch(task); }
      } else if (action === 'move') {
        if (task.parentTaskId) continue; // Subtasks follow their parent's list.
        const projectId = normalizeTaskProjectId(current, input.value);
        for (const item of [task, ...taskDescendants(current.tasks.items, task.id)]) {
          if ((item.projectId || null) === projectId) continue;
          item.projectId = projectId; touch(item);
        }
      } else if (action === 'addTag' || action === 'removeTag') {
        const tag = String(input.value ?? '').trim();
        if (!normalizeText(tag)) throw new Error('A tag is required.');
        const tags = action === 'addTag'
          ? cleanTaskTags([...task.tags, tag])
          : task.tags.filter((item) => normalizeText(item) !== normalizeText(tag));
        if (tags.join('\u0000') !== task.tags.join('\u0000')) { task.tags = tags; touch(task); }
      }
    }
    return { action, selectedCount: selected.length, affectedCount: touched.size };
  }, storePath);
  return { ...result, state: buildValidatedState(store, { now }) };
}

// Discards the running timer without logging time.
export async function cancelSession(input = {}, storePath = DEFAULT_STORE_PATH) {
  const { result: session, store } = await mutateStore((current) => {
    if (!current.activeSession) throw new Error('There is no active LifeOS session to cancel.');
    const session = current.activeSession;
    current.activeSession = null;
    return session;
  }, storePath);
  return { session, state: buildValidatedState(store, { now: input.now }) };
}

// Edits the running timer: switch project, activity, description or start time.
export async function updateSession(input = {}, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result: session, store } = await mutateStore((current) => {
    const session = current.activeSession;
    if (!session) throw new Error('There is no active LifeOS session to edit.');
    if (Object.hasOwn(input, 'projectId') || Object.hasOwn(input, 'project')) {
      const project = input.projectId === null || input.project === null
        ? null
        : resolveProjectForEntry(current, { projectId: input.projectId, project: input.project });
      session.projectId = project?.id || null;
      if (project) delete session.domain;
    }
    if (Object.hasOwn(input, 'activityType')) {
      if (!ACTIVITY_TYPES.includes(input.activityType)) throw new Error(`Unknown activity type: ${input.activityType}`);
      session.activityType = input.activityType;
    }
    if (Object.hasOwn(input, 'description')) {
      const description = String(input.description || '').trim().slice(0, 500);
      session.description = description || session.description;
    }
    if (Object.hasOwn(input, 'startedAt')) {
      const startedAt = new Date(input.startedAt);
      if (Number.isNaN(startedAt.getTime()) || startedAt.getTime() > now.getTime()) {
        throw new Error('A timer start must be a valid time that is not in the future.');
      }
      session.startedAt = startedAt.toISOString();
    }
    return session;
  }, storePath);
  return { session, state: buildValidatedState(store, { now }) };
}

export async function addReadingBook(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const status = requireReadingStatus(input.status || 'to_read');
  const candidate = normalizeReadingCandidate(input.book || input, now);
  const { result: book, store } = await mutateStore((current) => {
    const duplicate = current.reading.books.find((existing) => sameReadingBook(existing, candidate));
    if (duplicate) throw new Error(`This book is already in Reading: ${duplicate.title}`);
    const next = {
      ...candidate,
      id: input.id || randomUUID(),
      status,
      sortOrder: nextReadingSortOrder(current.reading.books, status),
      addedAt: input.addedAt || now.toISOString(),
      statusChangedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    applyReadingStatusDates(next, status, now.toISOString());
    current.reading.books.push(next);
    return next;
  }, storePath);
  return { book, state: buildValidatedState(store, { now }) };
}

export async function setReadingBookStatus(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const status = requireReadingStatus(input.status);
  const { result: book, store } = await mutateStore((current) => {
    const existing = current.reading.books.find((candidate) => candidate.id === input.bookId);
    if (!existing) throw new Error(`Reading book not found: ${input.bookId}`);
    if (existing.status === status) return existing;
    existing.status = status;
    existing.sortOrder = nextReadingSortOrder(current.reading.books, status);
    existing.statusChangedAt = now.toISOString();
    existing.updatedAt = now.toISOString();
    applyReadingStatusDates(existing, status, now.toISOString());
    return existing;
  }, storePath);
  return { book, state: buildValidatedState(store, { now }) };
}

export async function reorderReadingBook(input, storePath = DEFAULT_STORE_PATH) {
  const hasPlacement = input.status !== undefined;
  const direction = input.direction === 'up' ? -1 : input.direction === 'down' ? 1 : 0;
  if (!hasPlacement && !direction) throw new Error('Reading order direction must be up or down.');
  const status = hasPlacement ? requireReadingStatus(input.status) : null;
  const beforeBookId = input.beforeBookId === null || input.beforeBookId === undefined
    ? null
    : String(input.beforeBookId).trim();
  if (hasPlacement && input.beforeBookId !== null && input.beforeBookId !== undefined && !beforeBookId) {
    throw new Error('Reading position target must be a book ID or null.');
  }
  const now = resolveNow(input.now);
  const { result: book, store } = await mutateStore((current) => {
    const existing = current.reading.books.find((candidate) => candidate.id === input.bookId);
    if (!existing) throw new Error(`Reading book not found: ${input.bookId}`);
    if (hasPlacement) {
      const previousStatus = existing.status;
      const siblings = current.reading.books
        .filter((candidate) => candidate.status === status && candidate.id !== existing.id)
        .sort(compareReadingBooks);
      const targetIndex = beforeBookId === null
        ? siblings.length
        : siblings.findIndex((candidate) => candidate.id === beforeBookId);
      if (targetIndex < 0) throw new Error(`Reading position target not found in ${status}: ${beforeBookId}`);

      siblings.splice(targetIndex, 0, existing);
      existing.status = status;
      for (const [index, sibling] of siblings.entries()) {
        const sortOrder = index + 1;
        if (Number(sibling.sortOrder) === sortOrder && sibling.status === status) continue;
        sibling.sortOrder = sortOrder;
        sibling.updatedAt = now.toISOString();
      }
      if (previousStatus !== status) {
        existing.statusChangedAt = now.toISOString();
        existing.updatedAt = now.toISOString();
        applyReadingStatusDates(existing, status, now.toISOString());
      }
      return existing;
    }

    const siblings = current.reading.books
      .filter((candidate) => candidate.status === existing.status)
      .sort(compareReadingBooks);
    const index = siblings.findIndex((candidate) => candidate.id === existing.id);
    const neighbor = siblings[index + direction];
    if (!neighbor) return existing;
    const previousOrder = existing.sortOrder;
    existing.sortOrder = neighbor.sortOrder;
    neighbor.sortOrder = previousOrder;
    existing.updatedAt = now.toISOString();
    neighbor.updatedAt = now.toISOString();
    return existing;
  }, storePath);
  return { book, state: buildValidatedState(store, { now }) };
}

export async function updateReadingBookTags(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const tags = cleanReadingTags(input.tags);
  const { result: book, store } = await mutateStore((current) => {
    const existing = current.reading.books.find((candidate) => candidate.id === input.bookId);
    if (!existing) throw new Error(`Reading book not found: ${input.bookId}`);
    existing.tags = tags;
    existing.updatedAt = now.toISOString();
    return existing;
  }, storePath);
  return { book, state: buildValidatedState(store, { now }) };
}

export async function updateReadingBookFinishedDate(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const finishedDate = requireOptionalDateOnly(input.date, 'Date read');
  const { result: book, store } = await mutateStore((current) => {
    const existing = current.reading.books.find((candidate) => candidate.id === input.bookId);
    if (!existing) throw new Error(`Reading book not found: ${input.bookId}`);
    if (existing.status !== 'finished') throw new Error('A date read can only be set for a finished book.');
    if (finishedDate && finishedDate > dateOnly(now, current.meta.timezone)) {
      throw new Error('Date read cannot be in the future.');
    }
    existing.finishedAt = finishedDate ? `${finishedDate}T12:00:00.000Z` : null;
    existing.updatedAt = now.toISOString();
    return existing;
  }, storePath);
  return { book, state: buildValidatedState(store, { now }) };
}

export async function deleteReadingBook(input, storePath = DEFAULT_STORE_PATH) {
  const now = resolveNow(input.now);
  const { result: book, store } = await mutateStore((current) => {
    const index = current.reading.books.findIndex((candidate) => candidate.id === input.bookId);
    if (index === -1) throw new Error(`Reading book not found: ${input.bookId}`);
    return current.reading.books.splice(index, 1)[0];
  }, storePath);
  return { book, state: buildValidatedState(store, { now }) };
}

export function cleanLogDescription(input) {
  return String(input || '')
    .replace(/^\/?log\s+/i, '')
    .replace(/\b(spent|worked|starting|start|done|on|for)\b/gi, ' ')
    .replace(/\d+(?:\.\d+)?\s*(?:h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Logged work';
}

export function calculateProjectHealth(project, store, options = {}) {
  const now = resolveNow(options.now);
  const today = dateOnly(now, store.meta.timezone);
  const week = options.weekHours ?? project.weekHours ?? projectHoursForRange(project.id, store.timeEntries, rangeBounds('week', today));
  const lastTouched = options.lastTouched ?? project.lastTouched ?? latestProjectTouch(project.id, store.timeEntries);
  const since = daysSince(lastTouched, now) ?? 99;
  const due = daysUntil(project.deadline, today);
  const planned = Number(project.plannedHours || 0);
  const criticalInactiveDays = Number(store.settings.health?.criticalInactiveDays ?? 5);
  const attentionInactiveDays = Number(store.settings.health?.attentionInactiveDays ?? 2.5);

  if ((due != null && due <= 3 && (project.progress ?? 0) < 0.5) || since >= criticalInactiveDays) return 'critical';
  if (since >= attentionInactiveDays || (planned > 0 && week < planned * 0.5)) return 'attention';
  return 'healthy';
}

export function projectRiskScore(project) {
  const gap = project.plannedHours > 0
    ? Math.max(0, Number(project.plannedHours) - Number(project.weekHours || 0)) / Number(project.plannedHours)
    : 0;
  const since = Number(project.daysSinceTouched || 0);
  const due = project.dueInDays;
  return (
    Number(project.priority || 1) * 8
    + (project.health === 'critical' ? 60 : project.health === 'attention' ? 25 : 0)
    + Math.min(30, since * 4)
    + (due != null && due <= 3 ? 35 : due != null && due <= 7 ? 15 : 0)
    + gap * 20
  );
}

export function recommend(store, options = {}) {
  const projects = options.projects || hydrateProjects(store, options);
  return buildRecommendations(projects)[0] || null;
}

export function rhythmHeatmap(store, todayValue) {
  const today = todayValue || dateOnly(new Date(), store.meta.timezone);
  const dates = Array.from({ length: 14 }, (_, index) => addDays(today, index - 13));
  const dateIndex = new Map(dates.map((date, index) => [date, index]));
  const minutes = Array.from({ length: 14 }, () => Array(24).fill(0));

  for (const entry of store.timeEntries) {
    if (entry.aggregation || !entry.time || !dateIndex.has(entry.date)) continue;
    const [hour, minute] = entry.time.split(':').map(Number);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) continue;
    const row = minutes[dateIndex.get(entry.date)];
    const startMinute = hour * 60 + minute;
    const durationMinutes = Math.max(0, Math.ceil(Number(entry.durationMinutes || 0)));
    const endMinute = Math.min(24 * 60, startMinute + durationMinutes);
    let cursor = Math.max(0, startMinute);
    while (cursor < endMinute) {
      const bucket = Math.floor(cursor / 60);
      const bucketEnd = Math.min(endMinute, (bucket + 1) * 60);
      row[bucket] += bucketEnd - cursor;
      cursor = bucketEnd;
    }
  }

  const max = Math.max(1, ...minutes.flat());
  return {
    dates,
    values: minutes.map((row) => row.map((value) => round2(value / max))),
  };
}

export function buildState(store, options = {}) {
  const copy = migrateStore(store);
  validateStore(copy);
  return buildValidatedState(copy, { ...options, taskAuthority: store[TASK_AUTHORITY] || options.taskAuthority });
}

function buildValidatedState(copy, options = {}) {
  const now = resolveNow(options.now);
  const today = dateOnly(now, copy.meta.timezone);
  const activeRange = ['week', 'month', 'quarter', 'year'].includes(options.range) ? options.range : 'week';
  const currentWeekBounds = rangeBounds('week', today);
  const selectedBounds = rangeBounds(activeRange, today);
  const tasks = hydrateTasks(copy.tasks, copy.projects, { now });
  if (copy[TASK_AUTHORITY] || options.taskAuthority) tasks.authority = copy[TASK_AUTHORITY] || options.taskAuthority;
  const projects = hydrateProjects(copy, {
    now,
    currentWeekBounds,
    taskSummaryByProject: tasks.summary.byProject,
  });
  const recommendations = buildRecommendations(projects);
  const todayEntries = copy.timeEntries.filter((entry) => entry.date === today && !entry.aggregation);
  const currentWeekEntries = filterEntries(copy.timeEntries, currentWeekBounds);
  const rangeEntries = filterEntries(copy.timeEntries, selectedBounds);
  const actualByDomain = Object.fromEntries(Object.keys(copy.domains).map((key) => [key, 0]));
  const actualByCategory = Object.fromEntries(Object.keys(copy.categories).map((key) => [key, 0]));
  const projectsById = new Map(copy.projects.map((project) => [project.id, project]));
  let rangeMinutes = 0;

  for (const entry of rangeEntries) {
    const minutes = Number(entry.durationMinutes || 0);
    rangeMinutes += minutes;
    const project = entry.projectId ? projectsById.get(entry.projectId) : null;
    const domainId = project?.domain || entry.domain;
    if (domainId && actualByDomain[domainId] !== undefined) {
      actualByDomain[domainId] += minutes / 60;
    }
    for (const categoryId of entryCategoryIds(entry, project)) {
      if (actualByCategory[categoryId] !== undefined) {
        actualByCategory[categoryId] += minutes / 60;
      }
    }
  }
  for (const key of Object.keys(actualByDomain)) actualByDomain[key] = round1(actualByDomain[key]);
  for (const key of Object.keys(actualByCategory)) actualByCategory[key] = round1(actualByCategory[key]);

  const composition = composeEntries(rangeEntries);
  const todayMinutes = sumMinutes(todayEntries);
  const currentWeekMinutes = sumMinutes(currentWeekEntries);
  const weeklyPlanHours = Object.values(copy.settings.weeklyPlanByDomain).reduce((sum, hours) => sum + Number(hours || 0), 0);
  const rangeDays = Math.round((parseDateOnly(selectedBounds.end) - parseDateOnly(selectedBounds.start)) / DAY_MS) + 1;
  const plannedRangeHours = round1(weeklyPlanHours * rangeDays / 7);
  const rangeHours = round1(rangeMinutes / 60);
  const deepRatio = rangeMinutes ? composition.deepMinutes / rangeMinutes : 0;
  let activeCount = 0;
  let criticalCount = 0;
  for (const project of projects) {
    if (!ACTIVE_PROJECT_STATUSES.has(project.status)) continue;
    activeCount += 1;
    if (project.health === 'critical') criticalCount += 1;
  }
  const monthBounds = rangeBounds('month', today);
  const yearBounds = rangeBounds('year', today);
  const labels = rangeLabels(today);
  const challenge = hydrateChallenge(copy.challenge, copy.timeEntries, today);
  const reading = hydrateReading(copy.reading);

  return {
    ...copy,
    meta: {
      ...copy.meta,
      today,
      now: now.toISOString(),
      weekNumber: isoWeekNumber(today),
      issueNumber: dayOfYear(today),
    },
    projects,
    todayEntries,
    recommendations,
    recommendation: recommendations[0] || null,
    rhythmHeatmap: rhythmHeatmap(copy, today),
    challenge,
    reading,
    nebula: hydrateNebula(copy.nebula, today),
    tasks,
    milestones: [...(copy.milestones || [])].sort((a, b) => b.date.localeCompare(a.date)),
    weekByDay: buildWeekByDay(currentWeekEntries, currentWeekBounds.start),
    summary: {
      activeCount,
      criticalCount,
      todayMinutes,
      todayLabel: formatMinutes(todayMinutes),
      currentWeekHours: round1(currentWeekMinutes / 60),
      currentWeekLabel: formatMinutes(currentWeekMinutes),
      range: activeRange,
      rangeLabel: labels[activeRange],
      totalRangeHours: rangeHours,
      totalRangeLabel: formatMinutes(rangeMinutes),
      plannedRangeHours,
      plannedRangeLabel: formatHours(plannedRangeHours),
      deepRatio: round2(deepRatio),
      onPlan: plannedRangeHours ? Math.round(rangeHours / plannedRangeHours * 100) : 0,
    },
    analytics: {
      range: activeRange,
      bounds: selectedBounds,
      labels,
      actualByDomain,
      actualByCategory,
      composition: {
        deep: round1(composition.deepMinutes / 60),
        shallow: round1(composition.shallowMinutes / 60),
        admin: round1(composition.adminMinutes / 60),
      },
      productionConsumption: productionConsumption(rangeEntries),
      deepWork: {
        monthMinutes: deepWorkMinutes(filterEntries(copy.timeEntries, monthBounds)),
        yearMinutes: deepWorkMinutes(filterEntries(copy.timeEntries, yearBounds)),
      },
      note: analyticsNote(deepRatio, copy.settings.deepTarget, rangeHours, plannedRangeHours),
    },
  };
}

export async function getState(storePath = DEFAULT_STORE_PATH, options = {}) {
  return buildValidatedState(await readStore(storePath), options);
}

function resolveNow(value) {
  const now = value ? new Date(value) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`Invalid current time: ${value}`);
  return now;
}

function hydrateTasks(tasks, projects, options = {}) {
  const now = resolveNow(options.now);
  const items = tasks.items.filter((task) => !taskTrashExpired(task, now));
  const childrenByParent = indexTasksByParent(items);
  const totalCounts = { total: 0, completed: 0 };
  const inboxCounts = { total: 0, completed: 0 };
  const countsByProject = new Map(projects.map((project) => [
    project.id,
    { total: 0, completed: 0 },
  ]));
  for (const task of items) {
    if (task.trashedAt) continue;
    const completed = task.status === 'completed' ? 1 : 0;
    totalCounts.total += 1;
    totalCounts.completed += completed;
    const counts = task.projectId == null ? inboxCounts : countsByProject.get(task.projectId);
    if (!counts) continue;
    counts.total += 1;
    counts.completed += completed;
  }
  for (const siblings of childrenByParent.values()) siblings.sort(compareTasks);

  const hydratedById = new Map();
  const hydrate = (task, depth) => {
    const children = (childrenByParent.get(task.id) || []).map((child) => hydrate(child, depth + 1));
    const allSubtreeTotal = 1 + children.reduce((sum, child) => sum + child.allSubtreeTotal, 0);
    const subtreeTotal = (task.trashedAt ? 0 : 1)
      + children.reduce((sum, child) => sum + child.subtreeTotal, 0);
    const subtreeCompleted = (!task.trashedAt && task.status === 'completed' ? 1 : 0)
      + children.reduce((sum, child) => sum + child.subtreeCompleted, 0);
    const trashSubtreeTotal = (task.trashedAt ? 1 : 0)
      + children.reduce((sum, child) => sum + child.trashSubtreeTotal, 0);
    const hydrated = {
      ...task,
      depth,
      childIds: children.map((child) => child.id),
      directSubtaskCount: children.filter((child) => !child.trashedAt).length,
      trashDirectSubtaskCount: children.filter((child) => child.trashedAt).length,
      allSubtreeTotal,
      subtreeTotal,
      subtreeCompleted,
      trashSubtreeTotal,
      progress: subtreeTotal ? round2(subtreeCompleted / subtreeTotal) : 0,
    };
    hydratedById.set(task.id, hydrated);
    return hydrated;
  };
  const roots = (childrenByParent.get(null) || []).map((task) => hydrate(task, 0));
  const ordered = [];
  const append = (task) => {
    ordered.push(task);
    for (const childId of task.childIds) append(hydratedById.get(childId));
  };
  for (const root of roots) append(root);

  const byProject = Object.fromEntries(projects.map((project) => [
    project.id,
    summarizeTaskCounts(countsByProject.get(project.id)),
  ]));
  return {
    ...tasks,
    items: ordered,
    summary: {
      ...summarizeTaskCounts(totalCounts),
      trashed: items.filter((task) => task.trashedAt).length,
      inbox: summarizeTaskCounts(inboxCounts),
      byProject,
    },
  };
}

function summarizeTaskCounts(counts = {}) {
  const total = Number(counts.total || 0);
  const completed = Number(counts.completed || 0);
  return {
    total,
    open: total - completed,
    completed,
    progress: total ? round2(completed / total) : 0,
  };
}

function hydrateReading(reading) {
  const books = [...reading.books].sort((a, b) => {
    const statusDelta = READING_STATUS_ORDER[a.status] - READING_STATUS_ORDER[b.status];
    return statusDelta || compareReadingBooks(a, b);
  });
  const byStatus = Object.fromEntries(READING_STATUSES.map((status) => [status, 0]));
  for (const book of books) byStatus[book.status] += 1;
  return {
    ...reading,
    books,
    summary: {
      total: books.length,
      boardTotal: byStatus.next_up + byStatus.reading + byStatus.finished,
      byStatus,
    },
  };
}

function normalizeReadingCandidate(input, now) {
  const title = cleanReadingText(input.title, 300);
  if (!title) throw new Error('A book title is required.');
  const authors = cleanReadingList(input.authors, 12, 180);
  const source = input.source && typeof input.source === 'object' ? {
    provider: cleanReadingText(input.source.provider, 80) || 'manual',
    workId: cleanReadingText(input.source.workId, 100) || null,
    editionId: cleanReadingText(input.source.editionId, 100) || null,
    url: cleanHttpsUrl(input.source.url),
    fetchedAt: cleanReadingText(input.source.fetchedAt, 80) || now.toISOString(),
  } : { provider: 'manual', workId: null, editionId: null, url: null, fetchedAt: now.toISOString() };
  const pageCount = Number(input.pageCount);
  const publishedYear = Number(input.publishedYear);
  return {
    title,
    subtitle: cleanReadingText(input.subtitle, 400) || null,
    authors,
    description: cleanReadingText(input.description, 12_000) || null,
    coverUrl: cleanHttpsUrl(input.coverUrl),
    isbn10: cleanIdentifier(input.isbn10, 10),
    isbn13: cleanIdentifier(input.isbn13, 13),
    publisher: cleanReadingText(input.publisher, 300) || null,
    publishedYear: Number.isInteger(publishedYear) && publishedYear > 0 ? publishedYear : null,
    language: cleanReadingText(input.language, 30) || null,
    pageCount: Number.isFinite(pageCount) && pageCount > 0 ? Math.round(pageCount) : null,
    subjects: cleanReadingList(input.subjects, 12, 120),
    tags: cleanReadingTags(input.tags),
    source,
  };
}

function sameReadingBook(existing, candidate) {
  if (candidate.source.workId && existing.source?.workId === candidate.source.workId) return true;
  if (candidate.isbn13 && existing.isbn13 === candidate.isbn13) return true;
  if (candidate.isbn10 && existing.isbn10 === candidate.isbn10) return true;
  return normalizeText(existing.title) === normalizeText(candidate.title)
    && normalizeText(existing.authors?.[0]) === normalizeText(candidate.authors?.[0]);
}

function requireProjectStatus(value) {
  if (!PROJECT_STATUSES.includes(value)) throw new Error(`Unknown project status: ${value}`);
  return value;
}

function requireReadingStatus(value) {
  if (!READING_STATUSES.includes(value)) throw new Error(`Unknown reading status: ${value}`);
  return value;
}

function requireOptionalDateOnly(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const date = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`${label} must use YYYY-MM-DD.`);
  const parsed = new Date(`${date}T12:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`${label} must be a real calendar date.`);
  }
  return date;
}

function requireOptionalTime(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const time = String(value).trim();
  const match = time.match(/^(\d{2}):(\d{2})$/);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new Error(`${label} must use HH:MM.`);
  }
  return time;
}

function requireOptionalTaskDuration(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const duration = Number(value);
  if (!Number.isInteger(duration) || duration < 1 || duration > 10_080) {
    throw new Error(`${label} must be a whole number from 1 to 10080 minutes.`);
  }
  return duration;
}

function cleanTaskTitle(value) {
  const title = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  if (!title) throw new Error('A task title is required.');
  return title;
}

function cleanTaskPriority(value, { required = false } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) throw new Error(`Task priority must be one of ${TASK_PRIORITIES.join(', ')}.`);
    return 'none';
  }
  const priority = String(value).trim().toLowerCase();
  if (!TASK_PRIORITIES.includes(priority)) {
    throw new Error(`Task priority must be one of ${TASK_PRIORITIES.join(', ')}.`);
  }
  return priority;
}

function cleanTaskTags(value) {
  if (!Array.isArray(value)) return [];
  const tags = [];
  const seen = new Set();
  for (const item of value) {
    const tag = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const normalized = normalizeText(tag);
    if (!tag || !normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    tags.push(tag);
    if (tags.length === MAX_TASK_TAGS) break;
  }
  return tags;
}

function cleanTaskNotes(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .slice(0, 20_000);
}

function normalizeTaskSchedule(input) {
  const source = input.schedule && typeof input.schedule === 'object' && !Array.isArray(input.schedule)
    ? input.schedule
    : input;
  const dueDate = requireOptionalDateOnly(source.dueDate, 'Task due date');
  const startTime = requireOptionalTime(source.startTime, 'Task start time');
  const durationMinutes = requireOptionalTaskDuration(source.durationMinutes, 'Task duration');
  if (startTime && !dueDate) throw new Error('A task start time requires a due date.');
  if (source.recurrence !== null && source.recurrence !== undefined) {
    throw new Error('Recurring tasks are reserved for a future release.');
  }
  return { dueDate, startTime, durationMinutes, recurrence: null };
}

function applyReadingStatusDates(book, status, timestamp) {
  if (status === 'reading' && !book.startedAt) book.startedAt = timestamp;
  if (status === 'finished' && !book.finishedAt) book.finishedAt = timestamp;
  if (status === 'dropped' && !book.droppedAt) book.droppedAt = timestamp;
}

function nextReadingSortOrder(books, status) {
  return Math.max(0, ...books.filter((book) => book.status === status).map((book) => Number(book.sortOrder) || 0)) + 1;
}

function compareReadingBooks(a, b) {
  const orderDelta = Number(a.sortOrder || 0) - Number(b.sortOrder || 0);
  return orderDelta || a.title.localeCompare(b.title);
}

function cleanReadingText(value, maxLength) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, maxLength);
}

function cleanReadingList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => cleanReadingText(item, maxLength)).filter(Boolean).slice(0, maxItems);
}

function cleanReadingTags(value) {
  if (!Array.isArray(value)) return [];
  const tags = [];
  const seen = new Set();
  for (const item of value) {
    const tag = cleanReadingText(item, 40).replace(/\s+/g, ' ');
    const normalized = normalizeText(tag);
    if (!tag || !normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    tags.push(tag);
    if (tags.length === 24) break;
  }
  return tags;
}

function cleanIdentifier(value, length) {
  const identifier = String(value || '').replace(/[^0-9X]/gi, '').toUpperCase();
  return identifier.length === length ? identifier : null;
}

function cleanHttpsUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
}

function projectMatches(store, query) {
  const needle = normalizeText(query);
  if (!needle || ['inbox', 'email', 'emails', 'admin', 'scheduling', 'general'].includes(needle)) return [];
  const exact = store.projects.filter((project) => normalizeText(project.name) === needle || normalizeText(project.id) === needle);
  if (exact.length) return exact;
  const contained = store.projects.filter((project) => {
    const values = [project.name, project.subtitle, project.id].map(normalizeText);
    return values.some((value) => value.includes(needle)) || needle.includes(normalizeText(project.name));
  });
  return contained.sort((a, b) => normalizeText(a.name).length - normalizeText(b.name).length);
}

function taskMatches(store, query) {
  const needle = normalizeText(query);
  if (!needle) return [];
  const tasks = store.tasks?.items || [];
  const exact = tasks.filter((task) => normalizeText(task.id) === needle || normalizeText(task.title) === needle);
  if (exact.length) return exact;
  return tasks
    .filter((task) => normalizeText(task.title).includes(needle))
    .sort((a, b) => normalizeText(a.title).length - normalizeText(b.title).length);
}

function normalizeTaskProjectId(store, value) {
  if (value === null || value === undefined || value === '') return null;
  const projectId = String(value).trim();
  if (!store.projects.some((project) => project.id === projectId)) {
    throw new Error(`Project not found: ${projectId}`);
  }
  return projectId;
}

function indexTasksByParent(items) {
  const childrenByParent = new Map();
  for (const task of items) {
    const key = task.parentTaskId || null;
    if (!childrenByParent.has(key)) childrenByParent.set(key, []);
    childrenByParent.get(key).push(task);
  }
  return childrenByParent;
}

function requireUntrashedTask(task, action) {
  if (task.trashedAt) throw new Error(`A task in Trash cannot be ${action}. Restore it first.`);
}

function taskDescendants(items, taskId) {
  const childrenByParent = indexTasksByParent(items);
  const descendants = [];
  const queue = [...(childrenByParent.get(taskId) || [])];
  for (let index = 0; index < queue.length; index += 1) {
    const task = queue[index];
    descendants.push(task);
    queue.push(...(childrenByParent.get(task.id) || []));
  }
  return descendants;
}

function taskSubtreeIds(items, taskId) {
  return new Set([
    taskId,
    ...taskDescendants(items, taskId).map((task) => task.id),
  ]);
}

function taskTrashExpired(task, now) {
  if (!task.trashedAt) return false;
  return now.getTime() - new Date(task.trashedAt).getTime() >= TASK_TRASH_RETENTION_DAYS * DAY_MS;
}

function expiredTaskTrashIds(items, now) {
  const targets = new Set();
  for (const task of items) {
    if (!taskTrashExpired(task, now)) continue;
    for (const taskId of taskSubtreeIds(items, task.id)) targets.add(taskId);
  }
  return targets;
}

function nextTaskSortOrder(items, parentTaskId) {
  return Math.max(
    0,
    ...items
      .filter((task) => (task.parentTaskId || null) === (parentTaskId || null))
      .map((task) => Number(task.sortOrder) || 0),
  ) + 1;
}

function compareTasks(a, b) {
  const statusDelta = TASK_STATUS_ORDER[a.status] - TASK_STATUS_ORDER[b.status];
  return statusDelta || compareTaskOrder(a, b);
}

function compareTaskOrder(a, b) {
  const orderDelta = Number(a.sortOrder || 0) - Number(b.sortOrder || 0);
  return orderDelta || a.title.localeCompare(b.title);
}

function resolveProjectForEntry(store, input) {
  // An explicit null means general work: never infer a project from the text.
  if (Object.hasOwn(input, 'projectId') && input.projectId === null && !input.project) return null;
  if (input.projectId) {
    const project = store.projects.find((candidate) => candidate.id === input.projectId);
    if (!project) throw new Error(`Project not found: ${input.projectId}`);
    return project;
  }
  if (input.project) {
    const matches = projectMatches(store, input.project);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error(`Ambiguous project: ${input.project}. Matches: ${matches.map((item) => item.name).join(', ')}`);
    throw new Error(`Project not found: ${input.project}`);
  }
  return inferProjectFromText(store, input.rawInput ?? input.description);
}

function entryTimestamp(entry) {
  const candidate = entry.createdAt || `${entry.date}T${entry.time || '12:00'}:00Z`;
  const value = new Date(candidate).getTime();
  return Number.isFinite(value) ? value : parseDateOnly(entry.date);
}

function latestProjectTouch(projectId, entries) {
  let latest = null;
  let latestTimestamp = Number.NaN;
  for (const entry of entries) {
    if (entry.projectId !== projectId) continue;
    const timestamp = entryTimestamp(entry);
    if (!latest || timestamp > latestTimestamp) {
      latest = entry;
      latestTimestamp = timestamp;
    }
  }
  if (!latest) return null;
  return latest.createdAt || `${latest.date}T${latest.time || '12:00'}:00Z`;
}

function entryCategoryIds(entry, project) {
  return [...new Set([...(entry.categoryIds || []), ...(project?.categoryIds || [])])];
}

function hydrateProjects(store, options = {}) {
  const now = resolveNow(options.now);
  const today = dateOnly(now, store.meta.timezone);
  const currentWeekBounds = options.currentWeekBounds || rangeBounds('week', today);
  const metricsByProject = indexProjectEntries(store.projects, store.timeEntries, today, currentWeekBounds);
  return store.projects.map((project) => {
    const metrics = metricsByProject.get(project.id);
    const weekHours = round1(metrics.currentWeekMinutes / 60);
    const lastTouched = metrics.latestEntry
      ? metrics.latestEntry.createdAt || `${metrics.latestEntry.date}T${metrics.latestEntry.time || '12:00'}:00Z`
      : null;
    const daysSinceTouched = daysSince(lastTouched, now) ?? 99;
    const health = calculateProjectHealth(project, store, { now, weekHours, lastTouched });
    return {
      ...project,
      categoryLabels: project.categoryIds.map((categoryId) => store.categories[categoryId].label),
      health,
      dueInDays: daysUntil(project.deadline, today),
      lastTouched,
      daysSinceTouched: round1(daysSinceTouched),
      lastTouchedLabel: formatAgo(lastTouched, now),
      weekHours: round1(weekHours),
      weekHoursLabel: weekHours ? formatHours(weekHours) : '-',
      streak: projectStreakFromDays(metrics.minutesByDay, today),
      weekHistory: metrics.historyMinutes.map((minutes) => round1(minutes / 60)),
      taskSummary: options.taskSummaryByProject?.[project.id] || summarizeTaskCounts(),
    };
  }).sort((a, b) => {
    const healthDelta = HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health];
    return healthDelta || b.priority - a.priority || a.name.localeCompare(b.name);
  });
}

function indexProjectEntries(projects, entries, today, currentWeekBounds) {
  const currentStart = startOfWeek(today);
  const historyBounds = Array.from({ length: 8 }, (_, index) => {
    const start = addDays(currentStart, (index - 7) * 7);
    return { start, end: addDays(start, 6) };
  });
  const metricsByProject = new Map(projects.map((project) => [project.id, {
    currentWeekMinutes: 0,
    historyMinutes: Array(8).fill(0),
    latestEntry: null,
    latestTimestamp: Number.NaN,
    minutesByDay: new Map(),
  }]));

  for (const entry of entries) {
    const metrics = metricsByProject.get(entry.projectId);
    if (!metrics) continue;
    const minutes = Number(entry.durationMinutes || 0);
    if (entry.date >= currentWeekBounds.start && entry.date <= currentWeekBounds.end) {
      metrics.currentWeekMinutes += minutes;
    }
    for (let index = 0; index < historyBounds.length; index += 1) {
      const bounds = historyBounds[index];
      if (entry.date < bounds.start || entry.date > bounds.end) continue;
      metrics.historyMinutes[index] += minutes;
      break;
    }
    const timestamp = entryTimestamp(entry);
    if (!metrics.latestEntry || timestamp > metrics.latestTimestamp) {
      metrics.latestEntry = entry;
      metrics.latestTimestamp = timestamp;
    }
    if (!entry.aggregation) {
      metrics.minutesByDay.set(entry.date, (metrics.minutesByDay.get(entry.date) || 0) + minutes);
    }
  }
  return metricsByProject;
}

function projectStreakFromDays(minutesByDay, today) {
  let cursor = today;
  if ((minutesByDay.get(cursor) || 0) < 30) cursor = addDays(cursor, -1);
  let streak = 0;
  while ((minutesByDay.get(cursor) || 0) >= 30) {
    streak += 1;
    cursor = addDays(cursor, -1);
  }
  return streak;
}

function buildRecommendations(projects) {
  const ranked = projects
    .filter((project) => ACTIVE_PROJECT_STATUSES.has(project.status))
    .map((project) => ({ project, score: projectRiskScore(project) }))
    .sort((a, b) => b.score - a.score);

  const recommendations = ranked.map(({ project, score }, index) => {
    const durationMinutes = project.health === 'critical' && project.priority >= 5 ? 90 : project.health === 'healthy' ? 45 : 60;
    const dueText = project.dueInDays == null ? 'no hard deadline' : project.dueInDays < 0 ? `${Math.abs(project.dueInDays)}d overdue` : `due in ${project.dueInDays}d`;
    const action = project.nextAction || `Put ${durationMinutes} focused minutes into ${project.name}.`;
    return {
      projectId: project.id,
      projectName: project.name,
      domain: project.domain,
      durationMinutes,
      confidence: round2(Math.min(0.95, 0.62 + score / 240)),
      rank: index + 1,
      action,
      reasonShort: `${project.lastTouchedLabel} · ${dueText}`,
      reasonLong: `${project.name} is currently the highest-value intervention at this rank: ${project.lastTouchedLabel}, ${dueText}, and ${formatHours(project.weekHours)} logged against a ${formatHours(project.plannedHours)} weekly plan.`,
    };
  });

  return recommendations.map((item, index) => {
    const alternatives = [];
    for (let candidateIndex = 0; candidateIndex < recommendations.length && alternatives.length < 2; candidateIndex += 1) {
      if (candidateIndex === index) continue;
      const candidate = recommendations[candidateIndex];
      alternatives.push({
        projectId: candidate.projectId,
        projectName: candidate.projectName,
        durationMinutes: candidate.durationMinutes,
        why: candidate.reasonShort,
      });
    }
    return { ...item, alternatives };
  });
}

function rangeBounds(range, today) {
  const [year, month] = today.split('-').map(Number);
  if (range === 'week') {
    const start = startOfWeek(today);
    return { start, end: addDays(start, 6) };
  }
  if (range === 'month') {
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    return { start, end };
  }
  if (range === 'quarter') {
    const quarterStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
    const start = `${year}-${String(quarterStartMonth).padStart(2, '0')}-01`;
    const end = new Date(Date.UTC(year, quarterStartMonth + 2, 0)).toISOString().slice(0, 10);
    return { start, end };
  }
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

function filterEntries(entries, bounds) {
  return entries.filter((entry) => entry.date >= bounds.start && entry.date <= bounds.end);
}

function projectHoursForRange(projectId, entries, bounds) {
  let minutes = 0;
  for (const entry of entries) {
    if (entry.projectId === projectId && entry.date >= bounds.start && entry.date <= bounds.end) {
      minutes += Number(entry.durationMinutes || 0);
    }
  }
  return round1(minutes / 60);
}

function composeEntries(entries) {
  return entries.reduce((acc, entry) => {
    const minutes = Number(entry.durationMinutes || 0);
    if (DEEP_ACTIVITY_TYPES.has(entry.activityType)) acc.deepMinutes += minutes;
    else if (SHALLOW_ACTIVITY_TYPES.has(entry.activityType)) acc.shallowMinutes += minutes;
    else acc.adminMinutes += minutes;
    return acc;
  }, { deepMinutes: 0, shallowMinutes: 0, adminMinutes: 0 });
}

function productionConsumption(entries) {
  let productionMinutes = 0;
  let consumptionMinutes = 0;
  let supportMinutes = 0;
  for (const entry of entries) {
    const minutes = Number(entry.durationMinutes || 0);
    if (PRODUCTION_ACTIVITY_TYPES.has(entry.activityType)) productionMinutes += minutes;
    else if (entry.activityType === 'research') consumptionMinutes += minutes;
    else supportMinutes += minutes;
  }
  const compared = productionMinutes + consumptionMinutes;
  return {
    productionHours: round1(productionMinutes / 60),
    consumptionHours: round1(consumptionMinutes / 60),
    supportHours: round1(supportMinutes / 60),
    productionPct: compared ? Math.round(productionMinutes / compared * 100) : 0,
    consumptionPct: compared ? Math.round(consumptionMinutes / compared * 100) : 0,
  };
}

function deepWorkMinutes(entries) {
  let minutes = 0;
  for (const entry of entries) {
    if (DEEP_ACTIVITY_TYPES.has(entry.activityType) && Number(entry.durationMinutes) >= 45) {
      minutes += Number(entry.durationMinutes || 0);
    }
  }
  return minutes;
}

function buildWeekByDay(entries, weekStartDate) {
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const days = names.map((day, index) => ({
    day,
    date: addDays(weekStartDate, index),
    composition: { deepMinutes: 0, shallowMinutes: 0, adminMinutes: 0 },
  }));
  const byDate = new Map(days.map((day) => [day.date, day.composition]));
  for (const entry of entries) {
    const composition = byDate.get(entry.date);
    if (!composition) continue;
    const minutes = Number(entry.durationMinutes || 0);
    if (DEEP_ACTIVITY_TYPES.has(entry.activityType)) composition.deepMinutes += minutes;
    else if (SHALLOW_ACTIVITY_TYPES.has(entry.activityType)) composition.shallowMinutes += minutes;
    else composition.adminMinutes += minutes;
  }
  return days.map(({ day, composition }) => ({
    day,
    deep: round1(composition.deepMinutes / 60),
    shallow: round1(composition.shallowMinutes / 60),
    admin: round1(composition.adminMinutes / 60),
  }));
}

function hydrateChallenge(challenge, entries, today) {
  if (!challenge) return null;
  const matches = entries.filter((entry) => (
    !entry.aggregation
    && entry.projectId === challenge.projectId
    && entry.date >= challenge.startDate
    && entry.date <= challenge.endDate
    && Number(entry.durationMinutes || 0) >= Number(challenge.minDurationMinutes || 0)
    && (!challenge.activityTypes?.length || challenge.activityTypes.includes(entry.activityType))
  ));
  return {
    ...challenge,
    progress: Math.min(Number(challenge.target || 0), matches.length),
    daysLeft: Math.max(0, daysUntil(challenge.endDate, today)),
  };
}

function rangeLabels(today) {
  const date = new Date(`${today}T12:00:00Z`);
  const month = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(date);
  const monthNumber = Number(today.slice(5, 7));
  return {
    week: `Week ${isoWeekNumber(today)}`,
    month,
    quarter: `Q${Math.floor((monthNumber - 1) / 3) + 1}`,
    year: today.slice(0, 4),
  };
}

function analyticsNote(deepRatio, target, actualHours, plannedHours) {
  const ratioDelta = Math.round((deepRatio - Number(target || 0)) * 100);
  const planDelta = round1(actualHours - plannedHours);
  const ratioText = ratioDelta >= 0
    ? `Deep work is ${ratioDelta} points above target.`
    : `Deep work is ${Math.abs(ratioDelta)} points below target.`;
  const planText = planDelta >= 0
    ? `Tracked time is ${formatHours(planDelta)} ahead of plan.`
    : `Tracked time is ${formatHours(Math.abs(planDelta))} below plan.`;
  return `${ratioText} ${planText}`;
}

function sumMinutes(entries) {
  return entries.reduce((sum, entry) => sum + Number(entry.durationMinutes || 0), 0);
}

function isoWeekNumber(dateValue) {
  const date = new Date(parseDateOnly(dateValue));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil((((date - yearStart) / DAY_MS) + 1) / 7);
}

function dayOfYear(dateValue) {
  const year = Number(dateValue.slice(0, 4));
  return Math.floor((parseDateOnly(dateValue) - Date.UTC(year, 0, 1)) / DAY_MS) + 1;
}

export async function acquireStoreLock(storePath) {
  const lockPath = `${storePath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`, 'utf8');
      return async () => {
        await handle.close().catch(() => undefined);
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
          await unlink(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      await new Promise((resolve) => setTimeout(resolve, 35));
    }
  }
  throw new Error('LifeOS data is busy. Try again in a moment.');
}

function round1(value) {
  return Math.round(Number(value || 0) * 10) / 10;
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

// Shared validation and derivation helpers for the management operations and
// command layer. They are the same rules the persisted model already enforces.
export {
  buildValidatedState,
  cleanHttpsUrl,
  cleanIdentifier,
  cleanReadingList,
  cleanReadingTags,
  cleanReadingText,
  cleanTaskNotes,
  cleanTaskPriority,
  cleanTaskTags,
  cleanTaskTitle,
  ensureCategory,
  entryTimestamp,
  filterEntries,
  normalizeReadingCandidate,
  rangeBounds,
  rangeLabels,
  requireOptionalDateOnly,
  requireOptionalTime,
  resolveNow,
  resolveProjectForEntry,
  taskDescendants,
  TASK_AUTHORITY,
};
