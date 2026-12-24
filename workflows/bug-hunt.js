export const meta = {
  name: "bug-hunt",
  description:
    "Audit a repository with parallel agents, verify real bugs, fix them, prove the fixes, integrate, and repeat until a round finds nothing new.",
  sections: ["Audit", "Find bugs", "Verify bugs", "Fix", "Verify fixes", "Integrate"],
  tags: ["audit", "bugs", "verification"],
  learning: { enabled: true, reflect: true },
  limits: { maxConcurrentAgents: 8, maxAgents: 220 },
  defaultAgent: "workflow-worker",
}

// ---------------------------------------------------------------------------
// Arguments and small helpers
// ---------------------------------------------------------------------------

const options = args && typeof args === "object" ? args : {}
const target = typeof options.target === "string" && options.target.trim() ? options.target.trim() : "."
const focus = typeof options.focus === "string" && options.focus.trim() ? options.focus.trim() : "correctness, security, data loss, crashes, concurrency and error handling"
const maxRounds = clampInt(options.maxRounds, 4, 1, 8)
const maxAreas = clampInt(options.maxAreas, 6, 1, 12)
const maxFindings = clampInt(options.maxFindings, 12, 1, 30)
const testCommand = typeof options.testCommand === "string" && options.testCommand.trim() ? options.testCommand.trim() : ""
const commitAllowed = options.commit === true

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

function slug(value) {
  const text = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return (text || "item").slice(0, 28)
}

function bugKey(bug) {
  return slug(bug.file || "") + ":" + slug((bug.title || "").slice(0, 60))
}

function compact(value, max) {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  if (!text) return ""
  return text.length > max ? text.slice(0, max - 1) + "…" : text
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const CARTOGRAPHY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    areas: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
          notes: { type: "string" },
        },
        required: ["name", "paths", "notes"],
      },
    },
  },
  required: ["summary", "areas"],
}

const FINDINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          file: { type: "string" },
          line: { type: "number" },
          severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
          category: { type: "string" },
          description: { type: "string" },
          evidence: { type: "string" },
          confidence: { type: "string", enum: ["low", "medium", "high"] },
        },
        required: ["title", "file", "severity", "category", "description", "evidence", "confidence"],
      },
    },
  },
  required: ["summary", "findings"],
}

const VERIFY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    verdict: { type: "string", enum: ["confirmed", "rejected", "uncertain"] },
    reason: { type: "string" },
    evidence: { type: "string" },
    reproduction: { type: "string" },
    file: { type: "string" },
    line: { type: "number" },
    severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
  },
  required: ["summary", "verdict", "reason", "evidence", "reproduction", "file", "severity"],
}

const FIX_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    fixed: { type: "boolean" },
    filesChanged: { type: "array", items: { type: "string" } },
    testsRun: { type: "array", items: { type: "string" } },
    notes: { type: "string" },
  },
  required: ["summary", "fixed", "filesChanged", "testsRun", "notes"],
}

const PROVE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    verified: { type: "boolean" },
    proof: { type: "string" },
    commands: { type: "array", items: { type: "string" } },
    commandOutput: { type: "string" },
    regressionRisk: { type: "string" },
  },
  required: ["summary", "verified", "proof", "commands", "commandOutput", "regressionRisk"],
}

const INTEGRATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    integrated: { type: "boolean" },
    checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string" },
          command: { type: "string" },
          passed: { type: "boolean" },
          notes: { type: "string" },
        },
        required: ["name", "command", "passed", "notes"],
      },
    },
    remainingIssues: { type: "array", items: { type: "string" } },
    filesChanged: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "integrated", "checks", "remainingIssues", "filesChanged"],
}

// ---------------------------------------------------------------------------
// 1. Audit: map the repository once; later rounds reuse this via shared knowledge
// ---------------------------------------------------------------------------

section("Audit")
const cartography = await agent(
  [
    `Map the repository at "${target}" for a multi-agent bug hunt.`,
    `Focus areas of interest: ${focus}.`,
    `Identify at most ${maxAreas} logical areas (by subsystem, directory or feature) that together cover the repository's executable code, configuration and tests.`,
    "For each area give: name, paths (files or directories), and notes on what it does and the most bug-prone spots.",
    "Also describe the repository layout, languages, build and test commands in summary.",
    "Do not audit for bugs yet; only produce the map.",
  ].join("\n"),
  { label: "cartography", agent: "explore", schema: CARTOGRAPHY_SCHEMA },
)

let areas = asArray(cartography && cartography.areas)
  .filter((area) => area && typeof area.name === "string" && area.name.trim())
  .map((area) => ({
    name: area.name.trim(),
    paths: asArray(area.paths).filter((entry) => typeof entry === "string"),
    notes: typeof area.notes === "string" ? area.notes : "",
  }))
if (areas.length === 0) {
  areas = [{ name: "repository", paths: [target], notes: "No areas returned; audit the target as one area." }]
}
if (areas.length > maxAreas) areas = areas.slice(0, maxAreas)
knowledge.remember("areas", areas, { durable: false })
if (typeof cartography?.summary === "string") {
  knowledge.remember("repository-map", cartography.summary, { durable: true })
}
log(`Mapped ${areas.length} area(s): ${areas.map((area) => area.name).join(", ")}`)

// ---------------------------------------------------------------------------
// 2-7. Rounds: Find bugs -> Verify bugs -> Fix -> Verify fixes -> Integrate
// ---------------------------------------------------------------------------

const priorFixed = asArray(await memory.get("fixedBugs", [])).filter(
  (entry) => entry && typeof entry.key === "string" && typeof entry.title === "string",
)
let fixedBugs = priorFixed.slice(-120)
let carryOver = []
let emptyRounds = 0
let round = 0
let converged = false
let lastIntegration = null
let totalVerifiedFixes = 0
const rejectedTitles = []

while (round < maxRounds) {
  round += 1
  log(`=== Round ${round} of ${maxRounds} ===`)

  // ----- Find bugs ---------------------------------------------------------
  section("Find bugs", { new: true })
  const fixedKeys = new Set(fixedBugs.map((entry) => entry.key))
  const knownFixed = fixedBugs.slice(-25)
  const rejectedRecent = rejectedTitles.slice(-15)

  const perArea = await parallel(areas, async (area, index) => {
    const result = await agent(
      [
        `Round ${round} of a repository bug hunt. Target: "${target}".`,
        `Audit the area "${area.name}" (paths: ${area.paths.join(", ") || target}).`,
        `Area notes from the reconnaissance agent: ${compact(area.notes, 1200)}`,
        `Hunt for REAL bugs in these categories: ${focus}.`,
        "Look for hidden or subtle defects: off-by-one errors, wrong error handling, swallowed exceptions, race conditions, unvalidated input, broken boundaries, stale state, unsafe defaults, resource leaks, incorrect types/coercions, security gaps, and tests that encode wrong behaviour.",
        "For each finding give concrete file and line evidence and a short causal explanation. Prefer fewer high-confidence real defects over speculative style comments.",
        knownFixed.length > 0
          ? `Already fixed in earlier rounds/runs (do NOT report these again):\n${knownFixed.map((entry) => `- ${entry.title} (${entry.file})`).join("\n")}`
          : "No bugs have been fixed earlier yet.",
        rejectedRecent.length > 0
          ? `These were checked and rejected or uncertain earlier; only report them again if you have new concrete evidence:\n${rejectedRecent.map((title) => `- ${title}`).join("\n")}`
          : "",
        `Put a one-line digest of all findings (file:line - title) in the top-level summary field.`,
      ]
        .filter(Boolean)
        .join("\n"),
      {
        label: `find-${round}-${slug(area.name)}`,
        schema: FINDINGS_SCHEMA,
      },
    )
    if (!result) {
      log(`Find agent for area "${area.name}" failed; continuing with other areas.`)
      return []
    }
    return asArray(result.findings).map((finding) => ({
      ...finding,
      area: area.name,
      key: bugKey(finding),
    }))
  })

  const rawCandidates = perArea.flatMap((entries) => asArray(entries))
  const seen = new Set()
  const freshCandidates = []
  for (const bug of rawCandidates) {
    if (!bug || typeof bug.title !== "string" || typeof bug.file !== "string") continue
    const key = bug.key || bugKey(bug)
    if (fixedKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    freshCandidates.push({ ...bug, key })
  }
  const candidates = freshCandidates.slice(0, maxFindings)
  log(
    `Round ${round}: ${rawCandidates.length} raw finding(s), ${candidates.length} new candidate(s)${freshCandidates.length > candidates.length ? ` (capped at ${maxFindings})` : ""}.`,
  )

  if (candidates.length === 0 && carryOver.length === 0) {
    log(`Round ${round}: no new candidate findings.`)
    emptyRounds += 1
    if (emptyRounds >= 2) {
      converged = true
      break
    }
    // One more scan from a fresh angle before declaring convergence.
    knowledge.remember("convergence-hint", "Previous round found nothing new; probe less obvious areas and edge cases.", { durable: false })
    continue
  }

  // ----- Verify bugs -------------------------------------------------------
  section("Verify bugs")
  const carryKeys = new Set(carryOver.map((bug) => bug.key))
  const toVerify = candidates.filter((bug) => !carryKeys.has(bug.key))

  const verifiedNew = await parallel(toVerify, async (bug, index) => {
    const verdict = await agent(
      [
        `You are an independent adversarial verifier in round ${round} of a bug hunt.`,
        `A finder agent claims this bug exists. Try to falsify it by reading the actual code, call sites and tests, and by running a focused reproduction or command when useful. Do not modify repository files.`,
        `Candidate bug:\n${JSON.stringify(bug, null, 2)}`,
        "Return verdict \"confirmed\" only if you can point to concrete code evidence (and ideally a reproduction) that the bug is real and reachable.",
        "Return \"rejected\" if it is not a bug, is unreachable, already handled, or the evidence is wrong. Return \"uncertain\" if you cannot decide from the repository.",
        "In summary, state the verdict and key evidence in one line.",
      ].join("\n"),
      { label: `verify-${round}-${index + 1}-${slug(bug.file)}`, schema: VERIFY_SCHEMA },
    )
    if (!verdict) return null
    if (verdict.verdict !== "confirmed") {
      log(`Rejected "${bug.title}": ${compact(verdict.reason, 200)}`)
      return null
    }
    return {
      ...bug,
      severity: verdict.severity || bug.severity,
      file: verdict.file || bug.file,
      line: typeof verdict.line === "number" ? verdict.line : bug.line,
      verification: verdict,
    }
  })

  for (const bug of toVerify) {
    // Track rejected titles so the next round does not churn on known false positives.
    if (!verifiedNew.some((entry) => entry && entry.key === bug.key)) {
      rejectedTitles.push(bug.title)
    }
  }
  if (rejectedTitles.length > 60) rejectedTitles.splice(0, rejectedTitles.length - 60)

  // Carry-over bugs were verified in an earlier round; they skip re-verification.
  const newConfirmed = verifiedNew.filter(Boolean)
  const confirmed = [...carryOver, ...newConfirmed]
  carryOver = []

  if (confirmed.length > 0) {
    knowledge.remember(
      `round-${round}-confirmed`,
      confirmed.map((bug) => ({
        key: bug.key,
        title: bug.title,
        file: bug.file,
        line: bug.line,
        severity: bug.severity,
        reason: bug.verification?.reason,
      })),
      { durable: false },
    )
  }
  log(`Round ${round}: ${confirmed.length} confirmed bug(s) (${newConfirmed.length} newly verified).`)

  if (confirmed.length === 0) {
    emptyRounds += 1
    if (emptyRounds >= 2) {
      converged = true
      break
    }
    continue
  }
  emptyRounds = 0

  // ----- Fix ---------------------------------------------------------------
  section("Fix")
  const fixAttempts = []
  for (let index = 0; index < confirmed.length; index += 1) {
    const bug = confirmed[index]
    const fix = await agent(
      [
        `You are fixing ONE confirmed bug in round ${round} of a bug hunt. Work directly in the repository at "${target}".`,
        `Confirmed bug:\n${JSON.stringify(
          {
            title: bug.title,
            file: bug.file,
            line: bug.line,
            severity: bug.severity,
            category: bug.category,
            description: bug.description,
            evidence: bug.evidence,
            area: bug.area,
            verification: bug.verification,
          },
          null,
          2,
        )}`,
        bug.previousFix
          ? `A previous fix attempt failed independent verification. Previous fix notes:\n${compact(bug.previousFix.notes || bug.previousFix.summary, 2000)}\nVerification failure:\n${compact(bug.lastVerification?.proof || bug.lastVerification?.summary, 2000)}`
          : "",
        "Requirements:",
        "- Fix the root cause with the smallest coherent change; keep the public behaviour and style consistent with the repository.",
        "- Do not revert or overwrite other agents' fixes that are already present in the working tree; inspect git status/diff first.",
        "- Add or update a focused test when the project has tests, and run relevant checks.",
        commitAllowed
          ? "- Committing is allowed if the repository expects it, but do not push."
          : "- Do not run git commit, git push, or discard unrelated changes.",
        "- If the bug cannot be fixed safely, set fixed=false and explain why in notes. Otherwise set fixed=true.",
        "- In summary, state what changed and which files.",
      ]
        .filter(Boolean)
        .join("\n"),
      {
        label: `fix-${round}-${index + 1}-${slug(bug.title)}`,
        schema: FIX_SCHEMA,
      },
    )
    fixAttempts.push({ bug, fix })
  }

  // ----- Verify fixes ------------------------------------------------------
  section("Verify fixes")
  const toProve = fixAttempts.filter(({ fix }) => fix && fix.fixed)
  const proofs = await parallel(toProve, async ({ bug, fix }, index) => {
    const proof = await agent(
      [
        `You are an independent verifier proving whether a bug fix is REAL and complete (round ${round}). Do not trust the fixer's summary; inspect the actual code/diff and run checks.`,
        `Original confirmed bug:\n${JSON.stringify(
          {
            title: bug.title,
            file: bug.file,
            line: bug.line,
            severity: bug.severity,
            description: bug.description,
            evidence: bug.evidence,
            reproduction: bug.verification?.reproduction,
            verification: bug.verification,
          },
          null,
          2,
        )}`,
        `Fixer report:\n${JSON.stringify(fix, null, 2)}`,
        "Verify by: reading the changed code and its callers; reproducing the original problem or running the new/updated test; checking edge cases and regressions around the change.",
        "Set verified=true only when the original bug is actually fixed and proven by your own evidence/commands. If the fix is incomplete, wrong, or only hides the symptom, set verified=false and explain exactly why in proof.",
        "Do not edit repository files. In summary, state verified/rejected and the proof in one line.",
      ].join("\n"),
      { label: `prove-${round}-${index + 1}-${slug(bug.file)}`, schema: PROVE_SCHEMA },
    )
    return { bug, fix, proof }
  })

  const proven = []
  const newlyFixed = []
  const failedProofs = []
  for (const item of proofs) {
    if (item && item.proof && item.proof.verified) {
      proven.push(item)
      const record = {
        key: item.bug.key,
        title: item.bug.title,
        file: item.bug.file,
        line: item.bug.line,
        severity: item.bug.severity,
        fixSummary: item.fix.summary,
        filesChanged: asArray(item.fix.filesChanged),
        proof: compact(item.proof.proof, 500),
        round,
      }
      fixedKeys.add(item.bug.key)
      newlyFixed.push(record)
    } else {
      failedProofs.push(item)
    }
  }
  // Fixes that the fixer itself marked fixed=false stay unresolved too.
  for (const attempt of fixAttempts) {
    if (!attempt.fix || !attempt.fix.fixed) failedProofs.push(attempt)
  }
  for (const failed of failedProofs) {
    if (!failed || !failed.bug) continue
    log(`Unverified fix for "${failed.bug.title}"; it will be carried to the next round.`)
    carryOver.push({
      ...failed.bug,
      ...(failed.fix ? { previousFix: failed.fix } : {}),
      ...(failed.proof ? { lastVerification: failed.proof } : {}),
    })
  }
  totalVerifiedFixes += proven.length

  if (newlyFixed.length > 0) {
    fixedBugs = [...fixedBugs, ...newlyFixed].slice(-120)
    await memory.set("fixedBugs", fixedBugs)
  }
  knowledge.remember(
    `round-${round}-fixes`,
    {
      verified: proven.map((item) => ({
        title: item.bug.title,
        file: item.bug.file,
        fix: item.fix.summary,
        proof: compact(item.proof.proof, 400),
      })),
      unverified: carryOver.map((bug) => ({ title: bug.title, file: bug.file })),
    },
    { durable: false },
  )
  log(`Round ${round}: ${proven.length} fix(es) verified, ${carryOver.length} still unresolved.`)

  // ----- Integrate ---------------------------------------------------------
  section("Integrate")
  const integration = await agent(
    [
      `You are the integration agent for round ${round} of a bug hunt in "${target}".`,
      proven.length > 0
        ? `Verified fixes applied this round:\n${JSON.stringify(
            proven.map((item) => ({
              title: item.bug.title,
              file: item.bug.file,
              fixSummary: item.fix.summary,
              filesChanged: item.fix.filesChanged,
              proof: item.proof.proof,
            })),
            null,
            2,
          )}`
        : "No fixes were verified this round.",
      carryOver.length > 0
        ? `Fixes still unverified (do not claim them fixed):\n${JSON.stringify(
            carryOver.map((bug) => ({ title: bug.title, file: bug.file, notes: bug.lastVerification?.proof })),
            null,
            2,
          )}`
        : "",
      "Your job: make sure this round's verified fixes work together across the repository.",
      "- Inspect git status/diff and review the combined changes for conflicts, leftovers, debug output, or unfinished edits.",
      "- Run the repository's relevant checks: the full test suite, typecheck/lint/build if available.",
      testCommand ? `- The user requested this check command: \`${testCommand}\`.` : "",
      "- Fix small integration fallout caused by this round's fixes (imports, types, snapshots, formatting, dependent tests). Do not revert verified fixes or make unrelated refactors.",
      commitAllowed ? "- Committing is allowed if appropriate; do not push." : "- Do not run git commit, git push, or discard unrelated changes.",
      "- Report every check with its command and whether it passed, plus any remaining issues that should block completion.",
      "- In summary, state the integration outcome and the state of the combined changes.",
    ]
      .filter(Boolean)
      .join("\n"),
    { label: `integrate-${round}`, schema: INTEGRATE_SCHEMA },
  )
  lastIntegration = integration || lastIntegration
  if (integration) {
    knowledge.remember(
      `round-${round}-integration`,
      { summary: integration.summary, integrated: integration.integrated, checks: integration.checks, remainingIssues: integration.remainingIssues },
      { durable: false },
    )
    log(`Round ${round} integration: ${compact(integration.summary, 240)}`)
  }

  if (carryOver.length > 0) {
    // Unresolved bugs keep the loop going; the next round will retry them.
    continue
  }
  if (proven.length === 0) {
    emptyRounds += 1
    if (emptyRounds >= 2) {
      converged = true
      break
    }
  }
}

// ---------------------------------------------------------------------------
// Final report (no extra agent needed)
// ---------------------------------------------------------------------------

const result = {
  summary:
    (converged
      ? `Bug hunt converged after ${round} round(s).`
      : round >= maxRounds
        ? `Stopped at the configured limit of ${maxRounds} round(s).`
        : `Bug hunt ended after ${round} round(s).`) +
    ` ${fixedBugs.length} bug(s) recorded as fixed, ${carryOver.length} unresolved.`,
  target,
  rounds: round,
  converged,
  areas: areas.map((area) => area.name),
  fixedThisRun: totalVerifiedFixes,
  totalKnownFixed: fixedBugs.length,
  fixedBugs: fixedBugs.slice(-40),
  unresolved: carryOver.map((bug) => ({
    title: bug.title,
    file: bug.file,
    reason: bug.lastVerification?.summary || bug.lastVerification?.proof || "not verified fixed",
  })),
  lastIntegration: lastIntegration
    ? {
        summary: lastIntegration.summary,
        integrated: lastIntegration.integrated,
        checks: lastIntegration.checks,
        remainingIssues: lastIntegration.remainingIssues,
      }
    : null,
}

if (converged === false && round >= maxRounds && carryOver.length > 0) {
  result.summary += " Increase maxRounds to continue resolving the remaining bugs."
}

return result
