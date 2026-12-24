import { Plugin } from "@opencode/plugin/tui"
import type { Context, PanelInput } from "@opencode/plugin/tui/context"
import { TextAttributes, type RGBA } from "@opentui/core"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { Accessor } from "solid-js"
import { WorkflowsRpc } from "../rpc.ts"
import type { WorkflowControlInput, WorkflowSnapshotPayload } from "../rpc.ts"
import type {
  KnowledgeEntrySnapshot,
  WorkflowAgentState,
  WorkflowRunSnapshot,
  WorkflowSectionState,
} from "../types.ts"

const PANEL_NAME = "workflows"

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
  if (status === "running" || status === "completed") return theme.text.feedback.success.base
  if (status === "paused" || status === "interrupted" || status === "queued") return theme.text.feedback.warning.base
  if (status === "failed") return theme.text.feedback.error.base
  return theme.text.muted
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
  const selected = createMemo<WorkflowRunSnapshot | undefined>(() => {
    const list = runs()
    const wanted = selectedID()
    return (
      list.find((run) => run.id === wanted) ??
      list.find((run) => run.status === "running" || run.status === "paused") ??
      list[0]
    )
  })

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
      <box flexDirection="column" marginTop={1}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
          {section.title}
          {section.iteration > 1 ? ` #${section.iteration}` : ""} · {section.status}
          {section.summary ? ` · ${truncate(section.summary, 70)}` : ""}
        </text>
        <For each={agents}>
          {(agent) => (
            <box
              flexDirection="row"
              paddingLeft={2}
              onMouseUp={() => openAgent(agent)}
            >
              <text fg={statusColor(theme, agent.status)} wrapMode="none">
                {agent.status === "running" ? "◐" : agent.status === "completed" ? "✓" : agent.status === "failed" ? "✗" : "·"}{" "}
              </text>
              <text fg={theme.text.base} wrapMode="none">
                {truncate(agent.label, 40)}
              </text>
              <text fg={theme.text.muted} wrapMode="none">
                {" "}
                ({agent.agent}
                {agent.replayed ? ", replayed" : ""}) · {agent.status}
                {agent.startedAt !== undefined && agent.status === "running"
                  ? ` ${formatDuration(Date.now() - agent.startedAt)}`
                  : agent.startedAt !== undefined && agent.finishedAt !== undefined
                    ? ` ${formatDuration(agent.finishedAt - agent.startedAt)}`
                    : ""}
              </text>
            </box>
          )}
        </For>
        <Show when={agents.length > 0}>
          <For each={agents}>
            {(agent) => (
              <Show when={agent.error || agent.resultPreview}>
                <text fg={agent.error ? theme.text.feedback.error.base : theme.text.muted} paddingLeft={4} wrapMode="word">
                  {truncate(agent.error ?? agent.resultPreview ?? "", 300)}
                </text>
              </Show>
            )}
          </For>
        </Show>
      </box>
    )
  }

  return (
    <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1} gap={1}>
      <box flexDirection="row" flexShrink={0} justifyContent="space-between">
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          Workflows
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {runs().length} run{runs().length === 1 ? "" : "s"} · session {truncate(props.panel.sessionID, 14)}
        </text>
      </box>

      <Show when={errorText()}>
        {(message: Accessor<string>) => (
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            {message()}
          </text>
        )}
      </Show>

      <Show
        when={snapshot()}
        fallback={
          <text fg={theme.text.muted}>Loading workflow runs…</text>
        }
      >
        <Show
          when={runs().length > 0}
          fallback={
            <box flexDirection="column" gap={1}>
              <text fg={theme.text.muted}>No workflow runs for this session yet.</text>
              <text fg={theme.text.muted} wrapMode="word">
                Ask the agent to start a workflow (it uses the workflow tool), or run /workflow &lt;name&gt; (for example /workflow bug-hunt). Each workflow agent is also a real child session visible in the Subagents tab.
              </text>
            </box>
          }
        >
          <box flexDirection="column" flexShrink={0} gap={0}>
            <For each={runs()}>
              {(run) => {
                const isSelected = () => selected()?.id === run.id
                return (
                  <box
                    flexDirection="row"
                    backgroundColor={isSelected() ? theme.background.action.primary.selected : undefined}
                    onMouseUp={() => setSelectedID(run.id)}
                  >
                    <text fg={isSelected() ? theme.text.action.primary.selected : theme.text.muted} wrapMode="none">
                      {isSelected() ? "▸ " : "  "}
                    </text>
                    <text fg={statusColor(theme, run.status)} wrapMode="none">
                      {run.name}
                    </text>
                    <text fg={isSelected() ? theme.text.action.primary.selected : theme.text.muted} wrapMode="none">
                      {" "}
                      · {run.status}
                      {run.learning.reflected && run.learning.lessonsAdded > 0
                        ? ` · +${run.learning.lessonsAdded} lesson${run.learning.lessonsAdded === 1 ? "" : "s"}`
                        : ""}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>

          <Show when={selected()}>
            {(runAccessor: Accessor<WorkflowRunSnapshot>) => {
              const run = createMemo(() => runAccessor())
              return (
                <scrollbox flexGrow={1} minHeight={0} scrollbarOptions={{ visible: true }}>
                  <box flexDirection="column" gap={0} paddingRight={1}>
                    <text fg={theme.text.muted} wrapMode="word">
                      {run().description}
                    </text>
                    <text fg={theme.text.muted} wrapMode="word">
                      run {run().id} · {run().status} · {runDuration(run())} · {run().agents.length} agent
                      {run().agents.length === 1 ? "" : "s"}
                      {run().attempt > 1 ? ` · attempt ${run().attempt}` : ""}
                      {run().resumable ? " · resumable" : ""}
                    </text>
                    <Show when={run().plan.length > 0 && run().sections.length === 0}>
                      <text fg={theme.text.muted} wrapMode="word">
                        planned: {run().plan.join(" → ")}
                      </text>
                    </Show>

                    <For each={run().sections}>{(section) => renderSection(run(), section)}</For>

                    <Show when={run().knowledge.filter((entry) => entry.kind !== "lesson").length > 0}>
                      <box flexDirection="column" marginTop={1}>
                        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                          Shared knowledge
                        </text>
                        <For each={run().knowledge.filter((entry) => entry.kind !== "lesson").slice(-5)}>
                          {(entry: KnowledgeEntrySnapshot) => (
                            <text fg={theme.text.muted} wrapMode="word">
                              • {entry.kind === "note" ? `note:${entry.key ?? "?"}` : entry.label ?? entry.key ?? "agent"} · {truncate(entry.summary, 220)}
                            </text>
                          )}
                        </For>
                      </box>
                    </Show>

                    <Show when={run().learning.reflected || run().learning.error}>
                      <box flexDirection="column" marginTop={1}>
                        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                          Learning
                        </text>
                        <text fg={run().learning.error ? theme.text.feedback.warning.base : theme.text.muted} wrapMode="word">
                          {run().learning.error
                            ? `reflection failed: ${truncate(run().learning.error ?? "", 300)}`
                            : `retrospective saved ${run().learning.lessonsAdded} new lesson${run().learning.lessonsAdded === 1 ? "" : "s"} to workflow memory`}
                        </text>
                      </box>
                    </Show>

                    <Show when={run().error}>
                      <box flexDirection="column" marginTop={1}>
                        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                          Error
                        </text>
                        <text fg={theme.text.feedback.error.base} wrapMode="word">
                          {truncate(run().error ?? "", 1000)}
                        </text>
                      </box>
                    </Show>

                    <Show when={run().result !== undefined}>
                      <box flexDirection="column" marginTop={1}>
                        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                          Result
                        </text>
                        <text fg={theme.text.muted} wrapMode="word">
                          {truncate(
                            typeof run().result === "string" ? (run().result as string) : JSON.stringify(run().result),
                            2500,
                          )}
                        </text>
                      </box>
                    </Show>

                    <Show when={run().logs.length > 0}>
                      <box flexDirection="column" marginTop={1}>
                        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                          Log
                        </text>
                        <For each={run().logs.slice(-6)}>
                          {(line) => (
                            <text fg={theme.text.muted} wrapMode="word">
                              {truncate(line, 240)}
                            </text>
                          )}
                        </For>
                      </box>
                    </Show>
                  </box>
                </scrollbox>
              )
            }}
          </Show>
        </Show>
      </Show>

      <box flexShrink={0} flexDirection="column">
        <text fg={theme.text.muted} wrapMode="none">
          ←/→ run · p pause/resume · x {selected() && isActive(selected()!) ? "cancel" : selected()?.resumable ? "resume" : "cancel"} · r refresh · esc close
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          Click an agent row to open its child session. Agents also appear in the Subagents view.
        </text>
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
      ],
    }))
  },
})
