// Rendered trees for the Workflows side panel and composer pill popover.
// Every render is synchronous, reads cached state, and wraps its output in view.Memo.

const ui = require("@opencode/ui");
const fmt = require("./format.js");

const HINTS = [
  "Workflow runs are started by the workflow tool or /workflow <name> [json args].",
  "Each workflow agent is a real child session: watch running agents in the Subagents view, or click one here to open its session.",
  "The shared knowledge brief is passed automatically to every later agent, and a retrospective agent saves reusable lessons after successful runs.",
];

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 */
function renderPanel(view, props, deps) {
  return view.Memo(
    `workflows-panel-${props.sessionId}`,
    `${props.sessionId}:${deps.version()}:${props.width}:${props.focused ? 1 : 0}`,
    () => {
      const entry = deps.entryFor(props.sessionId);
      const header = ui.row({ key: "header", w: "full", gap: 8, align: "center", justify: "between" }, [
        ui.row({ gap: 8, align: "center" }, [
          ui.text("Workflows", { size: 16, weight: "semibold", color: "text-strong" }),
          ui.text(entry && entry.snapshot ? describeCounts(entry.snapshot) : "", {
            size: 12,
            color: "text-weaker",
          }),
        ]),
        ui.button({
          key: "refresh",
          text: "Refresh",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => deps.refresh(props.sessionId, props.directory)),
        }),
      ]);

      /** @type {any[]} */
      const children = [header];

      if (entry && entry.error) {
        children.push(
          ui.col(
            {
              key: "error",
              w: "full",
              pad: 10,
              gap: 4,
              fill: "status-danger-bg",
              radius: 6,
            },
            [ui.text(`Could not load workflows: ${entry.error}`, { size: 12, color: "status-danger", wrap: true })],
          ),
        );
      }

      const snapshot = entry && entry.snapshot;
      if (!snapshot) {
        children.push(
          ui.text(entry && entry.error ? "Retrying when the server is available." : "Loading workflow runs…", {
            size: 12,
            color: "text-weak",
          }),
        );
      } else if (snapshot.runs.length === 0) {
        children.push(
          ui.col({ key: "empty", w: "full", gap: 8, pad: 14, fill: "surface-1", radius: 8 }, [
            ui.text("No workflow runs for this session yet.", { size: 13, weight: "medium", color: "text-base" }),
            ui.text(
              'Ask the agent to run a workflow, or run /workflow bug-hunt (or /workflow <name> [json args]) to start a saved or bundled workflow. The agent can author a new one with workflow({ action: "start", script }).',
              { size: 12, color: "text-weak", wrap: true },
            ),
          ]),
        );
        children.push(...HINTS.map((hint, index) => ui.text(`• ${hint}`, { key: `hint-${index}`, size: 11, color: "text-weaker", wrap: true })));
      } else {
        for (const run of snapshot.runs) children.push(renderRunCard(view, props, deps, run));
      }

      if (entry && entry.loadedAt) {
        children.push(
          ui.text(`Updated ${new Date(entry.loadedAt).toLocaleTimeString()} · live updates follow workflow events`, {
            size: 11,
            color: "text-weaker",
          }),
        );
      }

      return ui.col(
        {
          key: "workflows-panel",
          w: "full",
          h: "full",
          gap: 12,
          pad: 14,
          fill: "bg-base",
          scrollY: true,
          focusable: true,
          role: "region",
          label: "Workflows",
        },
        children,
      );
    },
  );
}

/** @param {any} snapshot */
function describeCounts(snapshot) {
  const active = snapshot.runs.filter(fmt.isActive).length;
  const total = snapshot.runs.length;
  if (active > 0) return `${active} active · ${total} run${total === 1 ? "" : "s"}`;
  return `${total} run${total === 1 ? "" : "s"}`;
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {any} run
 */
function renderRunCard(view, props, deps, run) {
  const now = Date.now();
  const actions = [];
  if (run.status === "running") {
    actions.push(
      controlButton(view, deps, props, run, "pause", "Pause", "neutral"),
      controlButton(view, deps, props, run, "cancel", "Cancel", "danger"),
    );
  } else if (run.status === "paused" || run.status === "queued") {
    actions.push(
      controlButton(view, deps, props, run, "resume", "Resume", "primary"),
      controlButton(view, deps, props, run, "cancel", "Cancel", "danger"),
    );
  } else if (run.resumable && fmt.isResumable(run.status)) {
    actions.push(controlButton(view, deps, props, run, "resume", "Resume", "primary"));
  }

  const meta = [
    run.status,
    fmt.runDuration(run, now),
    fmt.sectionProgress(run),
    `${run.agents.length} agent${run.agents.length === 1 ? "" : "s"}`,
    run.attempt > 1 ? `attempt ${run.attempt}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const header = ui.col({ key: "run-header", w: "full", gap: 4 }, [
    ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
      ui.text(run.name, { size: 15, weight: "semibold", color: "text-strong" }),
      ui.badge({ text: run.status, variant: fmt.statusVariant(run.status) }),
      ...(run.learning && run.learning.lessonsAdded > 0
        ? [ui.badge({ text: `+${run.learning.lessonsAdded} learned`, variant: "accent", icon: "workflows:workflow" })]
        : []),
    ]),
    ui.text(meta, { size: 11, color: "text-weak" }),
    ui.text(run.description || "", { size: 12, color: "text-weak", wrap: true }),
    actions.length > 0 ? ui.row({ w: "full", gap: 8, wrap: true, pt: 4 }, actions) : null,
  ]);

  /** @type {any[]} */
  const body = [header];

  if (run.plan && run.plan.length > 0 && run.sections.length === 0) {
    body.push(ui.text(`Planned sections: ${run.plan.join(" → ")}`, { size: 11, color: "text-weaker", wrap: true }));
  }

  if (run.sections.length > 0) {
    for (const section of run.sections) body.push(renderSection(view, deps, props, run, section));
  } else {
    body.push(ui.text("Waiting for the script to open its first section…", { size: 11, color: "text-weaker" }));
  }

  if (run.knowledge.length > 0) {
    const entries = /** @type {any[]} */ (
      run.knowledge.filter((/** @type {any} */ entry) => entry.kind !== "lesson").slice(-6)
    );
    if (entries.length > 0) {
      body.push(
        ui.col({ key: "knowledge", w: "full", gap: 3, pt: 4 }, [
          ui.text(`Shared knowledge (${run.knowledge.length})`, { size: 12, weight: "semibold", color: "text-strong" }),
          ...entries.map((entry, index) =>
            ui.text(
              `• ${entry.kind === "note" ? `note:${entry.key || "?"}` : entry.label || entry.key || "agent"} — ${fmt.truncate(entry.summary || "", 240)}`,
              { key: `knowledge-${index}`, size: 11, color: "text-weak", wrap: true },
            ),
          ),
        ]),
      );
    }
  }

  if (run.learning && (run.learning.reflected || run.learning.error)) {
    body.push(
      ui.text(
        run.learning.error
          ? `Reflection failed: ${fmt.truncate(run.learning.error, 300)}`
          : `Retrospective saved ${run.learning.lessonsAdded} new lesson${run.learning.lessonsAdded === 1 ? "" : "s"} to workflow memory.`,
        { size: 11, color: run.learning.error ? "status-warning" : "text-weak", wrap: true },
      ),
    );
  }

  if (run.error) {
    body.push(
      ui.col({ key: "run-error", w: "full", pad: 10, gap: 4, fill: "status-danger-bg", radius: 6 }, [
        ui.text("Error", { size: 12, weight: "semibold", color: "status-danger" }),
        ui.text(fmt.truncate(run.error, 1600), { size: 11, color: "status-danger", wrap: true }),
      ]),
    );
  }

  if (run.result !== undefined) {
    body.push(
      ui.col({ key: "run-result", w: "full", gap: 4, pt: 4 }, [
        ui.text("Result", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.text(fmt.resultText(run, 2400) || "(empty)", { size: 11, color: "text-base", wrap: true, selectable: true }),
      ]),
    );
  }

  if (run.logs && run.logs.length > 0) {
    const logs = /** @type {any[]} */ (run.logs);
    body.push(
      ui.col({ key: "run-log", w: "full", gap: 2, pt: 4 }, [
        ui.text("Log", { size: 12, weight: "semibold", color: "text-strong" }),
        ...logs.slice(-5).map((line, index) =>
          ui.text(fmt.truncate(line, 260), { key: `log-${index}`, size: 11, color: "text-weaker", wrap: true }),
        ),
      ]),
    );
  }

  return ui.col(
    {
      key: `run-${run.id}`,
      w: "full",
      gap: 8,
      pad: 12,
      fill: "surface-1",
      radius: 8,
    },
    body,
  );
}

/**
 * @param {any} view
 * @param {any} deps
 * @param {any} props
 * @param {any} run
 * @param {"pause" | "resume" | "cancel"} action
 * @param {string} label
 * @param {any} variant
 */
function controlButton(view, deps, props, run, action, label, variant) {
  return ui.button({
    key: `control-${run.id}-${action}`,
    text: label,
    size: "small",
    variant,
    onPress: view.Handler(() => deps.control(run.id, action, props.sessionId, props.directory)),
  });
}

/**
 * @param {any} view
 * @param {any} deps
 * @param {any} props
 * @param {any} run
 * @param {any} section
 */
function renderSection(view, deps, props, run, section) {
  const agents = /** @type {any[]} */ (run.agents.filter((/** @type {any} */ agent) => agent.sectionId === section.id));
  /** @type {any[]} */
  const children = [
    ui.row({ key: `section-head-${section.id}`, w: "full", gap: 6, align: "center", wrap: true }, [
      ui.text(`${section.title}${section.iteration > 1 ? ` #${section.iteration}` : ""}`, {
        size: 13,
        weight: "semibold",
        color: "text-base",
      }),
      ui.badge({ text: section.status, variant: fmt.statusVariant(section.status) }),
      section.summary ? ui.text(fmt.truncate(section.summary, 90), { size: 11, color: "text-weaker" }) : null,
    ]),
  ];

  if (agents.length === 0) {
    children.push(ui.text("No agents started in this section yet.", { size: 11, color: "text-weaker", pl: 8 }));
  }

  for (const agent of agents) children.push(renderAgentRow(view, deps, props, agent));

  return ui.col({ key: `section-${section.id}`, w: "full", gap: 4 }, children);
}

/**
 * @param {any} view
 * @param {any} deps
 * @param {any} props
 * @param {any} agent
 */
function renderAgentRow(view, deps, props, agent) {
  const canOpen = typeof agent.childSessionID === "string" && agent.childSessionID !== "";
  const elapsed =
    typeof agent.startedAt === "number" && agent.status === "running"
      ? ` ${fmt.formatDuration(Date.now() - agent.startedAt)}`
      : typeof agent.startedAt === "number" && typeof agent.finishedAt === "number"
        ? ` ${fmt.formatDuration(agent.finishedAt - agent.startedAt)}`
        : "";
  const meta = `${agent.agent}${agent.replayed ? " · replayed" : ""}${elapsed}`;
  const detail = agent.error ? `error: ${agent.error}` : agent.resultPreview || "";
  /** @type {UiBoxProps} */
  const rowProps = {
    key: `agent-${agent.id}`,
    w: "full",
    gap: 2,
    py: 4,
    px: 6,
    radius: 5,
    ...(canOpen
      ? {
          cursor: "pointer",
          hover: "surface-hover",
          onPress: view.Handler(() => deps.openAgent(agent.childSessionID, props)),
        }
      : {}),
  };
  return ui.col(rowProps, [
    ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
      ui.text(agent.status === "completed" ? "●" : agent.status === "running" ? "◐" : agent.status === "failed" ? "✕" : "○", {
        size: 10,
        color: fmt.statusToken(agent.status),
      }),
      ui.text(fmt.truncate(agent.label, 64), { size: 12, weight: "medium", color: "text-base", noWrap: true }),
      ui.badge({ text: agent.status, variant: fmt.agentVariant(agent.status) }),
      ui.text(meta, { size: 11, color: "text-weaker" }),
      canOpen ? ui.text("open ↗", { size: 10, color: "text-interactive" }) : null,
    ]),
    detail
      ? ui.text(fmt.truncate(detail, 280), {
          size: 11,
          color: agent.error ? "status-danger" : "text-weak",
          wrap: true,
          maxLines: 2,
        })
      : null,
  ]);
}

/**
 * Popover rendered above the composer when the Workflows pill is opened.
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 */
function renderPillMenu(view, props, deps) {
  return view.Memo(`workflows-menu-${props.sessionId}`, `${props.sessionId}:${deps.version()}`, () => {
    const entry = deps.entryFor(props.sessionId);
    const snapshot = entry && entry.snapshot;
    const now = Date.now();
    if (!snapshot || snapshot.runs.length === 0) {
      return ui.col({ key: "workflows-menu", w: "full", gap: 8, pad: 12 }, [
        ui.text("No workflow runs in this session yet.", { size: 12, color: "text-weak", wrap: true }),
        ui.text("Use the workflow tool or /workflow <name> to start one.", { size: 11, color: "text-weaker", wrap: true }),
      ]);
    }
    const allRuns = /** @type {any[]} */ (snapshot.runs);
    const visible = allRuns.filter((run) => fmt.isActive(run) || fmt.showRunInPill(run, now)).slice(0, 4);
    const runs = visible.length > 0 ? visible : allRuns.slice(0, 2);
    /** @type {any[]} */
    const children = [];
    for (const run of runs) {
      const section = fmt.activeSection(run);
      const facts = [
        run.status,
        fmt.runDuration(run, now),
        section
          ? `now: ${section.title}${section.iteration > 1 ? ` #${section.iteration}` : ""}`
          : fmt.sectionProgress(run),
        `${run.agents.length} agent${run.agents.length === 1 ? "" : "s"}`,
      ]
        .filter(Boolean)
        .join(" · ");
      const actions = [];
      if (run.status === "running") {
        actions.push(
          controlButton(view, deps, props, run, "pause", "Pause", "neutral"),
          controlButton(view, deps, props, run, "cancel", "Cancel", "danger"),
        );
      } else if (run.status === "paused" || run.status === "queued") {
        actions.push(
          controlButton(view, deps, props, run, "resume", "Resume", "primary"),
          controlButton(view, deps, props, run, "cancel", "Cancel", "danger"),
        );
      } else if (run.resumable && fmt.isResumable(run.status)) {
        actions.push(controlButton(view, deps, props, run, "resume", "Resume", "primary"));
      }
      actions.push(
        ui.button({
          key: `open-${run.id}`,
          text: "Open panel",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => deps.openPanel(props.sessionId)),
        }),
      );
      children.push(
        ui.col({ key: `pill-run-${run.id}`, w: "full", gap: 4, pad: 8, fill: "surface-1", radius: 6 }, [
          ui.row({ gap: 6, align: "center", wrap: true }, [
            ui.text(run.name, { size: 13, weight: "semibold", color: "text-strong" }),
            ui.badge({ text: run.status, variant: fmt.statusVariant(run.status) }),
          ]),
          ui.text(facts, { size: 11, color: "text-weak", wrap: true }),
          ...(run.error
            ? [ui.text(fmt.truncate(run.error, 200), { size: 11, color: "status-danger", wrap: true })]
            : run.learning && run.learning.lessonsAdded > 0
              ? [
                  ui.text(`Retrospective saved ${run.learning.lessonsAdded} new lesson${run.learning.lessonsAdded === 1 ? "" : "s"}.`, {
                    size: 11,
                    color: "text-weak",
                    wrap: true,
                  }),
                ]
              : []),
          ui.row({ w: "full", gap: 6, wrap: true, pt: 2 }, actions),
        ]),
      );
    }
    if (entry && entry.error) {
      children.unshift(ui.text(`Sync error: ${entry.error}`, { size: 11, color: "status-danger", wrap: true }));
    }
    return ui.col({ key: "workflows-menu", w: "full", gap: 8, pad: 10 }, children);
  });
}

module.exports = { renderPanel, renderPillMenu };
