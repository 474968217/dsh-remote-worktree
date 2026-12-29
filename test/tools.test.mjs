import assert from "node:assert/strict"
import test from "node:test"
import {
  RECORD_MARKERS,
  ensureRemoteWorktree,
  ownershipRecord,
  shortSessionId,
  worktreeLocation,
} from "../dist/remote.js"
import { WorktreeToolError, registerWorktreeTools } from "../dist/tools.js"
import { createFakeRemote } from "./fake-remote.mjs"

const REPO = "/work/demo"
const SOURCE_SESSION = "session-source"
const TARGET_SESSION = "session-worktree"
const SHORT = shortSessionId(SOURCE_SESSION)
const { worktreePath: WORKTREE, branch: BRANCH } = worktreeLocation(REPO, SHORT)
const BASE_BRANCH = "main"
const BASE_COMMIT = "a".repeat(40)
const SOURCE_MIRROR = "/mirror/demo"
const WORKTREE_MIRROR = "/mirror/demo-worktree"
const WORKTREE_TOOLS = ["remote_enter_worktree", "remote_worktree_status", "remote_exit_worktree"]
const signal = new AbortController().signal

function projectOf(dir, remotePath, overrides = {}) {
  return {
    dir,
    remotePath,
    alias: "demo",
    machineId: "m1",
    host: "example.org",
    port: 22,
    username: "dev",
    ...overrides,
  }
}

function defaultProjects() {
  return [projectOf(SOURCE_MIRROR, REPO), projectOf(WORKTREE_MIRROR, WORKTREE)]
}

function ctxWith(projects) {
  return {
    get(name) {
      if (name !== "dshRemote") return undefined
      if (typeof projects === "function") return projects()
      return {
        async listRemoteProjects() {
          return projects
        },
      }
    },
  }
}

function sessionExec(sessionId = TARGET_SESSION, cwd = WORKTREE_MIRROR, extra = {}) {
  return { agent: { session: { id: sessionId, header: { cwd } } }, ...extra }
}

function cleanupOf(extra = {}) {
  return {
    ready: Promise.resolve(),
    records: extra.records ?? new Map(),
    get(sessionId) {
      extra.calls?.push(sessionId)
      return this.records.get(sessionId)
    },
  }
}

function cleanupRecord(overrides = {}) {
  return {
    version: 1,
    sessionId: TARGET_SESSION,
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    sourceSessionId: SOURCE_SESSION,
    machineId: "m1",
    status: "pending",
    reason: null,
    attempts: 1,
    updatedAt: 1234,
    provider: "dsh-remote",
    ...overrides,
  }
}

function captureService(failOn = null) {
  const tools = new Map()
  const events = []
  return {
    tools,
    events,
    service: {
      register(tool) {
        events.push(`register:${tool.name}`)
        if (tool.name === failOn) throw new Error("tool service failed")
        tools.set(tool.name, tool)
        return () => {
          events.push(`dispose:${tool.name}`)
          if (tools.get(tool.name) === tool) tools.delete(tool.name)
        }
      },
    },
  }
}

async function harness(options = {}) {
  const runner = options.runner ?? createFakeRemote({ repo: REPO })
  if (options.prime !== false) {
    await ensureRemoteWorktree(
      runner,
      REPO,
      SOURCE_SESSION,
      signal,
      options.ensureOptions ?? { execution: { provider: "ssh", sshAlias: "demo" } },
    )
  }
  const cleanup = options.cleanup ?? cleanupOf()
  const ctx = options.ctx ?? ctxWith(options.projects ?? defaultProjects())
  const targets = []
  const createRunner =
    options.createRunner ??
    ((target) => {
      targets.push(target)
      return runner
    })
  const { service, tools, events } = captureService(options.failOn)
  let registerError = null
  let dispose = null
  try {
    dispose = registerWorktreeTools(service, { ctx, cleanup, createRunner })
  } catch (error) {
    registerError = error
  }
  return { runner, cleanup, ctx, targets, tools, events, dispose, registerError }
}

function expectedBinding(overrides = {}) {
  return {
    provider: "ssh",
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    baseBranch: BASE_BRANCH,
    baseCommit: BASE_COMMIT,
    keep: false,
    cleanup: null,
    ...overrides,
  }
}

async function failsWith(code, action) {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof WorktreeToolError, `expected a WorktreeToolError, got ${error}`)
    assert.equal(error.code, code)
    assert.ok(error.message.startsWith(`${code}: `), error.message)
    return error
  }
  assert.fail(`expected ${code}`)
}

test("registration is all-or-nothing and disposal is idempotent", async () => {
  const h = await harness()
  assert.deepEqual([...h.tools.keys()], WORKTREE_TOOLS)
  assert.deepEqual(h.events, [
    "register:remote_enter_worktree",
    "register:remote_worktree_status",
    "register:remote_exit_worktree",
  ])
  h.dispose()
  assert.equal(h.tools.size, 0)
  assert.deepEqual(h.events.slice(3), [
    "dispose:remote_exit_worktree",
    "dispose:remote_worktree_status",
    "dispose:remote_enter_worktree",
  ])
  h.dispose()
  assert.equal(h.events.length, 6)
})

test("a failed registration rolls back the tools registered before it", async () => {
  const second = await harness({ failOn: "remote_worktree_status" })
  assert.ok(second.registerError instanceof Error)
  assert.match(second.registerError.message, /tool service failed/)
  assert.equal(second.tools.size, 0)
  assert.equal(second.dispose, null)
  assert.deepEqual(second.events, [
    "register:remote_enter_worktree",
    "register:remote_worktree_status",
    "dispose:remote_enter_worktree",
  ])

  const third = await harness({ failOn: "remote_exit_worktree" })
  assert.equal(third.tools.size, 0)
  assert.equal(third.dispose, null)
  assert.deepEqual(third.events, [
    "register:remote_enter_worktree",
    "register:remote_worktree_status",
    "register:remote_exit_worktree",
    "dispose:remote_worktree_status",
    "dispose:remote_enter_worktree",
  ])

  const options = { ctx: ctxWith(defaultProjects()), cleanup: cleanupOf() }
  for (const service of [{}, null, undefined, { register: "nope" }]) {
    assert.throws(() => registerWorktreeTools(service, options), /no register function/)
  }
})

test("tools reject arguments and missing Session identity before any remote check", async () => {
  const h = await harness()
  const runsBefore = h.runner.runs.length
  for (const name of WORKTREE_TOOLS) {
    const tool = h.tools.get(name)
    for (const bad of [{ extra: 1 }, null, [], "x", 7]) {
      await failsWith("REMOTE_WORKTREE_INVALID_ARGUMENTS", () => tool.execute(bad, sessionExec()))
    }
    const unresolved =
      name === "remote_enter_worktree"
        ? "REMOTE_WORKTREE_ENTER_UNSUPPORTED"
        : name === "remote_exit_worktree"
          ? "REMOTE_WORKTREE_EXIT_UNSUPPORTED"
          : "REMOTE_WORKTREE_SESSION_UNRESOLVED"
    for (const exec of [
      undefined,
      {},
      { agent: {} },
      { agent: { session: {} } },
      { agent: { session: { id: "", header: { cwd: WORKTREE_MIRROR } } } },
      { agent: { session: { id: "   ", header: { cwd: WORKTREE_MIRROR } } } },
      { agent: { session: { id: TARGET_SESSION, header: {} } } },
      { agent: { session: { id: TARGET_SESSION, header: { cwd: "" } } } },
    ]) {
      const error = await failsWith(unresolved, () => tool.execute({}, exec))
      if (unresolved !== "REMOTE_WORKTREE_SESSION_UNRESOLVED") {
        assert.match(error.message, /REMOTE_WORKTREE_SESSION_UNRESOLVED/)
      }
    }
  }
  assert.equal(h.targets.length, 0)
  assert.equal(h.runner.runs.length, runsBefore)
})

test("status returns the verified binding as read-only and closes its transport", async () => {
  const h = await harness()
  const runsBefore = h.runner.runs.length
  const addBefore = h.runner.world.addCount
  const cleanupBefore = h.runner.world.cleanupCount
  const exec = sessionExec()
  const snapshot = JSON.stringify(exec)
  const status = await h.tools.get("remote_worktree_status").execute({}, exec)
  assert.deepEqual(status, expectedBinding())
  assert.equal(JSON.stringify(exec), snapshot)
  assert.deepEqual(h.targets, [
    {
      machineId: "m1",
      alias: "demo",
      host: "example.org",
      port: 22,
      username: "dev",
      remotePath: WORKTREE,
      localMirror: WORKTREE_MIRROR,
    },
  ])
  assert.equal(h.runner.closed, true)
  assert.equal(h.runner.world.addCount, addBefore)
  assert.equal(h.runner.world.cleanupCount, cleanupBefore)
  assert.deepEqual(
    h.runner.world.worktrees.map((entry) => entry.path),
    [WORKTREE],
  )
  const commands = h.runner.runs.slice(runsBefore)
  assert.equal(commands.length, 3)
  assert.equal(
    commands.every(
      (command) =>
        !command.includes("worktree add") &&
        !command.includes("flock") &&
        !command.includes(RECORD_MARKERS.claimed) &&
        !command.includes(RECORD_MARKERS.cleanupMode),
    ),
    true,
  )
})

test("enter returns the same verified binding without creating or changing anything", async () => {
  const h = await harness()
  const statusTool = h.tools.get("remote_worktree_status")
  const enterTool = h.tools.get("remote_enter_worktree")
  const status = await statusTool.execute({}, sessionExec())
  const runsBefore = h.runner.runs.length
  const addBefore = h.runner.world.addCount
  const exec = sessionExec()
  const snapshot = JSON.stringify(exec)
  const entered = await enterTool.execute({}, exec)
  assert.deepEqual(entered, status)
  assert.deepEqual(entered, expectedBinding())
  assert.equal(JSON.stringify(exec), snapshot)
  assert.equal(h.runner.world.addCount, addBefore)
  assert.equal(h.runner.world.cleanupCount, 0)
  assert.deepEqual(
    h.runner.world.worktrees.map((entry) => entry.path),
    [WORKTREE],
  )
  assert.equal(h.targets.length, 2)
  const commands = h.runner.runs.slice(runsBefore)
  assert.equal(commands.length, 3)
  assert.equal(
    commands.every(
      (command) => !command.includes("worktree add") && !command.includes("flock"),
    ),
    true,
  )
})

test("enter refuses a Session that is not already inside a verified worktree", async () => {
  const h = await harness()
  const enter = h.tools.get("remote_enter_worktree")
  const sourceExec = sessionExec(TARGET_SESSION, SOURCE_MIRROR)
  const snapshot = JSON.stringify(sourceExec)
  const error = await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
    enter.execute({}, sourceExec),
  )
  assert.match(error.message, /New Session with the New worktree option/)
  assert.match(error.message, /does not change cwd or host/)
  assert.equal(JSON.stringify(sourceExec), snapshot)
  assert.equal(h.runner.world.addCount, 1)
  assert.equal(h.runner.world.cleanupCount, 0)
  assert.equal(h.runner.world.worktrees.length, 1)

  h.runner.world.records.get(SHORT).claim = null
  const tampered = await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
    enter.execute({}, sessionExec()),
  )
  assert.match(tampered.message, /WORKTREE_RECORD_MISSING/)
  assert.equal(h.runner.world.worktrees.length, 1)
})

test("exit reports the source repository without switching cwd or host", async () => {
  const h = await harness()
  const exit = h.tools.get("remote_exit_worktree")
  const runsBefore = h.runner.runs.length
  const exec = sessionExec()
  const snapshot = JSON.stringify(exec)
  const value = await exit.execute({}, exec)
  assert.deepEqual(value, {
    switched: false,
    code: "REMOTE_WORKTREE_EXIT_UNSUPPORTED",
    sourceSessionId: SOURCE_SESSION,
    provider: "ssh",
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    baseBranch: BASE_BRANCH,
    baseCommit: BASE_COMMIT,
  })
  assert.equal(JSON.stringify(exec), snapshot)
  assert.equal(h.runner.world.addCount, 1)
  assert.equal(h.runner.world.cleanupCount, 0)
  assert.deepEqual(
    h.runner.world.worktrees.map((entry) => entry.path),
    [WORKTREE],
  )
  assert.equal(h.runner.closed, true)
  const commands = h.runner.runs.slice(runsBefore)
  assert.equal(commands.length, 3)
  assert.equal(
    commands.every(
      (command) => !command.includes("worktree add") && !command.includes("flock"),
    ),
    true,
  )

  const refused = await failsWith("REMOTE_WORKTREE_EXIT_UNSUPPORTED", () =>
    exit.execute({}, sessionExec(TARGET_SESSION, SOURCE_MIRROR)),
  )
  assert.match(refused.message, /never changes cwd or host/)
})

test("status reports the cleanup record and keep choice only after cleanup is ready", async () => {
  let releaseReady
  const ready = new Promise((resolve) => {
    releaseReady = resolve
  })
  const calls = []
  const record = cleanupRecord({ keep: true, provider: "dsh-remote" })
  let readySettled = false
  const cleanup = {
    ready: ready.then(() => {
      readySettled = true
    }),
    get(sessionId) {
      assert.equal(readySettled, true, "cleanup.get was called before cleanup.ready settled")
      calls.push(sessionId)
      return sessionId === TARGET_SESSION ? record : undefined
    },
  }
  const h = await harness({ cleanup })
  const pending = h.tools.get("remote_worktree_status").execute({}, sessionExec())
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, [])
  releaseReady()
  const value = await pending
  assert.deepEqual(calls, [TARGET_SESSION])
  assert.equal(value.keep, true)
  assert.equal(value.provider, "ssh")
  assert.deepEqual(value.cleanup, record)
  assert.equal(value.repository, REPO)
})

test("status derives the provider from the execution snapshot, record, or default", async () => {
  const record = cleanupRecord({ provider: "ssh", keep: true })
  const withRecord = await harness({
    ensureOptions: {},
    cleanup: cleanupOf({ records: new Map([[TARGET_SESSION, record]]) }),
  })
  const fromRecord = await withRecord.tools.get("remote_worktree_status").execute({}, sessionExec())
  assert.equal(fromRecord.provider, "ssh")
  assert.equal(fromRecord.keep, true)
  assert.deepEqual(fromRecord.cleanup, record)

  const plain = await harness({ ensureOptions: {} })
  const fromDefault = await plain.tools.get("remote_worktree_status").execute({}, sessionExec())
  assert.equal(fromDefault.provider, "dsh-remote")
  assert.equal(fromDefault.keep, false)
  assert.equal(fromDefault.cleanup, null)

  // Only the executing Session owns its cleanup record, never the source Session that created the tree.
  const sourceRecord = cleanupRecord({ sessionId: SOURCE_SESSION, keep: true })
  const other = await harness({
    cleanup: cleanupOf({ records: new Map([[SOURCE_SESSION, sourceRecord]]) }),
  })
  const value = await other.tools.get("remote_worktree_status").execute({}, sessionExec())
  assert.equal(value.keep, false)
  assert.equal(value.cleanup, null)
})

test("tools fail closed when the cleanup store is not ready", async () => {
  let rejectReady
  const ready = new Promise((_resolve, reject) => {
    rejectReady = reject
  })
  const cleanup = {
    ready,
    get() {
      throw new Error("get called before ready")
    },
  }
  const h = await harness({ cleanup })
  const first = h.tools.get("remote_worktree_status").execute({}, sessionExec())
  rejectReady(new Error("cleanup store failed"))
  await assert.rejects(first, /cleanup store failed/)
  await assert.rejects(
    h.tools.get("remote_enter_worktree").execute({}, sessionExec()),
    /cleanup store failed/,
  )
  await assert.rejects(
    h.tools.get("remote_exit_worktree").execute({}, sessionExec()),
    /cleanup store failed/,
  )
  assert.equal(h.runner.closed, true)
})

test("status fails closed outside a dsh-remote mirror or without the dshRemote service", async () => {
  const missing = await harness({ ctx: { get: () => undefined } })
  const runsBefore = missing.runner.runs.length
  await failsWith("CAPABILITY_MISSING", () =>
    missing.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
    missing.tools.get("remote_enter_worktree").execute({}, sessionExec()),
  )
  await failsWith("REMOTE_WORKTREE_EXIT_UNSUPPORTED", () =>
    missing.tools.get("remote_exit_worktree").execute({}, sessionExec()),
  )
  assert.equal(missing.targets.length, 0)
  assert.equal(missing.runner.runs.length, runsBefore)

  const unbound = await harness({ ctx: ctxWith([]) })
  await failsWith("SOURCE_NOT_BOUND", () =>
    unbound.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.equal(unbound.targets.length, 0)

  const brokenList = ctxWith(() => ({
    async listRemoteProjects() {
      throw new Error("mirror list failed")
    },
  }))
  const broken = await harness({ ctx: brokenList })
  const listError = await failsWith("REMOTE_WORKTREE_BINDING_UNVERIFIED", () =>
    broken.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.match(listError.message, /mirror list failed/)
  assert.equal(broken.targets.length, 0)

  const badAlias = await harness({
    projects: [
      projectOf(SOURCE_MIRROR, REPO, { alias: "bad alias" }),
      projectOf(WORKTREE_MIRROR, WORKTREE, { alias: "bad alias" }),
    ],
  })
  await failsWith("ALIAS_UNUSABLE", () =>
    badAlias.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.equal(badAlias.targets.length, 0)

  const relative = await harness({
    projects: [projectOf(SOURCE_MIRROR, REPO), projectOf(WORKTREE_MIRROR, "relative/worktree")],
  })
  await failsWith("REMOTE_PATH_UNUSABLE", () =>
    relative.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.equal(relative.targets.length, 0)
})

test("status refuses a mirror that is a repository but not a plugin worktree layout", async () => {
  const h = await harness()
  const runsBefore = h.runner.runs.length
  const exec = sessionExec(TARGET_SESSION, SOURCE_MIRROR)
  const snapshot = JSON.stringify(exec)
  await failsWith("REMOTE_WORKTREE_NOT_BOUND", () =>
    h.tools.get("remote_worktree_status").execute({}, exec),
  )
  assert.equal(JSON.stringify(exec), snapshot)
  assert.equal(h.runner.runs.length, runsBefore)
  assert.equal(h.runner.closed, true)
  assert.equal(h.targets.length, 1)
  assert.equal(h.targets[0].remotePath, REPO)
  assert.equal(h.runner.world.cleanupCount, 0)

  const enterError = await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
    h.tools.get("remote_enter_worktree").execute({}, sessionExec(TARGET_SESSION, SOURCE_MIRROR)),
  )
  assert.match(enterError.message, /New Session with the New worktree option/)
  await failsWith("REMOTE_WORKTREE_EXIT_UNSUPPORTED", () =>
    h.tools.get("remote_exit_worktree").execute({}, sessionExec(TARGET_SESSION, SOURCE_MIRROR)),
  )
  assert.equal(h.runner.world.addCount, 1)
  assert.equal(h.runner.world.cleanupCount, 0)
})

test("status fails closed when ownership or baseline records are missing, damaged, or conflicting", async () => {
  const cases = [
    ["claim missing", (records) => { records.claim = null }, "WORKTREE_RECORD_MISSING"],
    ["creation missing", (records) => { records.created = null }, "WORKTREE_RECORD_MISSING"],
    [
      "claim unreadable",
      (records) => { records.claim = records.claim + String.fromCharCode(0) },
      "WORKTREE_RECORD_UNREADABLE",
    ],
    [
      "claim conflict",
      (records) => {
        records.claim = JSON.stringify(ownershipRecord(SOURCE_SESSION, REPO, WORKTREE, "dsh/other"))
      },
      "WORKTREE_RECORD_CONFLICT",
    ],
    ["baseline missing", (records) => { records.base = null }, "WORKTREE_BASE_UNKNOWN"],
    [
      "baseline damaged",
      (records) => { records.base = records.base + String.fromCharCode(0) },
      "WORKTREE_BASE_UNKNOWN",
    ],
    [
      "detached baseline",
      (records) => {
        const base = JSON.parse(records.base)
        base.baseBranch = null
        records.base = JSON.stringify(base)
      },
      "WORKTREE_BASE_UNKNOWN",
    ],
    [
      "bad baseline commit",
      (records) => {
        const base = JSON.parse(records.base)
        base.baseCommit = "not-a-commit"
        records.base = JSON.stringify(base)
      },
      "WORKTREE_BASE_UNKNOWN",
    ],
  ]
  for (const [label, mutate, code] of cases) {
    const h = await harness()
    mutate(h.runner.world.records.get(SHORT))
    const runsBefore = h.runner.runs.length
    const exec = sessionExec()
    const snapshot = JSON.stringify(exec)
    await failsWith(code, () => h.tools.get("remote_worktree_status").execute({}, exec))
    assert.equal(JSON.stringify(exec), snapshot, label)
    assert.equal(h.runner.closed, true, label)
    assert.equal(h.runner.world.addCount, 1, label)
    assert.equal(h.runner.world.cleanupCount, 0, label)
    assert.deepEqual(
      h.runner.world.worktrees.map((entry) => entry.path),
      [WORKTREE],
      label,
    )
    assert.ok(h.runner.runs.length > runsBefore, label)
    await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
      h.tools.get("remote_enter_worktree").execute({}, sessionExec()),
    )
    await failsWith("REMOTE_WORKTREE_EXIT_UNSUPPORTED", () =>
      h.tools.get("remote_exit_worktree").execute({}, sessionExec()),
    )
  }
})

test("status fails closed when a worktree-shaped mirror names another repository", async () => {
  const foreignPath = `/work/.dsh-worktrees/other/${SHORT}`
  const h = await harness({
    projects: [projectOf(SOURCE_MIRROR, REPO), projectOf(WORKTREE_MIRROR, foreignPath)],
  })
  const error = await failsWith("REPO_MISMATCH", () =>
    h.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.match(error.message, /Repository|repository root/)
  assert.equal(h.runner.closed, true)
  assert.equal(h.runner.world.addCount, 1)
  assert.equal(h.runner.world.cleanupCount, 0)
  assert.deepEqual(
    h.runner.world.worktrees.map((entry) => entry.path),
    [WORKTREE],
  )
  await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
    h.tools.get("remote_enter_worktree").execute({}, sessionExec()),
  )
  await failsWith("REMOTE_WORKTREE_EXIT_UNSUPPORTED", () =>
    h.tools.get("remote_exit_worktree").execute({}, sessionExec()),
  )
})

test("runner construction, command, and shutdown failures keep the tools fail-closed", async () => {
  const construction = await harness({
    createRunner() {
      throw new Error("no transport")
    },
  })
  const constructError = await failsWith("REMOTE_WORKTREE_RUNNER_UNAVAILABLE", () =>
    construction.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.match(constructError.message, /no transport/)
  await failsWith("REMOTE_WORKTREE_ENTER_UNSUPPORTED", () =>
    construction.tools.get("remote_enter_worktree").execute({}, sessionExec()),
  )
  await failsWith("REMOTE_WORKTREE_EXIT_UNSUPPORTED", () =>
    construction.tools.get("remote_exit_worktree").execute({}, sessionExec()),
  )

  let thrownCloses = 0
  const throwingRunner = {
    async run() {
      throw new Error("transport down")
    },
    async close() {
      thrownCloses += 1
    },
  }
  const throwing = await harness({ runner: throwingRunner, prime: false })
  const transportError = await failsWith("REMOTE_WORKTREE_OWNERSHIP_UNVERIFIED", () =>
    throwing.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.match(transportError.message, /transport down/)
  assert.equal(thrownCloses, 1)

  let refusedCloses = 0
  const refusingRunner = {
    async run() {
      return { ok: false, stdout: "", stderr: "host unreachable" }
    },
    async close() {
      refusedCloses += 1
    },
  }
  const refusing = await harness({ runner: refusingRunner, prime: false })
  const commandError = await failsWith("REMOTE_COMMAND_FAILED", () =>
    refusing.tools.get("remote_worktree_status").execute({}, sessionExec()),
  )
  assert.match(commandError.message, /host unreachable/)
  assert.equal(refusedCloses, 1)

  const original = createFakeRemote({ repo: REPO })
  await ensureRemoteWorktree(original, REPO, SOURCE_SESSION, signal, {})
  const controller = new AbortController()
  const signals = []
  let closeAttempts = 0
  const closingRunner = {
    run(command, runSignal) {
      signals.push(runSignal)
      return original.run(command, runSignal)
    },
    async close() {
      closeAttempts += 1
      throw new Error("close failed")
    },
  }
  const resilient = await harness({ runner: closingRunner, prime: false })
  const exec = sessionExec(TARGET_SESSION, WORKTREE_MIRROR, { signal: controller.signal })
  const status = await resilient.tools.get("remote_worktree_status").execute({}, exec)
  assert.equal(status.repository, REPO)
  assert.equal(status.worktreePath, WORKTREE)
  assert.equal(closeAttempts, 1)
  assert.equal(signals.length, 3)
  assert.equal(
    signals.every((value) => value === controller.signal),
    true,
  )
})

test("each tool call verifies the executing Session own cwd and reads no cached binding", async () => {
  const calls = []
  const cleanup = cleanupOf({
    calls,
    records: new Map([[TARGET_SESSION, cleanupRecord({ keep: true })]]),
  })
  const h = await harness({ cleanup })
  const status = h.tools.get("remote_worktree_status")
  const parent = await status.execute({}, sessionExec(TARGET_SESSION, WORKTREE_MIRROR))
  assert.equal(parent.keep, true)
  assert.deepEqual(calls, [TARGET_SESSION])

  // A child Agent inherits the cwd and is verified by it; its cleanup belongs to its own Session id.
  const child = await status.execute({}, sessionExec("session-child", WORKTREE_MIRROR))
  assert.equal(child.repository, REPO)
  assert.equal(child.worktreePath, WORKTREE)
  assert.equal(child.branch, BRANCH)
  assert.equal(child.keep, false)
  assert.equal(child.cleanup, null)
  assert.deepEqual(calls, [TARGET_SESSION, "session-child"])

  await failsWith("REMOTE_WORKTREE_NOT_BOUND", () =>
    status.execute({}, sessionExec(TARGET_SESSION, SOURCE_MIRROR)),
  )
  assert.deepEqual(calls, [TARGET_SESSION, "session-child"])

  // A record changed after a successful call is detected by the next call: nothing is cached.
  h.runner.world.records.get(SHORT).claim = null
  await failsWith("WORKTREE_RECORD_MISSING", () =>
    status.execute({}, sessionExec(TARGET_SESSION, WORKTREE_MIRROR)),
  )
})

test("tool renderers describe the read-only contract as text", async () => {
  const h = await harness()
  const exec = sessionExec()
  const statusTool = h.tools.get("remote_worktree_status")
  const value = await statusTool.execute({}, exec)
  const rendered = statusTool.output.render({}, value)
  assert.deepEqual(rendered.map((part) => part.type), ["text"])
  assert.match(rendered[0].text, /read-only/)
  assert.ok(rendered[0].text.includes(JSON.stringify(value, null, 2)))

  const enterTool = h.tools.get("remote_enter_worktree")
  const entered = await enterTool.execute({}, exec)
  const enterRendered = enterTool.output.render({}, entered)
  assert.match(enterRendered[0].text, /no worktree or Session was created/)
  assert.ok(enterRendered[0].text.includes(JSON.stringify(entered, null, 2)))

  const exitTool = h.tools.get("remote_exit_worktree")
  const exited = await exitTool.execute({}, exec)
  const exitRendered = exitTool.output.render({}, exited)
  assert.match(exitRendered[0].text, /cwd and host were not changed/)
  assert.ok(exitRendered[0].text.includes(JSON.stringify(exited, null, 2)))

  for (const name of WORKTREE_TOOLS) {
    const tool = h.tools.get(name)
    assert.equal(typeof tool.description, "string")
    assert.ok(tool.description.length > 0)
    assert.deepEqual(tool.parameters, {
      type: "object",
      properties: {},
      additionalProperties: false,
    })
    assert.equal(tool.output.schema.type, "object")
    assert.equal(tool.output.schema.additionalProperties, false)
    assert.equal(typeof tool.execute, "function")
  }
})
