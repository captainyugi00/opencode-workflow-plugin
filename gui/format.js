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

/** @param {string} status */
function progressTone(status) {
  if (status === "completed" || status === "running") return "success";
  if (status === "paused" || status === "queued" || status === "interrupted") return "warning";
  if (status === "failed") return "danger";
  return "neutral";
}

/** @param {any} value */
function normalizeTokenUsage(value) {
  if (!value || typeof value !== "object") return undefined;
  const record = /** @type {Record<string, any>} */ (value);
  const cache = record.cache && typeof record.cache === "object" ? record.cache : {};
  const num = (/** @type {unknown} */ raw) =>
    typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
  const tokens = {
    input: num(record.input),
    output: num(record.output),
    reasoning: num(record.reasoning),
    cacheRead: num(record.cacheRead ?? cache.read),
    cacheWrite: num(record.cacheWrite ?? cache.write),
  };
  return tokenTotal(tokens) > 0 ? tokens : undefined;
}

/** @param {any} tokens */
function tokenTotal(tokens) {
  if (!tokens || typeof tokens !== "object") return 0;
  return (
    (tokens.input || 0) +
    (tokens.output || 0) +
    (tokens.reasoning || 0) +
    (tokens.cacheRead || 0) +
    (tokens.cacheWrite || 0)
  );
}

/** @param {number} count */
function formatCompactTokens(count) {
  if (!Number.isFinite(count) || count <= 0) return "0";
  const trim = (/** @type {string} */ value) => value.replace(/\.0$/, "");
  if (count >= 1_000_000) {
    const value = count / 1_000_000;
    return `${trim(value.toFixed(count >= 10_000_000 ? 0 : 1))}M`;
  }
  if (count >= 1_000) {
    const value = count / 1_000;
    return `${trim(value.toFixed(count >= 100_000 ? 0 : 1))}k`;
  }
  return String(Math.round(count));
}

/** Group integer digits with commas without locale APIs. @param {number} value */
function groupDigits(value) {
  const negative = value < 0;
  const digits = String(Math.abs(Math.trunc(value)));
  let out = "";
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return negative ? `-${out}` : out;
}

/** @param {number} count */
function formatTokensFull(count) {
  if (!Number.isFinite(count) || count <= 0) return "0";
  return groupDigits(Math.round(count));
}

/** @param {number} cost */
function formatUsd(cost) {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  const fixed = cost.toFixed(2);
  const dot = fixed.indexOf(".");
  return `$${groupDigits(Number(fixed.slice(0, dot)))}${fixed.slice(dot)}`;
}

/** Local date/time without locale APIs (YYYY-MM-DD HH:mm:ss). @param {number} ms */
function formatDateTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (/** @type {number} */ n) => (n < 10 ? `0${n}` : String(n));
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Compact usage label like OpenCode's header: "18.4k tokens · $0.03".
 * @param {{ tokens?: any, cost?: number } | undefined | null} usage
 */
function formatUsageCompact(usage) {
  if (!usage || typeof usage !== "object") return "";
  const parts = [];
  const total = tokenTotal(usage.tokens);
  if (total > 0) parts.push(`${formatCompactTokens(total)} tokens`);
  if (typeof usage.cost === "number" && usage.cost > 0) parts.push(formatUsd(usage.cost));
  return parts.join(" · ");
}

/** @param {any} tokens */
function formatUsageBreakdown(tokens) {
  if (!tokens || typeof tokens !== "object") return "";
  return [
    `in ${formatTokensFull(tokens.input || 0)}`,
    `out ${formatTokensFull(tokens.output || 0)}`,
    `reasoning ${formatTokensFull(tokens.reasoning || 0)}`,
    `cache read ${formatTokensFull(tokens.cacheRead || 0)}`,
    `cache write ${formatTokensFull(tokens.cacheWrite || 0)}`,
  ].join(" · ");
}

/** @param {any} run */
function runUsageLabel(run) {
  return formatUsageCompact({ tokens: run && run.tokens, cost: run && run.cost });
}

/** @param {any} agent */
function agentUsageLabel(agent) {
  return formatUsageCompact({ tokens: agent && agent.tokens, cost: agent && agent.cost });
}

/** @param {any} value */
function normalizeFeedback(value) {
  if (!value || typeof value !== "object") return null;
  const summary = typeof value.summary === "string" ? value.summary.trim() : "";
  if (!summary) return null;
  const status = value.status === "filed" || value.status === "deduped" || value.status === "failed" ? value.status : "failed";
  return {
    id: typeof value.id === "string" ? value.id : `${value.fingerprint || summary}`,
    kind: value.kind === "feature" ? "feature" : "bug",
    summary,
    details: typeof value.details === "string" ? value.details : "",
    fingerprint: typeof value.fingerprint === "string" ? value.fingerprint : "",
    status,
    title: typeof value.title === "string" ? value.title : summary,
    labels: Array.isArray(value.labels) ? value.labels.filter((/** @type {any} */ item) => typeof item === "string") : [],
    issueNumber: typeof value.issueNumber === "number" ? value.issueNumber : undefined,
    issueUrl: typeof value.issueUrl === "string" ? value.issueUrl : undefined,
    error: typeof value.error === "string" ? value.error : undefined,
    sectionTitle: typeof value.sectionTitle === "string" ? value.sectionTitle : "",
    agentLabel: typeof value.agentLabel === "string" ? value.agentLabel : "",
    agentType: typeof value.agentType === "string" ? value.agentType : "",
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
  };
}

/** @param {any} run */
function feedbackSummary(run) {
  const feedbacks = run && Array.isArray(run.feedbacks) ? run.feedbacks : [];
  if (feedbacks.length === 0) return "";
  return `${feedbacks.length} feedback${feedbacks.length === 1 ? "" : "s"}`;
}

/** @param {any} feedback */
function feedbackStatusLabel(feedback) {
  if (!feedback) return "";
  if (feedback.status === "filed") {
    return `Filed as issue #${feedback.issueNumber ?? "?"}${feedback.issueUrl ? ` — ${feedback.issueUrl}` : ""}`;
  }
  if (feedback.status === "deduped") {
    return `Matched existing issue #${feedback.issueNumber ?? "?"}${feedback.issueUrl ? ` — ${feedback.issueUrl}` : ""}`;
  }
  return `Not filed automatically: ${truncate(feedback.error || "unknown error", 300)}`;
}

/** @param {any} feedback */
function feedbackStatusTone(feedback) {
  if (!feedback) return "neutral";
  if (feedback.status === "filed") return "success";
  if (feedback.status === "deduped") return "info";
  return "danger";
}

/** @param {any} run */
function runUsageDetail(run) {
  if (!run || typeof run !== "object") return "";
  const parts = [];
  const total = tokenTotal(run.tokens);
  if (total > 0) parts.push(`${formatTokensFull(total)} tokens (${formatUsageBreakdown(run.tokens)})`);
  if (typeof run.cost === "number" && run.cost > 0) parts.push(formatUsd(run.cost));
  return parts.join(" · ");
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

/** @param {any} value */
function normalizePlugin(value) {
  if (!value || typeof value !== "object") return null;
  const version = typeof value.version === "string" ? value.version : "";
  if (!version) return null;
  return {
    name: typeof value.name === "string" ? value.name : "opencode-workflow-plugin",
    version,
    repoUrl:
      typeof value.repoUrl === "string"
        ? value.repoUrl
        : "https://github.com/captainyugi00/opencode-workflow-plugin",
  };
}

/** @param {any} value */
function normalizeUpdate(value) {
  if (!value || typeof value !== "object") return null;
  const current = typeof value.current === "string" ? value.current : "";
  if (!current) return null;
  const justRaw = value.justUpdated && typeof value.justUpdated === "object" ? value.justUpdated : null;
  const mode =
    value.mode === "managed" || value.mode === "checkout" || value.mode === "external" ? value.mode : "external";
  const rawNotes = typeof value.releaseNotes === "string" ? value.releaseNotes : undefined;
  return {
    current,
    latest: typeof value.latest === "string" ? value.latest : undefined,
    latestTag: typeof value.latestTag === "string" ? value.latestTag : undefined,
    available: Boolean(value.available),
    status: typeof value.status === "string" ? value.status : "idle",
    mode,
    managed: Boolean(value.managed),
    canApply: Boolean(value.canApply),
    autoUpdate: Boolean(value.autoUpdate),
    intervalHours: typeof value.intervalHours === "number" ? value.intervalHours : 6,
    busy: Boolean(value.busy),
    dismissed: Boolean(value.dismissed),
    dismissedVersion: typeof value.dismissedVersion === "string" ? value.dismissedVersion : undefined,
    checkedAt: typeof value.checkedAt === "number" ? value.checkedAt : undefined,
    publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : undefined,
    releaseUrl: typeof value.releaseUrl === "string" ? value.releaseUrl : undefined,
    releaseNotes: rawNotes ? rawNotes.slice(0, 2000) : undefined,
    installedAt: typeof value.installedAt === "number" ? value.installedAt : undefined,
    error: typeof value.error === "string" ? value.error : undefined,
    justUpdated:
      justRaw && typeof justRaw.from === "string" && typeof justRaw.to === "string"
        ? {
            from: justRaw.from,
            to: justRaw.to,
            at: typeof justRaw.at === "number" ? justRaw.at : 0,
          }
        : undefined,
    repoUrl:
      typeof value.repoUrl === "string"
        ? value.repoUrl
        : "https://github.com/captainyugi00/opencode-workflow-plugin",
  };
}

/** @param {any} update */
function showUpdateBanner(update) {
  if (!update) return false;
  if (update.status === "applying" || update.status === "installed") return true;
  return Boolean(update.available && !update.dismissed);
}

/** @param {any} update */
function updateBannerTitle(update) {
  if (!update) return "";
  if (update.status === "applying") return `Updating to v${update.latest}…`;
  if (update.status === "installed") return `v${update.latest} installed`;
  if (update.status === "error" && update.available) return `Update v${update.latest} failed`;
  if (update.available) return `Update available · v${update.latest}`;
  return "Workflows update";
}

/** @param {any} update */
function updateBannerBody(update) {
  if (!update) return "";
  if (update.status === "applying") {
    return "Downloading and installing the GitHub release. Workflows reloads when it finishes.";
  }
  if (update.status === "installed") {
    return "The new files are in place. OpenCode reloads the plugin automatically; restart OpenCode if it does not.";
  }
  if (update.status === "error" && update.error) return update.error;
  if (update.available) {
    if (update.mode !== "managed") {
      return `Installed v${update.current}. This is a ${update.mode} copy, so it cannot self-install; use the managed install for automatic updates.`;
    }
    if (update.busy) return `Installed v${update.current}. Waiting for active workflows to finish before installing.`;
    if (update.autoUpdate) return `Installed v${update.current}. Installs automatically from GitHub when idle.`;
    return `Installed v${update.current}. Automatic updates are off; install this release now.`;
  }
  return "";
}

/** @param {any} update */
function updateBannerTone(update) {
  if (!update) return "info";
  if (update.status === "error") return "danger";
  if (update.status === "installed") return "success";
  return "info";
}

/** @param {any} update */
function updateActionLabel(update) {
  if (!update) return "Update now";
  if (update.status === "applying") return "Updating…";
  if (update.status === "installed") return "Installed";
  if (update.status === "error") return "Try again";
  if (update.busy) return "Waiting for workflows";
  return "Update now";
}

/** @param {any} update */
function canInstallUpdate(update) {
  if (!update) return false;
  if (!update.available || update.dismissed) return false;
  if (!update.canApply || update.busy) return false;
  return update.status !== "applying" && update.status !== "installed";
}

/** @param {any} update */
function updateFooter(update) {
  if (!update) return "";
  const current = `v${update.current}`;
  if (update.status === "checking") return `${current} · Checking for updates…`;
  if (update.status === "applying") return `${current} · Updating to v${update.latest}…`;
  if (update.status === "installed") return `${current} · v${update.latest} installed, reloading`;
  if (update.available && !update.dismissed) return `${current} · Update v${update.latest} available`;
  if (update.status === "error" && update.error && !update.available) return `${current} · Update check failed`;
  if (update.justUpdated) return `Updated to v${update.current}`;
  if (update.status === "disabled") return `${current} · Update checks off`;
  if (update.status === "idle" && !update.checkedAt) return current;
  return `${current} · Up to date`;
}

/** @param {any} update */
function updateFooterDetail(update) {
  if (!update) return "";
  const parts = [`Workflows v${update.current}`, `${update.mode} install`, update.autoUpdate ? "auto-update on" : "auto-update off"];
  if (update.checkedAt) parts.push(`checked ${formatDateTime(update.checkedAt)}`);
  if (update.error) parts.push(update.error);
  return parts.join(" · ");
}

/** @param {any} update */
function updatePillLabel(update) {
  if (!update) return "";
  if (update.status === "applying") return `Updating Workflows to v${update.latest}…`;
  if (update.status === "installed") return `Restart to finish Workflows v${update.latest}`;
  if (update.available && !update.dismissed) return `Workflows update · v${update.latest}`;
  return "";
}

/** @param {any} update */
function showUpdateInPill(update) {
  if (!update || update.dismissed) return false;
  if (update.status === "applying" || update.status === "installed") return Boolean(update.latest);
  if (update.status === "error" && update.available) return Boolean(update.latest);
  return Boolean(update.available && update.latest);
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
    plugin: normalizePlugin(value.plugin),
    update: normalizeUpdate(value.update),
  };
}

/** @param {any} run */
function normalizeRun(run) {
  const normalized = {
    ...run,
    sections: Array.isArray(run.sections) ? run.sections : [],
    knowledge: Array.isArray(run.knowledge) ? run.knowledge : [],
    logs: Array.isArray(run.logs) ? run.logs : [],
    plan: Array.isArray(run.plan) ? run.plan : [],
    usage: run.usage && typeof run.usage === "object" ? run.usage : {},
    learning: run.learning && typeof run.learning === "object" ? run.learning : {},
  };
  const tokens = normalizeTokenUsage(run.tokens);
  if (tokens) normalized.tokens = tokens;
  else delete normalized.tokens;
  if (typeof run.cost !== "number" || !Number.isFinite(run.cost) || run.cost <= 0) delete normalized.cost;
  normalized.agents = /** @type {any[]} */ (Array.isArray(run.agents) ? run.agents : []).map((/** @type {any} */ agent) => {
    if (!agent || typeof agent !== "object") return agent;
    const next = { ...agent };
    const agentTokens = normalizeTokenUsage(agent.tokens);
    if (agentTokens) next.tokens = agentTokens;
    else delete next.tokens;
    if (typeof agent.cost !== "number" || !Number.isFinite(agent.cost) || agent.cost <= 0) delete next.cost;
    return next;
  });
  const feedbacks = /** @type {any[]} */ (Array.isArray(run.feedbacks) ? run.feedbacks : [])
    .map(normalizeFeedback)
    .filter(Boolean);
  if (feedbacks.length > 0) normalized.feedbacks = feedbacks;
  else delete normalized.feedbacks;
  return normalized;
}

module.exports = {
  formatDuration,
  truncate,
  isActive,
  statusVariant,
  agentVariant,
  statusToken,
  progressTone,
  runDuration,
  isResumable,
  activeSection,
  sectionProgress,
  pillLabel,
  pillTone,
  showRunInPill,
  resultText,
  normalizeTokenUsage,
  tokenTotal,
  groupDigits,
  formatCompactTokens,
  formatTokensFull,
  formatUsd,
  formatDateTime,
  formatUsageCompact,
  formatUsageBreakdown,
  runUsageLabel,
  agentUsageLabel,
  runUsageDetail,
  normalizeFeedback,
  feedbackSummary,
  feedbackStatusLabel,
  feedbackStatusTone,
  normalizePlugin,
  normalizeUpdate,
  showUpdateBanner,
  updateBannerTitle,
  updateBannerBody,
  updateBannerTone,
  updateActionLabel,
  canInstallUpdate,
  updateFooter,
  updateFooterDetail,
  updatePillLabel,
  showUpdateInPill,
  normalizeSnapshot,
};
