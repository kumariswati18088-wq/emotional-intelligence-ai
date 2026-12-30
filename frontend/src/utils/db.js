import { openDB } from "idb";

// All user-uploaded media (images, videos, documents) lives entirely in
// IndexedDB on the user's device. Nothing here is ever sent to the
// backend — the server only ever sees chat text.
const DB_NAME = "ei-companion-media";
const STORE_NAME = "attachments";
const TASK_STORE_NAME = "agentTasks";
const AGENT_FILE_STORE_NAME = "agentFiles";
const RUNTIME_ERROR_STORE_NAME = "runtimeErrors";
const REMINDER_STORE_NAME = "agentReminders";
const WORKFLOW_STORE_NAME = "agentWorkflows";
const WORKFLOW_RUN_STORE_NAME = "agentWorkflowRuns";

async function getDb() {
  return openDB(DB_NAME, 7, {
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
      if (!db.objectStoreNames.contains(RUNTIME_ERROR_STORE_NAME)) {
        db.createObjectStore(RUNTIME_ERROR_STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(REMINDER_STORE_NAME)) {
        db.createObjectStore(REMINDER_STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(WORKFLOW_STORE_NAME)) {
        db.createObjectStore(WORKFLOW_STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(WORKFLOW_RUN_STORE_NAME)) {
        db.createObjectStore(WORKFLOW_RUN_STORE_NAME, { keyPath: "id" });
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


// Privacy-conscious runtime diagnostics stay on this device.
export async function recordRuntimeError(error) {
  const db = await getDb();
  const message = String(error?.message || error?.reason || error?.type || "Unknown runtime error")
    .replace(/https?:\/\/[^\s)]+/gi, "[URL]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[EMAIL]")
    .slice(0, 500);
  const record = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    message,
    kind: String(error?.kind || "runtime").slice(0, 40),
    source: String(error?.source || "").replace(/https?:\/\/[^\s)]+/gi, "[URL]").slice(0, 180),
    line: Number.isFinite(Number(error?.line)) ? Number(error.line) : null,
    column: Number.isFinite(Number(error?.column)) ? Number(error.column) : null,
    createdAt: new Date().toISOString(),
  };
  await db.put(RUNTIME_ERROR_STORE_NAME, record);
  const all = await db.getAll(RUNTIME_ERROR_STORE_NAME);
  if (all.length > 30) {
    const oldest = all.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(0, all.length - 30);
    const tx = db.transaction(RUNTIME_ERROR_STORE_NAME, "readwrite");
    for (const item of oldest) tx.store.delete(item.id);
    await tx.done;
  }
  return record;
}
export async function listRuntimeErrors() {
  const db = await getDb();
  return (await db.getAll(RUNTIME_ERROR_STORE_NAME)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
export async function clearRuntimeErrors() {
  const db = await getDb();
  return db.clear(RUNTIME_ERROR_STORE_NAME);
}


// Device-local reminders. They are evaluated while Aura is open in this browser.
export async function saveAgentReminder(reminder) {
  const db = await getDb();
  await db.put(REMINDER_STORE_NAME, reminder);
  return reminder;
}
export async function listAgentReminders() {
  const db = await getDb();
  return (await db.getAll(REMINDER_STORE_NAME)).sort((a, b) => Number(a.nextAt) - Number(b.nextAt));
}
export async function getAgentReminder(id) {
  const db = await getDb();
  return db.get(REMINDER_STORE_NAME, id);
}
export async function deleteAgentReminder(id) {
  const db = await getDb();
  return db.delete(REMINDER_STORE_NAME, id);
}


// Local event-triggered workflows. Actions are notification-only; no external side effects.
export async function saveAgentWorkflow(workflow) {
  const db = await getDb();
  await db.put(WORKFLOW_STORE_NAME, workflow);
  return workflow;
}
export async function listAgentWorkflows() {
  const db = await getDb();
  return (await db.getAll(WORKFLOW_STORE_NAME)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
export async function getAgentWorkflow(id) {
  const db = await getDb();
  return db.get(WORKFLOW_STORE_NAME, id);
}
export async function deleteAgentWorkflow(id) {
  const db = await getDb();
  return db.delete(WORKFLOW_STORE_NAME, id);
}


// Local workflow execution journal. Retained on this device, capped at 50 runs.
export async function saveAgentWorkflowRun(run) {
  const db = await getDb();
  const record = { ...run, updatedAt: new Date().toISOString() };
  await db.put(WORKFLOW_RUN_STORE_NAME, record);
  const all = await db.getAll(WORKFLOW_RUN_STORE_NAME);
  if (all.length > 50) {
    const oldest = all.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt))).slice(0, all.length - 50);
    const tx = db.transaction(WORKFLOW_RUN_STORE_NAME, "readwrite");
    for (const item of oldest) tx.store.delete(item.id);
    await tx.done;
  }
  return record;
}
export async function getAgentWorkflowRun(id) {
  const db = await getDb();
  return db.get(WORKFLOW_RUN_STORE_NAME, id);
}
export async function listAgentWorkflowRuns(workflowId) {
  const db = await getDb();
  const runs = await db.getAll(WORKFLOW_RUN_STORE_NAME);
  return runs.filter((run) => !workflowId || run.workflowId === workflowId).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}
