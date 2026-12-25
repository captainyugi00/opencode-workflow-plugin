// Desktop (OpenCode Desktop) window half of the Workflows plugin.
// Shows workflow runs as a session side panel and a composer pill above the
// input. All state comes from the server plugin's `workflows` RPC; workflow
// agents themselves are real child sessions, so they also appear in the normal
// Subagents view and the activity capsule above the composer.

const plugin = require("@opencode/plugin");
const fmt = require("./format.js");
const view = require("./view.js");

module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Tabs = ctx.GetService("Tabs");
  const Toast = ctx.GetService("Toast");
  const Popover = ctx.GetService("Popover");
  const Links = ctx.GetService("Links");

  const changed = ctx.CreateSignal();
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Set<string>} */
  const owned = new Set();
  /** @type {any} */
  let globalUpdate = null;
  let pluginVersion = "";
  let announcedAvailable = "";
  let announcedUpdatedAt = 0;
  let versionCounter = 0;
  let disposed = false;
  /** @type {TaskHandle | null} */
  let debounce = null;

  function bump() {
    versionCounter += 1;
    changed.Fire();
  }

  /** @param {string} sessionID */
  function entryFor(sessionID) {
    let entry = sessions.get(sessionID);
    if (!entry) {
      entry = {
        sessionID,
        directory: "",
        snapshot: null,
        signature: "",
        error: null,
        loadedAt: 0,
        request: 0,
        open: {},
      };
      sessions.set(sessionID, entry);
    }
    return entry;
  }

  /** @param {any} res */
  function unwrapRpc(res) {
    if (!res || typeof res !== "object") return { ok: false, error: "No response from the OpenCode server" };
    const body = res.json;
    if (res.ok) {
      let value = body;
      if (body && typeof body === "object") {
        if ("output" in body) value = body.output;
        else if (body.data && typeof body.data === "object" && "output" in body.data) value = body.data.output;
      }
      return { ok: true, value };
    }
    const message =
      (body && typeof body === "object" && (body.message || (body.error && body.error.message))) ||
      res.error ||
      res.text ||
      `Request failed (status ${res.status})`;
    return { ok: false, error: String(message) };
  }

  /**
   * @param {string} method
   * @param {any} input
   * @param {string} directory
   */
  async function callRpc(method, input, directory) {
    if (!Server.IsLive()) return { ok: false, error: "OpenCode server is offline" };
    try {
      const res = await Server.RpcAsync("workflows", method, input, directory ? { directory } : undefined);
      return unwrapRpc(res);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** @param {any} update */
  function announceUpdate(update) {
    if (!update) return;
    if (update.justUpdated && update.justUpdated.at !== announcedUpdatedAt) {
      announcedUpdatedAt = update.justUpdated.at;
      if (Date.now() - update.justUpdated.at <= 15 * 60 * 1000) {
        Toast.Success("Workflows updated", `v${update.justUpdated.to} is active (was v${update.justUpdated.from}).`);
      }
    }
    if (update.available && !update.dismissed && update.latest && update.latest !== announcedAvailable) {
      announcedAvailable = update.latest;
      if (update.busy) {
        Toast.Info("Workflows update available", `v${update.latest} is ready; it installs after active workflows finish.`);
      } else if (update.mode === "managed" && update.autoUpdate) {
        Toast.Info("Workflows update available", `Installing v${update.latest} from GitHub when idle.`);
      } else {
        Toast.Info("Workflows update available", `v${update.latest} is available (current v${update.current}).`);
      }
    }
  }

  /** @param {any} snapshot */
  function applyOwnership(snapshot) {
    if (typeof Sessions.SetOwner !== "function") return;
    for (const run of snapshot.runs) {
      for (const agent of run.agents || []) {
        const child = agent && agent.childSessionID;
        if (typeof child !== "string" || child === "" || owned.has(child)) continue;
        owned.add(child);
        try {
          // Badge workflow child sessions and keep the session list focused on real work;
          // they remain visible in the Subagents view and its activity capsule.
          Sessions.SetOwner(child, { badge: "workflow", hideFromList: true });
        } catch (_error) {
          owned.delete(child);
        }
      }
    }
  }

  function clearOwnership() {
    if (typeof Sessions.SetOwner !== "function") return;
    for (const child of owned) {
      try {
        Sessions.SetOwner(child, /** @type {any} */ (null));
      } catch (_error) {
        // entry may already be gone
      }
    }
    owned.clear();
  }

  /**
   * @param {string} sessionID
   * @param {string} [directory]
   */
  function loadSession(sessionID, directory) {
    if (!sessionID || disposed) return;
    const entry = entryFor(sessionID);
    const session = Sessions.Get(sessionID);
    if (directory) entry.directory = directory;
    if (!entry.directory && session && session.directory) entry.directory = session.directory;
    const dir = entry.directory || "";
    const request = ++entry.request;
    task.spawn(async () => {
      const result = await callRpc("snapshot", { sessionID }, dir);
      if (disposed || request !== entry.request) return;
      entry.loadedAt = Date.now();
      if (!result.ok) {
        const message = result.error || "Request failed";
        if (entry.error !== message) {
          entry.error = message;
          bump();
        }
        return;
      }
      try {
        const snapshot = fmt.normalizeSnapshot(result.value);
        const signature = JSON.stringify(snapshot);
        if (entry.signature !== signature) {
          entry.snapshot = snapshot;
          entry.signature = signature;
          entry.error = null;
          applyOwnership(snapshot);
          if (snapshot.update) globalUpdate = snapshot.update;
          if (snapshot.plugin && typeof snapshot.plugin.version === "string") pluginVersion = snapshot.plugin.version;
          announceUpdate(snapshot.update);
          bump();
        } else if (entry.error !== null) {
          entry.error = null;
          bump();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (entry.error !== message) {
          entry.error = message;
          bump();
        }
      }
    });
  }

  function refreshAll() {
    if (disposed) return;
    const routed = Sessions.Routed();
    if (routed && routed.id) loadSession(routed.id, routed.directory);
    for (const [sessionID, entry] of sessions) {
      if (routed && sessionID === routed.id) continue;
      const hasActive = entry.snapshot && entry.snapshot.runs.some(fmt.isActive);
      if (hasActive) loadSession(sessionID, entry.directory);
    }
  }

  function scheduleRefreshAll() {
    if (disposed) return;
    if (debounce) {
      task.cancel(debounce);
      debounce = null;
    }
    debounce = task.delay(0.08, () => {
      debounce = null;
      refreshAll();
    });
  }

  /**
   * @param {string} runID
   * @param {"pause" | "resume" | "cancel"} action
   * @param {string} sessionID
   * @param {string} directory
   */
  function control(runID, action, sessionID, directory) {
    task.spawn(async () => {
      const result = await callRpc("control", { runID, action }, directory);
      if (!result.ok) Toast.Error("Workflow action failed", result.error || "Request failed");
      loadSession(sessionID, directory);
    });
  }

  /**
   * @param {string} childSessionID
   * @param {{ directory?: string }} props
   */
  function openAgent(childSessionID, props) {
    if (!childSessionID) return;
    try {
      Popover.Close();
    } catch (_error) {
      // no popover open
    }
    try {
      Tabs.Open({ sessionId: childSessionID, focus: true, directory: props && props.directory });
    } catch (error) {
      Toast.Error("Could not open agent session", error instanceof Error ? error.message : String(error));
    }
  }

  /** @param {string} sessionID */
  function openPanel(sessionID) {
    try {
      Popover.Close();
    } catch (_error) {
      // no popover open
    }
    Layout.OpenPanel("workflows", sessionID ? { sessionId: sessionID } : undefined);
  }

  /**
   * @param {"status" | "check" | "apply" | "dismiss"} action
   * @param {string | undefined} sessionID
   * @param {string | undefined} directory
   * @param {string | undefined} version
   * @param {boolean} [silent]
   * @returns {Promise<{ ok: true; update: any } | { ok: false; error: string }>}
   */
  async function runUpdateAction(action, sessionID, directory, version, silent) {
    /** @type {any} */
    const input = { action };
    if (version) input.version = version;
    const result = await callRpc("update", input, directory || "");
    if (!result.ok) return { ok: false, error: result.error || "Request failed" };
    const payload = result.value && typeof result.value === "object" ? result.value : {};
    const update = payload.update ? fmt.normalizeUpdate(payload.update) : null;
    if (update) {
      globalUpdate = update;
      if (sessionID) {
        const entry = sessions.get(sessionID);
        if (entry && entry.snapshot) {
          entry.snapshot = { ...entry.snapshot, update };
          entry.signature = JSON.stringify(entry.snapshot);
        }
      }
      if (!silent) announceUpdate(update);
      bump();
    }
    return { ok: true, update };
  }

  /**
   * @param {string} sessionID
   * @param {string} directory
   */
  function checkUpdate(sessionID, directory) {
    task.spawn(async () => {
      const result = await runUpdateAction("check", sessionID, directory, undefined, true);
      if (!result.ok) {
        Toast.Error("Update check failed", result.error || "Request failed");
        return;
      }
      const update = result.update;
      if (update) {
        if (update.available && !update.dismissed) {
          Toast.Info("Update available", `Workflows v${update.latest} is available (current v${update.current}).`);
        } else {
          Toast.Success("Workflows is up to date", `v${update.current} is the latest release.`);
        }
      }
      if (sessionID) loadSession(sessionID, directory);
    });
  }

  /**
   * @param {string} sessionID
   * @param {string} directory
   */
  function applyUpdate(sessionID, directory) {
    task.spawn(async () => {
      const result = await runUpdateAction("apply", sessionID, directory, undefined, true);
      if (!result.ok) {
        Toast.Error("Update failed", result.error || "Request failed");
        if (sessionID) loadSession(sessionID, directory);
        return;
      }
      const update = result.update;
      if (update && update.status === "installed") {
        Toast.Success(
          "Workflows updated",
          `v${update.latest} is installed. OpenCode reloads the plugin automatically.`,
        );
      }
      if (sessionID) loadSession(sessionID, directory);
    });
  }

  /**
   * @param {string} sessionID
   * @param {string} directory
   * @param {string} version
   */
  function dismissUpdate(sessionID, directory, version) {
    task.spawn(async () => {
      const result = await runUpdateAction("dismiss", sessionID, directory, version, true);
      if (!result.ok) Toast.Error("Could not dismiss update", result.error || "Request failed");
      if (sessionID) loadSession(sessionID, directory);
    });
  }

  /** @param {string} url */
  function openRelease(url) {
    if (typeof url !== "string" || url === "") return;
    try {
      if (Links && typeof Links.Open === "function" && Links.Open({ href: url })) return;
    } catch (_error) {
      // fall through to showing the URL
    }
    Toast.Info("Release notes", url);
  }

  /**
   * @param {string} sessionID
   * @param {string} key
   */
  function toggleOpen(sessionID, key) {
    const entry = entryFor(sessionID);
    entry.open[key] = !entry.open[key];
    bump();
  }

  /**
   * @param {string} sessionID
   * @param {string} key
   */
  function isOpen(sessionID, key) {
    const entry = sessions.get(sessionID);
    return Boolean(entry && entry.open && entry.open[key]);
  }

  const deps = {
    version: () => versionCounter,
    entryFor,
    refresh: (/** @type {string} */ sessionID, /** @type {string} */ directory) => loadSession(sessionID, directory),
    control,
    openAgent,
    openPanel,
    checkUpdate,
    applyUpdate,
    dismissUpdate,
    openRelease,
    toggleOpen,
    isOpen,
    update: () => globalUpdate,
    pluginVersion: () => pluginVersion,
  };

  ctx.AddPanel({
    id: "workflows",
    title: "Workflows",
    description: "Workflow runs, sections, agents, shared knowledge and controls for this session",
    icon: "workflows:workflow",
    order: 20,
    onFocus: (/** @type {any} */ props) => loadSession(props.sessionId, props.directory),
    render: (/** @type {any} */ viewApi, /** @type {any} */ props) => view.renderPanel(viewApi, props, deps),
  });

  ctx.AddComposerPill({
    id: "workflows",
    order: 20,
    show(/** @type {any} */ props) {
      const entry = sessions.get(props.sessionId);
      const snapshot = entry && entry.snapshot;
      const update = (snapshot && snapshot.update) || globalUpdate;
      const now = Date.now();
      const runs = snapshot ? snapshot.runs : [];
      const active = runs.filter(fmt.isActive);
      const candidate = active[0] || runs.find((/** @type {any} */ run) => fmt.showRunInPill(run, now));
      if (candidate) {
        return {
          label: fmt.pillLabel(candidate, active.length),
          icon: "workflows:workflow",
          tone: fmt.pillTone(candidate, now),
          title: "Workflows",
        };
      }
      if (update && fmt.showUpdateInPill(update)) {
        return {
          label: fmt.updatePillLabel(update),
          icon: update.status === "installed" ? "check" : "download",
          tone:
            update.status === "installed"
              ? "warning"
              : update.status === "error"
                ? "danger"
                : update.status === "applying"
                  ? "warning"
                  : "accent",
          title: "Workflows update",
        };
      }
      return null;
    },
    renderMenu: (/** @type {any} */ viewApi, /** @type {any} */ props) => view.renderPillMenu(viewApi, props, deps),
  });

  ctx.AddCommand({
    id: "open",
    title: "Workflows: Open panel",
    description: "Show workflow runs, sections, agents and shared knowledge for the current session",
    keywords: "workflow workflows swarm subagents orchestrator",
    group: "Workflows",
    order: 20,
    bind: "mod+shift+w",
    slash: { name: "workflows" },
    requiresSession: true,
    run: () => {
      const routed = Sessions.Routed();
      if (!routed || !routed.id) return;
      loadSession(routed.id, routed.directory);
      openPanel(routed.id);
    },
  });

  ctx.AddCommand({
    id: "update-check",
    title: "Workflows: Check for updates",
    description: "Check GitHub releases for a newer Workflows version",
    keywords: "workflow workflows update upgrade release version github",
    group: "Workflows",
    order: 21,
    run: () => {
      const routed = Sessions.Routed();
      const dir = routed && routed.directory ? routed.directory : undefined;
      task.spawn(async () => {
        const result = await runUpdateAction("check", routed && routed.id ? routed.id : undefined, dir, undefined, true);
        if (!result.ok) {
          Toast.Error("Update check failed", result.error || "Request failed");
          return;
        }
        const update = result.update;
        if (!update) return;
        if (update.available && !update.dismissed) {
          Toast.Info("Update available", `Workflows v${update.latest} is available (current v${update.current}).`);
        } else {
          Toast.Success("Workflows is up to date", `v${update.current} is the latest release.`);
        }
        if (routed && routed.id) loadSession(routed.id, routed.directory);
      });
    },
  });

  ctx.AddCommand({
    id: "update-apply",
    title: "Workflows: Install update",
    description: "Download and install the latest Workflows release from GitHub",
    keywords: "workflow workflows update upgrade install release github",
    group: "Workflows",
    order: 22,
    run: () => {
      const routed = Sessions.Routed();
      const dir = routed && routed.directory ? routed.directory : undefined;
      task.spawn(async () => {
        const result = await runUpdateAction("apply", routed && routed.id ? routed.id : undefined, dir, undefined, true);
        if (!result.ok) {
          if (/already up to date/i.test(result.error || "")) {
            Toast.Success("Workflows is up to date", result.error || "");
          } else {
            Toast.Error("Update not installed", result.error || "Request failed");
          }
          return;
        }
        const update = result.update;
        if (update && update.status === "installed") {
          Toast.Success(
            "Workflows updated",
            `v${update.latest} is installed. OpenCode reloads the plugin automatically.`,
          );
        }
        if (routed && routed.id) loadSession(routed.id, routed.directory);
      });
    },
  });

  Sessions.RoutedChanged.Connect((/** @type {any} */ session) => {
    if (session && session.id) loadSession(session.id, session.directory);
    bump();
  });

  Server.OnEvent("rpc.workflows.changed").Connect(() => scheduleRefreshAll());
  Server.Connected.Connect((/** @type {boolean} */ up) => {
    if (up) refreshAll();
  });

  const routed = Sessions.Routed();
  if (routed && routed.id) loadSession(routed.id, routed.directory);

  // Safety-net poll while the window is open: refreshes the routed session and any
  // session with active runs if an event was missed. task.wait costs no CPU.
  task.spawn(async () => {
    while (!disposed) {
      await task.wait(2.5);
      if (disposed) break;
      if (Server.IsLive()) refreshAll();
    }
  });

  ctx.Disposing.Connect(() => {
    disposed = true;
    if (debounce) {
      task.cancel(debounce);
      debounce = null;
    }
    clearOwnership();
  });
});
