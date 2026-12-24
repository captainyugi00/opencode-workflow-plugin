import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { compileWorkflowScript } from "../src/script.ts"
import { createTestContext } from "./helpers.ts"
import type { AgentRunRequest, AgentRunResult } from "../src/runtime.ts"
import type { JsonValue } from "../src/types.ts"

const bugHuntPath = fileURLToPath(new URL("../workflows/bug-hunt.js", import.meta.url))

function structured(request: AgentRunRequest, value: JsonValue): AgentRunResult {
  return {
    childSessionID: `ses_${request.label.replace(/[^a-z0-9]+/gi, "_")}`,
    text: "done",
    value,
    attempts: 1,
  }
}

test("bundled bug-hunt workflow is valid and compiles with the expected metadata", async () => {
  const source = await readFile(bugHuntPath, "utf8")
  const compiled = compileWorkflowScript(source, { filename: bugHuntPath, defaultMaxLessons: 30 })
  assert.equal(compiled.meta.name, "bug-hunt")
  assert.match(compiled.meta.description, /Audit a repository/)
  assert.deepEqual(compiled.meta.sections, ["Audit", "Find bugs", "Verify bugs", "Fix", "Verify fixes", "Integrate"])
  assert.equal(compiled.meta.learning.enabled, true)
  assert.equal(compiled.meta.learning.reflect, true)
  assert.equal(compiled.meta.limits.maxConcurrentAgents, 8)
  assert.equal(compiled.meta.limits.maxAgents, 220)
})

test("bundled bug-hunt workflow is discovered by the default catalog", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const { WorkflowCatalog } = await import("../src/catalog.ts")
  const root = await mkdtemp(path.join(os.tmpdir(), "wf-builtin-"))
  try {
    const catalog = new WorkflowCatalog({
      projectDirectory: root,
      projectWorkflowsDir: path.join(root, ".opencode", "workflows"),
      globalWorkflowsDir: path.join(root, "global-workflows"),
      maxScriptBytes: 100_000,
      defaultMaxLessons: 30,
    })
    const list = await catalog.list()
    const builtin = list.find((entry) => entry.name === "bug-hunt")
    assert.ok(builtin)
    assert.equal(builtin.source, "builtin")
    const loaded = await catalog.load("bug-hunt")
    assert.equal(loaded.compiled.meta.name, "bug-hunt")
    assert.equal(loaded.info.source, "builtin")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("bundled bug-hunt workflow runs audit -> find -> verify -> fix -> prove -> integrate and learns", async () => {
  const ctx = await createTestContext({ options: { autoReflect: true } })
  try {
    const source = await readFile(bugHuntPath, "utf8")
    const compiled = compileWorkflowScript(source, { filename: bugHuntPath, defaultMaxLessons: ctx.options.maxLessons })
    ctx.gateway.handler = (request) => {
      const label = request.label
      if (label === "cartography") {
        return structured(request, {
          summary: "Auth subsystem in src/auth.ts; tests in test/auth.test.ts.",
          areas: [{ name: "auth", paths: ["src/auth.ts", "test/auth.test.ts"], notes: "Session checks and route guards." }],
        })
      }
      if (label.startsWith("find-")) {
        if (label === "find-1-auth") {
          return structured(request, {
            summary: "src/auth.ts:10 - Missing auth check on admin route",
            findings: [
              {
                title: "Missing auth check on admin route",
                file: "src/auth.ts",
                line: 10,
                severity: "high",
                category: "security",
                description: "The admin handler never verifies the session before acting.",
                evidence: "src/auth.ts:10 calls handleAdmin(req) before requireSession(req).",
                confidence: "high",
              },
            ],
          })
        }
        return structured(request, { summary: "No new findings.", findings: [] })
      }
      if (label.startsWith("verify-")) {
        return structured(request, {
          summary: "Confirmed: admin route is reachable without a session.",
          verdict: "confirmed",
          reason: "requireSession is only called after the privileged action.",
          evidence: "src/auth.ts lines 8-14",
          reproduction: "Call the admin handler without a session cookie; handleAdmin runs.",
          file: "src/auth.ts",
          line: 10,
          severity: "high",
        })
      }
      if (label.startsWith("fix-")) {
        return structured(request, {
          summary: "Moved requireSession before handleAdmin and added a regression test.",
          fixed: true,
          filesChanged: ["src/auth.ts", "test/auth.test.ts"],
          testsRun: ["npm test -- auth"],
          notes: "Added a regression test proving unauthenticated access is rejected.",
        })
      }
      if (label.startsWith("prove-")) {
        return structured(request, {
          summary: "Verified with a new regression test and code inspection.",
          verified: true,
          proof: "npm test -- auth passes; unauthenticated admin request now returns 401 before handleAdmin.",
          commands: ["npm test -- auth"],
          commandOutput: "2 passing",
          regressionRisk: "Low: guard runs earlier, authenticated requests unchanged.",
        })
      }
      if (label.startsWith("integrate-")) {
        return structured(request, {
          summary: "Integrated the auth guard fix; full test suite passes.",
          integrated: true,
          checks: [{ name: "tests", command: "npm test", passed: true, notes: "all passing" }],
          remainingIssues: [],
          filesChanged: ["src/auth.ts", "test/auth.test.ts"],
        })
      }
      if (label === "retrospective") {
        return structured(request, {
          summary: "Extracted reusable lessons.",
          lessons: ["Start from route guards when hunting auth bugs.", "Require an independent regression test before marking a fix proven."],
        })
      }
      throw new Error(`Unexpected agent label in bug-hunt test: ${label}`)
    }

    const run = await ctx.runtime.start({
      script: compiled,
      sessionID: "ses_parent",
      directory: "/repo",
      args: { target: "src", maxRounds: 4, maxAreas: 3, testCommand: "npm test" },
    })
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed", finished.error)
    const result = finished.result as Record<string, any>
    assert.equal(result.converged, true)
    assert.equal(result.rounds, 3)
    assert.equal(result.fixedThisRun, 1)
    assert.equal(result.totalKnownFixed, 1)
    assert.deepEqual(result.unresolved, [])
    assert.equal(result.fixedBugs[0].title, "Missing auth check on admin route")
    assert.equal(result.lastIntegration.integrated, true)

    // Sections show the repeated loop rounds.
    assert.deepEqual(
      finished.sections.map((section) => `${section.title}#${section.iteration}`),
      [
        "Audit#1",
        "Find bugs#1",
        "Verify bugs#1",
        "Fix#1",
        "Verify fixes#1",
        "Integrate#1",
        "Find bugs#2",
        "Find bugs#3",
        "Retrospective#1",
      ],
    )
    assert.equal(finished.learning.reflected, true)
    assert.equal(finished.learning.lessonsAdded, 2)

    // Verify, fix and prove prompts received the concrete bug context.
    const verifyRequest = ctx.gateway.requests.find((request) => request.label.startsWith("verify-"))!
    assert.match(verifyRequest.prompt, /Missing auth check on admin route/)
    assert.match(verifyRequest.prompt, /src\/auth\.ts/)
    const fixRequest = ctx.gateway.requests.find((request) => request.label.startsWith("fix-"))!
    assert.match(fixRequest.prompt, /Confirmed: admin route is reachable/)
    assert.match(fixRequest.prompt, /Do not run git commit/)
    const proveRequest = ctx.gateway.requests.find((request) => request.label.startsWith("prove-"))!
    assert.match(proveRequest.prompt, /Moved requireSession before handleAdmin/)
    const integrateRequest = ctx.gateway.requests.find((request) => request.label.startsWith("integrate-"))!
    assert.match(integrateRequest.prompt, /the user requested this check command: `npm test`/i)
    // Second find round received the shared knowledge + previously fixed bug list.
    const find2 = ctx.gateway.requests.find((request) => request.label === "find-2-auth")!
    assert.match(find2.prompt, /Shared workflow knowledge/)
    assert.match(find2.prompt, /Missing auth check on admin route/)
    assert.match(find2.prompt, /Already fixed in earlier rounds\/runs/)
    assert.match(find2.prompt, /src\/auth\.ts:10 - Missing auth check on admin route/)
    // Reflection prompt includes the run summary.
    const retro = ctx.gateway.requests.find((request) => request.label === "retrospective")!
    assert.match(retro.prompt, /Run summary/)
    assert.match(retro.prompt, /Missing auth check on admin route/)

    const memory = await ctx.memory.snapshot("bug-hunt")
    assert.equal(memory.entries.fixedBugs?.value ? (memory.entries.fixedBugs.value as unknown[]).length : 0, 1)
    assert.ok(memory.lessons.some((lesson) => lesson.text.includes("route guards")))
    assert.equal(memory.runs.length, 1)
  } finally {
    await ctx.cleanup()
  }
})

test("bundled bug-hunt workflow carries unresolved bugs into the next round", async () => {
  const ctx = await createTestContext({ options: { autoReflect: false } })
  try {
    const source = await readFile(bugHuntPath, "utf8")
    const compiled = compileWorkflowScript(source, { filename: bugHuntPath, defaultMaxLessons: ctx.options.maxLessons })
    let proveCalls = 0
    ctx.gateway.handler = (request) => {
      const label = request.label
      if (label === "cartography") {
        return structured(request, {
          summary: "One area.",
          areas: [{ name: "core", paths: ["src/core.ts"], notes: "core logic" }],
        })
      }
      if (label === "find-1-core") {
        return structured(request, {
          summary: "src/core.ts:5 - Off by one",
          findings: [
            {
              title: "Off by one in pagination",
              file: "src/core.ts",
              line: 5,
              severity: "medium",
              category: "logic",
              description: "Page slice drops the last row.",
              evidence: "slice(start, end - 1)",
              confidence: "high",
            },
          ],
        })
      }
      if (label.startsWith("find-")) return structured(request, { summary: "No new findings.", findings: [] })
      if (label.startsWith("verify-")) {
        return structured(request, {
          summary: "Confirmed off-by-one.",
          verdict: "confirmed",
          reason: "slice end is exclusive; end-1 drops a row",
          evidence: "src/core.ts:5",
          reproduction: "fetch page 1 with 10 rows returns 9",
          file: "src/core.ts",
          line: 5,
          severity: "medium",
        })
      }
      if (label.startsWith("fix-")) {
        return structured(request, {
          summary: "Changed slice end to end.",
          fixed: true,
          filesChanged: ["src/core.ts"],
          testsRun: [],
          notes: "adjusted slice",
        })
      }
      if (label.startsWith("prove-")) {
        proveCalls += 1
        if (proveCalls === 1) {
          return structured(request, {
            summary: "Rejected: new test does not cover last page.",
            verified: false,
            proof: "Only page 0 was tested; the boundary row is still dropped when the last page is short.",
            commands: [],
            commandOutput: "",
            regressionRisk: "Unknown",
          })
        }
        return structured(request, {
          summary: "Verified: boundary test passes.",
          verified: true,
          proof: "Added mental check and ran boundary test: full last row is returned.",
          commands: ["npm test -- pagination"],
          commandOutput: "pass",
          regressionRisk: "Low",
        })
      }
      if (label.startsWith("integrate-")) {
        return structured(request, {
          summary: "Integrated.",
          integrated: true,
          checks: [],
          remainingIssues: [],
          filesChanged: ["src/core.ts"],
        })
      }
      throw new Error(`Unexpected label ${label}`)
    }
    const run = await ctx.runtime.start({
      script: compiled,
      sessionID: "ses_parent",
      directory: "/repo",
      args: { target: "src", maxRounds: 2, maxAreas: 1 },
    })
    const finished = await ctx.runtime.waitForRun(run.id)
    assert.equal(finished.status, "completed", finished.error)
    const result = finished.result as Record<string, any>
    assert.equal(result.fixedThisRun, 1)
    assert.equal(result.rounds, 2)
    // Round 2 re-fixed the carried-over bug without re-running find confirmation for it.
    const fixLabels = ctx.gateway.requests.filter((request) => request.label.startsWith("fix-")).map((request) => request.label)
    assert.equal(fixLabels.length, 2)
    assert.ok(fixLabels[1]!.startsWith("fix-2-"))
    const secondFix = ctx.gateway.requests.find((request) => request.label === fixLabels[1])!
    assert.match(secondFix.prompt, /previous fix attempt failed independent verification/i)
    assert.match(secondFix.prompt, /boundary row is still dropped/)
    const proveLabels = ctx.gateway.requests.filter((request) => request.label.startsWith("prove-")).map((request) => request.label)
    assert.equal(proveLabels.length, 2)
    assert.ok(proveLabels.every((label) => label.startsWith("prove-")))
    // No new find-2 candidate was needed for the carried bug, and the second round has Find/Verify/Fix/Prove/Integrate sections.
    const titles = finished.sections.map((section) => `${section.title}#${section.iteration}`)
    assert.ok(titles.includes("Fix#2"))
    assert.ok(titles.includes("Verify fixes#2"))
    assert.ok(titles.includes("Integrate#2"))
  } finally {
    await ctx.cleanup()
  }
})
