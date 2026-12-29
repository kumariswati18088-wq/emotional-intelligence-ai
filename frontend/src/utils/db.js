import { openDB } from "idb";

// All user-uploaded media (images, videos, documents) lives entirely in
// IndexedDB on the user's device. Nothing here is ever sent to the
// backend — the server only ever sees chat text.
const DB_NAME = "ei-companion-media";
const STORE_NAME = "attachments";
const TASK_STORE_NAME = "agentTasks";
const AGENT_FILE_STORE_NAME = "agentFiles";

async function getDb() {
  return openDB(DB_NAME, 3, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(TASK_STORE_NAME)) {
        db.createObjectStore(TASK_STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(AGENT_FILE_STORE_NAME)) {
        db.createObjectStore(AGENT_FILE_STORE_NAME, { keyPath: "name" });
      }
    },
  });
}

export async function saveAttachment(file) {
  const db = await getDb();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    id,
    name: file.name,
    type: file.type,
    size: file.size,
    blob: file,
    createdAt: new Date().toISOString(),
  };
  await db.put(STORE_NAME, record);
  return record;
}

export async function getAttachment(id) {
  const db = await getDb();
  return db.get(STORE_NAME, id);
}

export async function listAttachments() {
  const db = await getDb();
  return db.getAll(STORE_NAME);
}

export async function deleteAttachment(id) {
  const db = await getDb();
  return db.delete(STORE_NAME, id);
}

export function attachmentUrl(record) {
  return URL.createObjectURL(record.blob);
}


// Agent task journal is stored on this browser/device only (no paid database).
export async function saveAgentTask(task) {
  const db = await getDb();
  const record = { ...task, updatedAt: new Date().toISOString() };
  await db.put(TASK_STORE_NAME, record);
  return record;
}

export async function getAgentTask(id) {
  const db = await getDb();
  return db.get(TASK_STORE_NAME, id);
}

export async function listAgentTasks() {
  const db = await getDb();
  const tasks = await db.getAll(TASK_STORE_NAME);
  return tasks.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

export async function updateAgentTask(id, updates) {
  const db = await getDb();
  const current = await db.get(TASK_STORE_NAME, id);
  if (!current) return null;
  const record = { ...current, ...updates, updatedAt: new Date().toISOString() };
  await db.put(TASK_STORE_NAME, record);
  return record;
}


// Text-only agent workspace, stored locally in this browser.
const MAX_AGENT_FILE_BYTES = 1024 * 1024;
function normalizeAgentFileName(name) {
  const value = String(name || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value) || value === '.' || value === '..') throw new Error('Use a simple file name (letters, numbers, dot, dash, underscore; max 80 characters).');
  return value;
}
export async function saveAgentFile(name, content) {
  const safeName = normalizeAgentFileName(name);
  const text = String(content ?? '');
  const size = new Blob([text]).size;
  if (size > MAX_AGENT_FILE_BYTES) throw new Error('Text files are limited to 1 MB.');
  const db = await getDb();
  const record = { name: safeName, content: text, size, updatedAt: new Date().toISOString() };
  await db.put(AGENT_FILE_STORE_NAME, record);
  return record;
}
export async function getAgentFile(name) {
  const db = await getDb();
  return db.get(AGENT_FILE_STORE_NAME, normalizeAgentFileName(name));
}
export async function listAgentFiles() {
  const db = await getDb();
  return db.getAll(AGENT_FILE_STORE_NAME);
}
export async function deleteAgentFile(name) {
  const db = await getDb();
  return db.delete(AGENT_FILE_STORE_NAME, normalizeAgentFileName(name));
}
