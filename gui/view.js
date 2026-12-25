// Rendered trees for the Workflows side panel and composer pill popover.
// Every render is synchronous, reads cached state, and wraps its output in view.Memo.
// Styling mirrors OpenCode's own panels (Review, Usage, Goal): semantic tokens,
// 13 pt body / 11 pt muted metadata, hairline borders, 8 pt cards, ghost icon buttons.

const ui = require("@opencode/ui");
const fmt = require("./format.js");

const HEADER_TITLE = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 16,
  tracking: -0.04,
  color: "text-chrome",
});
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, tracking: -0.04 });
const BODY_MUTED = Object.freeze({ ...BODY, color: "text-muted" });
const LINE = Object.freeze({ size: 13, weight: "regular", lineHeight: 16, tracking: -0.04 });
const LINE_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 });
const LINE_STRONG = Object.freeze({ ...LINE_MED, color: "text-chrome" });
const LINE_STRONG_CONTENT = Object.freeze({ ...LINE_MED, color: "text-base" });
const SMALL = Object.freeze({ size: 12, weight: "regular", lineHeight: 18, tracking: 0 });
const SMALL_MEDIUM = Object.freeze({ size: 12, weight: "medium", lineHeight: 18, tracking: 0 });
const SMALL_MUTED = Object.freeze({ ...SMALL, color: "text-muted" });
const TINY = Object.freeze({ size: 11, weight: "medium", lineHeight: 12, tracking: 0.05, color: "text-muted" });
const TINY_PLAIN = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, tracking: 0.02, color: "text-faint" });
const EMPTY_TITLE = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 16,
  tracking: -0.04,
  color: "text-base",
});

/** @type {Readonly<Record<string, readonly [string, string]>>} */
const AGENT_STATUS_ICON = Object.freeze({
  running: ["status-active", "accent"],
  completed: ["circle-check", "status-success"],
  failed: ["circle-x", "status-danger"],
  cancelled: ["circle-ban-sign", "text-faint"],
  skipped: ["circle-ban-sign", "text-faint"],
  queued: ["clock", "text-weak"],
});

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 */
function renderPanel(view, props, deps) {
  return view.Memo(
    `workflows-panel-${props.sessionId}`,
    `${props.sessionId}:${deps.version()}:${props.width}:${props.focused ? 1 : 0}:${view.dark ? 1 : 0}`,
    () => {
      const entry = deps.entryFor(props.sessionId);
      const snapshot = entry && entry.snapshot;
      const update = (snapshot && snapshot.update) || null;
      const plugin = snapshot && snapshot.plugin;
      const version = (plugin && plugin.version) || (update && update.current) || "";

      const header = ui.row(
        {
          key: "wf-header",
          w: "full",
          h: 48,
          pl: 16,
          pr: 8,
          gap: 8,
          align: "center",
          justify: "between",
          shrink: false,
        },
        [
          ui.row({ key: "wf-header-title", gap: 8, align: "center", minW: 0, shrink: true }, [
            ui.text("Workflows", HEADER_TITLE),
            snapshot
              ? ui.text(describeCounts(snapshot), { ...SMALL_MUTED, shrink: true, truncate: true, minW: 0 })
              : null,
          ]),
          ui.iconButton({
            key: "wf-refresh",
            icon: "refresh",
            size: "small",
            variant: "ghost",
            label: "Refresh workflow runs",
            help: "Refresh",
            onPress: view.Handler(() => deps.refresh(props.sessionId, props.directory)),
          }),
        ],
      );

      /** @type {any[]} */
      const children = [header];

      if (entry && entry.error) children.push(renderErrorBanner(view, props, deps, entry.error));
      if (update && fmt.showUpdateBanner(update)) children.push(renderUpdateBanner(view, props, deps, update));

      if (!snapshot) {
        if (!(entry && entry.error)) {
          children.push(
            ui.col({ key: "wf-loading", w: "full", grow: 1, px: 16, py: 12 }, [
              ui.text("Loading workflows…", { size: 14, lineHeight: 20, color: "text-weak" }),
            ]),
          );
        }
      } else if (snapshot.runs.length === 0) {
        children.push(renderEmptyState());
      } else {
        children.push(
          ui.col(
            { key: "wf-runs", w: "full", grow: 1, minH: 0, gap: 10, px: 12, pb: 12, scrollY: true },
            snapshot.runs.map((/** @type {any} */ run) => renderRunCard(view, props, deps, run)),
          ),
        );
      }

      if (snapshot || update) children.push(renderFooter(view, props, deps, update, version));

      return ui.col(
        {
          key: "wf-panel",
          w: "full",
          h: "full",
          gap: 0,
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
 * @param {string} message
 */
function renderErrorBanner(view, props, deps, message) {
  return ui.col({ key: "wf-error-wrap", w: "full", px: 12, pb: 8, shrink: false }, [
    ui.frame(
      {
        key: "wf-error",
        w: "full",
        gap: 8,
        pad: 12,
        radius: 8,
        fill: "status-danger-bg",
        border: "border-weak",
        borderWidth: 0.5,
      },
      [
        ui.row({ key: "wf-error-title", w: "full", gap: 8, align: "center" }, [
          ui.icon("circle-exclamation", { size: 16, color: "status-danger", shrink: false }),
          ui.text("Could not load workflows", { ...LINE_MED, color: "status-danger" }),
        ]),
        ui.text(message, { ...SMALL, color: "status-danger", wrap: true }),
        ui.row({ key: "wf-error-actions", w: "full", gap: 8, pl: 24 }, [
          ui.button({
            key: "wf-error-retry",
            text: "Try again",
            size: "small",
            variant: "neutral",
            onPress: view.Handler(() => deps.refresh(props.sessionId, props.directory)),
          }),
        ]),
      ],
    ),
  ]);
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {any} update
 */
function renderUpdateBanner(view, props, deps, update) {
  const tone = fmt.updateBannerTone(update);
  const fill =
    tone === "danger" ? "status-danger-bg" : tone === "success" ? "status-success-bg" : "status-info-bg";
  const icon = tone === "danger" ? "warning" : tone === "success" ? "circle-check" : "download";
  const iconColor = tone === "danger" ? "status-danger" : tone === "success" ? "status-success" : "status-info";
  const title = fmt.updateBannerTitle(update);
  const body = fmt.updateBannerBody(update);
  const settled = update.status === "applying" || update.status === "installed";
  /** @type {any[]} */
  const actions = [];

  if (update.status === "applying") {
    actions.push(
      ui.button({
        key: "wf-update-applying",
        text: fmt.updateActionLabel(update),
        size: "small",
        variant: "primary",
        loading: true,
        disabled: true,
      }),
    );
  } else if (!settled && update.available && !update.dismissed) {
    if (update.canApply) {
      actions.push(
        ui.button({
          key: "wf-update-apply",
          text: fmt.updateActionLabel(update),
          size: "small",
          variant: "primary",
          disabled: !fmt.canInstallUpdate(update),
          onPress: view.Handler(() => deps.applyUpdate(props.sessionId, props.directory)),
        }),
      );
    }
    if (update.latest) {
      actions.push(
        ui.button({
          key: "wf-update-dismiss",
          text: "Dismiss",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => deps.dismissUpdate(props.sessionId, props.directory, update.latest)),
        }),
      );
    }
  }
  if (!settled && update.releaseUrl) {
    actions.push(
      ui.button({
        key: "wf-update-notes",
        text: "Release notes",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => deps.openRelease(update.releaseUrl)),
      }),
    );
  }

  return ui.col({ key: "wf-update-wrap", w: "full", px: 12, pb: 8, shrink: false }, [
    ui.frame(
      {
        key: "wf-update",
        w: "full",
        gap: 8,
        pad: 12,
        radius: 8,
        fill,
        border: "border-weak",
        borderWidth: 0.5,
      },
      [
        ui.row({ key: "wf-update-head", w: "full", gap: 8, align: "start" }, [
          ui.icon(icon, { size: 16, color: iconColor, shrink: false, mt: 1 }),
          ui.col({ key: "wf-update-copy", grow: 1, minW: 0, gap: 2 }, [
            ui.text(title, LINE_STRONG),
            body ? ui.text(body, { ...SMALL_MUTED, wrap: true }) : null,
          ]),
        ]),
        actions.length > 0
          ? ui.row({ key: "wf-update-actions", w: "full", gap: 8, align: "center", wrap: true, pl: 24 }, actions)
          : null,
      ],
    ),
  ]);
}

function renderEmptyState() {
  return ui.col(
    { key: "wf-empty", w: "full", grow: 1, align: "center", justify: "center", gap: 8, px: 24, py: 24, pb: 96 },
    [
      ui.icon("workflows:workflow", { size: 20, color: "icon-weak", mb: 8 }),
      ui.text("No workflow runs yet", { ...EMPTY_TITLE, textAlign: "center", wrap: true }),
      ui.text(
        "Start one with /workflow bug-hunt, or ask the agent to orchestrate a workflow with the workflow tool.",
        { ...BODY_MUTED, maxW: 300, wrap: true, textAlign: "center" },
      ),
      ui.text("Each workflow agent appears as a real child session in the Subagents view.", {
        ...SMALL,
        color: "text-weak",
        maxW: 300,
        wrap: true,
        textAlign: "center",
      }),
    ],
  );
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {any} update
 * @param {string} version
 */
function renderFooter(view, props, deps, update, version) {
  const label = update ? `Workflows ${fmt.updateFooter(update)}` : version ? `Workflows v${version}` : "Workflows";
  const detail = update ? fmt.updateFooterDetail(update) : version ? `Workflows v${version}` : "";
  const busy = Boolean(update && (update.status === "checking" || update.status === "applying"));
  const labelColor =
    update && (update.status === "error" || (update.available && !update.dismissed)) ? "text-muted" : "text-faint";
  return ui.row(
    { key: "wf-footer", w: "full", px: 16, py: 6, gap: 8, align: "center", shrink: false },
    [
      ui.text(label, {
        ...TINY_PLAIN,
        color: labelColor,
        help: detail || undefined,
        shrink: true,
        minW: 0,
        truncate: true,
      }),
      ui.spacer({ grow: 1 }),
      ui.button({
        key: "wf-update-check",
        text: update && update.status === "checking" ? "Checking…" : update && update.status === "applying" ? "Updating…" : "Check for updates",
        size: "small",
        variant: "ghost",
        loading: busy,
        disabled: busy,
        onPress: view.Handler(() => deps.checkUpdate(props.sessionId, props.directory)),
      }),
    ],
  );
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {any} run
 */
function renderRunCard(view, props, deps, run) {
  const now = Date.now();
  const totalSections = run.sections.length;
  const completedSections = run.sections.filter((/** @type {any} */ section) => section.status === "completed").length;
  const runningAgents = run.agents.filter((/** @type {any} */ agent) => agent.status === "running").length;
  const meta = [
    run.startedAt !== undefined ? fmt.runDuration(run, now) : "",
    totalSections > 0 ? `${completedSections}/${totalSections} section${totalSections === 1 ? "" : "s"}` : "",
    `${run.agents.length} agent${run.agents.length === 1 ? "" : "s"}${runningAgents > 0 ? ` (${runningAgents} running)` : ""}`,
    run.attempt > 1 ? `attempt ${run.attempt}` : "",
    fmt.runUsageLabel(run),
    fmt.feedbackSummary(run),
  ]
    .filter(Boolean)
    .join(" · ");

  /** @type {any[]} */
  const actions = [];
  if (run.status === "running") {
    actions.push(controlButton(view, deps, props, run, "pause", "Pause", "neutral"));
    actions.push(controlButton(view, deps, props, run, "cancel", "Cancel", "danger"));
  } else if (run.status === "paused" || run.status === "queued") {
    actions.push(controlButton(view, deps, props, run, "resume", "Resume", "primary"));
    actions.push(controlButton(view, deps, props, run, "cancel", "Cancel", "danger"));
  } else if (run.resumable && fmt.isResumable(run.status)) {
    actions.push(controlButton(view, deps, props, run, "resume", "Resume", "primary"));
  }

  /** @type {any[]} */
  const body = [
    ui.col({ key: `wf-run-head-${run.id}`, w: "full", gap: 6 }, [
      ui.row({ key: `wf-run-title-${run.id}`, w: "full", gap: 8, align: "center", wrap: true }, [
        ui.text(run.name, { ...LINE_MED, color: "text-strong" }),
        ui.badge({ text: run.status, variant: fmt.statusVariant(run.status) }),
        run.learning && run.learning.lessonsAdded > 0
          ? ui.badge({
              text: `+${run.learning.lessonsAdded} learned`,
              variant: "accent",
              icon: "workflows:workflow",
            })
          : null,
      ]),
      meta ? ui.text(meta, { ...SMALL_MUTED, wrap: true, help: fmt.runUsageDetail(run) || undefined }) : null,
      run.description ? ui.text(run.description, { ...SMALL_MUTED, wrap: true }) : null,
      totalSections > 0
        ? ui.progressBar({
            key: `wf-progress-${run.id}`,
            w: "full",
            value: completedSections,
            max: Math.max(1, totalSections),
            tone: fmt.progressTone(run.status),
            height: 4,
            label: `${completedSections} of ${totalSections} sections completed`,
          })
        : null,
      actions.length > 0 ? ui.row({ key: `wf-run-actions-${run.id}`, w: "full", gap: 8, wrap: true }, actions) : null,
    ]),
  ];

  if (run.plan.length > 0 && totalSections === 0) {
    body.push(ui.text(`Planned sections: ${run.plan.join(" → ")}`, { ...SMALL, color: "text-weak", wrap: true }));
  }

  if (totalSections > 0) {
    body.push(
      ui.col(
        { key: `wf-sections-${run.id}`, w: "full", gap: 8 },
        run.sections.map((/** @type {any} */ section) => renderSection(view, deps, props, run, section)),
      ),
    );
  } else {
    body.push(ui.text("Waiting for the script to open its first section…", { ...SMALL, color: "text-weak" }));
  }

  if (run.error) {
    body.push(
      ui.frame(
        {
          key: `wf-run-error-${run.id}`,
          w: "full",
          gap: 4,
          pad: 10,
          radius: 6,
          fill: "status-danger-bg",
          border: "border-weak",
          borderWidth: 0.5,
        },
        [
          ui.text("Error", { ...LINE_MED, color: "status-danger" }),
          ui.text(fmt.truncate(run.error, 1600), { ...SMALL, color: "status-danger", wrap: true, selectable: true }),
        ],
      ),
    );
  }

  /** @type {any[]} */
  const details = [];

  const knowledge = run.knowledge.filter((/** @type {any} */ entry) => entry.kind !== "lesson");
  if (knowledge.length > 0) {
    const entries = knowledge.slice(-6);
    details.push(
      collapsible(view, props, deps, `knowledge:${run.id}`, "Shared knowledge", knowledge.length, [
        ...entries.map((/** @type {any} */ entry, /** @type {number} */ index) =>
          ui.text(
            `• ${entry.kind === "note" ? `note:${entry.key || "?"}` : entry.label || entry.key || "agent"} — ${fmt.truncate(entry.summary || "", 240)}`,
            { ...SMALL_MUTED, key: `wf-k-${run.id}-${index}`, wrap: true },
          ),
        ),
        ...(knowledge.length > entries.length
          ? [
              ui.text(`Showing the latest ${entries.length} of ${knowledge.length} entries.`, {
                ...SMALL,
                color: "text-weak",
                wrap: true,
              }),
            ]
          : []),
      ]),
    );
  }

  if (run.learning && (run.learning.reflected || run.learning.error)) {
    details.push(
      collapsible(view, props, deps, `learning:${run.id}`, "Retrospective", undefined, [
        ui.text(
          run.learning.error
            ? `Reflection failed: ${fmt.truncate(run.learning.error, 300)}`
            : `Saved ${run.learning.lessonsAdded} new lesson${run.learning.lessonsAdded === 1 ? "" : "s"} to workflow memory.`,
          {
            ...SMALL,
            color: run.learning.error ? "status-warning" : "text-muted",
            wrap: true,
          },
        ),
      ]),
    );
  }

  if (run.feedbacks && run.feedbacks.length > 0) {
    const feedbacks = /** @type {any[]} */ (run.feedbacks);
    details.push(
      collapsible(view, props, deps, `feedback:${run.id}`, "Feedback", feedbacks.length, feedbacks.map((feedback) => {
        const tone = fmt.feedbackStatusTone(feedback);
        const icon = tone === "success" ? "circle-check" : tone === "info" ? "link" : "warning";
        const color = tone === "success" ? "status-success" : tone === "info" ? "status-info" : "status-danger";
        const clickable = typeof feedback.issueUrl === "string" && feedback.issueUrl !== "";
        /** @type {any} */
        const rowProps = {
          key: `wf-feedback-${feedback.id}`,
          w: "full",
          gap: 2,
          py: 2,
          px: 4,
          radius: 5,
          ...(clickable
            ? {
                cursor: "pointer",
                hover: "surface-hover",
                press: "surface-press",
                hoverGroup: true,
                role: "button",
                label: `Open GitHub issue #${feedback.issueNumber ?? ""}`,
                help: feedback.issueUrl,
                onPress: view.Handler(() => deps.openRelease(feedback.issueUrl)),
              }
            : {}),
        };
        return ui.col(rowProps, [
          ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
            ui.icon(icon, { size: 14, color, shrink: false }),
            ui.text(`[${feedback.kind}] ${fmt.truncate(feedback.summary, 120)}`, {
              ...SMALL_MEDIUM,
              color: "text-base",
              grow: 1,
              minW: 0,
              shrink: true,
              truncate: true,
            }),
            feedback.issueNumber
              ? ui.text(`#${feedback.issueNumber}`, { ...TINY, color: "text-muted", shrink: false })
              : null,
            clickable ? ui.icon("square-arrow-top-right", { size: 14, color: "icon-weak", shrink: false }) : null,
          ]),
          ui.text(fmt.feedbackStatusLabel(feedback), {
            ...SMALL,
            color: feedback.status === "failed" ? "status-danger" : "text-muted",
            wrap: true,
            pl: 20,
          }),
        ]);
      })),
    );
  }

  if (run.result !== undefined) {
    details.push(
      collapsible(view, props, deps, `result:${run.id}`, "Result", undefined, [
        ui.text(fmt.resultText(run, 2400) || "(empty)", {
          ...SMALL_MUTED,
          mono: true,
          wrap: true,
          selectable: true,
        }),
      ]),
    );
  }

  if (run.logs && run.logs.length > 0) {
    const logs = /** @type {any[]} */ (run.logs);
    details.push(
      collapsible(view, props, deps, `log:${run.id}`, "Log", logs.length, logs.slice(-5).map((/** @type {string} */ line, /** @type {number} */ index) =>
        ui.text(fmt.truncate(line, 260), { ...SMALL, color: "text-weak", key: `wf-log-${run.id}-${index}`, wrap: true }),
      )),
    );
  }

  if (details.length > 0) {
    body.push(ui.divider({ key: `wf-detail-divider-${run.id}`, color: "border-weak" }));
    body.push(ui.col({ key: `wf-details-${run.id}`, w: "full", gap: 2 }, details));
  }

  return ui.frame(
    {
      key: `wf-run-${run.id}`,
      w: "full",
      gap: 10,
      pad: 12,
      radius: 8,
      fill: "bg-base",
      border: "border-base",
      borderWidth: 0.5,
    },
    body,
  );
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {string} detailKey
 * @param {string} title
 * @param {number | undefined} count
 * @param {any[]} children
 */
function collapsible(view, props, deps, detailKey, title, count, children) {
  return ui.collapsible(
    {
      key: `wf-collapsible-${detailKey}`,
      w: "full",
      title,
      ...(count === undefined ? {} : { badge: String(count) }),
      open: deps.isOpen(props.sessionId, detailKey),
      ghost: true,
      size: "small",
      arrow: "start",
      onToggle: view.Handler(() => deps.toggleOpen(props.sessionId, detailKey)),
    },
    children,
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
    key: `wf-control-${run.id}-${action}`,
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
  const agents = /** @type {any[]} */ (
    run.agents.filter((/** @type {any} */ agent) => agent.sectionId === section.id)
  );
  /** @type {any[]} */
  const children = [
    ui.row({ key: `wf-section-head-${section.id}`, w: "full", gap: 6, align: "center", wrap: true }, [
      ui.text(`${section.title}${section.iteration > 1 ? ` #${section.iteration}` : ""}`, LINE_STRONG_CONTENT),
      ui.text(section.status, { ...TINY, color: fmt.statusToken(section.status) }),
      section.summary
        ? ui.text(fmt.truncate(section.summary, 90), {
            ...SMALL,
            color: "text-weak",
            grow: 1,
            minW: 0,
            truncate: true,
          })
        : null,
    ]),
  ];

  if (agents.length === 0) {
    children.push(
      ui.text("No agents started in this section yet.", { ...SMALL, color: "text-weak", pl: 6 }),
    );
  }

  for (const agent of agents) children.push(renderAgentRow(view, deps, props, agent));

  return ui.col({ key: `wf-section-${section.id}`, w: "full", gap: 4 }, children);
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
      ? fmt.formatDuration(Date.now() - agent.startedAt)
      : typeof agent.startedAt === "number" && typeof agent.finishedAt === "number"
        ? fmt.formatDuration(agent.finishedAt - agent.startedAt)
        : "";
  const meta = [agent.agent, agent.replayed ? "replayed" : "", elapsed].filter(Boolean).join(" · ");
  const usageLabel = fmt.agentUsageLabel(agent);
  const usageDetail = usageLabel
    ? `Token usage: ${fmt.formatUsageBreakdown(agent.tokens)}${agent.cost > 0 ? ` · ${fmt.formatUsd(agent.cost)}` : ""}`
    : undefined;
  const detail = agent.error ? `error: ${agent.error}` : agent.resultPreview || "";
  const status = AGENT_STATUS_ICON[agent.status] || ["clock", "text-weak"];

  /** @type {any} */
  const rowProps = {
    key: `wf-agent-${agent.id}`,
    w: "full",
    gap: 2,
    py: 4,
    px: 6,
    radius: 5,
    ...(usageDetail ? { help: usageDetail } : {}),
    ...(canOpen
      ? {
          cursor: "pointer",
          hover: "surface-hover",
          press: "surface-press",
          hoverGroup: true,
          role: "button",
          label: `Open agent session: ${agent.label}`,
          onPress: view.Handler(() => deps.openAgent(agent.childSessionID, props)),
        }
      : {}),
  };

  return ui.col(rowProps, [
    ui.row({ key: `wf-agent-row-${agent.id}`, w: "full", gap: 6, align: "center", minW: 0 }, [
      ui.icon(status[0], { size: 14, color: /** @type {any} */ (status[1]), shrink: false }),
      ui.text(fmt.truncate(agent.label, 64), {
        ...LINE,
        color: "text-base",
        grow: 1,
        minW: 0,
        shrink: true,
        truncate: true,
      }),
      ui.text(meta, { ...TINY, shrink: true, truncate: true, minW: 0 }),
      usageLabel
        ? ui.text(usageLabel, { ...TINY, color: "text-muted", noWrap: true, shrink: false })
        : null,
      canOpen ? ui.icon("square-arrow-top-right", { size: 14, color: "icon-weak", shrink: false }) : null,
    ]),
    detail
      ? ui.text(fmt.truncate(detail, 280), {
          ...SMALL,
          color: agent.error ? "status-danger" : "text-muted",
          wrap: true,
          maxLines: 2,
          pl: 20,
        })
      : null,
  ]);
}

/**
 * Popover rendered above the composer when the Workflows pill is opened.
 * Mirrors OpenCode's Goal popover: 13 pt body copy, subtle hairline dividers,
 * compact small action buttons.
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 */
function renderPillMenu(view, props, deps) {
  return view.Memo(
    `workflows-menu-${props.sessionId}`,
    `${props.sessionId}:${deps.version()}:${view.dark ? 1 : 0}`,
    () => {
      const entry = deps.entryFor(props.sessionId);
      const snapshot = entry && entry.snapshot;
      const update = (snapshot && snapshot.update) || null;
      const now = Date.now();
      /** @type {any[]} */
      const children = [];

      if (entry && entry.error) {
        children.push(
          ui.text(`Could not load workflows: ${fmt.truncate(entry.error, 160)}`, {
            ...SMALL,
            color: "status-danger",
            wrap: true,
          }),
        );
      }

      if (snapshot && snapshot.runs.length > 0) {
        const allRuns = /** @type {any[]} */ (snapshot.runs);
        const visible = allRuns.filter((run) => fmt.isActive(run) || fmt.showRunInPill(run, now)).slice(0, 4);
        const runs = visible.length > 0 ? visible : allRuns.slice(0, 2);
        runs.forEach((run, index) => {
          if (index > 0) children.push(ui.col({ key: `wf-pill-div-${index}`, w: "full", h: 0.5, fill: "border-base" }));
          children.push(renderPillRun(view, props, deps, run, now));
        });
      } else if (!(entry && entry.error) && !(update && fmt.showUpdateInPill(update))) {
        children.push(
          ui.col({ key: "wf-pill-empty", w: "full", gap: 4 }, [
            ui.text("No workflow runs in this session yet.", { ...BODY_MUTED, wrap: true }),
            ui.text("Start one with /workflow bug-hunt or ask the agent.", {
              ...SMALL,
              color: "text-weak",
              wrap: true,
            }),
          ]),
        );
      }

      if (update && fmt.showUpdateBanner(update)) {
        if (children.length > 0) {
          children.push(ui.col({ key: "wf-pill-update-div", w: "full", h: 0.5, fill: "border-base" }));
        }
        children.push(renderPillUpdate(view, props, deps, update));
      }

      const version = (snapshot && snapshot.plugin && snapshot.plugin.version) || (update && update.current) || "";
      if (version || update) {
        if (children.length > 0) {
          children.push(ui.col({ key: "wf-pill-footer-div", w: "full", h: 0.5, fill: "border-base" }));
        }
        children.push(
          ui.text(update ? `Workflows ${fmt.updateFooter(update)}` : `Workflows v${version}`, {
            ...TINY_PLAIN,
            wrap: true,
          }),
        );
      }

      return ui.col({ key: "workflows-menu", w: "full", gap: 8, pt: 4, px: 8, pb: 8 }, children);
    },
  );
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {any} run
 * @param {number} now
 */
function renderPillRun(view, props, deps, run, now) {
  const section = fmt.activeSection(run);
  const facts = [
    run.status,
    fmt.runDuration(run, now),
    section
      ? `now: ${section.title}${section.iteration > 1 ? ` #${section.iteration}` : ""}`
      : fmt.sectionProgress(run),
    `${run.agents.length} agent${run.agents.length === 1 ? "" : "s"}`,
    fmt.runUsageLabel(run),
    fmt.feedbackSummary(run),
  ]
    .filter(Boolean)
    .join(" · ");

  /** @type {any[]} */
  const actions = [];
  if (run.status === "running") {
    actions.push(controlButton(view, deps, props, run, "pause", "Pause", "neutral"));
    actions.push(controlButton(view, deps, props, run, "cancel", "Cancel", "danger"));
  } else if (run.status === "paused" || run.status === "queued") {
    actions.push(controlButton(view, deps, props, run, "resume", "Resume", "primary"));
    actions.push(controlButton(view, deps, props, run, "cancel", "Cancel", "danger"));
  } else if (run.resumable && fmt.isResumable(run.status)) {
    actions.push(controlButton(view, deps, props, run, "resume", "Resume", "primary"));
  }
  actions.push(
    ui.button({
      key: `wf-pill-open-${run.id}`,
      text: "Open panel",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => deps.openPanel(props.sessionId)),
    }),
  );

  return ui.col({ key: `wf-pill-run-${run.id}`, w: "full", gap: 4 }, [
    ui.row({ key: `wf-pill-run-head-${run.id}`, w: "full", gap: 6, align: "center", wrap: true }, [
      ui.text(run.name, LINE_STRONG),
      ui.badge({ text: run.status, variant: fmt.statusVariant(run.status) }),
      run.learning && run.learning.lessonsAdded > 0
        ? ui.badge({
            text: `+${run.learning.lessonsAdded} learned`,
            variant: "accent",
            icon: "workflows:workflow",
          })
        : null,
    ]),
    ui.text(facts, { ...SMALL_MUTED, wrap: true }),
    run.error
      ? ui.text(fmt.truncate(run.error, 200), { ...SMALL, color: "status-danger", wrap: true })
      : run.learning && run.learning.lessonsAdded > 0
        ? ui.text(
            `Retrospective saved ${run.learning.lessonsAdded} new lesson${run.learning.lessonsAdded === 1 ? "" : "s"}.`,
            { ...SMALL_MUTED, wrap: true },
          )
        : null,
    ui.row({ key: `wf-pill-run-actions-${run.id}`, w: "full", gap: 8, wrap: true, pt: 2 }, actions),
  ]);
}

/**
 * @param {any} view
 * @param {any} props
 * @param {any} deps
 * @param {any} update
 */
function renderPillUpdate(view, props, deps, update) {
  const tone = fmt.updateBannerTone(update);
  const icon = tone === "danger" ? "warning" : tone === "success" ? "circle-check" : "download";
  const color = tone === "danger" ? "status-danger" : tone === "success" ? "status-success" : "status-info";
  const title = fmt.updateBannerTitle(update);
  const settled = update.status === "applying" || update.status === "installed";
  /** @type {any[]} */
  const actions = [];

  if (update.status === "applying") {
    actions.push(
      ui.button({
        key: "wf-pill-update-applying",
        text: fmt.updateActionLabel(update),
        size: "small",
        variant: "primary",
        loading: true,
        disabled: true,
      }),
    );
  } else if (!settled && update.available && !update.dismissed) {
    if (update.canApply) {
      actions.push(
        ui.button({
          key: "wf-pill-update-apply",
          text: fmt.updateActionLabel(update),
          size: "small",
          variant: "primary",
          disabled: !fmt.canInstallUpdate(update),
          onPress: view.Handler(() => deps.applyUpdate(props.sessionId, props.directory)),
        }),
      );
    }
    if (update.latest) {
      actions.push(
        ui.button({
          key: "wf-pill-update-dismiss",
          text: "Dismiss",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => deps.dismissUpdate(props.sessionId, props.directory, update.latest)),
        }),
      );
    }
  }
  if (!settled && update.releaseUrl) {
    actions.push(
      ui.button({
        key: "wf-pill-update-notes",
        text: "Release notes",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => deps.openRelease(update.releaseUrl)),
      }),
    );
  }

  return ui.col({ key: "wf-pill-update", w: "full", gap: 4 }, [
    ui.row({ key: "wf-pill-update-head", w: "full", gap: 6, align: "center", wrap: true }, [
      ui.icon(icon, { size: 14, color, shrink: false }),
      ui.text(title, LINE_STRONG),
    ]),
    ui.text(fmt.updateBannerBody(update), { ...SMALL_MUTED, wrap: true }),
    actions.length > 0 ? ui.row({ key: "wf-pill-update-actions", w: "full", gap: 8, wrap: true, pt: 2 }, actions) : null,
  ]);
}

module.exports = { renderPanel, renderPillMenu };
