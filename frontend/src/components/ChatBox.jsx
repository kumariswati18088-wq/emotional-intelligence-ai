import React, { useEffect, useRef, useState } from "react";
import { api } from "../utils/api";
import { saveAttachment, attachmentUrl, saveAgentTask, getAgentTask, listAgentTasks, updateAgentTask, saveAgentFile, getAgentFile, listAgentFiles, deleteAgentFile, listRuntimeErrors, clearRuntimeErrors, saveAgentReminder, listAgentReminders, deleteAgentReminder, saveAgentWorkflow, listAgentWorkflows, deleteAgentWorkflow, saveAgentWorkflowRun, listAgentWorkflowRuns } from "../utils/db";

const ADMIN_TRIGGER_HINT_LENGTH = 20;
const MAX_HISTORY_MESSAGES = 50;

function runCodeInSandbox(source, timeoutMs = 2000, testMode = false) {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined") return reject(new Error("Browser sandbox is unavailable."));
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;width:1px;height:1px;left:-10px;top:-10px;opacity:0;pointer-events:none";
    const token = "aura-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    const safeSource = String(source || "").slice(0, 20000);
    const testHarness = testMode ? `\nconst __tests = [];\nconst test = (name, fn) => __tests.push({ name: String(name || "Unnamed test"), fn });\nconst it = test;\nconst assert = { ok: (value, message) => { if (!value) throw new Error(message || "Expected a truthy value"); }, equal: (actual, expected, message) => { if (actual !== expected) throw new Error(message || ("Expected " + format(expected) + " but received " + format(actual))); }, strictEqual: (actual, expected, message) => { if (actual !== expected) throw new Error(message || "Values are not strictly equal"); }, deepEqual: (actual, expected, message) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(message || ("Expected " + format(expected) + " but received " + format(actual))); }, throws: (fn, message) => { let didThrow = false; try { fn(); } catch { didThrow = true; } if (!didThrow) throw new Error(message || "Expected function to throw"); } };\n` : "";
    const script = `
      (() => {
        const token = ${JSON.stringify(token)};
        const logs = [];
        const send = (type, value) => parent.postMessage({ __auraSandbox: token, type, value }, "*");
        const format = (value) => {
          try { return typeof value === "string" ? value : JSON.stringify(value); }
          catch { return String(value); }
        };
        const output = (level, args) => logs.push(level + ": " + args.map(format).join(" "));
        console = { log: (...args) => output("log", args), info: (...args) => output("info", args), warn: (...args) => output("warn", args), error: (...args) => output("error", args) };
        try {
          Promise.resolve((async () => {
            ${testHarness}
            ${safeSource}
            ${testMode ? `const __results = []; for (const item of __tests) { try { await item.fn(); __results.push({ name: item.name, status: "passed" }); } catch (error) { __results.push({ name: item.name, status: "failed", error: String(error && error.message || error) }); } } return { tests: __results, passed: __results.filter((item) => item.status === "passed").length, failed: __results.filter((item) => item.status === "failed").length, total: __results.length };` : ""}
          })()).then((value) => send("done", { logs, result: value === undefined ? "undefined" : format(value) }))
            .catch((error) => send("error", { logs, error: String(error && error.stack || error) }));
        } catch (error) {
          send("error", { logs, error: String(error && error.stack || error) });
        }
      })();
    `;
    frame.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; connect-src \'none\'; img-src data:; style-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'"><script>' + script.replace(/<\/script/gi, '<\\/script') + '</script>';
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      frame.remove();
    };
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow || event.data?.__auraSandbox !== token) return;
      const data = event.data;
      cleanup();
      if (data.type === "error") reject(new Error(data.value?.error || "Sandbox execution failed."));
      else resolve(data.value || {});
    };
    window.addEventListener("message", onMessage);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Execution timed out after " + timeoutMs + " ms. The isolated frame was terminated."));
    }, timeoutMs);
    document.body.appendChild(frame);
  });
}

export default function ChatBox({
  token,
  language,
  voice,
  onAiSpeech,
  onAdminUnlock,
  onLiveCall,
  onThinkingChange,
}) {
  const [messages, setMessages] = useState([
    {
      role: "assistant",
      text: "Hi, I'm here to listen. How are you feeling today?",
    },
  ]);

  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [attachments, setAttachments] = useState([]);

  const scrollRef = useRef(null);
  const imageInputRef = useRef(null);
  const videoInputRef = useRef(null);
  const docInputRef = useRef(null);
  const pdfInputRef = useRef(null);
  const genericFileRef = useRef(null);
  const textareaRef = useRef(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [emojiMenuOpen, setEmojiMenuOpen] = useState(false);
  const recognitionRef = useRef(null);
  const [listening, setListening] = useState(false);
  const [audioReply, setAudioReply] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const composerRef = useRef(null);

  useEffect(() => {
    let busy = false;
    const checkReminders = async () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const reminders = await listAgentReminders();
        const now = Date.now();
        for (const reminder of reminders) {
          if (reminder.status !== "active" || Number(reminder.nextAt) > now) continue;
          if ("Notification" in window && Notification.permission === "granted") {
            try { new Notification("Aura reminder", { body: reminder.message, tag: "aura-" + reminder.id }); } catch {}
          }
          setMessages((prev) => [...prev, { role: "assistant", text: "⏰ Reminder: " + reminder.message, agent: true }].slice(-MAX_HISTORY_MESSAGES));
          await fireWorkflowEvent("reminder-due", reminder.message);
          if (reminder.repeat === "daily") {
            await saveAgentReminder({ ...reminder, nextAt: Number(reminder.nextAt) + 86400000, lastFiredAt: now });
          } else {
            await saveAgentReminder({ ...reminder, status: "completed", lastFiredAt: now });
          }
        }
      } catch (error) {
        console.warn("Aura reminder check failed:", error);
      } finally { busy = false; }
    };
    checkReminders();
    const timer = window.setInterval(checkReminders, 15000);
    document.addEventListener("visibilitychange", checkReminders);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", checkReminders);
    };
  }, []);

  useEffect(() => {
    const keepComposerVisible = () => {
      if (document.activeElement?.matches?.("textarea")) {
        window.setTimeout(() => document.activeElement?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), 80);
      }
    };
    window.addEventListener("resize", keepComposerVisible);
    window.visualViewport?.addEventListener("resize", keepComposerVisible);
    return () => {
      window.removeEventListener("resize", keepComposerVisible);
      window.visualViewport?.removeEventListener("resize", keepComposerVisible);
    };
  }, []);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 144) + "px";
    }
  }, [input]);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages, attachments]);

  async function fireWorkflowEvent(event, eventText = "") {
    try {
      const workflows = await listAgentWorkflows();
      const recentRuns = await listAgentWorkflowRuns();
      const matches = workflows.filter((item) => item.enabled && item.event === event && (!item.condition || (item.condition.type === "contains" && String(eventText).toLowerCase().includes(item.condition.value.toLowerCase()))));
      for (const workflow of matches) {
        const steps = Array.isArray(workflow.steps) ? workflow.steps : [{ message: workflow.message }];
        if (!steps.length) continue;
        const fingerprint = String(event) + "|" + String(eventText).trim().toLowerCase().slice(0, 300);
        const duplicate = recentRuns.find((run) => run.workflowId === workflow.id && run.fingerprint === fingerprint && Date.now() - Date.parse(run.startedAt || 0) < 60000);
        if (duplicate) continue;
        const now = new Date().toISOString();
        const runId = "wrun-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
        const status = steps.length > 1 ? "awaiting-approval" : "completed";
        const run = { id: runId, workflowId: workflow.id, event, eventText: String(eventText).slice(0, 300), fingerprint, status, stepIndex: 0, totalSteps: steps.length, startedAt: now, updatedAt: now, history: [{ stepIndex: 0, status: "shown", at: now }] };
        await saveAgentWorkflowRun(run);
        await saveAgentWorkflow({ ...workflow, currentStep: 0, runStatus: status, activeRunId: runId, lastTriggeredAt: now });
        const text = "⚙️ Workflow triggered (" + event + ")\nStep 1/" + steps.length + ": " + steps[0].message + (steps.length > 1 ? "\n\nCheckpoint: review this step, then use /workflow-continue " + workflow.id + " to approve and continue." : "\n\nWorkflow completed.");
        setMessages((prev) => [...prev, { role: "assistant", text, agent: true }].slice(-MAX_HISTORY_MESSAGES));
        if ("Notification" in window && Notification.permission === "granted") {
          try { new Notification("Aura workflow", { body: steps[0].message, tag: workflow.id + "-" + runId }); } catch {}
        }
      }
    } catch (error) {
      console.warn("Aura workflow trigger failed:", error);
    }
  }

  async function handleFilePick(e, kind) {
    const files = Array.from(e.target.files || []);

    for (const file of files) {
      const currentBytes = attachments.reduce((total, item) => total + (item.size || 0), 0);
      if (file.size > 8 * 1024 * 1024 || currentBytes + file.size > 8 * 1024 * 1024) {
        setVoiceError("Keep the total attachments in one message under 8 MB so Aura can receive them.");
        continue;
      }

      try {
        const record = await saveAttachment(file);
        setAttachments((prev) => [
          ...prev,
          {
            ...record,
            kind,
            url: attachmentUrl(record),
          },
        ]);
        setVoiceError("");
      } catch (error) {
        setVoiceError(error?.message || "Could not load that file. Please try another file.");
      }
    }

    e.target.value = "";
  }

  function toggleVoiceInput() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceError("Voice input is not supported by this browser. Try Chrome on Android.");
      return;
    }
    if (recognitionRef.current && listening) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }
    setVoiceError("");
    const recognition = new SpeechRecognition();
    recognition.lang = ({
      hi: "hi-IN", en: "en-US", bn: "bn-IN", ta: "ta-IN",
      te: "te-IN", mr: "mr-IN", gu: "gu-IN", pa: "pa-IN",
      ur: "ur-IN", kn: "kn-IN", ml: "ml-IN", or: "or-IN",
    })[language] || language || "en-US";
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results)
        .map((result) => result[0]?.transcript || "")
        .join(" ").trim();
      if (transcript) setInput(transcript);
    };
    recognition.onerror = (event) => {
      setVoiceError(event.error === "not-allowed"
        ? "Allow microphone access in your browser to use voice input."
        : "Voice input stopped. Please try again.");
      setListening(false);
    };
    recognition.onend = () => setListening(false);
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setListening(true);
    } catch {
      setListening(false);
      setVoiceError("Could not start voice input. Please try again.");
    }
  }

  function removeAttachment(id) {
    setAttachments((prev) =>
      prev.filter((a) => a.id !== id)
    );
  }

  async function handleSend(e) {
    e?.preventDefault?.();
    if (sendingRef.current) return;

    const trimmed = input.trim();

    if (!trimmed && attachments.length === 0) {
      return;
    }

    // Lock immediately so rapid taps cannot queue duplicate requests.
    sendingRef.current = true;
    setSending(true);
    onThinkingChange?.(true);

    // Keep the existing admin trigger, but do not let its verification delay
    // ordinary short messages like "Hi". Check it in the background.
    if (trimmed.length <= ADMIN_TRIGGER_HINT_LENGTH && trimmed.length > 0) {
      api.adminVerify(trimmed).then(({ adminToken }) => {
        if (adminToken) onAdminUnlock(adminToken);
      }).catch(() => {});
    }

    setInput("");
    let encodedAttachments;
    try {
      encodedAttachments = await Promise.all(attachments.map(async (a) => {
        const blob = a.blob;
        if (!blob || blob.size > 8 * 1024 * 1024) {
          throw new Error("Each attachment must be smaller than 8 MB to send to Aura.");
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return {
          name: a.name,
          kind: a.kind,
          type: a.type || blob.type || "application/octet-stream",
          size: blob.size,
          data: btoa(binary),
          url: a.url,
        };
      }));
    } catch (err) {
      setVoiceError(err?.message || "Could not prepare the attachment. Please try again.");
      sendingRef.current = false;
      setSending(false);
      onThinkingChange?.(false);
      return;
    }

    const userMessage = {
      role: "user",
      text: trimmed || "(shared an attachment)",
      attachments: encodedAttachments,
    };

    // IMPORTANT:
    // Build the conversation including the NEW user message.
    const conversationWithUser = [
      ...messages,
      userMessage,
    ];

    // Keep only the latest 50 messages.
    const history = conversationWithUser
      .slice(-MAX_HISTORY_MESSAGES)
      .map((m) => ({
        role: m.role,
        text: m.text,
      }));

    // Show user's message immediately.
    setMessages((prev) => [
      ...prev,
      userMessage,
    ]);

    setAttachments([]);

    try {
      if (/^\/files\s*$/i.test(trimmed)) {
        const files = await listAgentFiles();
        const fileText = files.length ? files.map((file, index) => (index + 1) + ". " + file.name + " (" + file.size + " bytes)").join("\n") : "No workspace files yet. Create one with /file-write filename.txt | your content";
        setMessages((prev) => [...prev, { role: "assistant", text: "🗂️ Aura local workspace\n" + fileText + "\n\nFiles stay in this browser/device.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const fileWriteMatch = trimmed.match(/^\/file-write\s+([^|]+)\|([\s\S]*)$/i);
      if (fileWriteMatch) {
        const file = await saveAgentFile(fileWriteMatch[1].trim(), fileWriteMatch[2].trimStart());
        setMessages((prev) => [...prev, { role: "assistant", text: "Saved " + file.name + " (" + file.size + " bytes) in Aura's local workspace. Use /file-read " + file.name + " to view it.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const fileReadMatch = trimmed.match(/^\/file-read\s+([^\s]+)\s*$/i);
      if (fileReadMatch) {
        const file = await getAgentFile(fileReadMatch[1]);
        setMessages((prev) => [...prev, { role: "assistant", text: file ? "📄 " + file.name + "\n\n" + file.content : "File not found. Use /files to list saved files.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const fileDeleteMatch = trimmed.match(/^\/file-delete\s+([^\s]+)\s+CONFIRM\s*$/i);
      if (fileDeleteMatch) {
        await deleteAgentFile(fileDeleteMatch[1]);
        setMessages((prev) => [...prev, { role: "assistant", text: "Deleted " + fileDeleteMatch[1] + " from this device's local workspace.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const fileExportMatch = trimmed.match(/^\/file-export\s+([^\s]+)\s*$/i);
      if (fileExportMatch) {
        const file = await getAgentFile(fileExportMatch[1]);
        if (!file) {
          setMessages((prev) => [...prev, { role: "assistant", text: "File not found. Use /files to list saved files.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
          return;
        }
        const blob = new Blob([file.content], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = file.name;
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setMessages((prev) => [...prev, { role: "assistant", text: "Export requested for " + file.name + ".", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const planMatch = trimmed.match(/^\/(?:plan|task)\s+([\s\S]+)$/i);
      if (planMatch) {
        const goal = planMatch[1].trim();
        const planned = await api.agentPlan(token, goal, language);
        const savedTask = await saveAgentTask({ id: planned.task.id, goal: planned.task.goal, plan: { ...planned.plan, steps: planned.plan.steps.map((step) => ({ ...step, status: "pending" })) }, status: "planned", createdAt: planned.task.createdAt });
        const stepsText = savedTask.plan.steps.map((step, index) => (index + 1) + ". " + step.title + " [" + step.tool + "]" + (step.requiresApproval ? " — approval required" : "") + " — " + (step.status || "pending") + "\n   " + step.detail).join("\n");
        setMessages((prev) => [...prev, { role: "assistant", text: "🧭 Aura task saved on this device\nTask ID: " + savedTask.id + "\n\n" + savedTask.plan.summary + "\n\n" + stepsText + "\n\nStatus: " + savedTask.status + ". Use /resume " + savedTask.id + " to reopen this plan later. Planning only — no external action was performed.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      if (/^\/tasks\s*$/i.test(trimmed)) {
        const tasks = await listAgentTasks();
        const taskText = tasks.length ? tasks.slice(0, 12).map((task, index) => (index + 1) + ". " + task.goal + "\n   ID: " + task.id + " | Status: " + (task.status || "planned")).join("\n\n") : "No saved tasks on this device yet. Create one with /plan followed by your goal.";
        setMessages((prev) => [...prev, { role: "assistant", text: "📚 Saved Aura tasks (this device)\n\n" + taskText, agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const doneMatch = trimmed.match(/^\/done\s+([a-z0-9-]+)\s+(\d+)\s*$/i);
      if (doneMatch) {
        const task = await getAgentTask(doneMatch[1]);
        const stepNumber = Number(doneMatch[2]);
        if (!task || stepNumber < 1 || stepNumber > task.plan.steps.length) {
          setMessages((prev) => [...prev, { role: "assistant", text: "Task or step not found. Use /tasks, then /resume followed by the task ID.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
          return;
        }
        const steps = task.plan.steps.map((step, index) => index === stepNumber - 1 ? { ...step, status: "completed" } : step);
        const status = steps.every((step) => step.status === "completed") ? "completed" : "in_progress";
        await updateAgentTask(task.id, { plan: { ...task.plan, steps }, status });
        if (status === "completed") await fireWorkflowEvent("task-completed", task.goal || "");
        setMessages((prev) => [...prev, { role: "assistant", text: "Marked step " + stepNumber + " as completed. Task status: " + status + ". Use /resume " + task.id + " to see progress.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const resumeMatch = trimmed.match(/^\/resume\s+([a-z0-9-]+)\s*$/i);
      if (resumeMatch) {
        const task = await getAgentTask(resumeMatch[1]);
        if (!task) {
          setMessages((prev) => [...prev, { role: "assistant", text: "I couldn’t find that task in this browser’s local task journal. Use /tasks to see saved task IDs.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
          return;
        }
        const stepsText = task.plan.steps.map((step, index) => (index + 1) + ". " + step.title + " [" + step.tool + "]" + (step.requiresApproval ? " — approval required" : "") + "\n   " + step.detail).join("\n");
        setMessages((prev) => [...prev, { role: "assistant", text: "↻ Resumed saved task\n" + task.goal + "\n\n" + task.plan.summary + "\n\n" + stepsText + "\n\nStatus: " + (task.status || "planned") + ". This restores the saved plan; it does not automatically run unfinished steps.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const workflowMatch = trimmed.match(/^\\/workflow\\s+(task-completed|reminder-due)\\s*\\|\\s*([\\s\\S]+)$/i);
      if (workflowMatch) {
        const event = workflowMatch[1].toLowerCase();
        const parts = workflowMatch[2].split(";").map((step) => step.trim()).filter(Boolean);
        let condition = null;
        if (parts[0]?.toLowerCase().startsWith("when=contains:")) {
          const value = parts.shift().slice("when=contains:".length).trim();
          if (!value || value.length > 100) throw new Error("Condition keyword must be 1–100 characters.");
          condition = { type: "contains", value };
        }
        const steps = parts;
        if (!steps.length || steps.length > 5 || steps.some((step) => step.length > 300)) throw new Error("Add 1–5 steps, each up to 300 characters. Optional first part: when=contains:keyword");
        const workflow = { id: "wf-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7), event, condition, action: "notify-sequence", steps: steps.map((message) => ({ message })), currentStep: -1, runStatus: "idle", enabled: true, createdAt: new Date().toISOString() };
        await saveAgentWorkflow(workflow);
        setMessages((prev) => [...prev, { role: "assistant", text: "⚙️ Conditional workflow saved. Trigger: " + event + (condition ? "\\nCondition: event text contains '" + condition.value + "'" : "\\nCondition: any matching event") + "\\n" + steps.map((step, index) => (index + 1) + ". " + step).join("\n") + "\\n\nEach step pauses for your approval. Actions are local messages/notifications only.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      if (/^\/workflows\s*$/i.test(trimmed)) {
        const workflows = await listAgentWorkflows();
        const listing = workflows.length ? workflows.map((item, index) => (index + 1) + ". " + item.event + " → " + (item.steps || [{ message: item.message || "No steps" }]).map((step) => step.message).join(" → ") + (item.condition ? " | when contains: " + item.condition.value : "") + "\n   ID: " + item.id + " | " + (item.enabled ? "enabled" : "disabled") + " | " + (item.runStatus || "idle")).join("\n\n") : "No workflows yet.";
        setMessages((prev) => [...prev, { role: "assistant", text: "⚙️ Local workflows\n\n" + listing + "\n\nContinue an approved step with /workflow-continue WORKFLOW_ID. Delete with /workflow-delete WORKFLOW_ID.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const workflowHistoryMatch = trimmed.match(/^\/workflow-history(?:\s+([a-z0-9-]+))?\s*$/i);
      if (workflowHistoryMatch) {
        const runs = await listAgentWorkflowRuns(workflowHistoryMatch[1]);
        const listing = runs.slice(0, 20).map((run, index) => (index + 1) + ". " + run.workflowId + " | " + run.event + " | " + run.status + " | step " + (Number(run.stepIndex || 0) + 1) + "/" + run.totalSteps + "\n   Run: " + run.id + " | " + new Date(run.startedAt).toLocaleString() + (run.error ? "\n   Error: " + run.error : "")).join("\n\n");
        setMessages((prev) => [...prev, { role: "assistant", text: "🧾 Workflow execution history (latest 20)\n\n" + (listing || "No workflow runs recorded yet.") + "\n\nHistory is stored on this device; up to 50 runs are retained.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const continueWorkflowMatch = trimmed.match(/^\/workflow-continue\s+([a-z0-9-]+)\s*$/i);
      if (continueWorkflowMatch) {
        const workflows = await listAgentWorkflows();
        const workflow = workflows.find((item) => item.id === continueWorkflowMatch[1]);
        if (!workflow) throw new Error("Workflow not found. Use /workflows to see IDs.");
        const steps = Array.isArray(workflow.steps) ? workflow.steps : [{ message: workflow.message || "Legacy workflow step" }];
        if (workflow.runStatus !== "awaiting-approval" && workflow.runStatus !== "awaiting-final-approval") throw new Error("This workflow is not waiting for an approval checkpoint.");
        const allRuns = await listAgentWorkflowRuns();
        const run = allRuns.find((item) => item.id === workflow.activeRunId);
        const nextIndex = Number(workflow.currentStep || 0) + 1;
        const now = new Date().toISOString();
        if (nextIndex >= steps.length) {
          await saveAgentWorkflow({ ...workflow, runStatus: "completed", completedAt: now });
          if (run) await saveAgentWorkflowRun({ ...run, status: "completed", stepIndex: steps.length - 1, history: [...(run.history || []), { stepIndex: steps.length - 1, status: "approved-complete", at: now }] });
          setMessages((prev) => [...prev, { role: "assistant", text: "✅ Workflow " + workflow.id + " completed. All " + steps.length + " steps were approved.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
          return;
        }
        const nextStatus = nextIndex === steps.length - 1 ? "awaiting-final-approval" : "awaiting-approval";
        await saveAgentWorkflow({ ...workflow, currentStep: nextIndex, runStatus: nextStatus });
        if (run) await saveAgentWorkflowRun({ ...run, status: nextStatus, stepIndex: nextIndex, history: [...(run.history || []), { stepIndex: nextIndex, status: "approved-and-shown", at: now }] });
        setMessages((prev) => [...prev, { role: "assistant", text: "⚙️ Workflow checkpoint " + (nextIndex + 1) + "/" + steps.length + "\n" + steps[nextIndex].message + "\n\nReview this step. Use /workflow-continue " + workflow.id + " to approve and proceed.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const deleteWorkflowMatch = trimmed.match(/^\/workflow-delete\s+([a-z0-9-]+)\s*$/i);
      if (deleteWorkflowMatch) {
        const workflows = await listAgentWorkflows();
        const found = workflows.find((item) => item.id === deleteWorkflowMatch[1]);
        if (!found) throw new Error("Workflow not found. Use /workflows to see IDs.");
        await deleteAgentWorkflow(found.id);
        setMessages((prev) => [...prev, { role: "assistant", text: "Deleted workflow: " + found.id, agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const reminderMatch = trimmed.match(/^\/remind\s+([^|]+)\|\s*([\s\S]+)$/i);
      if (reminderMatch) {
        const schedule = reminderMatch[1].trim();
        const message = reminderMatch[2].trim();
        if (!message || message.length > 300) throw new Error("Reminder text must be 1–300 characters.");
        let nextAt;
        let repeat = "once";
        const relative = schedule.match(/^in\s+(\d+)\s*(m|min|minutes?|h|hours?|d|days?)$/i);
        const daily = schedule.match(/^daily\s+(\d{1,2}):(\d{2})$/i);
        if (relative) {
          const amount = Number(relative[1]), unit = relative[2].toLowerCase();
          if (amount < 1 || amount > 365) throw new Error("Choose a reminder interval from 1 to 365 units.");
          nextAt = Date.now() + amount * (unit.startsWith("h") ? 3600000 : unit.startsWith("d") ? 86400000 : 60000);
        } else if (daily) {
          const hours = Number(daily[1]), minutes = Number(daily[2]);
          if (hours > 23 || minutes > 59) throw new Error("Use a valid 24-hour time, e.g. daily 09:30.");
          const date = new Date(); date.setHours(hours, minutes, 0, 0);
          if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
          nextAt = date.getTime(); repeat = "daily";
        } else throw new Error("Use /remind in 10m | message, or /remind daily 09:30 | message.");
        if ("Notification" in window && Notification.permission === "default") {
          try { await Notification.requestPermission(); } catch {}
        }
        const reminder = { id: "rem-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7), message, nextAt, repeat, status: "active", createdAt: new Date().toISOString() };
        await saveAgentReminder(reminder);
        setMessages((prev) => [...prev, { role: "assistant", text: "⏰ Reminder saved on this device. " + message + "\nNext: " + new Date(nextAt).toLocaleString() + (repeat === "daily" ? " (daily)" : " (once)") + "\nAura checks reminders while this page is open.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      if (/^\/reminders\s*$/i.test(trimmed)) {
        const reminders = (await listAgentReminders()).filter((item) => item.status === "active");
        const listing = reminders.length ? reminders.map((item, index) => (index + 1) + ". " + item.message + "\n   ID: " + item.id + " | " + new Date(item.nextAt).toLocaleString() + " | " + item.repeat).join("\n\n") : "No active reminders.";
        setMessages((prev) => [...prev, { role: "assistant", text: "📅 Aura reminders (this device)\n\n" + listing + "\n\nCancel with /remind-cancel REMINDER_ID.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const cancelReminderMatch = trimmed.match(/^\/remind-cancel\s+([a-z0-9-]+)\s*$/i);
      if (cancelReminderMatch) {
        const reminders = await listAgentReminders();
        const found = reminders.find((item) => item.id === cancelReminderMatch[1] && item.status === "active");
        if (!found) throw new Error("Active reminder not found. Use /reminders to see IDs.");
        await deleteAgentReminder(found.id);
        setMessages((prev) => [...prev, { role: "assistant", text: "Cancelled reminder: " + found.message, agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const errorsMatch = trimmed.match(/^\/errors(?:\s+(clear))?\s*$/i);
      if (errorsMatch) {
        if (errorsMatch[1]) {
          await clearRuntimeErrors();
          setMessages((prev) => [...prev, { role: "assistant", text: "Cleared Aura's locally stored runtime diagnostic history on this device.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
          return;
        }
        const errors = await listRuntimeErrors();
        const report = errors.length
          ? errors.slice(0, 20).map((item, index) => (index + 1) + ". [" + item.kind + "] " + item.message + "\n   " + item.createdAt + (item.source ? "\n   Source: " + item.source : "") + (item.line ? ":" + item.line : "")).join("\n\n")
          : "No captured runtime errors on this device.";
        setMessages((prev) => [...prev, { role: "assistant", text: "🩺 Aura runtime diagnostics (device-local)\n\n" + report + "\n\nUse /recover to get safe troubleshooting suggestions, or /errors clear to erase this local history.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      if (/^\/recover\s*$/i.test(trimmed)) {
        const errors = await listRuntimeErrors();
        if (!errors.length) {
          setMessages((prev) => [...prev, { role: "assistant", text: "No saved runtime errors to analyze. If Aura shows an issue, try reproducing it and then use /errors.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
          return;
        }
        const diagnosticText = errors.slice(0, 15).map((item) => item.kind + ": " + item.message + (item.source ? " | " + item.source : "") + " | " + item.createdAt).join("\n");
        const recovery = await api.agentExecute(token, "runtime_recovery", diagnosticText, language);
        setMessages((prev) => [...prev, { role: "assistant", text: "🛠️ Runtime recovery analysis\n\n" + (typeof recovery.output === "string" ? recovery.output : JSON.stringify(recovery.output, null, 2)) + "\n\nThis is advice only. Aura has not automatically changed files or settings.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const depsMatch = trimmed.match(/^\/deps(?:\s+([\s\S]+))?$/i);
      if (depsMatch) {
        const allFiles = await listAgentFiles();
        const requestedNames = depsMatch[1] ? depsMatch[1].split(",").map((name) => name.trim()).filter(Boolean) : null;
        const selected = requestedNames
          ? requestedNames.map((name) => allFiles.find((file) => file.name === name)).filter(Boolean)
          : allFiles.filter((file) => /package\.json$/i.test(file.name) || /\.(?:[cm]?js|jsx|ts|tsx)$/i.test(file.name)).slice(0, 12);
        if (!selected.length) throw new Error("No matching local workspace files found. Save package.json and source files first, or use /files.");
        if (requestedNames && selected.length !== requestedNames.length) throw new Error("One or more requested files were not found. Check exact names with /files.");
        if (selected.length > 12) throw new Error("Dependency audit accepts up to 12 files.");
        const payload = selected.map((file) => ({ name: file.name, content: file.content }));
        if (JSON.stringify(payload).length > 30000) throw new Error("Selected files exceed the 30,000-character dependency audit limit. Choose fewer or smaller files.");
        const result = await api.agentExecute(token, "dependency_audit", JSON.stringify(payload), language);
        const report = result.output || {};
        const manifests = (report.manifests || []).map((item) => item.file + " — " + (item.packageName || "unnamed") + (item.version ? " v" + item.version : "") + " (" + item.dependencies + " dependencies)").join("\n");
        const findings = (report.findings || []).length
          ? report.findings.map((item, index) => (index + 1) + ". [" + String(item.severity || "info").toUpperCase() + "] " + item.title + (item.file ? " (" + item.file + ")" : "") + "\n" + item.detail).join("\n\n")
          : "No dependency issues detected by the supplied-file checks.";
        setMessages((prev) => [...prev, { role: "assistant", text: "📦 Aura dependency & integration audit\n\nManifests:\n" + (manifests || "No package manifests supplied.") + "\n\nSource files checked:\n" + ((report.sourceFilesChecked || []).join(", ") || "None") + "\n\nFindings:\n" + findings + "\n\nLimitations:\n- " + (report.limitations || []).join("\n- ") + "\n\nNo packages were installed, no files were changed, and no build or runtime tests were performed.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const qaMatch = trimmed.match(/^\/qa(?:\s+([\s\S]+))?$/i);
      if (qaMatch) {
        const allFiles = await listAgentFiles();
        const requestedNames = qaMatch[1] ? qaMatch[1].split(",").map((name) => name.trim()).filter(Boolean) : null;
        const selected = requestedNames
          ? requestedNames.map((name) => allFiles.find((file) => file.name === name)).filter(Boolean)
          : allFiles.slice().sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))).slice(0, 8);
        if (!selected.length) throw new Error(requestedNames ? "None of those files were found. Use /files to check exact names." : "No local workspace files found. Save files first with /file-write or /code.");
        if (requestedNames && selected.length !== requestedNames.length) throw new Error("One or more requested files were not found. Check names with /files.");
        if (selected.length > 8) throw new Error("Project QA accepts up to 8 files. Choose a smaller list, for example /qa api.js,ChatBox.jsx.");
        if (selected.some((file) => file.content.length > 4500)) throw new Error("Each file must be 4,500 characters or fewer for this QA run. Select smaller files or split the source.");
        const totalChars = selected.reduce((sum, file) => sum + file.content.length, 0);
        if (totalChars > 24000) throw new Error("Selected files exceed the 24,000-character QA limit. Run /qa with fewer filenames.");
        const result = await api.agentExecute(token, "project_qa", JSON.stringify(selected.map((file) => ({ name: file.name, content: file.content }))), language);
        const report = result.output || {};
        const staticText = Array.isArray(report.staticReports) && report.staticReports.length
          ? report.staticReports.map((entry) => entry.fileName + ": " + (entry.findings?.length ? entry.findings.map((finding) => "[" + String(finding.severity || "info").toUpperCase() + "] " + finding.title + " — " + finding.detail).join("; ") : "No heuristic patterns flagged.")).join("\\n\\n")
          : "No static findings returned.";
        const issuesText = Array.isArray(report.crossFileIssues) && report.crossFileIssues.length
          ? report.crossFileIssues.map((issue, index) => (index + 1) + ". [" + String(issue.severity || "info").toUpperCase() + "] " + issue.title + "\\nFiles: " + (issue.files || []).join(", ") + "\\n" + issue.detail + (issue.suggestion ? "\\nSuggestion: " + issue.suggestion : "")).join("\\n\\n")
          : "No cross-file issues were returned.";
        const notesText = Array.isArray(report.perFileNotes) && report.perFileNotes.length
          ? report.perFileNotes.map((entry) => entry.fileName + ":\\n- " + (entry.notes || []).join("\\n- ")).join("\\n\\n")
          : "No per-file notes returned.";
        const nextText = Array.isArray(report.recommendedNextSteps) && report.recommendedNextSteps.length ? "\\n\\nRecommended next steps:\\n- " + report.recommendedNextSteps.join("\\n- ") : "";
        setMessages((prev) => [...prev, { role: "assistant", text: "🧩 Aura project-wide QA\\nFiles reviewed: " + (report.filesReviewed || selected.map((file) => file.name)).join(", ") + "\\n\\nSummary:\\n" + (report.summary || "Analysis completed.") + "\\n\\nCross-file findings:\\n" + issuesText + "\\n\\nStatic checks:\\n" + staticText + "\\n\\nPer-file notes:\\n" + notesText + nextText + "\\n\\nScope: " + (report.scope || "Only supplied local files were analyzed.") + "\\n" + (report.note || "No source was executed or modified."), agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const fixMatch = trimmed.match(/^\/fix\s+([^|]+)\|([\s\S]+)$/i);
      if (fixMatch) {
        const fileName = fixMatch[1].trim();
        const issue = fixMatch[2].trim();
        const file = await getAgentFile(fileName);
        if (!file) throw new Error("File not found in Aura local workspace. Use /files to list files.");
        if (!issue) throw new Error("Describe the bug or correction needed after the | symbol.");
        const fixed = await api.agentExecute(token, "code_fix", file.name + " | ISSUE: " + issue + "\nSOURCE CODE:\n" + file.content, language);
        const artifact = fixed.output || {};
        if (typeof artifact.code !== "string" || !artifact.code.trim()) throw new Error("Aura did not return a corrected source file.");
        const dot = file.name.lastIndexOf(".");
        const fixedName = dot > 0 ? file.name.slice(0,dot) + ".fixed" + file.name.slice(dot) : file.name + ".fixed";
        const saved = await saveAgentFile(fixedName, artifact.code);
        const changes = Array.isArray(artifact.changes) && artifact.changes.length ? artifact.changes.map((item,index)=>(index+1)+". "+item).join("\n") : "No detailed change list returned."; 
        const risks = Array.isArray(artifact.risks) && artifact.risks.length ? "\n\nRisks to review:\n- " + artifact.risks.join("\n- ") : "";
        const checks = Array.isArray(artifact.recommendedChecks) && artifact.recommendedChecks.length ? "\n\nRecommended checks:\n- " + artifact.recommendedChecks.join("\n- ") : "";
        setMessages((prev) => [...prev, { role:"assistant", text:"🛠️ Aura correction draft created\nOriginal (unchanged): " + file.name + "\nNew file: " + saved.name + "\n\nSummary:\n" + (artifact.summary || "Correction draft created.") + "\n\nChanges:\n" + changes + risks + checks + "\n\nStatus: NOT EXECUTED / NOT TESTED. Review with /review " + saved.name + " and /test " + saved.name + " before replacing the original.", agent:true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const testMatch = trimmed.match(/^\/test\s+([^\s]+)\s*$/i);
      if (testMatch) {
        const file = await getAgentFile(testMatch[1]);
        if (!file) throw new Error("File not found in Aura local workspace. Use /files to list files.");
        const tested = await api.agentExecute(token, "code_testplan", file.name + " | " + file.content, language);
        const report = tested.output || {};
        const staticText = Array.isArray(report.staticFindings) && report.staticFindings.length ? report.staticFindings.map((item,index)=>(index+1)+". ["+String(item.severity || "info").toUpperCase()+"] "+item.title+"\n"+item.detail).join("\n\n") : "No heuristic patterns were flagged."; 
        const casesText = Array.isArray(report.testCases) && report.testCases.length ? report.testCases.map((item,index)=>(index+1)+". ["+String(item.priority || "medium").toUpperCase()+"] "+item.name+" ("+item.type+")\nSteps: "+(item.steps || []).join(" → ")+"\nExpected: "+item.expected+"\nStatus: NOT RUN").join("\n\n") : "No test cases were returned."; 
        const bugsText = Array.isArray(report.likelyBugs) && report.likelyBugs.length ? report.likelyBugs.map((item,index)=>(index+1)+". ["+String(item.severity || "low").toUpperCase()+"] "+item.title+"\n"+item.reason+"\nSuggestion: "+item.suggestion).join("\n\n") : "No likely bugs were returned by AI analysis."; 
        setMessages((prev) => [...prev, { role: "assistant", text: "🧪 Aura automated test analysis: " + file.name + "\n\nSummary:\n" + (report.summary || "Test plan prepared.") + "\n\nStatic checks:\n" + staticText + "\n\nGenerated test cases (not executed):\n" + casesText + "\n\nPotential bugs:\n" + bugsText + "\n\n" + (report.note || "No code was executed."), agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      const reviewMatch = trimmed.match(/^\/review\s+([^\s]+)\s*$/i);
      if (reviewMatch) {
        const file = await getAgentFile(reviewMatch[1]);
        if (!file) throw new Error("File not found in Aura's local workspace. Use /files to list files.");
        const reviewed = await api.agentExecute(token, "code_review", file.name + " | " + file.content, language);
        const report = reviewed.output || {};
        const issueText = Array.isArray(report.issues) && report.issues.length
          ? report.issues.map((issue, index) => (index + 1) + ". [" + String(issue.severity || "info").toUpperCase() + "] " + issue.title + "\n" + issue.detail + (issue.suggestion ? "\nSuggestion: " + issue.suggestion : "")).join("\n\n")
          : "No AI issues were returned.";
        const staticText = Array.isArray(report.staticFindings) && report.staticFindings.length
          ? report.staticFindings.map((issue, index) => (index + 1) + ". [" + issue.severity.toUpperCase() + "] " + issue.title + "\n" + issue.detail).join("\n\n")
          : "No heuristic patterns were flagged.";
        const testText = Array.isArray(report.recommendedTests) && report.recommendedTests.length ? "\n\nRecommended tests:\n- " + report.recommendedTests.join("\n- ") : "";
        setMessages((prev) => [...prev, { role: "assistant", text: "🔍 Aura code review: " + file.name + "\n\nSummary:\n" + (report.summary || "Review completed.") + "\n\nAI review findings:\n" + issueText + "\n\nStatic checks:\n" + staticText + testText + "\n\nNo code was executed. This review cannot guarantee security or correctness.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const codeMatch = trimmed.match(/^\/code\s+([^|]+)\|([\s\S]+)$/i);
      if (codeMatch) {
        const fileName = codeMatch[1].trim();
        const requestText = codeMatch[2].trim();
        const generated = await api.agentExecute(token, "code_generate", fileName + " | " + requestText, language);
        const artifact = generated.output;
        if (!artifact || typeof artifact.code !== "string") throw new Error("Aura did not return a valid code file.");
        const saved = await saveAgentFile(artifact.fileName || fileName, artifact.code);
        const checks = Array.isArray(artifact.checks) && artifact.checks.length ? "\n\nSuggested checks:\n- " + artifact.checks.join("\n- ") : "";
        const limitations = Array.isArray(artifact.limitations) && artifact.limitations.length ? "\n\nLimitations:\n- " + artifact.limitations.join("\n- ") : "";
        setMessages((prev) => [...prev, { role: "assistant", text: "🧑‍💻 Code file generated and saved locally\nFile: " + saved.name + "\nLanguage: " + (artifact.language || "text") + "\nSize: " + saved.size + " bytes\n\n" + (artifact.explanation || "Code generated.") + checks + limitations + "\n\nExecution status: NOT RUN. No secure code sandbox is enabled. Use /file-read " + saved.name + " to inspect it or /file-export " + saved.name + " to download it.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      if (/^\/ci-status\s*$/i.test(trimmed)) {
        const result = await api.agentExecute(token, "ci_status", "latest workflow runs", language);
        const status = result.output;
        const runs = Array.isArray(status?.runs) ? status.runs : [];
        const formatRun = (run) => {
          const state = run.status === "completed" ? (run.conclusion || "completed") : run.status;
          return `#${run.runNumber || "?"} — ${state} — ${run.branch || "unknown"} — ${run.commit || "no SHA"}\n${run.createdAt || "Unknown time"}\n${run.url || ""}`;
        };
        const summary = runs.length ? runs.map(formatRun).join("\n\n") : "No workflow runs were returned.";
        setMessages((prev) => [...prev, { role: "assistant", text: "🛰️ Aura GitHub Actions status\nRepository: " + (status?.repository || "Aura") + "\nChecked: " + (status?.checkedAt || "just now") + "\n\n" + summary + "\n\nRead-only status check. No workflow was started, stopped, or rerun.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const ciAnalyzeMatch = trimmed.match(/^\/ci-analyze\s+([\s\S]+)$/i);
      if (ciAnalyzeMatch) {
        const log = ciAnalyzeMatch[1].trim();
        if (!log) throw new Error("Paste a GitHub Actions error log after /ci-analyze.");
        if (log.length > 12000) throw new Error("CI log is limited to 12,000 characters. Paste the first failure and nearby lines.");
        const result = await api.agentExecute(token, "ci_failure_analysis", log, language);
        const analysis = typeof result.output === "string" ? result.output : JSON.stringify(result.output, null, 2);
        setMessages((prev) => [...prev, { role: "assistant", text: "🔎 Aura CI failure analysis\n\n" + analysis + "\n\nAnalysis only: Aura did not access GitHub Actions, rerun the workflow, change files, or apply a fix. Remove any secrets from logs before sharing them.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      if (/^\/ci-analyze\s*$/i.test(trimmed)) throw new Error("Usage: /ci-analyze paste the GitHub Actions error log here");

      if (/^\/deploy-check\s*$/i.test(trimmed)) {
        const files = await listAgentFiles();
        if (!files.length) throw new Error("Aura's local workspace is empty. Save project files with /file-write first, then run /deploy-check.");
        const byName = (name) => files.find((file) => file.name.toLowerCase() === name.toLowerCase());
        const manifests = files.filter((file) => /(^|\/)package\.json$/i.test(file.name));
        const parsed = manifests.map((file) => {
          try { return { file, data: JSON.parse(file.content) }; }
          catch { return { file, error: true, data: {} }; }
        });
        const frontend = parsed.find((item) => /frontend[\/\\]package\.json$/i.test(item.file.name) || item.data.name === "frontend") || parsed[0];
        const backend = parsed.find((item) => /backend[\/\\]package\.json$/i.test(item.file.name) || item.data.name === "aura-backend");
        const checks = [];
        const add = (status, label, detail) => checks.push({ status, label, detail });
        add(parsed.length ? "pass" : "warn", "Package manifests", parsed.length + " package.json file(s) found.");
        for (const item of parsed) add(item.error ? "fail" : "pass", item.file.name, item.error ? "Invalid JSON; fix the manifest before building." : "Valid JSON.");
        if (frontend) {
          add(frontend.data.scripts?.build ? "pass" : "fail", "Frontend build script", frontend.data.scripts?.build || "Missing scripts.build.");
          add(frontend.data.dependencies?.vite || frontend.data.devDependencies?.vite ? "pass" : "warn", "Frontend framework", "Vite " + (frontend.data.dependencies?.vite || frontend.data.devDependencies?.vite || "not declared") + ".");
        } else add("warn", "Frontend manifest", "No frontend package.json identified.");
        if (backend) add(backend.data.scripts?.start ? "pass" : "warn", "Backend start script", backend.data.scripts?.start || "No scripts.start declared.");
        else add("warn", "Backend manifest", "No backend package.json identified.");
        const vercel = byName("vercel.json");
        if (vercel) {
          try { JSON.parse(vercel.content); add("pass", "Vercel configuration", "vercel.json is valid JSON."); }
          catch { add("fail", "Vercel configuration", "vercel.json contains invalid JSON."); }
        } else add("warn", "Vercel configuration", "No vercel.json supplied; Vercel may auto-detect settings.");
        const lockfiles = files.filter((file) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(file.name));
        add(lockfiles.length ? "pass" : "warn", "Dependency lockfile", lockfiles.length ? lockfiles.map((file) => file.name).join(", ") : "No npm/pnpm/yarn lockfile supplied.");
        const workflow = files.some((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(file.name));
        add(workflow ? "pass" : "info", "CI workflow", workflow ? "A GitHub Actions workflow is present." : "No GitHub Actions workflow supplied; CI checks are not configured in this workspace.");
        const envExample = files.filter((file) => /(^|\/)\.env\.example$/i.test(file.name));
        const envKeys = [...new Set(envExample.flatMap((file) => file.content.split(/\r?\n/).map((line) => line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=/)?.[1]).filter(Boolean)))];
        add(envKeys.length ? "pass" : "info", "Environment variable documentation", envKeys.length ? envKeys.length + " variable name(s) documented; values were not read." : "No .env.example variable names found.");
        const secretFiles = files.filter((file) => /(^|\/)\.env(?:\..+)?$/i.test(file.name) && !/\.env\.example$/i.test(file.name));
        if (secretFiles.length) add("fail", "Secret-file hygiene", "Potential secret file(s) are saved in the local workspace: " + secretFiles.map((file) => file.name) + ". Remove them; never include secret values in deployment artifacts.");
        const failures = checks.filter((item) => item.status === "fail").length;
        const warnings = checks.filter((item) => item.status === "warn").length;
        const report = checks.map((item, index) => (index + 1) + ". [" + item.status.toUpperCase() + "] " + item.label + " — " + item.detail).join("\n");
        setMessages((prev) => [...prev, { role: "assistant", text: "🚀 Aura deployment preflight\n\nFiles inspected: " + files.length + "\nBlockers: " + failures + " | Warnings: " + warnings + "\n\n" + report + "\n\nThis is a static readiness check of files saved in this device's Aura workspace. It did not install dependencies, run a build, contact Vercel, read secret values, or deploy anything. Save the actual project manifests/config files before relying on this report.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const testRunMatch = trimmed.match(/^\/test-run\s+([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})$/i);
      if (testRunMatch) {
        const file = await getAgentFile(testRunMatch[1]);
        if (!file) throw new Error("Test file not found. Save a JavaScript test file first, then use /files.");
        if (!/\.(?:js|mjs|cjs)$/i.test(file.name)) throw new Error("Only JavaScript test files can run.");
        if (file.content.length > 20000) throw new Error("Test file exceeds the 20,000-character sandbox limit.");
        const result = await runCodeInSandbox(file.content, 3000, true);
        const report = JSON.parse(result.result || "{}");
        const rows = (report.tests || []).map((item, index) => (index + 1) + ". [" + String(item.status || "unknown").toUpperCase() + "] " + item.name + (item.error ? "\\n   " + item.error : "")).join("\n");
        setMessages((prev) => [...prev, { role: "assistant", text: "🧪 Aura automated test report\\nFile: " + file.name + "\\nPassed: " + (report.passed || 0) + " | Failed: " + (report.failed || 0) + " | Total: " + (report.total || 0) + "\\n\\n" + (rows || "No tests registered. Use test(\\"name\\", () => { assert.equal(actual, expected); }).") + "\\n\\nTests ran in the isolated browser iframe; no backend, network, or filesystem access was provided. This is a lightweight JavaScript test harness, not Jest/Vitest or a full project test runner.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      if (/^\/test-run\s*$/i.test(trimmed)) throw new Error("Usage: /test-run filename.test.js");
      
      const runMatch = trimmed.match(/^\/run\s+([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})$/i);
      if (runMatch) {
        const file = await getAgentFile(runMatch[1]);
        if (!file) throw new Error("File not found. Use /files to see saved workspace files.");
        if (!/\.(?:js|mjs|cjs)$/i.test(file.name)) throw new Error("Only JavaScript files (.js, .mjs, .cjs) can run in this sandbox.");
        if (file.content.length > 20000) throw new Error("Sandbox accepts source files up to 20,000 characters.");
        const result = await runCodeInSandbox(file.content, 2000);
        const logs = (result.logs || []).slice(0, 100).join("\\n") || "(no console output)";
        setMessages((prev) => [...prev, { role: "assistant", text: "🧪 Aura isolated JavaScript sandbox\\nFile: " + file.name + "\\n\\nConsole:\\n" + logs + "\\n\\nResult: " + (result.result || "undefined") + "\\n\\nSafety: isolated opaque-origin iframe; network connections blocked by CSP; no filesystem or backend access. This is browser-side execution only.", agent: true }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }
      if (/^\/run\s*$/i.test(trimmed)) throw new Error("Usage: /run filename.js");
      
      const agentMatch = trimmed.match(/^\/(research|think|browse|read|inspect|sources|deepresearch|team)\s+([\s\S]+)$/i);
      if (agentMatch) {
        const command = agentMatch[1].toLowerCase();
        const tool = command === "research" ? "web_research" : command === "browse" ? "browser_search" : command === "read" ? "browser_read" : command === "inspect" ? "browser_inspect" : command === "sources" ? "browser_sources" : command === "deepresearch" ? "browser_research" : command === "team" ? "multi_agent" : "reasoning";
        const taskInput = agentMatch[2].trim();
        const agentResult = await api.agentExecute(token, tool, taskInput, language);
        const outputText = tool === "multi_agent" && agentResult.output && typeof agentResult.output === "object"
          ? [agentResult.output.finalAnswer || "The agent team did not return a final synthesis.", "", "Specialist passes:", ...(Array.isArray(agentResult.output.agents) ? agentResult.output.agents.map((agent) => "- " + agent.name + " (" + agent.status + "): " + agent.analysis) : []), "", agentResult.output.control?.note || "No external action was executed."].join("\n")
          : tool === "browser_read" && agentResult.output && typeof agentResult.output === "object"
          ? [
              agentResult.output.title ? "Title: " + agentResult.output.title : "",
              "URL: " + (agentResult.output.url || taskInput),
              "",
              agentResult.output.content || "No readable page text was found.",
              agentResult.output.links?.length
                ? "\n\nUseful links (same website):\n" + agentResult.output.links.map((link, index) => (index + 1) + ". " + link.title + "\n   " + link.url).join("\n")
                : "",
              agentResult.output.truncated ? "\n\n[Page text shortened to fit the reading limit.]" : "",
              "\n\n" + (agentResult.output.note || "Read-only page content.")
            ].filter(Boolean).join("\n")
          : tool === "browser_sources" && agentResult.output && typeof agentResult.output === "object"
          ? [
              "Research question: " + (agentResult.output.query || taskInput),
              "Search results found: " + (agentResult.output.searchResultsFound || 0),
              "Sources successfully read: " + (agentResult.output.sourcesRead || 0),
              "",
              ...(agentResult.output.sources || []).map((source, index) => [
                "SOURCE " + (index + 1) + ": " + (source.title || "Untitled"),
                "URL: " + source.url,
                source.status === "read" ? (source.content || "No readable text.") : "Could not safely read: " + (source.reason || "Unavailable"),
                source.searchSnippet ? "Search snippet: " + source.searchSnippet : "",
                source.truncated ? "[Source text shortened]" : ""
              ].filter(Boolean).join("\\n")),
              "",
              agentResult.output.note || "Bounded multi-source research."
            ].join("\\n\\n")
          : tool === "browser_inspect" && agentResult.output && typeof agentResult.output === "object"
          ? [
              agentResult.output.title ? "Title: " + agentResult.output.title : "",
              "URL: " + (agentResult.output.url || taskInput),
              "",
              "Public page controls found: " + (agentResult.output.controls?.length || 0),
              ...(agentResult.output.controls || []).map((item, index) => (index + 1) + ". [" + item.kind + (item.type ? "/" + item.type : "") + "] " + item.label + (item.name ? " (name: " + item.name + ")" : "") + (item.required ? " — required" : "") + (item.disabled ? " — disabled" : "") + (item.actionPath ? " — action: " + item.actionPath + " (" + item.method + ")" : "")),
              "",
              agentResult.output.note || "Read-only page inspection."
            ].join("\\n")
          : typeof agentResult.output === "string"
            ? agentResult.output
            : JSON.stringify(agentResult.output, null, 2);

        const researchPagesText = tool === "browser_research" && Array.isArray(agentResult.output?.pages)
          ? "Starting URL: " + agentResult.output.startingUrl + "\nPages successfully read: " + agentResult.output.pagesRead + "\n\n" +
            agentResult.output.pages.map((page, index) =>
              "SOURCE " + (index + 1) + ": " + (page.title || "Untitled") + "\nURL: " + page.url + "\n" +
              (page.error || page.content || "No readable text.") + (page.truncated ? "\n[Text shortened]" : "")
            ).join("\n\n--------------------------------\n\n") +
            "\n\n" + (agentResult.output.note || "Limited same-site research.")
          : null;
        setMessages((prev) => [...prev, {
          role: "assistant",
          text: (tool === "web_research" ? "🔎 Aura research results\n" : tool === "browser_search" ? "🌐 Aura browser research\n" : tool === "browser_read" ? "📄 Aura page reading\n" : tool === "browser_inspect" ? "🧩 Aura page control inspection\n" : tool === "browser_sources" ? "🌍 Aura multi-source research\n" : tool === "browser_research" ? "🧭 Aura deep research\n" : "✧ Aura reasoning\n") + (researchPagesText || outputText),
          agent: true,
        }].slice(-MAX_HISTORY_MESSAGES));
        return;
      }

      const result = await api.sendChat(token, {
        message: trimmed || "(shared an attachment)",
        language,
        voice,
        history,
        attachments: encodedAttachments.map(({ name, kind, type, size, data }) => ({ name, kind, type, size, data })),
      });
      const reply = typeof result?.reply === "string"
        ? result.reply
        : typeof result?.reply?.text === "string"
          ? result.reply.text
          : "I received your message, but I couldn’t prepare a text reply. Please try again.";
      const emotion = typeof result?.emotion === "string" ? result.emotion : "Neutral";


      const assistantMessage = {
        role: "assistant",
        text: reply,
        emotion,
      };

      setMessages((prev) =>
        [
          ...prev,
          assistantMessage,
        ].slice(-MAX_HISTORY_MESSAGES)
      );

      try {
        onAiSpeech?.({ text: reply, emotion });
      } catch (speechError) {
        console.error("Aura speech playback failed:", speechError);
      }
      // Do not play server-generated audio: it may speak emoji names. App uses cleaned local TTS.
    } catch (err) {
      setMessages((prev) =>
        [
          ...prev,
          {
            role: "assistant",
            text: `Something went wrong: ${err.message}`,
            error: true,
          },
        ].slice(-MAX_HISTORY_MESSAGES)
      );
    } finally {
      sendingRef.current = false;
      setSending(false);
      onThinkingChange?.(false);
    }
  }

  return (
    <div className="flex flex-col h-full">
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-4 py-4 space-y-3"
      >
        {messages.map((m, i) => (
          <div
            key={i}
            className={`flex ${
              m.role === "user"
                ? "justify-end"
                : "justify-start"
            }`}
          >
            <div
              className={`max-w-[75%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                m.role === "user"
                  ? "bg-lavender-500/20 border border-lavender-400/30"
                  : m.error
                  ? "bg-coral-500/10 border border-coral-400/30 text-coral-300"
                  : "bg-midnight-800 border border-white/10"
              }`}
            >
              {m.attachments?.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {m.attachments.map((a, j) =>
                    a.kind === "image" ? (
                      <img
                        key={j}
                        src={a.url}
                        alt={a.name}
                        className="h-16 w-16 object-cover rounded-lg"
                      />
                    ) : (
                      <span
                        key={j}
                        className="text-xs px-2 py-1 rounded bg-white/10"
                      >
                        📎 {a.name}
                      </span>
                    )
                  )}
                </div>
              )}

              {m.text}
            </div>
          </div>
        ))}

        {sending && (
          <div className="flex justify-start">
            <div className="rounded-2xl px-4 py-2.5 bg-midnight-800 border border-white/10 text-white/40 text-sm">
              Thinking…
            </div>
          </div>
        )}
      </div>

      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 px-4 pb-2">
          {attachments.map((a) => (
            <div
              key={a.id}
              className="relative"
            >
              {a.kind === "image" ? (
                <img
                  src={a.url}
                  alt={a.name}
                  className="h-14 w-14 object-cover rounded-lg"
                />
              ) : (
                <div className="h-14 w-20 flex items-center justify-center rounded-lg bg-midnight-800 text-xs px-1 text-center">
                  {a.name}
                </div>
              )}

              <button
                type="button"
                onClick={() =>
                  removeAttachment(a.id)
                }
                className="absolute -top-1.5 -right-1.5 bg-black/70 rounded-full h-5 w-5 text-xs"
                aria-label={`Remove ${a.name}`}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {voiceError && (
        <p role="status" className="px-4 pb-2 text-xs text-coral-300">{voiceError}</p>
      )}


      <form
        onSubmit={handleSend}
        ref={composerRef} className="chat-composer sticky bottom-0 z-20 border-t border-white/10 bg-midnight-950/95 backdrop-blur-xl p-3 pb-[max(12px,env(safe-area-inset-bottom))] flex items-end gap-2"
      >
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) =>
            handleFilePick(e, "image")
          }
        />

        <input
          ref={videoInputRef}
          type="file"
          accept="video/*"
          multiple
          hidden
          onChange={(e) =>
            handleFilePick(e, "video")
          }
        />

        <input
          ref={docInputRef}
          type="file"
          accept=".pdf,.doc,.docx,.txt,.csv,.xlsx"
          multiple
          hidden
          onChange={(e) =>
            handleFilePick(e, "document")
          }
        />

        <input ref={pdfInputRef} type="file" accept=".pdf,application/pdf" multiple hidden onChange={(e) => handleFilePick(e, "document")} />
        <input ref={genericFileRef} type="file" multiple hidden onChange={(e) => handleFilePick(e, "document")} />
        <div className="relative shrink-0">
          <button type="button" title="Add attachment" aria-label="Add attachment" aria-expanded={attachMenuOpen} onClick={() => setAttachMenuOpen((v) => !v)} className="h-12 w-12 rounded-2xl border border-white/15 bg-white/5 hover:bg-white/10 flex items-center justify-center text-3xl shrink-0">＋</button>
          {attachMenuOpen && <div className="absolute bottom-14 left-0 z-30 w-52 rounded-2xl border border-white/10 bg-midnight-900 p-2 shadow-2xl">
            <button type="button" onClick={() => { setAttachMenuOpen(false); imageInputRef.current?.click(); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm hover:bg-white/10"><span className="attachment-icon">▧</span> <span>Photo</span></button>
            <button type="button" onClick={() => { setAttachMenuOpen(false); videoInputRef.current?.click(); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm hover:bg-white/10"><span className="attachment-icon">▣</span> <span>Video</span></button>
            <button type="button" onClick={() => { setAttachMenuOpen(false); docInputRef.current?.click(); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm hover:bg-white/10"><span className="attachment-icon">▤</span> <span>Document</span></button>
            <button type="button" onClick={() => { setAttachMenuOpen(false); pdfInputRef.current?.click(); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm hover:bg-white/10"><span className="attachment-icon">PDF</span> <span>PDF</span></button>
            <button type="button" onClick={() => { setAttachMenuOpen(false); genericFileRef.current?.click(); }} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm hover:bg-white/10"><span className="attachment-icon">▱</span> <span>File</span></button>
          </div>}
        </div>
        <textarea
          ref={textareaRef}
          value={input}
          rows={1}
          onChange={(e) => setInput(e.target.value)}
          onFocus={(e) => { e.currentTarget.dataset.focused = "true"; window.setTimeout(() => { composerRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, 120); }}
          onBlur={(e) => { delete e.currentTarget.dataset.focused; }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
          placeholder="Share what's on your mind…"
          className="min-w-0 flex-1 resize-none overflow-y-auto rounded-3xl bg-midnight-800 border border-white/10 px-4 py-3 text-base leading-6 outline-none focus:border-lavender-400"
          style={{ maxHeight: "144px", minHeight: "48px" }}
        />
        <button type="button" onClick={toggleVoiceInput} disabled={sending || (listening && !recognitionRef.current)} className={"h-11 w-11 shrink-0 rounded-full border border-white/10 text-xl " + (listening ? "bg-rose-500/30" : "bg-white/5")} aria-label={listening ? "Stop voice input" : "Voice input"} title={listening ? "Listening…" : "Voice input"}>{listening ? "🔴" : "🎙️"}</button>
        <button type="button" onClick={() => setEmojiMenuOpen((v) => !v)} className="h-11 w-11 shrink-0 rounded-full border border-white/10 bg-white/5 text-xl" aria-label="Emoji">☺</button>
        <button type="submit" disabled={sending || (!input.trim() && attachments.length === 0)} className="h-12 w-12 shrink-0 rounded-full bg-lavender-500 hover:bg-lavender-400 disabled:opacity-50 flex items-center justify-center text-xl shadow-lg" aria-label="Send">➤</button>
      </form>
      {emojiMenuOpen && <div className="grid grid-cols-6 gap-1 px-3 pb-2">{["😀","😂","🥹","😊","😍","😎","😭","😡","👍","🙏","❤️","✨"].map((emoji) => <button key={emoji} type="button" onClick={() => { setInput((v) => v + emoji); setEmojiMenuOpen(false); }} className="rounded-lg p-2 text-xl hover:bg-white/10">{emoji}</button>)}</div>}
      <button type="button" onClick={onLiveCall} className="mx-3 mb-3 flex w-[calc(100%-1.5rem)] items-center justify-center gap-2 rounded-2xl border border-teal-300/30 bg-teal-400/15 px-4 py-3 font-semibold text-teal-100 hover:bg-teal-400/25"><span>☎</span> Live Call</button>
    </div>
  );
}
