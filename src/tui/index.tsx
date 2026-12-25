import { Plugin } from "@opencode/plugin/tui"
import type { Context, PanelInput } from "@opencode/plugin/tui/context"
import { MouseButton, TextAttributes, type RGBA } from "@opentui/core"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { Accessor } from "solid-js"
import { WorkflowsRpc } from "../rpc.ts"
import type {
  WorkflowControlInput,
  WorkflowSnapshotPayload,
  WorkflowUpdateInput,
  WorkflowUpdatePayload,
} from "../rpc.ts"
import type {
  KnowledgeEntrySnapshot,
  WorkflowAgentState,
  WorkflowRunSnapshot,
  WorkflowSectionState,
  WorkflowUpdateInfo,
} from "../types.ts"
import { formatUsageCompact } from "../usage.ts"

const PANEL_NAME = "workflows"
const JUST_UPDATED_WINDOW_MS = 15 * 60_000

// Announcements survive the panel closing/reopening within one TUI session.
let announcedUpdateVersion = ""
let announcedJustUpdatedAt = -1

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s"
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rem = minutes % 60
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`
}

function truncate(value: string, max: number): string {
  const chars = Array.from(value.replace(/\s+/g, " ").trim())
  if (chars.length <= max) return chars.join("")
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`
}

function statusColor(theme: Context["theme"], status: string): RGBA {
  if (status === "running") return theme.text.feedback.info.base
  if (status === "completed") return theme.text.feedback.success.base
  if (status === "paused" || status === "queued" || status === "interrupted") return theme.text.feedback.warning.base
  if (status === "failed") return theme.text.feedback.error.base
  return theme.text.muted
}

function agentGlyph(status: string): string {
  if (status === "running") return "◐"
  if (status === "completed") return "✓"
  if (status === "failed") return "✗"
  if (status === "cancelled" || status === "skipped") return "–"
  return "○"
}

function runDuration(run: WorkflowRunSnapshot): string {
  if (run.startedAt === undefined) return ""
  const end = run.finishedAt ?? Date.now()
  return formatDuration(end - run.startedAt)
}

function isActive(run: WorkflowRunSnapshot): boolean {
  return run.status === "running" || run.status === "paused" || run.status === "queued"
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function directoryFor(context: Context, sessionID: string): string {
  return (
    context.data.session.get(sessionID)?.location?.directory ??
    context.location?.directory ??
    context.data.location.default().directory
  )
}

function defaultDirectory(context: Context): string {
  return context.location?.directory ?? context.data.location.default().directory
}

function describeCounts(runs: WorkflowRunSnapshot[]): string {
  const active = runs.filter(isActive).length
  const total = runs.length
  if (active > 0) return `${active} active · ${total} run${total === 1 ? "" : "s"}`
  return `${total} run${total === 1 ? "" : "s"}`
}

function runMeta(run: WorkflowRunSnapshot): string {
  const total = run.sections.length
  const completed = run.sections.filter((section) => section.status === "completed").length
  const runningAgents = run.agents.filter((agent) => agent.status === "running").length
  return [
    runDuration(run),
    total > 0 ? `${completed}/${total} sections` : "",
    `${run.agents.length} agent${run.agents.length === 1 ? "" : "s"}${runningAgents > 0 ? ` (${runningAgents} running)` : ""}`,
    formatUsageCompact({ tokens: run.tokens, cost: run.cost }),
    run.feedbacks && run.feedbacks.length > 0
      ? `${run.feedbacks.length} feedback${run.feedbacks.length === 1 ? "" : "s"}`
      : "",
    run.attempt > 1 ? `attempt ${run.attempt}` : "",
    run.resumable ? "resumable" : "",
  ]
    .filter(Boolean)
    .join(" · ")
}

function updateVisible(update: WorkflowUpdateInfo | undefined): boolean {
  if (!update) return false
  if (update.status === "applying" || update.status === "installed") return true
  return Boolean(update.available && !update.dismissed)
}

function updateColors(theme: Context["theme"], update: WorkflowUpdateInfo | undefined): { glyph: string; color: RGBA } {
  if (!update) return { glyph: "●", color: theme.text.feedback.info.base }
  if (update.status === "error") return { glyph: "✗", color: theme.text.feedback.error.base }
  if (update.status === "installed") return { glyph: "✓", color: theme.text.feedback.success.base }
  if (update.status === "applying") return { glyph: "◐", color: theme.text.feedback.info.base }
  return { glyph: "●", color: theme.text.feedback.info.base }
}

function updateHeader(update: WorkflowUpdateInfo): string {
  if (update.status === "applying") return `Updating to v${update.latest ?? "…"}…`
  if (update.status === "installed") return `v${update.latest ?? update.current} installed`
  if (update.status === "error" && update.available) return `Update v${update.latest ?? "…"} failed`
  return `Update v${update.latest ?? "…"} available`
}

function updateDetail(update: WorkflowUpdateInfo): string {
  if (update.status === "applying") return "downloading from GitHub"
  if (update.status === "installed") return "reloading plugin"
  if (update.busy) return "waiting for active workflows"
  if (update.mode !== "managed") return `${update.mode} copy`
  if (update.autoUpdate) return "installs automatically"
  return `current v${update.current}`
}

function updateBody(update: WorkflowUpdateInfo): string {
  if (update.status === "applying") return "Files are staged and replaced in place; OpenCode reloads the plugin automatically."
  if (update.status === "installed") return "The files are replaced. OpenCode reloads the plugin automatically; restart if it does not."
  if (update.status === "error" && update.error) return truncate(update.error, 280)
  if (update.mode !== "managed") {
    return `Installed v${update.current}. This ${update.mode} copy cannot self-install; use the managed install for automatic updates.`
  }
  if (update.busy) return "It installs as soon as active workflows finish."
  if (!update.autoUpdate) return "Automatic updates are off; press u to install."
  return "Installs automatically from GitHub when idle."
}

function canInstallNow(update: WorkflowUpdateInfo | undefined): boolean {
  if (!update) return false
  if (!update.available || update.dismissed) return false
  if (!update.canApply || update.busy) return false
  return update.status !== "applying" && update.status !== "installed"
}

async function rpcUpdate(context: Context, input: WorkflowUpdateInput, directory: string): Promise<WorkflowUpdatePayload> {
  const rpc = context.client.rpc(WorkflowsRpc)
  return (await rpc.update(input, { location: { directory } })) as WorkflowUpdatePayload
}

async function checkUpdatesCommand(context: Context): Promise<void> {
  try {
    const payload = await rpcUpdate(context, { action: "check" }, defaultDirectory(context))
    const update = payload.update
    if (update.available && !update.dismissed) {
      context.ui.toast.show({
        title: "Update available",
        message: `Workflows v${update.latest} is available (current v${update.current}).`,
        variant: "info",
      })
    } else {
      context.ui.toast.show({
        title: "Workflows is up to date",
        message: `v${update.current} is the latest release.`,
        variant: "info",
      })
    }
  } catch (error) {
    context.ui.toast.show({ title: "Update check failed", message: errorMessage(error), variant: "error" })
  }
}

async function applyUpdateCommand(context: Context): Promise<void> {
  try {
    const payload = await rpcUpdate(context, { action: "apply" }, defaultDirectory(context))
    if (payload.update.status === "installed") {
      context.ui.toast.show({
        title: "Workflows updated",
        message: `v${payload.update.latest} installed. OpenCode reloads the plugin automatically.`,
        variant: "success",
      })
    }
  } catch (error) {
    const message = errorMessage(error)
    if (/already up to date/i.test(message)) {
      context.ui.toast.show({ title: "Workflows is up to date", message, variant: "info" })
    } else {
      context.ui.toast.show({ title: "Update not installed", message, variant: "error" })
    }
  }
}

function WorkflowPanel(props: { context: Context; panel: PanelInput }) {
  const context = props.context
  const theme = context.theme
  const rpc = context.client.rpc(WorkflowsRpc)
  const [snapshot, setSnapshot] = createSignal<WorkflowSnapshotPayload | undefined>(undefined)
  const [selectedID, setSelectedID] = createSignal<string | undefined>(undefined)
  const [errorText, setErrorText] = createSignal<string | undefined>(undefined)
  let requestID = 0
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const runs = createMemo(() => snapshot()?.runs ?? [])
  const update = createMemo(() => snapshot()?.update)
  const version = createMemo(() => snapshot()?.plugin?.version ?? snapshot()?.update?.current ?? "")
  const docked = () => props.panel.presentation === "panel"
  const surface = () => (docked() ? theme.background.raised.base : theme.background.base)
  const cardSurface = () => (docked() ? theme.background.raised.high : theme.background.raised.base)
  const keyColor = () => (props.panel.focused ? theme.background.action.primary.focused : theme.text.muted)

  const selected = createMemo<WorkflowRunSnapshot | undefined>(() => {
    const list = runs()
    const wanted = selectedID()
    return (
      list.find((run) => run.id === wanted) ??
      list.find((run) => run.status === "running" || run.status === "paused") ??
      list[0]
    )
  })

  const announce = (incoming: WorkflowUpdateInfo | undefined) => {
    if (!incoming) return
    if (incoming.justUpdated && incoming.justUpdated.at !== announcedJustUpdatedAt) {
      announcedJustUpdatedAt = incoming.justUpdated.at
      if (Date.now() - incoming.justUpdated.at <= JUST_UPDATED_WINDOW_MS) {
        context.ui.toast.show({
          title: "Workflows updated",
          message: `v${incoming.justUpdated.to} is active (was v${incoming.justUpdated.from}).`,
          variant: "success",
        })
      }
    }
    if (incoming.available && !incoming.dismissed && incoming.latest && incoming.latest !== announcedUpdateVersion) {
      announcedUpdateVersion = incoming.latest
      const message = incoming.busy
        ? `v${incoming.latest} is ready; it installs after active workflows finish.`
        : incoming.mode === "managed" && incoming.autoUpdate
          ? `Installing v${incoming.latest} from GitHub when idle.`
          : `v${incoming.latest} is available (current v${incoming.current}).`
      context.ui.toast.show({ title: "Workflows update available", message, variant: "info" })
    }
  }

  const load = async () => {
    const current = ++requestID
    try {
      const payload = (await rpc.snapshot(
        { sessionID: props.panel.sessionID },
        { location: { directory: directoryFor(context, props.panel.sessionID) } },
      )) as WorkflowSnapshotPayload
      if (current !== requestID) return
      setSnapshot(payload)
      setErrorText(undefined)
      announce(payload.update)
    } catch (error) {
      if (current !== requestID) return
      setErrorText(errorMessage(error))
    }
  }

  const scheduleRefresh = (delay = 120) => {
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void load()
    }, delay)
  }

  const selectRelative = (delta: number) => {
    const list = runs()
    if (list.length === 0) return
    const current = selected()
    const index = current ? list.findIndex((run) => run.id === current.id) : 0
    const next = (index + delta + list.length) % list.length
    const run = list[next]
    if (run) setSelectedID(run.id)
  }

  const sendControl = async (action: WorkflowControlInput["action"], runID: string) => {
    try {
      await rpc.control(
        { runID, action },
        { location: { directory: directoryFor(context, props.panel.sessionID) } },
      )
      scheduleRefresh(60)
    } catch (error) {
      context.ui.toast.show({
        title: "Workflow action failed",
        message: errorMessage(error),
        variant: "error",
      })
    }
  }

  const sendUpdate = async (action: "check" | "apply" | "dismiss", versionToDismiss?: string) => {
    try {
      const payload = await rpcUpdate(
        context,
        {
          action,
          ...(action === "dismiss" && versionToDismiss ? { version: versionToDismiss } : {}),
        },
        directoryFor(context, props.panel.sessionID),
      )
      const next = payload.update
      if (action === "check") {
        if (next.available && !next.dismissed) {
          context.ui.toast.show({
            title: "Update available",
            message: `Workflows v${next.latest} is available (current v${next.current}).`,
            variant: "info",
          })
        } else {
          context.ui.toast.show({
            title: "Workflows is up to date",
            message: `v${next.current} is the latest release.`,
            variant: "info",
          })
        }
      } else if (action === "apply" && next.status === "installed") {
        context.ui.toast.show({
          title: "Workflows updated",
          message: `v${next.latest} installed. OpenCode reloads the plugin automatically.`,
          variant: "success",
        })
      }
      scheduleRefresh(60)
    } catch (error) {
      const message = errorMessage(error)
      const title =
        action === "apply"
          ? "Update failed"
          : action === "check"
            ? "Update check failed"
            : "Could not dismiss update"
      context.ui.toast.show({ title, message, variant: "error" })
    }
  }

  const openAgent = (agent: WorkflowAgentState) => {
    if (!agent.childSessionID) return
    context.ui.router.navigate({ type: "session", sessionID: agent.childSessionID })
  }

  const stopEvents = rpc.events.on("changed", () => scheduleRefresh())
  const stopReconnect = context.data.on("server.connected", () => void load())
  onMount(() => {
    void load()
  })
  const poll = setInterval(() => void load(), 3_000)
  onCleanup(() => {
    stopEvents()
    stopReconnect()
    clearInterval(poll)
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
  })

  const selectedActionLabel = () => {
    const run = selected()
    if (!run) return "cancel"
    if (isActive(run)) return "cancel"
    return run.resumable ? "resume" : "cancel"
  }

  const updateInstallable = () => canInstallNow(update())
  const updateDismissible = () => {
    const current = update()
    return Boolean(current && current.available && !current.dismissed && current.latest)
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 20,
    enabled: () => props.panel.focused,
    commands: [
      {
        id: "workflows.panel.refresh",
        title: "Refresh workflows",
        bind: "r",
        run: () => {
          void load()
        },
      },
      {
        id: "workflows.panel.previous",
        title: "Previous workflow run",
        bind: "left",
        run: () => selectRelative(-1),
      },
      {
        id: "workflows.panel.next",
        title: "Next workflow run",
        bind: "right",
        run: () => selectRelative(1),
      },
      {
        id: "workflows.panel.pause",
        title: "Pause or resume selected workflow",
        bind: "p",
        enabled: () => {
          const run = selected()
          return run !== undefined && (run.status === "running" || run.status === "paused")
        },
        run: () => {
          const run = selected()
          if (!run) return
          void sendControl(run.status === "paused" ? "resume" : "pause", run.id)
        },
      },
      {
        id: "workflows.panel.cancel",
        title: "Cancel selected workflow",
        bind: "x",
        enabled: () => {
          const run = selected()
          return run !== undefined && (isActive(run) || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted")
        },
        run: () => {
          const run = selected()
          if (!run) return
          if (isActive(run)) {
            void sendControl("cancel", run.id)
          } else if (run.resumable) {
            void sendControl("resume", run.id)
          }
        },
      },
      {
        id: "workflows.panel.check-update",
        title: "Check for Workflows updates",
        bind: "c",
        run: () => {
          void sendUpdate("check")
        },
      },
      {
        id: "workflows.panel.install-update",
        title: "Install Workflows update",
        bind: "u",
        enabled: () => updateInstallable(),
        run: () => {
          void sendUpdate("apply")
        },
      },
      {
        id: "workflows.panel.dismiss-update",
        title: "Dismiss Workflows update",
        bind: "d",
        enabled: () => updateDismissible(),
        run: () => {
          const current = update()
          if (current && current.latest) void sendUpdate("dismiss", current.latest)
        },
      },
      {
        id: "workflows.panel.close",
        title: "Close workflows panel",
        bind: "escape",
        run: () => {
          props.panel.close()
        },
      },
    ],
  }))

  const renderSection = (run: WorkflowRunSnapshot, section: WorkflowSectionState) => {
    const agents = run.agents.filter((agent) => agent.sectionId === section.id)
    return (
      <box flexDirection="column" flexShrink={0} marginTop={1}>
        <box flexDirection="row" gap={1} flexShrink={0}>
          <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
            {section.title}
            {section.iteration > 1 ? ` #${section.iteration}` : ""}
          </text>
          <text fg={statusColor(theme, section.status)} wrapMode="none">
            {section.status}
          </text>
          <Show when={section.summary}>
            <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate>
              {` · ${section.summary ?? ""}`}
            </text>
          </Show>
        </box>
        <Show when={agents.length === 0}>
          <text fg={theme.text.muted} paddingLeft={1} wrapMode="none">
            No agents in this section yet
          </text>
        </Show>
        <For each={agents}>
          {(agent) => {
            const elapsed =
              agent.startedAt !== undefined && agent.status === "running"
                ? formatDuration(Date.now() - agent.startedAt)
                : agent.startedAt !== undefined && agent.finishedAt !== undefined
                  ? formatDuration(agent.finishedAt - agent.startedAt)
                  : ""
            const meta = [agent.agent, agent.replayed ? "replayed" : "", elapsed, agent.status === "completed" && agent.childSessionID ? "open ↗" : ""]
              .filter(Boolean)
              .join(" · ")
            const usage = formatUsageCompact({ tokens: agent.tokens, cost: agent.cost })
            return (
              <box
                flexDirection="column"
                flexShrink={0}
                paddingLeft={1}
                onMouseUp={(event) => {
                  if (event.button !== MouseButton.LEFT) return
                  event.stopPropagation()
                  openAgent(agent)
                }}
              >
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <text fg={statusColor(theme, agent.status)} wrapMode="none">
                    {agentGlyph(agent.status)}
                  </text>
                  <text fg={theme.text.base} wrapMode="none">
                    {truncate(agent.label, 40)}
                  </text>
                  <Show when={usage}>
                    <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                      {usage}
                    </text>
                  </Show>
                  <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate>
                    {meta}
                  </text>
                </box>
                <Show when={agent.error || agent.resultPreview}>
                  <text
                    fg={agent.error ? theme.text.feedback.error.base : theme.text.muted}
                    paddingLeft={2}
                    wrapMode="word"
                  >
                    {truncate(agent.error ?? agent.resultPreview ?? "", 260)}
                  </text>
                </Show>
              </box>
            )
          }}
        </For>
      </box>
    )
  }

  const renderRunDetail = (run: WorkflowRunSnapshot) => {
    const knowledge = run.knowledge.filter((entry) => entry.kind !== "lesson")
    return (
      <box
        flexDirection="column"
        flexShrink={0}
        marginTop={1}
        paddingLeft={1}
        paddingRight={1}
        paddingTop={1}
        paddingBottom={1}
        backgroundColor={cardSurface()}
      >
        <box flexDirection="row" gap={1} flexShrink={0}>
          <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
            {run.name}
          </text>
          <text fg={statusColor(theme, run.status)} wrapMode="none">
            {run.status}
          </text>
          <Show when={run.learning.lessonsAdded > 0}>
            <text fg={theme.text.feedback.success.base} wrapMode="none">
              {`· +${run.learning.lessonsAdded} learned`}
            </text>
          </Show>
        </box>
        <Show when={run.description}>
          <text fg={theme.text.muted} wrapMode="word">
            {run.description}
          </text>
        </Show>
        <text fg={theme.text.muted} wrapMode="word">
          {runMeta(run)}
        </text>
        <Show when={run.plan.length > 0 && run.sections.length === 0}>
          <text fg={theme.text.muted} wrapMode="word">
            Planned: {run.plan.join(" → ")}
          </text>
        </Show>

        <For each={run.sections}>{(section) => renderSection(run, section)}</For>

        <Show when={knowledge.length > 0}>
          <box flexDirection="column" flexShrink={0} marginTop={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Shared knowledge · {knowledge.length}
            </text>
            <For each={knowledge.slice(-5)}>
              {(entry: KnowledgeEntrySnapshot) => (
                <text fg={theme.text.muted} paddingLeft={1} wrapMode="word">
                  • {entry.kind === "note" ? `note:${entry.key ?? "?"}` : entry.label ?? entry.key ?? "agent"} — {truncate(entry.summary, 220)}
                </text>
              )}
            </For>
          </box>
        </Show>

        <Show when={run.feedbacks && run.feedbacks.length > 0}>
          <box flexDirection="column" flexShrink={0} marginTop={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Feedback · {run.feedbacks?.length ?? 0}
            </text>
            <For each={run.feedbacks}>
              {(feedback) => (
                <box flexDirection="column" flexShrink={0} paddingLeft={1}>
                  <box flexDirection="row" gap={1} flexShrink={0}>
                    <text
                      fg={
                        feedback.status === "failed"
                          ? theme.text.feedback.error.base
                          : feedback.status === "deduped"
                            ? theme.text.feedback.info.base
                            : theme.text.feedback.success.base
                      }
                      wrapMode="none"
                    >
                      {feedback.status === "failed" ? "✗" : feedback.status === "deduped" ? "↺" : "✓"}
                    </text>
                    <text fg={theme.text.base} wrapMode="none">
                      {`[${feedback.kind}] ${truncate(feedback.summary, 60)}`}
                    </text>
                    <Show when={feedback.issueNumber}>
                      <text fg={theme.text.muted} wrapMode="none">
                        {`#${feedback.issueNumber}`}
                      </text>
                    </Show>
                  </box>
                  <text
                    fg={feedback.status === "failed" ? theme.text.feedback.error.base : theme.text.muted}
                    paddingLeft={2}
                    wrapMode="word"
                  >
                    {feedback.status === "filed"
                      ? `Filed as issue #${feedback.issueNumber ?? "?"}${feedback.issueUrl ? ` — ${feedback.issueUrl}` : ""}`
                      : feedback.status === "deduped"
                        ? `Matched existing issue #${feedback.issueNumber ?? "?"}${feedback.issueUrl ? ` — ${feedback.issueUrl}` : ""}`
                        : `Not filed automatically: ${truncate(feedback.error ?? "unknown error", 220)}`}
                  </text>
                </box>
              )}
            </For>
          </box>
        </Show>

        <Show when={run.learning.reflected || run.learning.error}>
          <box flexDirection="column" flexShrink={0} marginTop={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Retrospective
            </text>
            <text fg={run.learning.error ? theme.text.feedback.warning.base : theme.text.muted} wrapMode="word">
              {run.learning.error
                ? `Reflection failed: ${truncate(run.learning.error, 300)}`
                : `Saved ${run.learning.lessonsAdded} new lesson${run.learning.lessonsAdded === 1 ? "" : "s"} to workflow memory.`}
            </text>
          </box>
        </Show>

        <Show when={run.error}>
          <box flexDirection="column" flexShrink={0} marginTop={1}>
            <text fg={theme.text.feedback.error.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Error
            </text>
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {truncate(run.error ?? "", 1000)}
            </text>
          </box>
        </Show>

        <Show when={run.result !== undefined}>
          <box flexDirection="column" flexShrink={0} marginTop={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Result
            </text>
            <text fg={theme.text.muted} wrapMode="word">
              {truncate(
                typeof run.result === "string" ? (run.result as string) : JSON.stringify(run.result),
                2500,
              )}
            </text>
          </box>
        </Show>

        <Show when={run.logs.length > 0}>
          <box flexDirection="column" flexShrink={0} marginTop={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Log
            </text>
            <For each={run.logs.slice(-6)}>
              {(line) => (
                <text fg={theme.text.muted} paddingLeft={1} wrapMode="word">
                  {truncate(line, 240)}
                </text>
              )}
            </For>
          </box>
        </Show>
      </box>
    )
  }

  const updateInfo = () => update()
  const colors = () => updateColors(theme, update())

  return (
    <box width="100%" height="100%" backgroundColor={surface()} flexDirection="column">
      <box
        paddingLeft={2}
        paddingRight={2}
        paddingTop={docked() ? 1 : 0}
        height={docked() ? 2 : 1}
        flexShrink={0}
        flexDirection="row"
        gap={1}
      >
        <text fg={theme.text.action.secondary.base} attributes={TextAttributes.BOLD} flexShrink={0} wrapMode="none">
          Workflows
        </text>
        <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate>
          {` · ${describeCounts(runs())}${version() ? ` · v${version()}` : ""}`}
        </text>
        <Show when={update()?.status === "checking"}>
          <text fg={theme.text.muted} flexShrink={0} wrapMode="none">
            checking updates…
          </text>
        </Show>
        <Show when={update()?.status === "error" && !update()?.available}>
          <text fg={theme.text.feedback.warning.base} flexShrink={0} wrapMode="none">
            update check failed
          </text>
        </Show>
      </box>

      <Show when={updateVisible(update())}>
        <box
          flexShrink={0}
          flexDirection="column"
          marginLeft={2}
          marginRight={2}
          backgroundColor={cardSurface()}
          paddingLeft={1}
          paddingRight={1}
          onMouseUp={(event) => {
            if (event.button !== MouseButton.LEFT) return
            event.stopPropagation()
            if (updateInstallable()) {
              void sendUpdate("apply")
            } else if (update() && !update()!.canApply && update()!.available && !update()!.dismissed) {
              context.ui.toast.show({
                title: "Managed install required",
                message: `This plugin runs from a ${update()!.mode} copy; automatic installs require the managed copy.`,
                variant: "info",
              })
            }
          }}
        >
          <box flexDirection="row" gap={1} flexShrink={0}>
            <text fg={colors().color} wrapMode="none">
              {colors().glyph}
            </text>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              {updateInfo() ? updateHeader(updateInfo()!) : ""}
            </text>
            <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate>
              {updateInfo() ? updateDetail(updateInfo()!) : ""}
            </text>
          </box>
          <text fg={theme.text.muted} wrapMode="word">
            {updateInfo() ? updateBody(updateInfo()!) : ""}
          </text>
        </box>
      </Show>

      <Show when={errorText()}>
        {(message: Accessor<string>) => (
          <box flexShrink={0} paddingLeft={2} paddingRight={2} paddingTop={1}>
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {message()}
            </text>
          </box>
        )}
      </Show>

      <Show
        when={snapshot()}
        fallback={
          <box flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1}>
            <text fg={theme.text.muted}>Loading workflows…</text>
          </box>
        }
      >
        <Show
          when={runs().length > 0}
          fallback={
            <box
              flexGrow={1}
              minHeight={0}
              flexDirection="column"
              gap={1}
              paddingLeft={2}
              paddingRight={2}
              paddingTop={1}
            >
              <text fg={theme.text.muted}>No workflow runs for this session yet.</text>
              <text fg={theme.text.muted} wrapMode="word">
                Start one with /workflow bug-hunt, or ask the agent to run a workflow. Each workflow agent is a real
                child session and appears in the Subagents view.
              </text>
            </box>
          }
        >
          <box flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1} flexDirection="column">
            <scrollbox flexGrow={1} minHeight={0} scrollbarOptions={{ visible: true }}>
              <box flexDirection="column" paddingBottom={1}>
                <box flexDirection="column" flexShrink={0}>
                  <For each={runs()}>
                    {(run) => {
                      const isSelected = () => selected()?.id === run.id
                      return (
                        <box
                          flexDirection="row"
                          height={1}
                          flexShrink={0}
                          backgroundColor={isSelected() ? cardSurface() : surface()}
                          onMouseUp={(event) => {
                            if (event.button !== MouseButton.LEFT) return
                            event.stopPropagation()
                            setSelectedID(run.id)
                          }}
                        >
                          <text
                            fg={isSelected() ? theme.text.action.primary.selected : theme.text.muted}
                            wrapMode="none"
                          >
                            {isSelected() ? "▸ " : "  "}
                          </text>
                          <text
                            fg={isSelected() ? theme.text.action.primary.selected : theme.text.base}
                            wrapMode="none"
                          >
                            {run.name}
                          </text>
                          <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate>
                            {` · ${run.status}${run.learning.reflected && run.learning.lessonsAdded > 0 ? ` · +${run.learning.lessonsAdded} lesson${run.learning.lessonsAdded === 1 ? "" : "s"}` : ""}`}
                          </text>
                        </box>
                      )
                    }}
                  </For>
                </box>

                <Show when={selected()}>{(run: Accessor<WorkflowRunSnapshot>) => renderRunDetail(run())}</Show>
              </box>
            </scrollbox>
          </box>
        </Show>
      </Show>

      <box
        flexShrink={0}
        flexDirection="column"
        backgroundColor={theme.background.base}
        paddingLeft={2}
        paddingRight={1}
      >
        <box height={1} flexShrink={0} flexDirection="row">
          <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate selectable={false}>
            <span style={{ fg: keyColor() }}>←/→</span>
            <span> run · </span>
            <span style={{ fg: keyColor() }}>p</span>
            <span> pause/resume · </span>
            <span style={{ fg: keyColor() }}>x</span>
            <span> {selectedActionLabel()} · </span>
            <span style={{ fg: keyColor() }}>r</span>
            <span> refresh · </span>
            <span style={{ fg: keyColor() }}>c</span>
            <span> check · </span>
            {updateInstallable() ? (
              <>
                <span style={{ fg: keyColor() }}>u</span>
                <span> update · </span>
              </>
            ) : null}
            {updateDismissible() ? (
              <>
                <span style={{ fg: keyColor() }}>d</span>
                <span> dismiss · </span>
              </>
            ) : null}
            <span style={{ fg: keyColor() }}>esc</span>
            <span> close</span>
          </text>
        </box>
        <Show when={props.panel.width >= 64}>
          <text fg={theme.text.muted} wrapMode="none" truncate selectable={false}>
            Click an agent row to open its child session; workflow agents also appear in Subagents.
          </text>
        </Show>
      </box>
    </box>
  )
}

function openWorkflowsPanel(context: Context) {
  const route = context.ui.router.current()
  if (route.type !== "session") {
    context.ui.toast.show({ message: "Open a session first to view its workflows.", variant: "info" })
    return
  }
  const current = context.ui.panel.current()
  if (current?.name === PANEL_NAME && current.sessionID === route.sessionID) {
    context.ui.panel.close()
    return
  }
  if (!context.ui.panel.open(PANEL_NAME)) {
    context.ui.toast.show({ message: "Workflows panel is only available inside a session.", variant: "info" })
  }
}

export default Plugin.define({
  id: "opencode.workflows.tui",
  setup(context) {
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL_NAME}>
          <WorkflowPanel context={context} panel={panel} />
        </Show>
      ),
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "workflows.open",
          title: "Workflows: Open panel",
          description: "View workflow runs, sections, agents and shared knowledge for this session",
          group: "Workflows",
          palette: true,
          suggested: true,
          slash: { name: "workflows" },
          run: () => openWorkflowsPanel(context),
        },
        {
          id: "workflows.update.check",
          title: "Workflows: Check for updates",
          description: "Check GitHub releases for a newer Workflows version",
          group: "Workflows",
          palette: true,
          run: () => void checkUpdatesCommand(context),
        },
        {
          id: "workflows.update.apply",
          title: "Workflows: Install update",
          description: "Download and install the latest Workflows release from GitHub",
          group: "Workflows",
          palette: true,
          run: () => void applyUpdateCommand(context),
        },
      ],
    }))
  },
})
