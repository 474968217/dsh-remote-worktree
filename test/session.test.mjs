import assert from "node:assert/strict"
import test from "node:test"
import { HandoffFailure, OK_MARKER, RECORD_MARKERS, shq, shortSessionId, worktreeLocation } from "../dist/remote.js"
import { HandoffCoordinator, idleState, textPartsOf } from "../dist/session.js"
import { SSH_PROBE_COMMAND, SSH_PROBE_MARKERS } from "../dist/ssh.js"
import { createFakeRemote } from "./fake-remote.mjs"

const SOURCE = "s-source"
const TARGET = "s-target"
const SOURCE_CWD = "/mirror/demo/src"
const SHORT = shortSessionId(SOURCE)
const { worktreePath: WORKTREE, branch: BRANCH } = worktreeLocation("/work/demo", SHORT)
const REQUEST_ID = "rwt-s-source-1000"

const project = {
  dir: "/mirror/demo",
  host: "192.0.2.1",
  port: 22,
  username: "demo",
  remotePath: "/work/demo",
  alias: "demo",
  machineId: "m1",
}

function makeRunner(options = {}) {
  return createFakeRemote({ repo: "/work/demo", ...options })
}

function makeSettingsStore(options = {}) {
  const { scope, error, ...settings } = options
  const store = {
    calls: [],
    settings: {
      executionMode: "auto",
      sshAlias: "",
      submodules: false,
      baseBranch: "",
      ...settings,
    },
    scope: scope ?? "default",
    error: error ?? null,
    async resolve(workspaceId) {
      store.calls.push(workspaceId)
      if (store.error) throw store.error
      return { settings: { ...store.settings }, scope: store.scope }
    },
  }
  return store
}

function probeOutput({ platform = "Linux", git = "1", flock = "1" } = {}) {
  return [
    `${SSH_PROBE_MARKERS.platform}${platform}`,
    `${SSH_PROBE_MARKERS.git}${git}`,
    `${SSH_PROBE_MARKERS.flock}${flock}`,
    OK_MARKER,
  ].join("\n")
}

function makeSubprocess(output = probeOutput(), options = {}) {
  const calls = { resolved: [], specs: [] }
  const service = {
    async resolveExecutable(command) {
      calls.resolved.push(command)
      return "/usr/bin/ssh"
    },
    spawn(spec) {
      calls.specs.push(spec)
      const inspect = spec.argv.includes("-G")
      const text = inspect ? (options.sshConfig ?? sshConfigOutput()) : output
      const exitCode = inspect ? (options.inspectExitCode ?? 0) : (options.exitCode ?? 0)
      const stderr = inspect ? (options.inspectStderr ?? "") : ""
      return {
        done: Promise.resolve({ exitCode, signal: null }),
        terminate() {},
        waitForExit() {
          return Promise.resolve(true)
        },
        collected: {
          stdout: {
            readFrom: (offset) => ({ text: text.slice(offset), nextOffset: text.length, lossy: false }),
          },
          stderr: {
            readFrom: (offset) => ({ text: stderr.slice(offset), nextOffset: stderr.length, lossy: false }),
          },
        },
      }
    },
  }
  return { service, calls }
}

function sshConfigOutput(overrides = {}) {
  const fields = {
    hostname: "192.0.2.1",
    port: "22",
    user: "demo",
    proxycommand: "none",
    proxyjump: "none",
    ...overrides,
  }
  return Object.entries(fields)
    .map(([key, value]) => `${key} ${value}`)
    .join("\n")
}

function makeAgent(sessionId, cwd) {
  const agent = {
    session: { id: sessionId, header: cwd === null ? {} : { cwd } },
    inbox: {
      nextTurn: [],
      remove(id) {
        const index = agent.inbox.nextTurn.findIndex((message) => message.id === id)
        if (index < 0) return false
        agent.inbox.nextTurn.splice(index, 1)
        return true
      },
    },
    occupied: false,
    maintenance: 0,
    wakes: 0,
    refuseHold: false,
    runMaintenance(task) {
      if (agent.refuseHold || agent.occupied) throw new Error("The agent already has active work.")
      agent.occupied = true
      agent.maintenance += 1
      const hold = new AbortController()
      agent.hold = hold
      return (async () => {
        try {
          return await task(hold.signal)
        } finally {
          agent.occupied = false
          if (agent.inbox.nextTurn.length > 0) agent.wakes += 1
        }
      })()
    },
  }
  return agent
}

function syntheticCanonical(input) {
  if (typeof input !== "string" || input.length === 0) throw new Error("invalid path")
  let text = input.replace(/\\/g, "/")
  let root = "/"
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(text)
  if (drive) {
    root = drive[1].toUpperCase() + ":/"
    text = text.slice(drive[0].length)
  }
  const parts = []
  for (const segment of text.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (parts.length === 0) throw new Error("path escapes root")
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return root + parts.join("/")
}

function makeFs(options = {}) {
  const calls = { resolved: [], processed: [] }
  return {
    calls,
    async resolve(path) {
      calls.resolved.push(path)
      const failure =
        typeof options.resolveError === "function" ? options.resolveError(path) : options.resolveError
      if (failure) throw failure instanceof Error ? failure : new Error(String(failure))
      if (options.resolveNull) return null
      const canonical = syntheticCanonical(path)
      return { targetKey: "synthetic:" + canonical, displayPath: canonical }
    },
    processPath(target) {
      calls.processed.push(target)
      const failure =
        typeof options.processPathError === "function"
          ? options.processPathError(target)
          : options.processPathError
      if (failure) throw failure instanceof Error ? failure : new Error(String(failure))
      if (options.processPathEmpty) return ""
      return target?.displayPath
    },
  }
}

function makeWorld(options = {}) {
  const calls = []
  const targetMirror = options.targetCwd ?? "/mirror/x"
  const sessions = new Map([
    [SOURCE, { id: SOURCE, header: { cwd: SOURCE_CWD } }],
    [TARGET, { id: TARGET, header: { cwd: targetMirror } }],
  ])
  if (options.cold) sessions.delete(SOURCE)
    const presets = new Map([[SOURCE, options.sourcePreset ?? "workspace-write"]])
    if (options.targetPreset) presets.set(TARGET, options.targetPreset)
    const membership = options.membership ?? new Map([[SOURCE, "ws-source"]])
    const world = {
      calls,
      archives: [],
      created: 0,
      createRequests: [],
      mirrorRequests: [],
      membership,
      sessions,
      options,
    prompts: [],
    promptSignals: [],
    runner: makeRunner(options.runner ?? {}),
    gate: null,
    beforePrompt: null,
    promptError: options.promptError ?? null,
    afterPrompt: null,
    createError: null,
    settings: makeSettingsStore(options.settings),
  }
  const services = {
    sessionController: {
        async create(request) {
          calls.push(
            "create:" +
              (request.workspaceId === undefined ? "cwd:" + request.cwd : "workspace:" + request.workspaceId),
          )
          world.createRequests.push(request)
          world.created += 1
        if (world.createError) {
          const error = world.createError
          world.createError = null
          throw error
        }
        if (world.beforePrompt) world.beforePrompt()
        return { sessionId: TARGET }
      },
      async prompt(request, signal) {
        world.promptSignals.push(signal)
        signal.throwIfAborted()
        calls.push("prompt:" + request.requestId)
        if (world.gate) await world.gate
        const failure =
          typeof world.promptError === "function" ? world.promptError(request) : world.promptError
        if (failure) throw failure
        world.prompts.push(request)
        if (world.afterPrompt) {
          const lost = world.afterPrompt(request)
          if (lost) throw lost
        }
        return { accepted: true }
      },
    },
    permissionPresets: {
      current(session) {
        return presets.get(session?.id)
      },
      async setPreset(request) {
        calls.push("setPreset:" + request.sessionId + ":" + request.preset)
        if (!options.ignoreSetPreset) presets.set(request.sessionId, request.preset)
      },
    },
    sessions: {
      get(id) {
        if (options.sessionReadError) throw new Error("session store unavailable")
        return sessions.get(id)
      },
    },
    agents: {
      get(id) {
        if (id === TARGET) return { id: TARGET }
        return options.sourceAgent ?? undefined
      },
      turnBoundaryOf(session) {
        if (options.boundary) return options.boundary(session)
        return { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 }
      },
    },
      workspaceRegistry: {
        resolveBySession(sessionId) {
          calls.push("resolveBySession:" + sessionId)
          if (options.registryError) throw new Error("registry unavailable")
          const id = membership.get(sessionId)
          return id === undefined ? undefined : { id }
        },
        get(id) {
          calls.push("get:" + id)
          if (options.registryError) throw new Error("registry unavailable")
          if (options.unknownWorkspace) return undefined
          return {
            id,
            async attachSession(sessionId) {
              calls.push("attach:" + sessionId + ":" + id)
              if (options.attachError) throw options.attachError
              const owner = membership.get(sessionId)
              if (owner !== undefined && owner !== id) {
                throw new Error("the Session is accounted by another workspace")
              }
              membership.set(sessionId, id)
            },
          }
        },
        async archiveSession(sessionId, archiveOptions) {
          world.archives.push({ sessionId, options: archiveOptions })
          if (options.archiveError) throw options.archiveError
          if (options.targetArchiveError && sessionId === TARGET) throw options.targetArchiveError
          membership.delete(sessionId)
        },
      },
  }
  services.dshRemote = options.dshRemote ?? {
    async listRemoteProjects() {
      const projects = typeof options.projects === "function" ? options.projects() : options.projects
      return projects ?? [project, { ...project, dir: targetMirror, remotePath: WORKTREE }]
    },
      async ensureRemoteWorkspace(request) {
        calls.push("ensureRemoteWorkspace:" + request.remotePath + ":" + String(request.machineId))
        world.mirrorRequests.push(request)
        if (options.mirror) return options.mirror(request)
      return {
        machineId: request.machineId ?? null,
        remotePath: request.remotePath,
        localMirror: "/mirror/x",
        title: "x",
        workspace: { id: "ws-target", title: "x" },
      }
    },
  }
  if (options.fs !== null) services.fs = options.fs ?? makeFs()
  if (options.dropService) delete services[options.dropService]
    if (options.subprocess) services.subprocess = options.subprocess
    if (options.dropArchive) delete services.workspaceRegistry.archiveSession
  const inactive = options.inactive ?? []
  world.ctx = cordisCtx({ get: (name) => (inactive.includes(name) ? undefined : services[name]) })
  return world
}

function makeCoordinator(world, options = {}) {
  const lifetime = new AbortController()
  const config = {
    ctx: world.ctx,
    lifetime: lifetime.signal,
    now: () => 1000,
  }
  if (options.createRunner !== null) config.createRunner = options.createRunner ?? (() => world.runner)
  if (options.settings !== null) config.settings = options.settings ?? world.settings
  if (options.cleanup) config.cleanup = options.cleanup
  const coordinator = new HandoffCoordinator(config)
  return { coordinator, lifetime }
}

function send(agent, coordinator, id, content) {
  const message = { id, content }
  agent.inbox.nextTurn.push(message)
  coordinator.capture(agent, message)
  return message
}

function text(value) {
  return [{ type: "text", text: value }]
}

async function waitFor(predicate, label) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  assert.fail("timed out waiting for " + label)
}

function gate() {
  let open
  const promise = new Promise((resolve) => {
    open = resolve
  })
  return { promise, open }
}

test("textPartsOf keeps only transferable text", () => {
  assert.deepEqual(textPartsOf([{ type: "text", text: "a" }]), [{ type: "text", text: "a" }])
  assert.equal(textPartsOf([]), null)
  assert.equal(textPartsOf(undefined), null)
  assert.equal(textPartsOf([{ type: "image", url: "x" }]), null)
  assert.equal(textPartsOf([{ type: "text", text: "a" }, { type: "image" }]), null)
})

test("an unknown Session reports one stable idle state", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const first = coordinator.state("nope")
  assert.deepEqual(first, idleState("nope", null, 0))
  assert.equal(first.updatedAt, 0)
  assert.deepEqual(coordinator.state("nope"), first)
})

test("a captured message reaches the target and never runs in the source", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  const state = coordinator.state(SOURCE)
  assert.equal(state.targetSessionId, TARGET)
  assert.equal(state.shortId, SHORT)
  assert.equal(state.worktreePath, WORKTREE)
  assert.equal(state.branch, BRANCH)
  assert.equal(state.requestId, REQUEST_ID)
  assert.equal(state.error, null)
    assert.equal(state.capturedMessages, 0)
    assert.deepEqual(world.calls, [
      "resolveBySession:" + SOURCE,
      "ensureRemoteWorkspace:" + WORKTREE + ":m1",
      "create:cwd:/mirror/x",
      "get:ws-source",
      "attach:" + TARGET + ":ws-source",
      "resolveBySession:" + TARGET,
      "setPreset:" + TARGET + ":workspace-write",
      "prompt:" + REQUEST_ID + "-0",
    ])
    // The mirror is never registered as a workspace and the target Session is created by directory.
    assert.deepEqual(world.mirrorRequests, [{ remotePath: WORKTREE, machineId: "m1", register: false }])
    assert.deepEqual(world.createRequests, [{ cwd: "/mirror/x" }])
    assert.equal(world.membership.get(TARGET), "ws-source")
  assert.deepEqual(world.prompts, [
    {
      requestId: REQUEST_ID + "-0",
      sessionId: TARGET,
      mode: "queue",
      content: [{ type: "text", text: "hello" }],
    },
  ])
  assert.deepEqual(world.promptSignals.map((signal) => signal.aborted), [false])
  assert.equal(world.runner.closed, true)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.maintenance, 1)
  assert.equal(agent.wakes, 0)
})

test("a hold cancelled before the prompt delivers nothing to the target", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  world.beforePrompt = () => agent.hold.abort()
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "aborted", "the abort")
  assert.equal(coordinator.state(SOURCE).error.code, "ABORTED")
  assert.deepEqual(world.promptSignals.map((signal) => signal.aborted), [true])
  assert.deepEqual(world.prompts, [])
  assert.ok(!world.calls.some((call) => call.startsWith("prompt")))
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("a failing preparation holds the message until it is discarded", async () => {
  const world = makeWorld({ promptError: new Error("the target refused the prompt") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  const failed = coordinator.state(SOURCE)
  assert.equal(failed.error.code, "HANDOFF_FAILED")
  assert.equal(failed.capturedMessages, 1)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(agent.wakes, 0)
  assert.equal(agent.occupied, true)
  // The gate offers no way back into the source Session.
  assert.equal(coordinator.release, undefined)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
  assert.equal(agent.occupied, false)
})

test("a maintenance claim that fails withdraws the message", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "blocked")
  assert.equal(state.error.code, "HOLD_UNAVAILABLE")
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.maintenance, 0)
  assert.deepEqual(world.calls, [])
})

test("a source agent without a maintenance hold keeps the handoff blocked", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.runMaintenance = undefined
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "blocked")
  assert.equal(state.error.code, "HOLD_UNAVAILABLE")
  assert.equal(state.capturedMessages, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.occupied, false)
  assert.equal(agent.maintenance, 0)
  assert.deepEqual(world.calls, [])
})

test("a retry from a blocked handoff reclaims the maintenance hold and gates a later message", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  assert.equal(coordinator.state(SOURCE).phase, "blocked")
  agent.refuseHold = false
  const held = gate()
  world.gate = held.promise
  coordinator.retry(SOURCE)
  await waitFor(() => world.calls.includes("prompt:" + REQUEST_ID + "-0"), "the gated prompt")
  const retried = coordinator.state(SOURCE)
  assert.equal(retried.phase, "holding")
  assert.equal(retried.attempts, 1)
  // The retry owns the source agent again: the source cannot run while the transfer waits.
  assert.equal(agent.occupied, true)
  assert.equal(agent.maintenance, 1)
  send(agent, coordinator, "m2", text("second"))
  const gated = coordinator.state(SOURCE)
  assert.equal(gated.phase, "holding")
  assert.equal(gated.capturedMessages, 2)
  assert.equal(agent.occupied, true)
  assert.equal(agent.maintenance, 1)
  assert.equal(agent.wakes, 0)
  assert.deepEqual(agent.inbox.nextTurn.map((message) => message.id), ["m2"])
  held.open()
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.deepEqual(
    world.prompts.map((request) => [request.requestId, request.content[0].text]),
    [
      [REQUEST_ID + "-0", "first"],
      [REQUEST_ID + "-1", "second"],
    ],
  )
  assert.equal(agent.occupied, false)
  assert.equal(agent.maintenance, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("a retry that cannot reclaim the maintenance hold delivers nothing", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  assert.equal(coordinator.state(SOURCE).phase, "blocked")
  const retried = coordinator.retry(SOURCE)
  assert.equal(retried.phase, "blocked")
  assert.equal(retried.error.code, "HOLD_UNAVAILABLE")
  assert.equal(retried.capturedMessages, 1)
  assert.equal(retried.attempts, 0)
  assert.equal(agent.occupied, false)
  assert.equal(agent.maintenance, 0)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
  // A source agent that exposes no maintenance hold fails closed as well.
  agent.runMaintenance = undefined
  agent.refuseHold = false
  const unavailable = coordinator.retry(SOURCE)
  assert.equal(unavailable.phase, "blocked")
  assert.equal(unavailable.error.code, "HOLD_UNAVAILABLE")
  assert.match(unavailable.error.message, /maintenance hold/)
  assert.equal(unavailable.capturedMessages, 1)
  assert.deepEqual(world.calls, [])
  assert.deepEqual(world.prompts, [])
})

test("a blocked handoff can be cancelled", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  assert.equal(coordinator.state(SOURCE).phase, "blocked")
  const cancelled = coordinator.cancel(SOURCE)
  assert.equal(cancelled.phase, "cancelled")
  assert.equal(cancelled.error.code, "CANCELLED")
  assert.equal(cancelled.capturedMessages, 0)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
  assert.deepEqual(world.calls, [])
  assert.equal(coordinator.retry(SOURCE).error.code, "NOTHING_TO_RETRY")
})

test("a retry that fails delivery leaves the later message held until it is withdrawn", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  assert.equal(coordinator.state(SOURCE).phase, "blocked")
  agent.refuseHold = false
  world.promptError = new Error("boom")
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the retry failure")
  assert.equal(coordinator.state(SOURCE).error.code, "HANDOFF_FAILED")
  assert.equal(agent.occupied, true)
  assert.equal(agent.maintenance, 1)
  send(agent, coordinator, "m2", text("second"))
  assert.equal(coordinator.state(SOURCE).capturedMessages, 2)
  assert.deepEqual(agent.inbox.nextTurn.map((message) => message.id), ["m2"])
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  assert.equal(coordinator.state(SOURCE).error.code, "CANCELLED")
  assert.equal(coordinator.state(SOURCE).capturedMessages, 0)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.occupied, false)
  assert.equal(agent.wakes, 0)
  assert.deepEqual(world.prompts, [])
})

test("cancelling a held message withdraws it from the source", async () => {
  const world = makeWorld({ promptError: new Error("boom") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  assert.equal(coordinator.state(SOURCE).error.code, "CANCELLED")
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("the plugin lifetime ending withdraws a held message", async () => {
  const world = makeWorld({ promptError: new Error("boom") })
  const { coordinator, lifetime } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  lifetime.abort()
  await waitFor(() => coordinator.state(SOURCE).phase === "aborted", "the abort")
  assert.equal(coordinator.state(SOURCE).error.code, "ABORTED")
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("a retry reuses the target Session and the request id", async () => {
  const world = makeWorld({ promptError: new Error("boom") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  world.promptError = null
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
    assert.equal(world.created, 1)
    assert.equal(world.runner.runs.filter((command) => command.includes("worktree add")).length, 1)
    assert.equal(world.calls.filter((call) => call === "prompt:" + REQUEST_ID + "-0").length, 2)
    // A retry re-reads the owner of the recorded target instead of creating or attaching it again.
    assert.equal(world.calls.filter((call) => call.startsWith("create:")).length, 1)
    assert.equal(world.calls.filter((call) => call.startsWith("attach:")).length, 1)
    assert.equal(world.calls.filter((call) => call === "resolveBySession:" + TARGET).length, 2)
  assert.equal(world.prompts.length, 1)
  assert.equal(coordinator.state(SOURCE).attempts, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
})

test("a retry resumes after the messages the target already accepted", async () => {
  const world = makeWorld({
    promptError: (request) =>
      request.requestId === REQUEST_ID + "-1" ? new Error("the second prompt was refused") : null,
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  const held = gate()
  world.gate = held.promise
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  await waitFor(() => coordinator.state(SOURCE).phase === "holding", "the hold")
  send(agent, coordinator, "m2", text("second"))
  assert.equal(coordinator.state(SOURCE).capturedMessages, 2)
  held.open()
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "HANDOFF_FAILED")
  assert.deepEqual(world.prompts.map((request) => request.content[0].text), ["first"])
  assert.equal(world.calls.filter((call) => call === "prompt:" + REQUEST_ID + "-0").length, 1)
  assert.equal(world.calls.filter((call) => call === "prompt:" + REQUEST_ID + "-1").length, 1)
  assert.equal(agent.inbox.nextTurn.length, 2)
  world.promptError = null
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.deepEqual(
    world.prompts.map((request) => [request.requestId, request.content[0].text]),
    [
      [REQUEST_ID + "-0", "first"],
      [REQUEST_ID + "-1", "second"],
    ],
  )
  // The accepted first message is never prompted again; only the refused second one is retried.
  assert.equal(world.calls.filter((call) => call === "prompt:" + REQUEST_ID + "-0").length, 1)
  assert.equal(world.calls.filter((call) => call === "prompt:" + REQUEST_ID + "-1").length, 2)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("a withdraw failure retries only the withdrawal and prompts nothing again", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  const held = gate()
  world.gate = held.promise
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  await waitFor(() => coordinator.state(SOURCE).phase === "holding", "the hold")
  send(agent, coordinator, "m2", text("second"))
  const remove = agent.inbox.remove.bind(agent.inbox)
  let refuseRemoval = true
  agent.inbox.remove = (id) => (refuseRemoval ? false : remove(id))
  held.open()
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the withdraw failure")
  assert.equal(coordinator.state(SOURCE).error.code, "SOURCE_WITHDRAW_FAILED")
  assert.deepEqual(world.prompts.map((request) => request.content[0].text), ["first", "second"])
  assert.equal(agent.inbox.nextTurn.length, 2)
  const prompted = world.calls.filter((call) => call.startsWith("prompt:")).length
  refuseRemoval = false
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, prompted)
  assert.equal(world.prompts.length, 2)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("a lost prompt response retries with the same request id", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  let lost = true
  world.afterPrompt = () => {
    if (!lost) return null
    lost = false
    return new Error("the response was lost after the target accepted the prompt")
  }
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  assert.equal(world.prompts.length, 1)
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  // The plugin retries the same request id; the Host persists its deduplication by request id.
  assert.deepEqual(world.prompts.map((request) => request.requestId), [
    REQUEST_ID + "-0",
    REQUEST_ID + "-0",
  ])
  assert.deepEqual(agent.inbox.nextTurn, [])
})

test("messages captured during a transfer all reach the target in order", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  const held = gate()
  world.gate = held.promise
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  await waitFor(() => coordinator.state(SOURCE).phase === "holding", "the hold")
  send(agent, coordinator, "m2", text("second"))
  assert.equal(coordinator.state(SOURCE).capturedMessages, 2)
  held.open()
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the delivery")
  assert.deepEqual(
    world.prompts.map((request) => [request.requestId, request.content[0].text]),
    [
      [REQUEST_ID + "-0", "first"],
      [REQUEST_ID + "-1", "second"],
    ],
  )
  assert.equal(new Set(world.promptSignals).size, 1)
  assert.equal(agent.maintenance, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("an action during a transfer is refused", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  const held = gate()
  world.gate = held.promise
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "holding", "the hold")
  assert.equal(coordinator.arm(SOURCE, "y").error.code, "BUSY")
  assert.equal(coordinator.retry(SOURCE).error.code, "BUSY")
  assert.equal(coordinator.cancel(SOURCE).error.code, "BUSY")
  assert.equal(coordinator.disarm(SOURCE).error.code, "BUSY")
  assert.equal(coordinator.release, undefined)
  held.open()
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the delivery")
  assert.equal(coordinator.state(SOURCE).name, "x")
})

test("content that would be lost is refused before anything is created", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", [{ type: "image", url: "x" }])
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "CONTENT_UNSUPPORTED")
  assert.deepEqual(world.calls, [])
  assert.deepEqual(world.runner.runs, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a source without a working directory is refused", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, null)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "SOURCE_CWD_UNKNOWN")
  assert.deepEqual(world.calls, [])
  coordinator.cancel(SOURCE)
})

test("a custom permission is not inherited", async () => {
  const world = makeWorld({ sourcePreset: "custom" })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "PERMISSION_NOT_INHERITABLE")
  assert.ok(!world.calls.some((call) => call.startsWith("setPreset")))
  assert.ok(!world.calls.some((call) => call.startsWith("prompt")))
  coordinator.cancel(SOURCE)
})

test("a target that reports another permission stops the handoff", async () => {
  const world = makeWorld({ ignoreSetPreset: true, targetPreset: "read-only" })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "PERMISSION_READBACK_MISMATCH")
  assert.ok(!world.calls.some((call) => call.startsWith("prompt")))
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
})

test("the handoff needs no execution host service", async () => {
  const world = makeWorld()
  assert.equal(world.ctx.get("execHostPolicy"), undefined)
  assert.equal(world.ctx.get("execHosts"), undefined)
  assert.equal(world.ctx.get("execHostOption"), undefined)
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
    assert.deepEqual(world.calls, [
      "resolveBySession:" + SOURCE,
      "ensureRemoteWorkspace:" + WORKTREE + ":m1",
      "create:cwd:/mirror/x",
      "get:ws-source",
      "attach:" + TARGET + ":ws-source",
      "resolveBySession:" + TARGET,
      "setPreset:" + TARGET + ":workspace-write",
      "prompt:" + REQUEST_ID + "-0",
    ])
    assert.equal(world.prompts.length, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
})

  test("a mirror without a local directory stops the handoff", async () => {
    const world = makeWorld({
      mirror: (request) => ({
        machineId: request.machineId ?? null,
        remotePath: request.remotePath,
        localMirror: "",
        title: "x",
      }),
    })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    assert.equal(coordinator.state(SOURCE).error.code, "MIRROR_UNAVAILABLE")
    assert.ok(!world.calls.some((call) => call.startsWith("create")))
    assert.equal(agent.inbox.nextTurn.length, 1)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

test("a source project without a machine id fails closed before touching the host", async () => {
  const world = makeWorld({
    projects: [{ ...project, machineId: null }],
    mirror: (request) => ({
      machineId: request.machineId ?? "host-active",
      remotePath: request.remotePath,
      localMirror: "/mirror/x",
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "SOURCE_NOT_BOUND")
  assert.deepEqual(world.runner.runs, [])
  assert.equal(world.runner.world.addCount, 0)
  assert.deepEqual(world.mirrorRequests, [])
  assert.equal(world.created, 0)
  assert.deepEqual(world.prompts, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  assert.equal(agent.inbox.nextTurn.length, 0)
})

test("a mirror bound to another machine fails closed", async () => {
  const world = makeWorld({
    mirror: (request) => ({
      machineId: "m2",
      remotePath: request.remotePath,
      localMirror: "/mirror/x",
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "MIRROR_UNAVAILABLE")
  assert.deepEqual(world.mirrorRequests, [{ remotePath: WORKTREE, machineId: "m1", register: false }])
  assert.ok(!world.calls.some((call) => call.startsWith("create")))
  assert.equal(world.created, 0)
  assert.deepEqual(world.prompts, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(world.runner.closed, true)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a mirror bound to the source machine passes", async () => {
  const world = makeWorld({
    mirror: (request) => ({
      machineId: "m1",
      remotePath: request.remotePath,
      localMirror: "/mirror/x",
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  assert.deepEqual(world.mirrorRequests, [{ remotePath: WORKTREE, machineId: "m1", register: false }])
  assert.equal(world.created, 1)
  assert.equal(world.prompts.length, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
})

test("a missing Host service is a capability failure", async () => {
  const world = makeWorld({ dropService: "sessionController" })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "CAPABILITY_MISSING")
  coordinator.cancel(SOURCE)
})

test("a display name never selects or overwrites a tree", async () => {
  const foreign = { path: "/work/.dsh-worktrees/demo/x", branch: "dsh/x" }
  const world = makeWorld({ runner: { listed: [foreign] } })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the delivery")
  const state = coordinator.state(SOURCE)
  assert.equal(state.name, "x")
  assert.equal(state.worktreePath, WORKTREE)
  assert.equal(state.branch, BRANCH)
  assert.ok(!world.runner.runs.some((command) => command.includes(shq(foreign.path))))
  assert.ok(world.runner.runs.some((command) => command.includes("branch=" + shq(BRANCH))))
  assert.ok(world.runner.runs.some((command) => command.includes('worktree add -b "$branch" "$path" HEAD')))
})

test("arm names the tree by Session identity and keeps the label optional", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  assert.equal(coordinator.arm(SOURCE, "bad name").error.code, "INVALID_NAME")
  assert.equal(coordinator.state(SOURCE).phase, "idle")
  const armed = coordinator.arm(SOURCE, "")
  assert.equal(armed.phase, "armed")
  assert.equal(armed.requestId, REQUEST_ID)
  assert.equal(armed.shortId, SHORT)
  assert.equal(armed.name, SHORT)
  const renamed = coordinator.arm(SOURCE, "y")
  assert.equal(renamed.name, "y")
  assert.equal(renamed.shortId, SHORT)
  assert.equal(renamed.requestId, REQUEST_ID)
  assert.equal(coordinator.disarm(SOURCE).phase, "idle")
  assert.equal(coordinator.state(SOURCE).name, null)
  assert.equal(coordinator.state(SOURCE).shortId, null)
  assert.equal(coordinator.retry(SOURCE).error.code, "NOTHING_TO_RETRY")
  assert.equal(coordinator.cancel(SOURCE).error.code, "NOTHING_TO_CANCEL")
  assert.equal(coordinator.release, undefined)
})

test("a Session that already started cannot request a worktree", () => {
  // The official blank test is `openTurnStartSeq === null && lastTurn === 0`, so either half
  // of a started turn refuses on its own.
  const boundaries = [
    { openTurnStartSeq: 12, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 1 },
    { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 3 },
    { openTurnStartSeq: 7, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 },
  ]
  for (const boundary of boundaries) {
    const world = makeWorld({ boundary: () => boundary })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    const refused = coordinator.arm(SOURCE, "x")
    assert.equal(refused.error.code, "SESSION_STARTED")
    assert.equal(refused.phase, "idle")
    // Nothing is armed, so the gate takes nothing and the message stays in the source.
    send(agent, coordinator, "m1", text("hello"))
    assert.equal(coordinator.state(SOURCE).phase, "idle")
    assert.equal(coordinator.state(SOURCE).capturedMessages, 0)
    assert.equal(agent.inbox.nextTurn.length, 1)
    assert.equal(agent.maintenance, 0)
  }
})

test("a Session with a queued message cannot request a worktree", () => {
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.inbox.nextTurn.push({ id: "m1", content: text("hello") })
  const world = makeWorld({ sourceAgent: agent })
  const { coordinator } = makeCoordinator(world)
  const refused = coordinator.arm(SOURCE, "")
  assert.equal(refused.error.code, "MESSAGE_QUEUED")
  assert.equal(coordinator.state(SOURCE).phase, "idle")
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(agent.maintenance, 0)
})

test("an unreadable turn boundary refuses the request", () => {
  const world = makeWorld({
    boundary: () => {
      throw new Error("no projection")
    },
  })
  const { coordinator } = makeCoordinator(world)
  assert.equal(coordinator.arm(SOURCE, "").error.code, "CAPABILITY_MISSING")
  assert.equal(coordinator.state(SOURCE).phase, "idle")

  const bare = makeCoordinator(makeWorld({ dropService: "agents" })).coordinator
  assert.equal(bare.arm(SOURCE, "").error.code, "CAPABILITY_MISSING")
  assert.equal(bare.state(SOURCE).phase, "idle")
})

test("a message that arrives while a handoff failed is held with it", async () => {
  const world = makeWorld({ promptError: new Error("boom") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  send(agent, coordinator, "m2", text("second"))
  const held = coordinator.state(SOURCE)
  assert.equal(held.phase, "failed")
  assert.equal(held.capturedMessages, 2)
  assert.equal(agent.inbox.nextTurn.length, 2)
  assert.equal(agent.maintenance, 1)
  world.promptError = null
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.deepEqual(
    world.prompts.map((request) => request.content[0].text),
    ["first", "second"],
  )
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.wakes, 0)
})

test("a message that arrives while a hold was refused is taken by the gate as well", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  assert.equal(coordinator.state(SOURCE).phase, "blocked")
  // The later message is not left to run in the source: the gate claims it and withdraws it again.
  send(agent, coordinator, "m2", text("second"))
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "blocked")
  assert.equal(state.capturedMessages, 2)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.equal(agent.maintenance, 0)
  assert.deepEqual(world.calls, [])
})

test("a message that arrives after an aborted handoff is taken by the gate as well", async () => {
  const world = makeWorld({ promptError: new Error("boom") })
  const { coordinator, lifetime } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("first"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  lifetime.abort()
  await waitFor(() => coordinator.state(SOURCE).phase === "aborted", "the abort")
  send(agent, coordinator, "m2", text("second"))
  await waitFor(() => agent.inbox.nextTurn.length === 0, "the withdrawal")
  assert.equal(coordinator.state(SOURCE).phase, "aborted")
  assert.deepEqual(world.prompts, [])
  assert.equal(agent.wakes, 0)
})

test("a Session without a live record can still request a worktree", () => {
  const world = makeWorld({ cold: true })
  const { coordinator } = makeCoordinator(world)
  const armed = coordinator.arm(SOURCE, "")
  assert.equal(armed.phase, "armed")
  assert.equal(armed.shortId, SHORT)
  assert.equal(armed.requestId, REQUEST_ID)
})

test("a queued next-step message blocks the request as well", () => {
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.inbox.nextStep = [{ id: "m1", content: text("hello") }]
  const world = makeWorld({ sourceAgent: agent })
  const { coordinator } = makeCoordinator(world)
  assert.equal(coordinator.arm(SOURCE, "").error.code, "MESSAGE_QUEUED")
  assert.equal(coordinator.state(SOURCE).phase, "idle")
})

  test("a target that lost its workspace membership is never prompted", async () => {
    const world = makeWorld({ promptError: new Error("boom") })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
    world.membership.delete(TARGET)
    world.promptError = null
    coordinator.retry(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).error.code === "TARGET_WORKSPACE_MISMATCH", "the refusal")
    const state = coordinator.state(SOURCE)
    assert.equal(state.targetSessionId, null)
    assert.deepEqual(world.prompts, [])
    assert.equal(world.calls.filter((call) => call === "prompt:" + REQUEST_ID + "-0").length, 1)
    assert.deepEqual(world.archives, [{ sessionId: TARGET, options: { stopActivity: true } }])
    assert.equal(agent.inbox.nextTurn.length, 1)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

  test("an unreadable workspace registry keeps the handoff blocked", async () => {
    const world = makeWorld({ registryError: true })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    assert.equal(coordinator.state(SOURCE).error.code, "SOURCE_WORKSPACE_UNREADABLE")
    assert.ok(!world.calls.some((call) => call.startsWith("ensureRemoteWorkspace") || call.startsWith("create")))
    assert.deepEqual(world.runner.runs, [])
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

  test("a source no workspace accounts stops the handoff before anything remote happens", async () => {
    const world = makeWorld({ membership: new Map() })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    assert.equal(coordinator.state(SOURCE).error.code, "SOURCE_WORKSPACE_UNKNOWN")
    assert.deepEqual(world.calls, ["resolveBySession:" + SOURCE])
    assert.deepEqual(world.runner.runs, [])
    assert.equal(agent.inbox.nextTurn.length, 1)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

test("a Session service that throws refuses the request", () => {
  const world = makeWorld({ sessionReadError: true })
  const { coordinator } = makeCoordinator(world)
  const refused = coordinator.arm(SOURCE, "")
  assert.equal(refused.error.code, "CAPABILITY_MISSING")
  assert.equal(refused.phase, "idle")
})

/**
 * A context that behaves like Cordis: only the declared members are reachable, and every other
 * property read throws the access error a fiber without `inject` gets, so a mock cannot hide a
 * direct service read.
 */
function cordisCtx(members) {
  return new Proxy(members, {
    get(base, prop, receiver) {
      if (typeof prop === "symbol" || prop in base) return Reflect.get(base, prop, receiver)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
}

test("the handoff reads dshRemote through get even when the direct property is refused", async () => {
  const world = makeWorld()
  assert.throws(() => world.ctx.dshRemote, /without inject/)
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  assert.equal(coordinator.state(SOURCE).targetSessionId, TARGET)
  assert.deepEqual(agent.inbox.nextTurn, [])
})

test("a Host without an active dshRemote service keeps the handoff blocked", async () => {
  for (const world of [makeWorld({ dropService: "dshRemote" }), makeWorld({ inactive: ["dshRemote"] })]) {
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    assert.equal(coordinator.state(SOURCE).error.code, "CAPABILITY_MISSING")
    assert.ok(!world.calls.some((call) => call.startsWith("create") || call.startsWith("prompt")))
    coordinator.cancel(SOURCE)
  }
})

test("a delivered handoff archives the blank source Session", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  await waitFor(() => world.archives.length === 1, "the archive")
  assert.deepEqual(world.archives, [{ sessionId: SOURCE, options: { stopActivity: true } }])
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "delivered")
  assert.equal(state.error, null)
  assert.equal(state.archiveError, null)
  assert.equal(world.prompts.length, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
})

test("an archive failure keeps the delivery and never prompts the target again", async () => {
  const world = makeWorld({ archiveError: new Error("the workspace refused the archive") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  await waitFor(() => coordinator.state(SOURCE).archiveError !== null, "the archive warning")
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "delivered")
  assert.equal(state.error, null)
  assert.equal(state.targetSessionId, TARGET)
  assert.equal(state.archiveError.code, "ARCHIVE_FAILED")
  assert.equal(state.archiveError.message, "the workspace refused the archive")
  assert.equal(world.prompts.length, 1)
  // A settled handoff has nothing to retry, so the target is never prompted twice.
  assert.equal(coordinator.retry(SOURCE).error.code, "NOTHING_TO_RETRY")
  assert.equal(world.prompts.length, 1)
})

  test("a Host without a workspaceRegistry service blocks the handoff", async () => {
    const world = makeWorld({ dropService: "workspaceRegistry" })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    assert.equal(coordinator.state(SOURCE).error.code, "CAPABILITY_MISSING")
    assert.deepEqual(world.calls, [])
    assert.deepEqual(world.runner.runs, [])
    assert.equal(agent.inbox.nextTurn.length, 1)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

  test("a Host without workspaceRegistry.archiveSession keeps the source Session listed", async () => {
    const world = makeWorld({ dropArchive: true })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
    await waitFor(() => coordinator.state(SOURCE).archiveError !== null, "the archive warning")
    const state = coordinator.state(SOURCE)
    assert.equal(state.phase, "delivered")
    assert.equal(state.error, null)
    assert.equal(state.archiveError.code, "ARCHIVE_UNAVAILABLE")
    assert.deepEqual(world.archives, [])
    assert.equal(world.prompts.length, 1)
  })

test("a source Session with a queued message is never archived", async () => {
  const queued = makeAgent(SOURCE, SOURCE_CWD)
  const world = makeWorld({ sourceAgent: queued })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  // A later message reaches the source agent after the arm, so the Session is no longer blank.
  queued.inbox.nextTurn.push({ id: "later" })
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  await waitFor(() => coordinator.state(SOURCE).archiveError !== null, "the archive warning")
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "delivered")
  assert.equal(state.archiveError.code, "SOURCE_NOT_BLANK")
  assert.deepEqual(world.archives, [])
})

test("a handoff that never delivers archives nothing", async () => {
  const world = makeWorld({ promptError: new Error("the target refused the prompt") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  assert.deepEqual(world.archives, [])
  assert.equal(coordinator.state(SOURCE).archiveError, null)
})

test("a dshRemote without ensureRemoteWorkspace keeps the handoff blocked", async () => {
  const world = makeWorld({
    dshRemote: {
      async listRemoteProjects() {
        return [project]
      },
    },
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "CAPABILITY_MISSING")
    assert.ok(!world.calls.some((call) => call.startsWith("ensureRemoteWorkspace")))
    assert.ok(!world.calls.some((call) => call.startsWith("create")))
    coordinator.cancel(SOURCE)
  })

  test("an attach failure archives the undelivered target and delivers nothing", async () => {
    const world = makeWorld({ attachError: new Error("the workspace refused the Session") })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    const state = coordinator.state(SOURCE)
    assert.equal(state.error.code, "TARGET_ATTACH_FAILED")
    assert.equal(state.error.message, "the workspace refused the Session The undelivered target Session was archived.")
    assert.equal(state.targetSessionId, null)
    assert.deepEqual(world.archives, [{ sessionId: TARGET, options: { stopActivity: true } }])
    assert.deepEqual(world.prompts, [])
    assert.equal(agent.inbox.nextTurn.length, 1)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

  test("a target that cannot be archived stays recorded and is never prompted", async () => {
    const world = makeWorld({
      attachError: new Error("the workspace refused the Session"),
      targetArchiveError: new Error("the archive was refused"),
    })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
    const failed = coordinator.state(SOURCE)
    assert.equal(failed.error.code, "TARGET_ATTACH_FAILED")
    assert.equal(failed.targetSessionId, TARGET)
    assert.ok(failed.error.message.endsWith("could not be archived: the archive was refused"))
    assert.deepEqual(world.prompts, [])
    coordinator.retry(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).error.code === "TARGET_WORKSPACE_MISMATCH", "the retry refusal")
    assert.equal(coordinator.state(SOURCE).targetSessionId, TARGET)
    assert.equal(world.created, 1)
    assert.equal(world.archives.length, 2)
    assert.deepEqual(world.prompts, [])
    assert.equal(agent.inbox.nextTurn.length, 1)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  })

test("a delivered handoff reports the frozen execution snapshot and baseline", async () => {
  const world = makeWorld({ settings: { scope: "workspace" } })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  const state = coordinator.state(SOURCE)
  assert.deepEqual(world.settings.calls, ["ws-source"])
  assert.equal(state.provider, "dsh-remote")
  assert.deepEqual(state.execution, { provider: "dsh-remote" })
  assert.equal(state.configScope, "workspace")
  assert.equal(state.remotePath, "/work/demo")
  assert.equal(state.sourceRepository, "/work/demo")
  assert.equal(state.localMirror, "/mirror/x")
  assert.equal(state.baseBranch, "main")
  assert.equal(state.baseCommit, "a".repeat(40))
  const base = JSON.parse(world.runner.world.records.get(SHORT).base)
  assert.equal(base.baseBranch, "main")
  assert.deepEqual(base.execution, { provider: "dsh-remote" })
})

test("settings choose the configured base branch and initialize submodules", async () => {
  const world = makeWorld({
    runner: {
      headBranch: "develop",
      beforeCreate(remoteWorld) {
        remoteWorld.headBranch = "release"
      },
    },
    settings: { baseBranch: "release", submodules: true },
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  const state = coordinator.state(SOURCE)
  assert.equal(state.baseBranch, "release")
  assert.equal(state.baseCommit, "a".repeat(40))
  const base = JSON.parse(world.runner.world.records.get(SHORT).base)
  assert.equal(base.baseBranch, "release")
  const head = world.runner.runs.find((run) => run.includes(RECORD_MARKERS.baseBranch))
  assert.ok(head.includes("refs/heads/release^{commit}"))
  assert.ok(!head.includes("symbolic-ref"))
  const operation = world.runner.runs.find((run) => run.includes("submodule update --init --recursive"))
  assert.ok(operation)
  assert.ok(operation.indexOf("submodule update --init --recursive") < operation.indexOf(RECORD_MARKERS.created))
})

test("a failed submodule initialization blocks creation and a retry succeeds", async () => {
  const world = makeWorld({ settings: { submodules: true } })
  let failSubmodule = true
  const run = world.runner.run.bind(world.runner)
  world.runner.run = async (command, signal) => {
    if (failSubmodule && command.includes("submodule update --init --recursive")) {
      return { ok: true, stdout: RECORD_MARKERS.submoduleFailed, stderr: "" }
    }
    return run(command, signal)
  }
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  const failed = coordinator.state(SOURCE)
  assert.equal(failed.error.code, "WORKTREE_SUBMODULE_FAILED")
  assert.equal(world.runner.world.records.get(SHORT).created, null)
  assert.equal(world.runner.world.addCount, 0)
  assert.deepEqual(world.runner.world.worktrees, [])
  assert.deepEqual(world.mirrorRequests, [])
  assert.equal(world.created, 0)
  assert.deepEqual(world.prompts, [])
  failSubmodule = false
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.ok(world.runner.world.records.get(SHORT).created !== null)
  assert.equal(world.runner.world.addCount, 1)
  assert.equal(world.prompts.length, 1)
  assert.equal(agent.inbox.nextTurn.length, 0)
})

test("an unavailable settings store blocks the handoff without touching the remote host", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world, { settings: null })
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "SETTINGS_UNAVAILABLE")
  assert.deepEqual(world.calls, ["resolveBySession:" + SOURCE])
  assert.deepEqual(world.runner.runs, [])
  assert.equal(world.runner.world.addCount, 0)
  assert.deepEqual(world.mirrorRequests, [])
  assert.equal(world.created, 0)
  assert.deepEqual(world.prompts, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
  assert.equal(agent.inbox.nextTurn.length, 0)
})

test("an ssh execution probes its alias and records the snapshot before delivery", async () => {
  const fake = makeSubprocess(probeOutput())
  const world = makeWorld({
    subprocess: fake.service,
    settings: { executionMode: "ssh", sshAlias: "demo-host", scope: "global" },
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  const state = coordinator.state(SOURCE)
  assert.equal(state.provider, "ssh")
  assert.deepEqual(state.execution, { provider: "ssh", sshAlias: "demo-host" })
  assert.equal(state.configScope, "global")
  assert.equal(fake.calls.specs.length, 2)
  assert.equal(fake.calls.specs[0].argv[1], "-G")
  assert.ok(fake.calls.specs[0].argv.includes("demo-host"))
  assert.equal(fake.calls.specs[1].argv.at(-1), SSH_PROBE_COMMAND)
  assert.ok(fake.calls.specs[1].argv.includes("demo-host"))
  assert.ok(world.runner.world.records.get(SHORT).created !== null)
  assert.equal(world.mirrorRequests.length, 1)
})

test("an ssh alias resolving to another host blocks the handoff before any remote command", async () => {
  const fake = makeSubprocess(probeOutput(), { sshConfig: sshConfigOutput({ hostname: "192.0.2.9" }) })
  const world = makeWorld({
    subprocess: fake.service,
    settings: { executionMode: "ssh", sshAlias: "demo-host" },
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "SSH_ENDPOINT_MISMATCH")
  assert.equal(fake.calls.specs.length, 1)
  assert.equal(fake.calls.specs[0].argv[1], "-G")
  assert.equal(world.runner.runs.length, 0)
  assert.deepEqual(world.mirrorRequests, [])
  assert.equal(world.created, 0)
  assert.deepEqual(world.prompts, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a failed ssh probe blocks the handoff without fallback", async () => {
  const fake = makeSubprocess(probeOutput({ platform: "Darwin" }))
  const world = makeWorld({
    subprocess: fake.service,
    settings: { executionMode: "ssh", sshAlias: "demo-host" },
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "SSH_UNSUPPORTED_PLATFORM")
  assert.equal(world.runner.runs.length, 0)
  assert.equal(world.runner.world.addCount, 0)
  assert.deepEqual(world.mirrorRequests, [])
  assert.equal(world.created, 0)
  assert.deepEqual(world.prompts, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a dsh-remote execution never probes ssh", async () => {
  const touched = []
  const world = makeWorld({
    subprocess: {
      async resolveExecutable() {
        touched.push("resolve")
        throw new Error("ssh must not be probed")
      },
      spawn() {
        touched.push("spawn")
        throw new Error("ssh must not be probed")
      },
    },
    settings: { executionMode: "dsh-remote" },
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  assert.deepEqual(touched, [])
  assert.equal(coordinator.state(SOURCE).provider, "dsh-remote")
  assert.deepEqual(coordinator.state(SOURCE).execution, { provider: "dsh-remote" })
})

test("a retry keeps the execution snapshot even when the settings change", async () => {
  const world = makeWorld({ promptError: new Error("the target refused the prompt") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  const first = coordinator.state(SOURCE)
  assert.deepEqual(first.execution, { provider: "dsh-remote" })
  assert.equal(first.configScope, "default")
  assert.equal(world.settings.calls.length, 1)
  world.settings.settings.executionMode = "ssh"
  world.settings.settings.sshAlias = "stale-alias"
  world.settings.scope = "global"
  world.promptError = null
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  const retried = coordinator.state(SOURCE)
  assert.deepEqual(retried.execution, first.execution)
  assert.equal(retried.provider, "dsh-remote")
  assert.equal(retried.configScope, "default")
  assert.equal(retried.baseBranch, first.baseBranch)
  assert.equal(retried.baseCommit, first.baseCommit)
  assert.equal(world.settings.calls.length, 1)
  assert.equal(world.runner.world.addCount, 1)
  assert.equal(world.prompts.length, 1)
})

test("handoff get resolves source and target sessions to the frozen snapshot", async () => {
  const world = makeWorld({ settings: { executionMode: "dsh-remote", scope: "global" } })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  assert.equal(coordinator.get("s-unknown"), undefined)
  assert.deepEqual(coordinator.get(SOURCE), coordinator.state(SOURCE))
  const target = coordinator.get(TARGET)
  assert.ok(target)
  assert.equal(target.sessionId, SOURCE)
  assert.deepEqual(target.execution, { provider: "dsh-remote" })
  assert.equal(target.configScope, "global")
  assert.equal(target.remotePath, "/work/demo")
})

test("remoteBound reports true for a Session inside a known remote mirror without changing state", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const before = coordinator.state(SOURCE)
  assert.equal(await coordinator.remoteBound(SOURCE), true)
  assert.deepEqual(coordinator.state(SOURCE), before)
  assert.equal(world.created, 0)
  assert.equal(world.mirrorRequests.length, 0)
  assert.equal(world.prompts.length, 0)
  assert.equal(world.runner.world.addCount, 0)

  const persistedCtx = cordisCtx({
    get(name) {
      if (name === "sessionQuery") {
        return {
          async listSessions() {
            return [{ header: { id: "s-persisted", cwd: SOURCE_CWD } }]
          },
        }
      }
      if (name === "dshRemote") {
        return {
          async listRemoteProjects() {
            return [project]
          },
        }
      }
      return undefined
    },
  })
  const persisted = new HandoffCoordinator({
    ctx: persistedCtx,
    lifetime: new AbortController().signal,
    now: () => 1000,
    settings: makeSettingsStore(),
  })
  assert.equal(await persisted.remoteBound("s-persisted"), true)
})

test("remoteBound answers false for a local cwd, an unreadable Session, and a missing capability", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  world.sessions.set(SOURCE, { id: SOURCE, header: { cwd: "/work/local" } })
  assert.equal(await coordinator.remoteBound(SOURCE), false)
  assert.equal(await coordinator.remoteBound("s-unknown"), false)
  assert.equal(coordinator.state(SOURCE).phase, "idle")

  const unmatched = makeWorld({ projects: () => [] })
  assert.equal(await makeCoordinator(unmatched).coordinator.remoteBound(SOURCE), false)

  const unreadable = makeWorld({ sessionReadError: true })
  assert.equal(await makeCoordinator(unreadable).coordinator.remoteBound(SOURCE), false)

  const missing = makeWorld({ dropService: "dshRemote" })
  assert.equal(await makeCoordinator(missing).coordinator.remoteBound(SOURCE), false)

  const failing = makeWorld({
    dshRemote: {
      async listRemoteProjects() {
        throw new Error("mirror list unavailable")
      },
    },
  })
  assert.equal(await makeCoordinator(failing).coordinator.remoteBound(SOURCE), false)

  const brokenCtx = cordisCtx({
    get(name) {
      if (name === "sessionQuery") {
        return {
          async listSessions() {
            throw new Error("session list unavailable")
          },
          async readSession() {
            throw new Error("session read unavailable")
          },
        }
      }
      return undefined
    },
  })
  const broken = new HandoffCoordinator({
    ctx: brokenCtx,
    lifetime: new AbortController().signal,
    now: () => 1000,
    settings: makeSettingsStore(),
  })
  assert.equal(await broken.remoteBound("s-unknown"), false)
  assert.equal(await broken.remoteBound("  "), false)
})

async function failFirstAttempt(world, agent, coordinator) {
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the first failure")
  assert.equal(coordinator.state(SOURCE).error?.code, "HANDOFF_FAILED")
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
  world.promptError = null
}

test("a retry stops before prompting when the mirror binding disappears", async () => {
  let projects = [project, { ...project, dir: "/mirror/x", remotePath: WORKTREE }]
  const world = makeWorld({
    promptError: new Error("the target refused the prompt"),
    projects: () => projects,
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  await failFirstAttempt(world, agent, coordinator)
  projects = [project]
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).error?.code === "MIRROR_UNAVAILABLE", "the refusal")
  const state = coordinator.state(SOURCE)
  assert.equal(state.targetSessionId, TARGET)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
  assert.deepEqual(world.archives, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a retry stops before prompting when the mirror is rebound, duplicated, or unreadable", async () => {
  const mirror = { ...project, dir: "/mirror/x", remotePath: WORKTREE }
  const scenarios = [
    {
      name: "rebound to another remote path",
      projects: () => [project, { ...mirror, remotePath: "/work/other" }],
      code: "MIRROR_UNAVAILABLE",
    },
    {
      name: "rebound to another machine",
      projects: () => [project, { ...mirror, machineId: "m2" }],
      code: "MIRROR_UNAVAILABLE",
    },
    {
      name: "duplicated",
      projects: () => [project, mirror, { ...mirror }],
      code: "MIRROR_UNAVAILABLE",
    },
    {
      name: "project list unreadable",
      projects: (() => {
        let calls = 0
        return () => {
          calls += 1
          if (calls >= 2) throw new Error("project list unavailable")
          return [project, mirror]
        }
      })(),
      code: "MIRROR_UNAVAILABLE",
    },
  ]
  for (const scenario of scenarios) {
    let projects = () => [project, mirror]
    const world = makeWorld({
      promptError: new Error("the target refused the prompt"),
      projects: () => projects(),
    })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    await failFirstAttempt(world, agent, coordinator)
    projects = scenario.projects
    coordinator.retry(SOURCE)
    await waitFor(
      () => coordinator.state(SOURCE).error?.code === scenario.code,
      scenario.name,
    )
    assert.deepEqual(world.prompts, [], scenario.name)
    assert.equal(
      world.calls.filter((call) => call.startsWith("prompt:")).length,
      1,
      scenario.name,
    )
    assert.deepEqual(world.archives, [], scenario.name)
    assert.equal(agent.inbox.nextTurn.length, 1, scenario.name)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", scenario.name)
  }
})

test("a retry stops before prompting when the target Session cwd changes", async () => {
  const world = makeWorld({ promptError: new Error("the target refused the prompt") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  await failFirstAttempt(world, agent, coordinator)
  world.sessions.get(TARGET).header.cwd = "/mirror/elsewhere"
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).error?.code === "TARGET_CWD_MISMATCH", "the refusal")
  assert.equal(coordinator.state(SOURCE).targetSessionId, TARGET)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
  assert.deepEqual(world.archives, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a retry stops before prompting when the target Session cannot be read", async () => {
  const world = makeWorld({ promptError: new Error("the target refused the prompt") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  await failFirstAttempt(world, agent, coordinator)
  world.options.sessionReadError = true
  coordinator.retry(SOURCE)
  await waitFor(() =>
    coordinator.state(SOURCE).error?.code === "TARGET_SESSION_UNREADABLE",
    "the refusal",
  )
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
  assert.deepEqual(world.archives, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("the first delivery also verifies the mirror binding before prompting", async () => {
  const world = makeWorld({ projects: [project] })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  assert.equal(coordinator.state(SOURCE).error.code, "MIRROR_UNAVAILABLE")
  assert.equal(coordinator.state(SOURCE).targetSessionId, TARGET)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 0)
  assert.deepEqual(world.archives, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a canonical target cwd delivers against a differently spelled raw mirror", async () => {
  const rawMirror = "c:/mirror/x/./"
  const canonicalCwd = "C:/mirror/x"
  const projectDir = "C:/mirror/x/../x"
  const fs = makeFs()
  const world = makeWorld({
    targetCwd: canonicalCwd,
    fs,
    projects: [project, { ...project, dir: projectDir, remotePath: WORKTREE }],
    mirror: (request) => ({
      machineId: request.machineId ?? null,
      remotePath: request.remotePath,
      localMirror: rawMirror,
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  const state = coordinator.state(SOURCE)
  assert.equal(state.error, null)
  assert.equal(state.targetSessionId, TARGET)
  assert.equal(state.localMirror, rawMirror)
  assert.deepEqual(world.createRequests, [{ cwd: rawMirror }])
  assert.equal(world.prompts.length, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.ok(fs.calls.resolved.includes(rawMirror))
  assert.ok(fs.calls.resolved.includes(canonicalCwd))
  assert.ok(fs.calls.resolved.includes(projectDir))
  assert.ok(fs.calls.processed.length >= 3)
})

test("a target cwd resolving to another directory stays TARGET_CWD_MISMATCH", async () => {
  const fs = makeFs()
  const world = makeWorld({ targetCwd: "/mirror/x/../elsewhere", fs })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  const state = coordinator.state(SOURCE)
  assert.equal(state.error.code, "TARGET_CWD_MISMATCH")
  assert.equal(state.targetSessionId, TARGET)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 0)
  assert.deepEqual(world.archives, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.ok(fs.calls.resolved.includes("/mirror/x"))
  assert.ok(fs.calls.resolved.includes("/mirror/x/../elsewhere"))
  assert.ok(fs.calls.processed.length >= 2)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a missing or unreadable fs service blocks delivery before prompting", async () => {
  const scenarios = [
    { name: "fs service dropped", options: { dropService: "fs" }, code: "CAPABILITY_MISSING" },
    { name: "fs service hidden", options: { inactive: ["fs"] }, code: "CAPABILITY_MISSING" },
    {
      name: "fs resolve missing",
      options: { fs: { processPath: (target) => target?.displayPath } },
      code: "CAPABILITY_MISSING",
    },
    {
      name: "fs processPath missing",
      options: { fs: { resolve: async (path) => ({ displayPath: path }) } },
      code: "CAPABILITY_MISSING",
    },
    {
      name: "fs resolve throws",
      options: { fs: makeFs({ resolveError: "the filesystem refused to resolve" }) },
      code: "TARGET_CWD_MISMATCH",
    },
    {
      name: "fs resolve returns nothing",
      options: { fs: makeFs({ resolveNull: true }) },
      code: "TARGET_CWD_MISMATCH",
    },
    {
      name: "target cwd resolve throws",
      options: {
        targetCwd: "/mirror/x/./",
        fs: makeFs({
          resolveError: (path) => (path === "/mirror/x/./" ? new Error("target cwd unavailable") : null),
        }),
      },
      code: "TARGET_CWD_MISMATCH",
    },
    {
      name: "fs processPath throws",
      options: { fs: makeFs({ processPathError: "the filesystem refused to process the target" }) },
      code: "TARGET_CWD_MISMATCH",
    },
    {
      name: "fs processPath returns empty",
      options: { fs: makeFs({ processPathEmpty: true }) },
      code: "TARGET_CWD_MISMATCH",
    },
  ]
  for (const scenario of scenarios) {
    const world = makeWorld(scenario.options)
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", scenario.name)
    const state = coordinator.state(SOURCE)
    assert.equal(state.error.code, scenario.code, scenario.name)
    assert.equal(state.targetSessionId, TARGET, scenario.name)
    assert.deepEqual(world.prompts, [], scenario.name)
    assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 0, scenario.name)
    assert.deepEqual(world.archives, [], scenario.name)
    assert.equal(agent.inbox.nextTurn.length, 1, scenario.name)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", scenario.name)
  }
})

test("a canonical local mirror still requires exactly one matching project binding", async () => {
  const rawMirror = "c:/mirror/x/./"
  const canonicalCwd = "C:/mirror/x"
  const mirrorProject = { ...project, dir: "C:/mirror/x/../x", remotePath: WORKTREE }
  const scenarios = [
    {
      name: "duplicate canonical bindings",
      projects: [project, mirrorProject, { ...mirrorProject }],
      message: /reports 2 local mirror bindings/,
    },
    {
      name: "rebound to another remote path",
      projects: [project, { ...mirrorProject, remotePath: "/work/other" }],
      message: /reports 0 local mirror bindings/,
    },
    {
      name: "rebound to another machine",
      projects: [project, { ...mirrorProject, machineId: "m2" }],
      message: /reports 0 local mirror bindings/,
    },
    {
      name: "dir pointing at another directory",
      projects: [project, { ...mirrorProject, dir: "C:/mirror/x/../elsewhere" }],
      message: /reports 0 local mirror bindings/,
    },
    {
      name: "no matching binding",
      projects: [project],
      message: /reports 0 local mirror bindings/,
    },
    {
      name: "project dir unreadable",
      projects: [project, mirrorProject],
      fs: makeFs({
        resolveError: (path) =>
          path === mirrorProject.dir ? new Error("project dir unavailable") : null,
      }),
      message: /project directory could not be compared/,
    },
  ]
  for (const scenario of scenarios) {
    const world = makeWorld({
      targetCwd: canonicalCwd,
      fs: scenario.fs ?? makeFs(),
      projects: scenario.projects,
      mirror: (request) => ({
        machineId: request.machineId ?? null,
        remotePath: request.remotePath,
        localMirror: rawMirror,
        title: "x",
        workspace: { id: "ws-target", title: "x" },
      }),
    })
    const { coordinator } = makeCoordinator(world)
    const agent = makeAgent(SOURCE, SOURCE_CWD)
    coordinator.arm(SOURCE, "x")
    send(agent, coordinator, "m1", text("hello"))
    await waitFor(() => coordinator.state(SOURCE).phase === "failed", scenario.name)
    const state = coordinator.state(SOURCE)
    assert.equal(state.error.code, "MIRROR_UNAVAILABLE", scenario.name)
    assert.match(state.error.message, scenario.message, scenario.name)
    assert.equal(state.targetSessionId, TARGET, scenario.name)
    assert.deepEqual(world.prompts, [], scenario.name)
    assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 0, scenario.name)
    assert.deepEqual(world.archives, [], scenario.name)
    assert.equal(agent.inbox.nextTurn.length, 1, scenario.name)
    coordinator.cancel(SOURCE)
    await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", scenario.name)
  }
})

test("a retry re-resolves the target cwd against the mirror on every attempt", async () => {
  const rawMirror = "c:/mirror/x/./"
  const canonicalCwd = "C:/mirror/x"
  const fs = makeFs()
  const world = makeWorld({
    targetCwd: canonicalCwd,
    fs,
    projects: [project, { ...project, dir: "C:/mirror/x/../x", remotePath: WORKTREE }],
    promptError: new Error("the target refused the prompt"),
    mirror: (request) => ({
      machineId: request.machineId ?? null,
      remotePath: request.remotePath,
      localMirror: rawMirror,
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  await failFirstAttempt(world, agent, coordinator)
  const resolvedBeforeRetry = fs.calls.resolved.length
  world.sessions.get(TARGET).header.cwd = "C:/mirror/x/../elsewhere"
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).error?.code === "TARGET_CWD_MISMATCH", "the refusal")
  assert.equal(coordinator.state(SOURCE).targetSessionId, TARGET)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
  assert.deepEqual(world.archives, [])
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.ok(fs.calls.resolved.length > resolvedBeforeRetry)
  assert.ok(fs.calls.resolved.includes("C:/mirror/x/../elsewhere"))
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("an undelivered target that loses its workspace is archived without a prompt", async () => {
  const rawMirror = "c:/mirror/x/./"
  const canonicalCwd = "C:/mirror/x"
  const world = makeWorld({
    targetCwd: canonicalCwd,
    projects: [project, { ...project, dir: "C:/mirror/x/../x", remotePath: WORKTREE }],
    promptError: new Error("the target refused the prompt"),
    mirror: (request) => ({
      machineId: request.machineId ?? null,
      remotePath: request.remotePath,
      localMirror: rawMirror,
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  await failFirstAttempt(world, agent, coordinator)
  world.membership.delete(TARGET)
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).error?.code === "TARGET_WORKSPACE_MISMATCH", "the refusal")
  assert.equal(coordinator.state(SOURCE).targetSessionId, null)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
  assert.deepEqual(world.archives, [{ sessionId: TARGET, options: { stopActivity: true } }])
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.cancel(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "cancelled", "the cancel")
})

test("a verified worktree is registered for cleanup before the first prompt", async () => {
  const world = makeWorld()
  const registrations = []
  const cleanup = {
    async registerWorktree(input) {
      registrations.push({ input, prompted: world.prompts.length, promptCalls: world.calls.filter((call) => call.startsWith("prompt:")).length })
      return { sessionId: input.sessionId }
    },
  }
  const { coordinator } = makeCoordinator(world, { cleanup })
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  assert.equal(registrations.length, 1)
  const registered = registrations[0].input
  assert.equal(registered.sessionId, TARGET)
  assert.equal(registered.sourceSessionId, SOURCE)
  assert.equal(registered.repository, "/work/demo")
  assert.equal(registered.worktreePath, WORKTREE)
  assert.equal(registered.branch, BRANCH)
  assert.equal(registered.machineId, "m1")
  assert.equal(registered.localMirror, "/mirror/x")
  assert.equal(registered.sourceWorkspaceId, "ws-source")
  assert.equal(registered.provider, "dsh-remote")
  assert.ok(registered.execution)
  assert.equal(registrations[0].prompted, 0)
  assert.equal(registrations[0].promptCalls, 0)
  assert.equal(world.prompts.length, 1)
})

test("a failed worktree registration blocks the prompt and a retry registers again", async () => {
  const world = makeWorld()
  const registrations = []
  let fail = true
  const cleanup = {
    async registerWorktree(input) {
      registrations.push(input)
      if (fail) {
        fail = false
        throw new Error("the cleanup state could not be written")
      }
      return { sessionId: input.sessionId }
    },
  }
  const { coordinator } = makeCoordinator(world, { cleanup })
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the registration failure")
  const failed = coordinator.state(SOURCE)
  assert.equal(failed.error.code, "WORKTREE_REGISTER_FAILED")
  assert.match(failed.error.message, /could not be written/)
  assert.equal(registrations.length, 1)
  assert.deepEqual(world.prompts, [])
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 0)
  assert.equal(agent.inbox.nextTurn.length, 1)
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.equal(registrations.length, 2)
  assert.equal(registrations[1].sessionId, TARGET)
  assert.equal(world.prompts.length, 1)
  assert.equal(world.calls.filter((call) => call.startsWith("prompt:")).length, 1)
})

test("a retry after a refused prompt does not register the same worktree twice", async () => {
  const world = makeWorld({ promptError: new Error("boom") })
  const registrations = []
  const cleanup = {
    async registerWorktree(input) {
      registrations.push(input)
      return { sessionId: input.sessionId }
    },
  }
  const { coordinator } = makeCoordinator(world, { cleanup })
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  assert.equal(registrations.length, 1)
  world.promptError = null
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  assert.equal(registrations.length, 1)
  assert.equal(world.prompts.length, 1)
})

test("a target binding that cannot be verified is never registered for cleanup", async () => {
  const world = makeWorld({
    mirror: (request) => ({
      machineId: request.machineId ?? null,
      remotePath: request.remotePath,
      localMirror: "   ",
      title: "x",
      workspace: { id: "ws-target", title: "x" },
    }),
  })
  const registrations = []
  const cleanup = {
    async registerWorktree(input) {
      registrations.push(input)
      return { sessionId: input.sessionId }
    },
  }
  const { coordinator } = makeCoordinator(world, { cleanup })
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the binding failure")
  assert.equal(coordinator.state(SOURCE).error.code, "TARGET_BINDING_UNVERIFIED")
  assert.equal(registrations.length, 0)
  assert.equal(world.prompts.length, 0)
})

function progressStages(progress) {
  return progress.stages.map((entry) => [entry.stage, entry.state, entry.reason ?? null])
}

test("idle and armed states expose no attempt progress", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  for (const state of [coordinator.state("unknown"), coordinator.state(SOURCE)]) {
    assert.equal(state.progress, null)
    assert.deepEqual(state.attemptHistory, [])
  }
  coordinator.arm(SOURCE, "x")
  const armed = coordinator.state(SOURCE)
  assert.equal(armed.progress, null)
  assert.deepEqual(armed.attemptHistory, [])
})

test("a delivered handoff reports four ordered stages driven by real work", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "delivery")
  const state = coordinator.state(SOURCE)
  assert.equal(state.progress.attempt, 1)
  assert.equal(state.progress.submodules, false)
  assert.equal(state.progress.failedStage, null)
  assert.equal(state.progress.current, null)
  assert.equal(state.progress.error, null)
  assert.equal(state.progress.branch, BRANCH)
  assert.equal(state.progress.worktreePath, WORKTREE)
  assert.equal(state.progress.baseBranch, "main")
  assert.equal(state.progress.baseCommit, "a".repeat(40))
  assert.deepEqual(progressStages(state.progress), [
    ["prepare", "done", null],
    ["checkout", "done", null],
    ["submodules", "skipped", "disabled"],
    ["bind", "done", null],
  ])
  const skipped = state.progress.stages[2]
  assert.equal(skipped.startedAt, null)
  assert.equal(skipped.endedAt, null)
  assert.equal(state.progress.startedAt, 1000)
  assert.equal(state.progress.stages[0].startedAt, 1000)
  assert.equal(state.progress.stages[0].endedAt, 1000)
  assert.equal(state.progress.stages[3].startedAt, 1000)
  assert.equal(state.progress.stages[3].endedAt, 1000)
  assert.equal(state.progress.updatedAt, 1000)
  assert.deepEqual(state.attemptHistory, [
    {
      attempt: 1,
      startedAt: 1000,
      endedAt: 1000,
      outcome: "delivered",
      failedStage: null,
      error: null,
    },
  ])
})

test("a settings failure marks the prepare stage and leaves the remote untouched", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world, { settings: null })
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  const state = coordinator.state(SOURCE)
  assert.equal(state.error.code, "SETTINGS_UNAVAILABLE")
  assert.equal(state.progress.attempt, 1)
  assert.equal(state.progress.failedStage, "prepare")
  assert.equal(state.progress.error.code, "SETTINGS_UNAVAILABLE")
  assert.deepEqual(progressStages(state.progress), [
    ["prepare", "failed", null],
    ["checkout", "pending", null],
    ["submodules", "pending", null],
    ["bind", "pending", null],
  ])
  assert.equal(state.attemptHistory.length, 1)
  assert.equal(state.attemptHistory[0].attempt, 1)
  assert.equal(state.attemptHistory[0].outcome, "failed")
  assert.equal(state.attemptHistory[0].failedStage, "prepare")
  assert.equal(state.attemptHistory[0].error.code, "SETTINGS_UNAVAILABLE")
  assert.deepEqual(world.runner.runs, [])
})

test("a worktree add failure marks the checkout stage", async () => {
  const world = makeWorld({ runner: { failAdd: true } })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  const state = coordinator.state(SOURCE)
  assert.equal(state.error.code, "WORKTREE_ADD_FAILED")
  assert.equal(state.progress.failedStage, "checkout")
  assert.equal(state.progress.error.code, "WORKTREE_ADD_FAILED")
  assert.deepEqual(progressStages(state.progress), [
    ["prepare", "done", null],
    ["checkout", "failed", null],
    ["submodules", "pending", null],
    ["bind", "pending", null],
  ])
  assert.equal(state.progress.stages[1].startedAt, 1000)
  assert.equal(state.progress.stages[1].endedAt, 1000)
  assert.equal(state.attemptHistory.length, 1)
  assert.equal(state.attemptHistory[0].outcome, "failed")
  assert.equal(state.attemptHistory[0].failedStage, "checkout")
  assert.equal(state.attemptHistory[0].error.code, "WORKTREE_ADD_FAILED")
  assert.equal(state.attemptHistory[0].startedAt, state.attemptHistory[0].endedAt)
})

test("a creation lock failure is attributed to prepare and resets checkout", async () => {
  const world = makeWorld({ runner: { lockUnavailable: true } })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  const state = coordinator.state(SOURCE)
  assert.equal(state.error.code, "WORKTREE_LOCK_UNAVAILABLE")
  assert.equal(state.progress.failedStage, "prepare")
  assert.equal(state.progress.error.code, "WORKTREE_LOCK_UNAVAILABLE")
  assert.deepEqual(progressStages(state.progress), [
    ["prepare", "failed", null],
    ["checkout", "pending", null],
    ["submodules", "pending", null],
    ["bind", "pending", null],
  ])
  assert.equal(state.attemptHistory.length, 1)
  assert.equal(state.attemptHistory[0].failedStage, "prepare")
  assert.equal(state.attemptHistory[0].error.code, "WORKTREE_LOCK_UNAVAILABLE")
})

test("a submodule failure is recorded and its retry recovers the existing tree", async () => {
  const world = makeWorld({ settings: { submodules: true } })
  let failSubmodule = true
  const run = world.runner.run.bind(world.runner)
  world.runner.run = async (command, commandSignal) => {
    const result = await run(command, commandSignal)
    if (failSubmodule && command.includes("submodule update --init --recursive")) {
      const record = world.runner.world.records.get(SHORT)
      if (record) record.created = null
      return { ok: true, stdout: RECORD_MARKERS.submoduleFailed, stderr: "" }
    }
    return result
  }
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the refusal")
  const failed = coordinator.state(SOURCE)
  assert.equal(failed.error.code, "WORKTREE_SUBMODULE_FAILED")
  assert.equal(failed.progress.failedStage, "submodules")
  assert.equal(failed.progress.error.code, "WORKTREE_SUBMODULE_FAILED")
  assert.deepEqual(progressStages(failed.progress), [
    ["prepare", "done", null],
    ["checkout", "done", null],
    ["submodules", "failed", null],
    ["bind", "pending", null],
  ])
  assert.equal(failed.attemptHistory.length, 1)
  assert.equal(failed.attemptHistory[0].outcome, "failed")
  assert.equal(failed.attemptHistory[0].failedStage, "submodules")
  assert.equal(failed.attemptHistory[0].error.code, "WORKTREE_SUBMODULE_FAILED")
  assert.equal(world.runner.world.addCount, 1)
  assert.equal(world.runner.world.records.get(SHORT).created, null)
  failSubmodule = false
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  const delivered = coordinator.state(SOURCE)
  assert.equal(delivered.progress.attempt, 2)
  assert.equal(delivered.progress.failedStage, null)
  assert.equal(delivered.progress.error, null)
  assert.deepEqual(progressStages(delivered.progress), [
    ["prepare", "done", null],
    ["checkout", "skipped", "already-created"],
    ["submodules", "done", null],
    ["bind", "done", null],
  ])
  assert.deepEqual(
    delivered.attemptHistory.map((entry) => [entry.attempt, entry.outcome, entry.failedStage]),
    [
      [1, "failed", "submodules"],
      [2, "delivered", null],
    ],
  )
  assert.equal(delivered.attemptHistory[0].error.code, "WORKTREE_SUBMODULE_FAILED")
  assert.equal(world.runner.world.addCount, 1)
  assert.equal(world.runner.world.recoverCount, 1)
})

test("a bind failure records a failed attempt and a retry skips the existing worktree", async () => {
  const world = makeWorld({ promptError: new Error("the target refused the prompt") })
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "failed", "the failure")
  const failed = coordinator.state(SOURCE)
  assert.equal(failed.error.code, "HANDOFF_FAILED")
  assert.equal(failed.progress.failedStage, "bind")
  assert.equal(failed.progress.error.code, "HANDOFF_FAILED")
  assert.equal(failed.progress.worktreePath, WORKTREE)
  assert.equal(failed.progress.branch, BRANCH)
  assert.deepEqual(progressStages(failed.progress), [
    ["prepare", "done", null],
    ["checkout", "done", null],
    ["submodules", "skipped", "disabled"],
    ["bind", "failed", null],
  ])
  assert.equal(failed.attemptHistory.length, 1)
  assert.equal(failed.attemptHistory[0].outcome, "failed")
  assert.equal(failed.attemptHistory[0].failedStage, "bind")
  assert.deepEqual(failed.attemptHistory[0].error, failed.error)
  world.promptError = null
  coordinator.retry(SOURCE)
  await waitFor(() => coordinator.state(SOURCE).phase === "delivered", "the retry")
  const delivered = coordinator.state(SOURCE)
  assert.equal(delivered.progress.attempt, 2)
  assert.equal(delivered.attempts, 1)
  assert.equal(delivered.progress.failedStage, null)
  assert.equal(delivered.progress.error, null)
  assert.deepEqual(progressStages(delivered.progress), [
    ["prepare", "done", null],
    ["checkout", "skipped", "already-created"],
    ["submodules", "skipped", "disabled"],
    ["bind", "done", null],
  ])
  assert.deepEqual(
    delivered.attemptHistory.map((entry) => [entry.attempt, entry.outcome, entry.failedStage]),
    [
      [1, "failed", "bind"],
      [2, "delivered", null],
    ],
  )
  assert.equal(delivered.attemptHistory[0].error.code, "HANDOFF_FAILED")
  assert.equal(delivered.attemptHistory[1].error, null)
  assert.equal(world.runner.runs.filter((command) => command.includes("worktree add")).length, 1)
})

test("a blocked hold records the blocked attempt without running a stage", () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  agent.refuseHold = true
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  const state = coordinator.state(SOURCE)
  assert.equal(state.phase, "blocked")
  assert.equal(state.progress.attempt, 1)
  assert.equal(state.progress.current, null)
  assert.equal(state.progress.failedStage, null)
  assert.equal(state.progress.error.code, "HOLD_UNAVAILABLE")
  assert.deepEqual(progressStages(state.progress), [
    ["prepare", "pending", null],
    ["checkout", "pending", null],
    ["submodules", "pending", null],
    ["bind", "pending", null],
  ])
  assert.deepEqual(
    state.attemptHistory.map((entry) => [entry.attempt, entry.outcome, entry.failedStage]),
    [[1, "blocked", null]],
  )
  assert.equal(state.attemptHistory[0].error.code, "HOLD_UNAVAILABLE")
  const cancelled = coordinator.cancel(SOURCE)
  assert.equal(cancelled.progress.attempt, 1)
  assert.equal(cancelled.attemptHistory.length, 1)
  assert.equal(cancelled.attemptHistory[0].outcome, "blocked")
  assert.equal(cancelled.progress.error.code, "HOLD_UNAVAILABLE")
})

test("an aborted delivery records the running bind stage as failed", async () => {
  const world = makeWorld()
  const { coordinator } = makeCoordinator(world)
  const agent = makeAgent(SOURCE, SOURCE_CWD)
  world.beforePrompt = () => agent.hold.abort()
  coordinator.arm(SOURCE, "x")
  send(agent, coordinator, "m1", text("hello"))
  await waitFor(() => coordinator.state(SOURCE).phase === "aborted", "the abort")
  const state = coordinator.state(SOURCE)
  assert.equal(state.error.code, "ABORTED")
  assert.equal(state.progress.failedStage, "bind")
  assert.equal(state.progress.error.code, "ABORTED")
  assert.deepEqual(progressStages(state.progress), [
    ["prepare", "done", null],
    ["checkout", "done", null],
    ["submodules", "skipped", "disabled"],
    ["bind", "failed", null],
  ])
  assert.equal(state.attemptHistory.length, 1)
  assert.equal(state.attemptHistory[0].outcome, "aborted")
  assert.equal(state.attemptHistory[0].failedStage, "bind")
  assert.equal(state.attemptHistory[0].error.code, "ABORTED")
})
