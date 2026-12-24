// Shared formatting helpers for the Desktop Workflows plugin (CommonJS, ES2021).

/** @param {number} ms */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

/** @param {string} value @param {number} max */
function truncate(value, max) {
  const chars = Array.from(String(value == null ? "" : value).replace(/\s+/g, " ").trim());
  if (chars.length <= max) return chars.join("");
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** @param {any} run */
function isActive(run) {
  return run.status === "running" || run.status === "paused" || run.status === "queued";
}

/** @param {string} status */
function statusVariant(status) {
  if (status === "completed" || status === "running") return "success";
  if (status === "paused" || status === "queued" || status === "interrupted") return "warning";
  if (status === "failed") return "danger";
  if (status === "cancelled") return "neutral";
  return "neutral";
}

/** Agent statuses use a quieter badge variant than run statuses. */
/** @param {string} status */
function agentVariant(status) {
  if (status === "completed") return "success";
  if (status === "failed") return "danger";
  if (status === "running") return "accent";
  if (status === "cancelled") return "warning";
  return "neutral";
}

/** @param {string} status */
function statusToken(status) {
  if (status === "completed" || status === "running") return "status-success";
  if (status === "paused" || status === "queued" || status === "interrupted") return "status-warning";
  if (status === "failed") return "status-danger";
  return "text-weak";
}

/** @param {any} run @param {number} now */
function runDuration(run, now) {
  if (typeof run.startedAt !== "number") return "";
  return formatDuration((typeof run.finishedAt === "number" ? run.finishedAt : now) - run.startedAt);
}

/** @param {string} status */
function isResumable(status) {
  return status === "failed" || status === "cancelled" || status === "interrupted";
}

/** @param {any} run */
function activeSection(run) {
  const sections = /** @type {any[]} */ (Array.isArray(run.sections) ? run.sections : []);
  return [...sections].reverse().find((section) => section.status === "running");
}

/** @param {any} run */
function sectionProgress(run) {
  const sections = /** @type {any[]} */ (Array.isArray(run.sections) ? run.sections : []);
  const completed = sections.filter((section) => section.status === "completed").length;
  return `${completed}/${sections.length} section${sections.length === 1 ? "" : "s"}`;
}

/** @param {any} run @param {number} activeCount */
function pillLabel(run, activeCount) {
  const prefix = activeCount > 1 ? `${activeCount} workflows · ` : "";
  if (isActive(run)) {
    const section = activeSection(run);
    const where = section ? ` · ${section.title}${section.iteration > 1 ? ` #${section.iteration}` : ""}` : "";
    return truncate(`${prefix}${run.name} · ${run.status}${where}`, 72);
  }
  const learned =
    run.learning && run.learning.lessonsAdded > 0
      ? ` · +${run.learning.lessonsAdded} lesson${run.learning.lessonsAdded === 1 ? "" : "s"}`
      : "";
  return truncate(`${run.name} · ${run.status}${learned}`, 72);
}

/** @param {any} run @param {number} now */
function pillTone(run, now) {
  if (run.status === "paused" || run.status === "queued" || run.status === "interrupted") return "warning";
  if (run.status === "failed") return "danger";
  if (run.status === "completed" || run.status === "running") return "success";
  return "accent";
}

/** @param {any} run @param {number} now */
function showRunInPill(run, now) {
  if (isActive(run)) return true;
  if (typeof run.finishedAt !== "number") return false;
  return now - run.finishedAt <= 15 * 60 * 1000;
}

/** @param {any} run @param {number} max */
function resultText(run, max) {
  if (run.result === undefined) return "";
  const text = typeof run.result === "string" ? run.result : JSON.stringify(run.result, null, 2);
  return truncate(text, max);
}

/**
 * Validate and normalize the RPC snapshot payload.
 * @param {any} value
 */
function normalizeSnapshot(value) {
  if (!value || typeof value !== "object") throw new Error("Workflow snapshot is empty");
  const runs = /** @type {any[]} */ (Array.isArray(value.runs) ? value.runs : []);
  const generatedAt = typeof value.generatedAt === "number" ? value.generatedAt : Date.now();
  const version = typeof value.version === "number" ? value.version : 0;
  return {
    version,
    generatedAt,
    runs: runs
      .filter((run) => run && typeof run === "object" && typeof run.id === "string")
      .map(normalizeRun),
  };
}

/** @param {any} run */
function normalizeRun(run) {
  return {
    ...run,
    sections: Array.isArray(run.sections) ? run.sections : [],
    agents: Array.isArray(run.agents) ? run.agents : [],
    knowledge: Array.isArray(run.knowledge) ? run.knowledge : [],
    logs: Array.isArray(run.logs) ? run.logs : [],
    plan: Array.isArray(run.plan) ? run.plan : [],
    usage: run.usage && typeof run.usage === "object" ? run.usage : {},
    learning: run.learning && typeof run.learning === "object" ? run.learning : {},
  };
}

module.exports = {
  formatDuration,
  truncate,
  isActive,
  statusVariant,
  agentVariant,
  statusToken,
  runDuration,
  isResumable,
  activeSection,
  sectionProgress,
  pillLabel,
  pillTone,
  showRunInPill,
  resultText,
  normalizeSnapshot,
};
