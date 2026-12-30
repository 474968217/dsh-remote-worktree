import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  HandoffFailure,
  OK_MARKER,
  RECORD_MARKERS,
  ensureRemoteWorktree,
  shortSessionId,
  worktreeLocation,
} from "../dist/remote.js"
import { SSH_PROBE_MARKERS } from "../dist/ssh.js"
import { CleanupCoordinator } from "../dist/cleanup.js"
import { SpaceCoordinator } from "../dist/space.js"
import { createFakeRemote } from "./fake-remote.mjs"

const REPO = "/work/demo"
const SOURCE = "session-alpha"
const TARGET = "session-archived"
const SHORT = shortSessionId(SOURCE)
const { worktreePath: WORKTREE, branch: BRANCH } = worktreeLocation(REPO, SHORT)
const MIRROR = "/mirror/worktree"
const MACHINE = "m1"
const signal = new AbortController().signal

function makeGate() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function makeProject(overrides = {}) {
  return {
    dir: MIRROR,
    host: "192.0.2.1",
    port: 22,
    username: "demo",
    remotePath: WORKTREE,
    alias: "demo",
    machineId: MACHINE,
    name: "demo",
    ...overrides,
  }
}

function makeControlledRunner(remote, control) {
  return {
    async run(command, abortSignal) {
      const hold = control.hold
      if (hold && !hold.hit && hold.match(command)) {
        hold.hit = true
        hold.entered.resolve()
        await hold.gate.promise
      }
      if (control.offline) throw new Error("network unreachable")
      return remote.run(command, abortSignal)
    },
    async close() {
      control.closed += 1
      await remote.close()
    },
  }
}

function makeSettings(settings = {}, options = {}) {
  const calls = { resolved: [] }
  return {
    calls,
    ...(options.available === false
      ? { available: false, unavailableReason: options.unavailableReason ?? "The worktree settings are unavailable." }
      : {}),
    async resolve(workspaceId) {
      calls.resolved.push(workspaceId)
      if (options.error) throw options.error
      return {
        settings: {
          executionMode: "auto",
          sshAlias: "",
          submodules: false,
          baseBranch: "",
          archiveCleanup: true,
          quotaGiB: 0,
          localMirrorQuotaGiB: 0,
          localMirrorCleanup: false,
          ...settings,
        },
        scope: options.scope ?? "global",
      }
    },
  }
}

function makeSshSubprocess(remote, options = {}) {
  const state = { offline: options.offline ?? false, offlineProbe: options.offlineProbe ?? false }
  const calls = { resolved: [], specs: [], inspects: [] }
  const service = {
    async resolveExecutable(command) {
      calls.resolved.push(command)
      return "/usr/bin/ssh"
    },
    spawn(spec) {
      const argv = spec.argv
      if (argv.includes("-G")) {
        const inspected =
          typeof options.sshInspect === "function" ? options.sshInspect(argv) : options.sshInspect
        const inspect = inspected ?? {
          exitCode: 0,
          stdout: [
            "hostname 192.0.2.1",
            "port 22",
            "user demo",
            "proxycommand none",
            "proxyjump none",
          ].join("\n"),
          stderr: "",
        }
        calls.inspects.push({ alias: argv[argv.length - 1], argv })
        const stdout = inspect.stdout ?? ""
        const stderr = inspect.stderr ?? ""
        let resolveDone
        const done = new Promise((resolve) => {
          resolveDone = resolve
        })
        let settled = false
        const finish = (outcome) => {
          if (settled) return
          settled = true
          resolveDone(outcome)
        }
        queueMicrotask(() => finish({ exitCode: inspect.exitCode ?? 0, signal: null }))
        return {
          done,
          terminate() {
            finish({ exitCode: 1, signal: null })
          },
          waitForExit() {
            return Promise.resolve(true)
          },
          collected: {
            stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) },
            stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) },
          },
        }
      }
      const alias = argv[argv.length - 2]
      const command = argv[argv.length - 1]
      calls.specs.push({ alias, command, argv })
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      let settled = false
      const finish = (outcome) => {
        if (settled) return
        settled = true
        resolveDone(outcome)
      }
      let output = { stdout: "", stderr: "" }
      const handle = {
        done,
        terminate() {
          finish({ exitCode: 1, signal: null })
        },
        waitForExit() {
          return Promise.resolve(true)
        },
        collected: {
          stdout: { readFrom: () => ({ text: output.stdout, nextOffset: output.stdout.length, lossy: false }) },
          stderr: { readFrom: () => ({ text: output.stderr, nextOffset: output.stderr.length, lossy: false }) },
        },
      }
      if (command.includes(SSH_PROBE_MARKERS.platform)) {
        if (state.offlineProbe) {
          output = { stdout: "", stderr: "ssh: connect to host demo port 22: Network is unreachable" }
          queueMicrotask(() => finish({ exitCode: 255, signal: null }))
          return handle
        }
        output = {
          stdout: [
            SSH_PROBE_MARKERS.platform + (options.probePlatform ?? "Linux"),
            SSH_PROBE_MARKERS.git + (options.probeGit ?? "1"),
            SSH_PROBE_MARKERS.flock + (options.probeFlock ?? "1"),
            OK_MARKER,
          ].join("\n"),
          stderr: "",
        }
        queueMicrotask(() => finish({ exitCode: 0, signal: null }))
        return handle
      }
      if (state.offline) {
        output = { stdout: "", stderr: "network unreachable" }
        queueMicrotask(() => finish({ exitCode: 1, signal: null }))
        return handle
      }
      Promise.resolve()
        .then(() => remote.run(command, spec.signal))
        .then(
          (result) => {
            output = { stdout: result?.stdout ?? "", stderr: result?.stderr ?? "" }
            finish({ exitCode: result?.ok ? 0 : 1, signal: null })
          },
          (error) => {
            output = { stdout: "", stderr: error instanceof Error ? error.message : String(error) }
            finish({ exitCode: 1, signal: null })
          },
        )
      return handle
    },
  }
  return { service, calls, state }
}

function writeState(profileDir, records) {
  const dir = path.join(profileDir, "dsh-remote-worktree")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "cleanup.json")
  fs.writeFileSync(file, JSON.stringify({ version: 1, records }, null, 2) + "\n", "utf8")
  return file
}

function readState(profileDir) {
  const file = path.join(profileDir, "dsh-remote-worktree", "cleanup.json")
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

async function makeHarness(options = {}) {
  const profileDir = options.profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const control = {
    offline: options.offline ?? false,
    hold: options.hold ?? null,
    closed: 0,
  }
  const remote = options.remote ?? createFakeRemote({ repo: REPO, ...(options.fakeOptions ?? {}) })
  if (options.prime !== false) {
    await ensureRemoteWorktree(options.primeRunner ?? remote, REPO, SOURCE, signal)
    remote.runs.length = 0
  }
  const projects = options.projects ?? [makeProject()]
  const archived = new Set(options.archived ?? [TARGET])
  const headers = new Map()
  headers.set(TARGET, { id: TARGET, cwd: options.targetCwd === undefined ? MIRROR : options.targetCwd })
  const live = new Map()
  if (options.targetLive) live.set(TARGET, { id: TARGET, header: headers.get(TARGET) })
  const liveEntries = options.live ?? []
  for (const entry of liveEntries) {
    const header = { id: entry.id, cwd: entry.cwd }
    if (entry.origin !== undefined) header.origin = entry.origin
    if (entry.parentSession !== undefined) header.parentSession = entry.parentSession
    headers.set(entry.id, header)
    if (!entry.cold) live.set(entry.id, { id: entry.id, header })
  }
  for (const extra of options.extraHeaders ?? []) {
    headers.set(extra.id, { ...extra })
  }
  const listeners = new Map()
  const statusListeners = new Set()
  const ensureCalls = []
  const localDeletes = []
  const ensureRemote = options.ensureRemote ?? {}
  const ensureRemoteWorkspace = async (request) => {
    ensureCalls.push(request)
    if (ensureRemote.error) throw ensureRemote.error
    const result =
      typeof ensureRemote.result === "function" ? ensureRemote.result(request) : ensureRemote.result
    if (result !== undefined) return result
    return { machineId: MACHINE, remotePath: WORKTREE, localMirror: MIRROR }
  }
  const makeRemoteService = () => ({
    async listRemoteProjects() {
      return typeof projects === "function" ? projects() : projects
    },
    ...(options.noDeleteLocalMirror
      ? {}
      : {
          async deleteRemoteWorkspace(request) {
            localDeletes.push(request)
            if (options.deleteLocalMirror === "error") throw new Error("mirror deletion failed")
            if (typeof options.deleteLocalMirror === "function") return options.deleteLocalMirror(request)
            return { ok: true }
          },
        }),
    ...(options.noEnsureRemoteWorkspace ? {} : { ensureRemoteWorkspace }),
    subscribe(listener) {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
  })
  const deferredRemote = options.deferDshRemote ? makeRemoteService() : undefined
  const services = {
    profileContext: options.noProfile ? undefined : { dir: profileDir, name: "test" },
    dshRemote: options.noDshRemote || options.deferDshRemote ? undefined : makeRemoteService(),
    subprocess: options.subprocess,
    sessions: {
      get(id) {
        return live.get(id)
      },
    },
    workingDirectory: options.noWorkingDirectory
      ? undefined
      : {
          get(session) {
            if (options.unknownCwd?.has(session.id)) return undefined
            return session.header.cwd
          },
        },
    sessionQuery: options.noSessionQuery
      ? undefined
      : {
          async listSessions() {
            if (options.listError) throw new Error("session list unavailable")
            if (typeof options.onListSessions === "function") {
              await options.onListSessions({ archived, headers })
            }
            return Array.from(headers.values()).map((header) => ({ header }))
          },
          async readSession(id) {
            const header = headers.get(id)
            return header ? { session: header } : null
          },
          async observeSession(id) {
            const header = headers.get(id)
            return {
              header,
              projections: { values: { workingDirectory: header?.cwd ?? null } },
              dispose() {},
            }
          },
        },
    sessionProjections: options.noProjectionCache
      ? undefined
      : {
          getProjectionsFromCache(header) {
            return { values: { workingDirectory: header?.cwd ?? null } }
          },
        },
    workspaceRegistry: options.noWorkspaceRegistry
      ? undefined
      : {
          archivedSessionIds: archived,
          async list() {
            if (options.workspaceListError) throw new Error("workspace list unavailable")
            const listed = options.workspaceList ?? []
            return typeof listed === "function" ? listed() : listed
          },
          ...(options.workspaceEnvironments === undefined
            ? {}
            : { environments: options.workspaceEnvironments }),
          ...((options.workspaceId !== undefined || options.resolveWorkspace)
            ? {
                resolveBySession:
                  options.resolveWorkspace ??
                  ((sessionId) => (sessionId === TARGET ? { id: options.workspaceId } : null)),
              }
            : {}),
        },
    ...(options.terminals === undefined
      ? {}
      : {
          terminals: {
            async list() {
              if (options.terminalsError) throw new Error("terminal list unavailable")
              const listed = options.terminals
              return typeof listed === "function" ? listed() : listed
            },
          },
        }),
  }
  const ctx = {
    get(name) {
      return services[name]
    },
    on(event, handler) {
      listeners.set(event, handler)
    },
    effect(fn) {
      return fn()
    },
  }
  const pendingInjections = []
  if (options.injectable || options.deferDshRemote) {
    ctx.inject = (deps, fn) => {
      const entry = { deps, fn }
      pendingInjections.push(entry)
      runInjection(entry)
    }
  }
  function runInjection(entry) {
    if (!entry.deps.every((name) => services[name] !== undefined)) return
    const index = pendingInjections.indexOf(entry)
    if (index >= 0) pendingInjections.splice(index, 1)
    const scope = {
      get(name) {
        return services[name]
      },
      effect(fn) {
        return fn()
      },
      on(event, handler) {
        listeners.set(event, handler)
      },
    }
    entry.fn(scope)
  }
  const provideDshRemote = () => {
    if (!deferredRemote) return
    services.dshRemote = deferredRemote
    for (const entry of Array.from(pendingInjections)) runInjection(entry)
  }
  const lifetime = new AbortController()
  const coordinator = new CleanupCoordinator({
    ctx,
    lifetime: lifetime.signal,
    createRunner: () => makeControlledRunner(remote, control),
    settings: options.settings,
    handoff: options.handoff,
    now: options.now ?? (() => 1700000000000),
  })
  await coordinator.ready
  const emitStatus = async () => {
    for (const listener of Array.from(statusListeners)) listener({ type: "status" })
    await settle()
  }
  const archive = async (sessionId = TARGET) => {
    listeners.get("workspace/session-archived")?.({ sessionId })
    await settle()
  }
  const unarchive = async (sessionId = TARGET) => {
    const pending = listeners.get("workspace/session-unarchiving")?.({ sessionId })
    await settle()
    await pending
  }
  const dispose = () => {
    lifetime.abort()
  }
  const cleanupDir = () => {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true })
    } catch {
      /* best effort for a test directory */
    }
  }
  return {
    profileDir,
    ctx,
    remote,
    control,
    archived,
    services,
    ensureCalls,
    localDeletes,
    listeners,
    coordinator,
    live,
    headers,
    emitStatus,
    provideDshRemote,
    archive,
    unarchive,
    dispose,
    cleanupDir,
    settle,
  }
}

async function settle(times = 10) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function waitFor(predicate, label = "condition", timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeoutMs) assert.fail("Timed out waiting for " + label)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function exists(runner, sessionId, status) {
  return () => {
    const record = runner.coordinator.get(sessionId)
    return record && record.status === status ? record : undefined
  }
}

function persistedStatus(harness, status) {
  return () => {
    try {
      return readState(harness.profileDir).records[0]?.status === status
    } catch {
      return false
    }
  }
}

test("a clean archived worktree is removed and the outcome persists across restart", async (t) => {
  const harness = await makeHarness()
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "removed"), "removed record")
  assert.equal(record.repository, REPO)
  assert.equal(record.worktreePath, WORKTREE)
  assert.equal(record.branch, BRANCH)
  assert.equal(record.sourceSessionId, SOURCE)
  assert.equal(record.machineId, MACHINE)
  assert.equal(record.reason, null)
  assert.equal(record.attempts, 1)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(harness.remote.world.branches.has(BRANCH), true)
  assert.notEqual(harness.remote.world.records.get(SHORT).removed, null)
  await waitFor(() => harness.control.closed >= 1, "runner closed")
  assert.ok(harness.control.closed >= 1)
  await waitFor(() => readState(harness.profileDir).records[0]?.status === "removed", "removed persisted")
  const persisted = readState(harness.profileDir)
  assert.equal(persisted.records.length, 1)
  assert.equal(persisted.records[0].status, "removed")

  harness.dispose()
  const restarted = new CleanupCoordinator({
    ctx: harness.ctx,
    lifetime: new AbortController().signal,
    createRunner: () => harness.remote,
    now: () => 1700000001000,
  })
  await restarted.ready
  assert.equal(restarted.get(TARGET).status, "removed")
  assert.equal(harness.remote.world.cleanupCount, 1)
})

test("a dirty worktree is retained with its reason and no branch is deleted", async (t) => {
  const harness = await makeHarness({ fakeOptions: { dirty: [WORKTREE] } })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "retained"), "retained record")
  assert.equal(record.reason.code, "WORKTREE_DIRTY")
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(harness.remote.world.branches.has(BRANCH), true)
  assert.equal(harness.remote.world.cleanupCount, 1)
  await waitFor(
    () => readState(harness.profileDir).records[0]?.reason?.code === "WORKTREE_DIRTY",
    "dirty persisted",
  )
  assert.equal(readState(harness.profileDir).records[0].reason.code, "WORKTREE_DIRTY")
})

test("unmerged commits do not block cleanup and submodules are retained without automatic retries", async (t) => {
  const ahead = "b".repeat(40)
  const unmerged = await makeHarness({ fakeOptions: { branchHeads: { [BRANCH]: ahead } } })
  t.after(unmerged.cleanupDir)
  await unmerged.archive()
  const removed = await waitFor(exists(unmerged, TARGET, "removed"), "unmerged removed")
  assert.equal(removed.reason, null)
  assert.equal(unmerged.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(unmerged.remote.world.branches.has(BRANCH), true)
  assert.equal(unmerged.remote.world.branchHeads.get(BRANCH), ahead)
  assert.notEqual(unmerged.remote.world.records.get(SHORT).removed, null)

  const submodule = await makeHarness({ fakeOptions: { submodules: [WORKTREE] } })
  t.after(submodule.cleanupDir)
  await submodule.archive()
  const retained = await waitFor(exists(submodule, TARGET, "retained"), "submodule retained")
  assert.equal(retained.reason.code, "WORKTREE_SUBMODULE")
  assert.equal(submodule.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(submodule.remote.world.branches.has(BRANCH), true)

  await unmerged.emitStatus()
  await submodule.emitStatus()
  await settle()
  assert.equal(unmerged.remote.world.cleanupCount, 1)
  assert.equal(submodule.remote.world.cleanupCount, 1)
})

test("unknown ownership or a missing record keeps the worktree without removal", async (t) => {
  const harness = await makeHarness({ prime: false })
  t.after(harness.cleanupDir)
  harness.remote.world.records.delete(SHORT)
  await harness.archive()
  const record = await waitFor(
    () => {
      const current = harness.coordinator.get(TARGET)
      return current && current.status !== "pending" ? current : undefined
    },
    "ownership refusal",
  )
  assert.equal(record.status, "retained")
  assert.ok(typeof record.reason.code === "string" && record.reason.code.length > 0)
  assert.equal(harness.remote.world.cleanupCount, 0)
})

test("an archive whose cwd is not in an owned worktree is ignored", async (t) => {
  const harness = await makeHarness({
    projects: [makeProject({ remotePath: REPO })],
    targetCwd: MIRROR,
  })
  t.after(harness.cleanupDir)
  await harness.archive()
  await settle(20)
  assert.equal(harness.coordinator.get(TARGET), undefined)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.some((command) => command.includes(RECORD_MARKERS.claimMissing)), false)
})

test("offline archive persists a pending record and reconnect removes it", async (t) => {
  const harness = await makeHarness({ offline: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  const pending = await waitFor(exists(harness, TARGET, "pending"), "pending record")
  assert.equal(pending.reason.code, "REMOTE_COMMAND_FAILED")
  assert.equal(pending.attempts, 1)
  await waitFor(() => harness.control.closed >= 1, "first attempt finished")
  await settle()
  await waitFor(persistedStatus(harness, "pending"), "pending persisted")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)

  harness.control.offline = false
  await harness.emitStatus()
  const removed = await waitFor(exists(harness, TARGET, "removed"), "removed after reconnect")
  assert.equal(removed.attempts, 2)
  assert.equal(harness.remote.world.cleanupCount, 1)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  await waitFor(() => harness.control.closed >= 2, "reconnect attempt finished")
  await settle()
  await waitFor(persistedStatus(harness, "removed"), "removed persisted")
})

test("a dshRemote service loaded after the plugin starts still retries pending cleanup", async (t) => {
  const harness = await makeHarness({ offline: true, deferDshRemote: true })
  t.after(harness.cleanupDir)
  harness.provideDshRemote()
  await harness.archive()
  await waitFor(exists(harness, TARGET, "pending"), "pending record")
  await waitFor(() => harness.control.closed >= 1, "first attempt finished")
  await settle()
  await waitFor(persistedStatus(harness, "pending"), "pending persisted")

  harness.control.offline = false
  await harness.emitStatus()
  const removed = await waitFor(exists(harness, TARGET, "removed"), "removed after injected reconnect")
  assert.equal(removed.attempts, 2)
  assert.equal(harness.remote.world.cleanupCount, 1)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  await waitFor(() => harness.control.closed >= 2, "injected reconnect attempt finished")
  await settle()
  await waitFor(persistedStatus(harness, "removed"), "removed persisted")
})

test("a status event during an in-flight check triggers one follow-up attempt", async (t) => {
  const entered = makeGate()
  const gate = makeGate()
  const hold = {
    match: () => true,
    hit: false,
    entered,
    gate,
  }
  const harness = await makeHarness({ offline: true, hold })
  t.after(harness.cleanupDir)
  await harness.archive()
  await entered.promise
  await harness.emitStatus()
  await harness.emitStatus()
  gate.resolve()
  const pending = await waitFor(
    () => {
      const record = harness.coordinator.get(TARGET)
      return record &&
        record.status === "pending" &&
        record.attempts === 2 &&
        record.reason?.code === "REMOTE_COMMAND_FAILED"
        ? record
        : undefined
    },
    "automatic follow-up attempt",
  )
  assert.equal(pending.reason.code, "REMOTE_COMMAND_FAILED")
  await waitFor(() => harness.control.closed >= 2, "follow-up attempt finished")
  await settle()
  await waitFor(
    () => {
      const record = readState(harness.profileDir).records[0]
      return (
        record?.status === "pending" &&
        record?.attempts === 2 &&
        record?.reason?.code === "REMOTE_COMMAND_FAILED"
      )
    },
    "follow-up attempt persisted",
  )
  await settle(20)
  const settled = harness.coordinator.get(TARGET)
  assert.equal(settled.status, "pending")
  assert.equal(settled.attempts, 2)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
})

test("a pending record persisted by an earlier run is retried on startup", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const harness = await makeHarness({ profileDir, prime: true })
  t.after(harness.cleanupDir)
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "pending",
      reason: { code: "REMOTE_COMMAND_FAILED", message: "offline" },
      attempts: 1,
      updatedAt: 1600000000000,
    },
  ])
  const coordinator = new CleanupCoordinator({
    ctx: harness.ctx,
    lifetime: new AbortController().signal,
    createRunner: () => makeControlledRunner(harness.remote, harness.control),
    now: () => 1700000000000,
  })
  await coordinator.ready
  const removed = await waitFor(
    () => {
      const current = coordinator.get(TARGET)
      return current && current.status === "removed" ? current : undefined
    },
    "startup retry removed",
  )
  assert.equal(removed.attempts, 2)
  assert.equal(harness.remote.world.cleanupCount, 1)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
})

test("a startup pending record waits for dshRemote readiness and then cleans up", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "pending",
      reason: { code: "REMOTE_COMMAND_FAILED", message: "offline" },
      attempts: 1,
      updatedAt: 1600000000000,
    },
  ])
  const harness = await makeHarness({ profileDir, deferDshRemote: true })
  t.after(harness.cleanupDir)
  await settle(20)
  const waiting = harness.coordinator.get(TARGET)
  assert.equal(waiting.status, "pending")
  assert.equal(waiting.attempts, 1)
  assert.equal(readState(profileDir).records[0].status, "pending")
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)

  harness.provideDshRemote()
  const removed = await waitFor(exists(harness, TARGET, "removed"), "removed after dshRemote ready")
  assert.equal(removed.attempts, 2)
  assert.equal(harness.remote.world.cleanupCount, 1)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  await waitFor(persistedStatus(harness, "removed"), "removed persisted")
})

test("unarchiving cancels a pending cleanup and reconnect never retries it", async (t) => {
  const harness = await makeHarness({ offline: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "pending"), "pending record")
  await harness.unarchive()
  const record = harness.coordinator.get(TARGET)
  assert.equal(record.status, "retained")
  assert.equal(record.reason.code, "CLEANUP_CANCELLED")
  assert.equal(readState(harness.profileDir).records[0].reason.code, "CLEANUP_CANCELLED")
  harness.control.offline = false
  await harness.emitStatus()
  await settle(20)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(harness.coordinator.get(TARGET).status, "retained")
})

test("unarchiving before removal stops the in-flight cleanup", async (t) => {
  const entered = makeGate()
  const gate = makeGate()
  const hold = {
    match: (command) => command.includes(RECORD_MARKERS.claimMissing),
    hit: false,
    entered,
    gate,
  }
  const harness = await makeHarness({ hold })
  t.after(harness.cleanupDir)
  await harness.archive()
  await entered.promise
  const unarchiving = harness.unarchive()
  await settle()
  gate.resolve()
  await unarchiving
  const record = harness.coordinator.get(TARGET)
  assert.equal(record.status, "retained")
  assert.equal(record.reason.code, "CLEANUP_CANCELLED")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.some((command) => command.includes(RECORD_MARKERS.cleanupMode)), false)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(readState(harness.profileDir).records[0].reason.code, "CLEANUP_CANCELLED")
})

test("a removal that already finished before unarchiving stays removed", async (t) => {
  const entered = makeGate()
  const gate = makeGate()
  const hold = {
    match: (command) => command.includes(RECORD_MARKERS.cleanupMode),
    hit: false,
    entered,
    gate,
  }
  const harness = await makeHarness({ hold })
  t.after(harness.cleanupDir)
  await harness.archive()
  await entered.promise
  const unarchiving = harness.unarchive()
  await settle()
  gate.resolve()
  await unarchiving
  const record = harness.coordinator.get(TARGET)
  assert.equal(record.status, "removed")
  assert.equal(record.reason, null)
  assert.equal(harness.remote.world.cleanupCount, 1)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(readState(harness.profileDir).records[0].status, "removed")
  gate.resolve()
})

test("a live Session or sub-agent still using the mirror keeps the worktree", async (t) => {
  const harness = await makeHarness({
    live: [{ id: "other", cwd: MIRROR + "/src" }],
  })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "retained"), "in-use retained")
  assert.equal(record.reason.code, "WORKTREE_IN_USE")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)

  const child = await makeHarness({
    live: [
      { id: "parent", cwd: "/elsewhere/project" },
      { id: "child", cwd: MIRROR + "/sub", origin: "subagent", parentSession: "parent" },
    ],
  })
  t.after(child.cleanupDir)
  await child.archive()
  const kept = await waitFor(exists(child, TARGET, "retained"), "subagent retained")
  assert.equal(kept.reason.code, "WORKTREE_IN_USE")

  const archivedChild = await makeHarness({
    live: [{ id: "child", cwd: MIRROR + "/sub", origin: "subagent", parentSession: TARGET }],
    extraHeaders: [],
  })
  t.after(archivedChild.cleanupDir)
  await archivedChild.archive()
  const keptChild = await waitFor(exists(archivedChild, TARGET, "retained"), "live child of archived parent retained")
  assert.equal(keptChild.reason.code, "WORKTREE_IN_USE")
  assert.equal(archivedChild.remote.world.cleanupCount, 0)
  assert.equal(archivedChild.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)

  const coldChild = await makeHarness({
    live: [{ id: "child", cwd: MIRROR + "/sub", origin: "subagent", parentSession: TARGET, cold: true }],
    extraHeaders: [],
  })
  t.after(coldChild.cleanupDir)
  await coldChild.archive()
  const removed = await waitFor(exists(coldChild, TARGET, "removed"), "inactive child of archived parent skipped")
  assert.equal(removed.status, "removed")
  assert.equal(coldChild.remote.world.cleanupCount, 1)
})

test("a Session restored while occupancy is checked is not skipped as archived", async (t) => {
  let hookCalls = 0
  const harness = await makeHarness({
    live: [{ id: "restored", cwd: MIRROR + "/src" }],
    archived: [TARGET, "restored"],
    targetLive: true,
    onListSessions: async ({ archived }) => {
      hookCalls += 1
      archived.delete("restored")
    },
  })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "retained"), "restored Session retained")
  assert.equal(hookCalls, 1)
  assert.equal(record.reason.code, "WORKTREE_IN_USE")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
})

test("a record without a machine identity never matches a mirror by path alone", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const harness = await makeHarness({ profileDir })
  t.after(harness.cleanupDir)
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: null,
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "dirty" },
      attempts: 1,
      updatedAt: 1600000000000,
    },
  ])
  const coordinator = new CleanupCoordinator({
    ctx: harness.ctx,
    lifetime: new AbortController().signal,
    createRunner: () => makeControlledRunner(harness.remote, harness.control),
    now: () => 1700000000000,
  })
  await coordinator.ready
  const record = await coordinator.cleanup(TARGET)
  assert.equal(record.status, "blocked")
  assert.equal(record.reason.code, "CLEANUP_MIRROR_UNAVAILABLE")
  assert.match(record.reason.message, /machine|host/i)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
})

test("an existing pending record outside the plugin layout is kept with a reason, not forgotten", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: REPO,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "pending",
      reason: { code: "REMOTE_COMMAND_FAILED", message: "offline" },
      attempts: 1,
      updatedAt: 1600000000000,
    },
  ])
  const harness = await makeHarness({
    profileDir,
    projects: [makeProject({ remotePath: REPO })],
  })
  t.after(harness.cleanupDir)
  const record = await waitFor(exists(harness, TARGET, "retained"), "pending record retained")
  assert.equal(record.reason.code, "WORKTREE_OWNERSHIP_UNVERIFIED")
  assert.match(record.reason.message, /layout|ownership/i)
  assert.equal(record.worktreePath, REPO)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  await waitFor(
    () => readState(profileDir).records[0]?.status === "retained",
    "pending record retained persisted",
  )
  assert.equal(readState(profileDir).records[0].status, "retained")
  assert.equal(readState(profileDir).records[0].reason.code, "WORKTREE_OWNERSHIP_UNVERIFIED")
})

test("unverifiable occupancy keeps the worktree and missing services block deletion", async (t) => {
  const unknown = await makeHarness({
    live: [{ id: "other", cwd: MIRROR + "/src" }],
    unknownCwd: new Set(["other"]),
  })
  t.after(unknown.cleanupDir)
  await unknown.archive()
  const kept = await waitFor(exists(unknown, TARGET, "retained"), "unknown retained")
  assert.equal(kept.reason.code, "WORKTREE_IN_USE")
  assert.equal(unknown.remote.world.cleanupCount, 0)
  assert.equal(unknown.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)

  const listFailed = await makeHarness({
    live: [{ id: "other", cwd: "/elsewhere/project" }],
    listError: true,
  })
  t.after(listFailed.cleanupDir)
  await listFailed.archive()
  const unlisted = await waitFor(exists(listFailed, TARGET, "retained"), "list retained")
  assert.equal(unlisted.reason.code, "WORKTREE_IN_USE")
  assert.equal(listFailed.remote.world.cleanupCount, 0)

  const noQuery = await makeHarness({
    live: [{ id: "other", cwd: "/elsewhere/project" }],
    noSessionQuery: true,
    targetLive: true,
  })
  t.after(noQuery.cleanupDir)
  await noQuery.archive()
  const blocked = await waitFor(exists(noQuery, TARGET, "blocked"), "capability blocked")
  assert.equal(blocked.reason.code, "CAPABILITY_MISSING")
  assert.equal(noQuery.remote.world.cleanupCount, 0)

  const noRegistry = await makeHarness({
    live: [{ id: "other", cwd: "/elsewhere/project" }],
    noWorkspaceRegistry: true,
    targetLive: true,
  })
  t.after(noRegistry.cleanupDir)
  await noRegistry.archive()
  const blockedRegistry = await waitFor(exists(noRegistry, TARGET, "blocked"), "registry blocked")
  assert.equal(blockedRegistry.reason.code, "CAPABILITY_MISSING")
  assert.equal(noRegistry.remote.world.cleanupCount, 0)
})

test("a missing profile state never deletes the remote worktree", async (t) => {
  const harness = await makeHarness({ noProfile: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "blocked"), "profile blocked")
  assert.equal(record.reason.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
})

test("a damaged state file is refused, left untouched and no remote command runs", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const dir = path.join(profileDir, "dsh-remote-worktree")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "cleanup.json")
  const damaged = "{ broken state"
  fs.writeFileSync(file, damaged, "utf8")
  const harness = await makeHarness({ profileDir })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "blocked"), "corrupt blocked")
  assert.equal(record.reason.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(fs.readFileSync(file, "utf8"), damaged)
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
})

test("a state directory that cannot be written blocks before any remote removal", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const harness = await makeHarness({ profileDir })
  t.after(harness.cleanupDir)
  fs.writeFileSync(path.join(profileDir, "dsh-remote-worktree"), "not a directory", "utf8")
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "blocked"), "write-failure blocked")
  assert.equal(record.reason.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(harness.remote.world.cleanupCount, 0)
})

test("setKeep fails closed when the cleanup state is unavailable", async (t) => {
  const unavailable = await makeHarness({ noProfile: true })
  t.after(unavailable.cleanupDir)
  for (const keep of [true, false]) {
    await assert.rejects(
      () => unavailable.coordinator.setKeep("session-any", keep),
      (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
    )
  }
  assert.equal(unavailable.coordinator.get("session-any"), undefined)
  assert.equal(unavailable.remote.runs.length, 0)

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const dir = path.join(profileDir, "dsh-remote-worktree")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "cleanup.json")
  const damaged = "{ broken state"
  fs.writeFileSync(file, damaged, "utf8")
  const damagedHarness = await makeHarness({ profileDir })
  t.after(damagedHarness.cleanupDir)
  for (const keep of [true, false]) {
    await assert.rejects(
      () => damagedHarness.coordinator.setKeep(TARGET, keep),
      (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
    )
  }
  assert.equal(damagedHarness.coordinator.get(TARGET), undefined)
  assert.equal(fs.readFileSync(file, "utf8"), damaged)
  assert.equal(damagedHarness.remote.runs.length, 0)
})

test("setKeep restores the previous record when persisting fails", async (t) => {
  const harness = await makeHarness({ offline: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "pending"), "pending offline")
  const file = path.join(harness.profileDir, "dsh-remote-worktree", "cleanup.json")
  const before = harness.coordinator.get(TARGET)
  const beforeFile = fs.readFileSync(file, "utf8")
  harness.coordinator.save = async () => {
    throw new Error("disk full")
  }
  await assert.rejects(
    () => harness.coordinator.setKeep(TARGET, true),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
  )
  assert.deepEqual(harness.coordinator.get(TARGET), before)
  assert.equal(fs.readFileSync(file, "utf8"), beforeFile)
  await assert.rejects(
    () => harness.coordinator.setKeep(TARGET, true),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
  )
  assert.deepEqual(harness.coordinator.get(TARGET), before)
  assert.equal(fs.readFileSync(file, "utf8"), beforeFile)

  const fresh = await makeHarness({})
  t.after(fresh.cleanupDir)
  fresh.coordinator.save = async () => {
    throw new Error("disk full")
  }
  await assert.rejects(
    () => fresh.coordinator.setKeep("session-new", true),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
  )
  assert.equal(fresh.coordinator.get("session-new"), undefined)
  await assert.rejects(
    () => fresh.coordinator.setKeep("session-new", true),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
  )
  assert.equal(fresh.coordinator.get("session-new"), undefined)

  const kept = await makeHarness({ offline: true })
  t.after(kept.cleanupDir)
  await kept.archive()
  await waitFor(exists(kept, TARGET, "pending"), "pending offline")
  kept.control.offline = false
  await kept.coordinator.setKeep(TARGET, true)
  const keptFile = path.join(kept.profileDir, "dsh-remote-worktree", "cleanup.json")
  const keptBefore = kept.coordinator.get(TARGET)
  const keptBeforeFile = fs.readFileSync(keptFile, "utf8")
  kept.coordinator.save = async () => {
    throw new Error("disk full")
  }
  await assert.rejects(
    () => kept.coordinator.setKeep(TARGET, false),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
  )
  assert.deepEqual(kept.coordinator.get(TARGET), keptBefore)
  assert.equal(kept.coordinator.get(TARGET).keep, true)
  assert.equal(kept.coordinator.get(TARGET).status, "retained")
  assert.equal(fs.readFileSync(keptFile, "utf8"), keptBeforeFile)
  assert.equal(kept.remote.world.cleanupCount, 0)
  assert.equal(kept.remote.world.worktrees.some((item) => item.path === WORKTREE), true)
})

test("manual cleanup rechecks a retained worktree and runs the same full checks", async (t) => {
  const harness = await makeHarness({ fakeOptions: { dirty: [WORKTREE] } })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "retained"), "retained first")
  harness.remote.world.dirty.delete(WORKTREE)
  const record = await harness.coordinator.cleanup(TARGET)
  assert.equal(record.status, "removed")
  assert.equal(record.attempts, 2)
  assert.equal(harness.remote.world.cleanupCount, 2)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  const again = await harness.coordinator.cleanup(TARGET)
  assert.equal(again.status, "removed")
  assert.equal(harness.remote.world.cleanupCount, 2)
})

test("manual cleanup still retains a dirty worktree and reports a missing record", async (t) => {
  const harness = await makeHarness({ fakeOptions: { dirty: [WORKTREE] } })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "retained"), "retained first")
  const retained = await harness.coordinator.cleanup(TARGET)
  assert.equal(retained.status, "retained")
  assert.equal(retained.reason.code, "WORKTREE_DIRTY")
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)

  const missing = await harness.coordinator.cleanup("no-such-session")
  assert.equal(missing.status, "blocked")
  assert.equal(missing.reason.code, "CLEANUP_NOT_FOUND")
  assert.equal(harness.coordinator.get("no-such-session"), undefined)
})

test("dismiss hides the notice without deleting the record or sending any remote command", async (t) => {
  const harness = await makeHarness({ fakeOptions: { dirty: [WORKTREE] } })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "retained"), "retained record")
  const runsBefore = harness.remote.runs.length
  const cleanupBefore = harness.remote.world.cleanupCount
  const dismissed = await harness.coordinator.dismiss(TARGET)
  assert.equal(dismissed, true)
  const kept = harness.coordinator.get(TARGET)
  assert.equal(kept.status, "retained")
  assert.equal(kept.noticeDismissed, true)
  assert.equal(kept.reason.code, "WORKTREE_DIRTY")
  assert.equal(readState(harness.profileDir).records.length, 1)
  assert.equal(readState(harness.profileDir).records[0].noticeDismissed, true)
  assert.equal(harness.remote.runs.length, runsBefore)
  assert.equal(harness.remote.world.cleanupCount, cleanupBefore)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(await harness.coordinator.dismiss("no-such-session"), true)
})

test("list returns persisted cleanup records newest first without changing state or running remote commands", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const record = (sessionId, updatedAt, status, extra = {}) => ({
    version: 1,
    sessionId,
    repository: REPO,
    worktreePath: `/work/.dsh-worktrees/demo/${sessionId}`,
    branch: `dsh/${sessionId}`,
    sourceSessionId: SOURCE,
    machineId: MACHINE,
    status,
    reason: null,
    attempts: 1,
    updatedAt,
    ...extra,
  })
  const records = [
    record("s-old", 100, "retained", {
      reason: { code: "WORKTREE_DIRTY", message: "The worktree has uncommitted changes." },
    }),
    record("s-new", 300, "removed", { execution: { provider: "dsh-remote" }, provider: "dsh-remote" }),
    record("s-mid", 200, "blocked", {
      reason: { code: "CLEANUP_NOT_FOUND", message: "No cleanup record exists for the Session." },
    }),
  ]
  const file = writeState(profileDir, records)
  const before = fs.readFileSync(file, "utf8")
  const harness = await makeHarness({ profileDir, prime: false })
  t.after(harness.cleanupDir)

  const listed = await harness.coordinator.list()
  assert.deepEqual(listed.map((entry) => entry.sessionId), ["s-new", "s-mid", "s-old"])
  assert.deepEqual(listed, [records[1], records[2], records[0]])
  assert.notEqual(listed[0], harness.coordinator.get("s-new"))
  listed[0].status = "blocked"
  listed[0].execution.provider = "ssh"
  listed[2].reason.message = "changed"
  assert.deepEqual(harness.coordinator.get("s-new"), records[1])
  assert.deepEqual(harness.coordinator.get("s-old"), records[0])
  assert.deepEqual(await harness.coordinator.list(), [records[1], records[2], records[0]])
  assert.equal(fs.readFileSync(file, "utf8"), before)
  assert.equal(harness.remote.runs.length, 0)

  const empty = await makeHarness({ profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-")), prime: false })
  t.after(empty.cleanupDir)
  assert.deepEqual(await empty.coordinator.list(), [])

  const unavailable = await makeHarness({ noProfile: true, prime: false })
  t.after(unavailable.cleanupDir)
  assert.deepEqual(await unavailable.coordinator.list(), [])

  const damagedDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  const damagedFile = path.join(damagedDir, "dsh-remote-worktree", "cleanup.json")
  fs.mkdirSync(path.dirname(damagedFile), { recursive: true })
  fs.writeFileSync(damagedFile, "{ broken state", "utf8")
  const damaged = await makeHarness({ profileDir: damagedDir, prime: false })
  t.after(damaged.cleanupDir)
  assert.deepEqual(await damaged.coordinator.list(), [])
  assert.equal(fs.readFileSync(damagedFile, "utf8"), "{ broken state")
})

test("a missing mirror blocks manual cleanup and a missing dshRemote does not persist archive state", async (t) => {
  const harness = await makeHarness({ projects: [] })
  t.after(harness.cleanupDir)
  writeState(harness.profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "dirty" },
      attempts: 1,
      updatedAt: 1600000000000,
    },
  ])
  const coordinator = new CleanupCoordinator({
    ctx: harness.ctx,
    lifetime: new AbortController().signal,
    createRunner: () => makeControlledRunner(harness.remote, harness.control),
    now: () => 1700000000000,
  })
  await coordinator.ready
  const record = await coordinator.cleanup(TARGET)
  assert.equal(record.status, "blocked")
  assert.equal(record.reason.code, "CLEANUP_MIRROR_UNAVAILABLE")
  assert.equal(harness.remote.runs.length, 0)

  const noRemote = await makeHarness({ noDshRemote: true })
  t.after(noRemote.cleanupDir)
  await noRemote.archive()
  await noRemote.settle(30)
  assert.equal(noRemote.coordinator.get(TARGET), undefined)
  assert.equal(
    fs.existsSync(path.join(noRemote.profileDir, "dsh-remote-worktree", "cleanup.json")),
    false,
  )
  assert.equal(noRemote.remote.runs.length, 0)
})

test("two archive events share one in-flight attempt and record attempts count", async (t) => {
  const entered = makeGate()
  const gate = makeGate()
  const hold = {
    match: (command) => command.includes(RECORD_MARKERS.claimMissing),
    hit: false,
    entered,
    gate,
  }
  const harness = await makeHarness({ hold })
  t.after(harness.cleanupDir)
  await harness.archive()
  await harness.archive()
  await entered.promise
  gate.resolve()
  const record = await waitFor(exists(harness, TARGET, "removed"), "removed once")
  assert.equal(record.attempts, 1)
  assert.equal(harness.remote.world.cleanupCount, 1)
})

function probeSpecs(ssh) {
  return ssh.calls.specs.filter((spec) => spec.command.includes(SSH_PROBE_MARKERS.platform))
}

function workSpecs(ssh) {
  return ssh.calls.specs.filter((spec) => !spec.command.includes(SSH_PROBE_MARKERS.platform))
}

test("a handoff execution snapshot takes priority and archive settings are resolved once", async (t) => {
  const remote = createFakeRemote({ repo: REPO })
  const ssh = makeSshSubprocess(remote)
  const settings = makeSettings(
    { executionMode: "ssh", sshAlias: "settings-alias" },
  )
  const handoffCalls = []
  const handoff = {
    get(sessionId) {
      handoffCalls.push(sessionId)
      return sessionId === TARGET ? { execution: { provider: "ssh", sshAlias: "handoff-alias" } } : undefined
    },
  }
  const harness = await makeHarness({ remote, subprocess: ssh.service, settings, handoff, workspaceId: "ws-1" })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "removed"), "snapshot removed")
  assert.deepEqual(record.execution, { provider: "ssh", sshAlias: "handoff-alias" })
  assert.equal(record.provider, "ssh")
  assert.equal(record.keep, undefined)
  assert.deepEqual(settings.calls.resolved, ["ws-1"])
  assert.ok(handoffCalls.includes(TARGET))
  assert.equal(probeSpecs(ssh).length, 0)
  const work = workSpecs(ssh)
  assert.ok(work.length > 0)
  assert.ok(work.every((spec) => spec.alias === "handoff-alias"))
  assert.equal(remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  await waitFor(persistedStatus(harness, "removed"), "snapshot removed persisted")
  const persisted = readState(harness.profileDir).records[0]
  assert.deepEqual(persisted.execution, { provider: "ssh", sshAlias: "handoff-alias" })
  assert.equal(persisted.provider, "ssh")
})

test("a resolved ssh execution persists and a restart reuses the snapshot after settings change", async (t) => {
  const remote = createFakeRemote({ repo: REPO })
  const ssh = makeSshSubprocess(remote, { offline: true })
  const firstSettings = makeSettings({ executionMode: "ssh", sshAlias: "old-alias" })
  const harness = await makeHarness({ remote, subprocess: ssh.service, settings: firstSettings, workspaceId: "ws-7" })
  t.after(harness.cleanupDir)
  await harness.archive()
  const pending = await waitFor(exists(harness, TARGET, "pending"), "pending snapshot")
  assert.deepEqual(firstSettings.calls.resolved, ["ws-7"])
  assert.deepEqual(pending.execution, { provider: "ssh", sshAlias: "old-alias" })
  assert.equal(pending.provider, "ssh")
  await waitFor(persistedStatus(harness, "pending"), "pending persisted")
  const persistedPending = readState(harness.profileDir).records[0]
  assert.deepEqual(persistedPending.execution, { provider: "ssh", sshAlias: "old-alias" })
  assert.ok(probeSpecs(ssh).length >= 1)
  assert.ok(probeSpecs(ssh).every((spec) => spec.alias === "old-alias"))
  harness.dispose()
  ssh.calls.specs.length = 0
  ssh.state.offline = false
  const nextSettings = makeSettings({ executionMode: "ssh", sshAlias: "new-alias" })
  const restarted = new CleanupCoordinator({
    ctx: harness.ctx,
    lifetime: new AbortController().signal,
    createRunner: () => makeControlledRunner(remote, harness.control),
    settings: nextSettings,
    handoff: { get: () => undefined },
    now: () => 1700000002000,
  })
  await restarted.ready
  const removed = await waitFor(() => {
    const record = restarted.get(TARGET)
    return record && record.status === "removed" ? record : undefined
  }, "restart removed with snapshot")
  assert.deepEqual(nextSettings.calls.resolved, ["ws-7"])
  assert.deepEqual(removed.execution, { provider: "ssh", sshAlias: "old-alias" })
  const work = workSpecs(ssh)
  assert.ok(work.length > 0)
  assert.ok(work.every((spec) => spec.alias === "old-alias"))
  assert.equal(remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
})

test("an archive resolves the ssh provider from workspace settings when no handoff snapshot exists", async (t) => {
  const remote = createFakeRemote({ repo: REPO })
  const ssh = makeSshSubprocess(remote)
  const settings = makeSettings({ executionMode: "ssh", sshAlias: "deploy-host" }, { scope: "workspace" })
  const harness = await makeHarness({ remote, subprocess: ssh.service, settings, workspaceId: "ws-9" })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "removed"), "settings ssh removed")
  assert.deepEqual(settings.calls.resolved, ["ws-9"])
  assert.deepEqual(record.execution, { provider: "ssh", sshAlias: "deploy-host" })
  assert.equal(record.provider, "ssh")
  assert.ok(probeSpecs(ssh).length >= 1)
  assert.ok(probeSpecs(ssh).every((spec) => spec.alias === "deploy-host"))
  assert.ok(ssh.calls.inspects.length >= 1)
  assert.ok(ssh.calls.inspects.every((inspect) => inspect.alias === "deploy-host"))
  const work = workSpecs(ssh)
  assert.ok(work.length > 0)
  assert.ok(work.every((spec) => spec.alias === "deploy-host"))
  assert.equal(remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(remote.world.cleanupCount, 1)
})

test("settings resolve a dsh-remote snapshot when the source mirror is bound", async (t) => {
  const settings = makeSettings({ executionMode: "auto", sshAlias: "unused-alias" })
  const harness = await makeHarness({ settings, workspaceId: "ws-auto" })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "removed"), "auto removed")
  assert.deepEqual(settings.calls.resolved, ["ws-auto"])
  assert.deepEqual(record.execution, { provider: "dsh-remote" })
  assert.equal(record.provider, "dsh-remote")
  assert.equal(harness.remote.world.cleanupCount, 1)
})

test("execution resolution failures block the archive without running remote cleanup", async (t) => {
  const cases = [
    {
      name: "invalid handoff snapshot",
      handoff: { get: () => ({ execution: { provider: "ssh" } }) },
      code: "EXECUTION_REF_INVALID",
    },
    {
      name: "unsupported handoff provider",
      handoff: { get: () => ({ execution: { provider: "local" } }) },
      code: "EXECUTION_REF_INVALID",
    },
    {
      name: "handoff lookup error",
      handoff: {
        get: () => {
          throw new Error("boom")
        },
      },
      code: "EXECUTION_UNRESOLVED",
    },
    {
      name: "settings unavailable",
      settings: makeSettings({}, { error: new HandoffFailure("SETTINGS_UNAVAILABLE", "The worktree settings are unavailable.") }),
      code: "SETTINGS_UNAVAILABLE",
    },
    {
      name: "missing ssh alias",
      settings: makeSettings({ executionMode: "ssh", sshAlias: "" }),
      code: "SSH_ALIAS_MISSING",
    },
  ]
  for (const entry of cases) {
    const harness = await makeHarness({ handoff: entry.handoff, settings: entry.settings, workspaceId: "ws-1" })
    t.after(harness.cleanupDir)
    await harness.archive()
    const record = await waitFor(exists(harness, TARGET, "blocked"), entry.name + " blocked")
    assert.equal(record.reason.code, entry.code, entry.name)
    assert.equal(harness.remote.runs.length, 0, entry.name)
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
    assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), true, entry.name)
    await waitFor(persistedStatus(harness, "blocked"), entry.name + " persisted")
    assert.equal(readState(harness.profileDir).records[0].reason.code, entry.code, entry.name)
  }
})

test("an ssh probe failure blocks the archive before any remote worktree command", async (t) => {
  const cases = [
    { options: { probePlatform: "Darwin" }, code: "SSH_UNSUPPORTED_PLATFORM" },
    { options: { probeGit: "0" }, code: "SSH_GIT_UNAVAILABLE" },
    { options: { probeFlock: "0" }, code: "SSH_FLOCK_UNAVAILABLE" },
  ]
  for (const entry of cases) {
    const remote = createFakeRemote({ repo: REPO })
    const ssh = makeSshSubprocess(remote, entry.options)
    const settings = makeSettings({ executionMode: "ssh", sshAlias: "deploy-host" })
    const harness = await makeHarness({ remote, subprocess: ssh.service, settings, workspaceId: "ws-1" })
    t.after(harness.cleanupDir)
    await harness.archive()
    const record = await waitFor(exists(harness, TARGET, "blocked"), entry.code + " blocked")
    assert.equal(record.reason.code, entry.code)
    assert.equal(remote.runs.length, 0)
    assert.equal(remote.world.worktrees.some((item) => item.path === WORKTREE), true)
    assert.equal(workSpecs(ssh).length, 0)
    await waitFor(persistedStatus(harness, "blocked"), entry.code + " persisted")
  }
})

test("an ssh alias that resolves to another or unusable endpoint blocks the archive before any probe or remote command", async (t) => {
  const config = (lines) => ({ exitCode: 0, stdout: lines.join("\n"), stderr: "" })
  const cases = [
    {
      name: "another host",
      sshInspect: config(["hostname 192.0.2.2", "port 22", "user demo", "proxycommand none", "proxyjump none"]),
      code: "SSH_ENDPOINT_MISMATCH",
    },
    {
      name: "another port",
      sshInspect: config(["hostname 192.0.2.1", "port 2222", "user demo", "proxycommand none", "proxyjump none"]),
      code: "SSH_ENDPOINT_MISMATCH",
    },
    {
      name: "another user",
      sshInspect: config(["hostname 192.0.2.1", "port 22", "user other", "proxycommand none", "proxyjump none"]),
      code: "SSH_ENDPOINT_MISMATCH",
    },
    {
      name: "a configured proxy",
      sshInspect: config([
        "hostname 192.0.2.1",
        "port 22",
        "user demo",
        "proxycommand ssh -W %h:%p bastion",
        "proxyjump none",
      ]),
      code: "SSH_ENDPOINT_MISMATCH",
    },
    {
      name: "an unparseable endpoint",
      sshInspect: config(["port 22", "user demo"]),
      code: "SSH_ENDPOINT_UNRESOLVED",
    },
    {
      name: "a failed inspection",
      sshInspect: { exitCode: 1, stdout: "", stderr: "Bad configuration option" },
      code: "SSH_ENDPOINT_UNRESOLVED",
    },
  ]
  for (const entry of cases) {
    const remote = createFakeRemote({ repo: REPO })
    const ssh = makeSshSubprocess(remote, { sshInspect: entry.sshInspect })
    const settings = makeSettings({ executionMode: "ssh", sshAlias: "deploy-host" })
    const harness = await makeHarness({ remote, subprocess: ssh.service, settings, workspaceId: "ws-1" })
    t.after(harness.cleanupDir)
    await harness.archive()
    const record = await waitFor(exists(harness, TARGET, "blocked"), entry.name + " blocked")
    assert.equal(record.reason.code, entry.code, entry.name)
    assert.equal(ssh.calls.inspects.length, 1, entry.name)
    assert.equal(ssh.calls.inspects[0].alias, "deploy-host", entry.name)
    assert.equal(probeSpecs(ssh).length, 0, entry.name)
    assert.equal(workSpecs(ssh).length, 0, entry.name)
    assert.equal(remote.runs.length, 0, entry.name)
    assert.equal(remote.world.cleanupCount, 0, entry.name)
    assert.equal(remote.world.worktrees.some((item) => item.path === WORKTREE), true, entry.name)
    await waitFor(persistedStatus(harness, "blocked"), entry.name + " persisted")
    assert.equal(readState(harness.profileDir).records[0].reason.code, entry.code, entry.name)
  }
})

test("keep blocks background cleanup and records CLEANUP_KEPT", async (t) => {
  const harness = await makeHarness({ offline: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "pending"), "pending offline")
  harness.control.offline = false
  const kept = await harness.coordinator.setKeep(TARGET, true)
  assert.equal(kept.status, "retained")
  assert.equal(kept.reason.code, "CLEANUP_KEPT")
  assert.equal(kept.keep, true)
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.reason.code, "CLEANUP_KEPT")
  assert.equal(persisted.keep, true)
  const runsBefore = harness.remote.runs.length
  const cleanupBefore = harness.remote.world.cleanupCount
  await harness.emitStatus()
  await harness.archive()
  await settle()
  assert.equal(harness.remote.runs.length, runsBefore)
  assert.equal(harness.remote.world.cleanupCount, cleanupBefore)
  assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), true)
  const after = harness.coordinator.get(TARGET)
  assert.equal(after.status, "retained")
  assert.equal(after.reason.code, "CLEANUP_KEPT")
  assert.equal(after.keep, true)

  const fresh = await harness.coordinator.setKeep("session-other", true)
  assert.equal(fresh.status, "retained")
  assert.equal(fresh.reason.code, "CLEANUP_KEPT")
  assert.equal(fresh.keep, true)
  assert.ok(readState(harness.profileDir).records.some((item) => item.sessionId === "session-other" && item.keep === true))
})

test("manual cleanup respects keep and retains the worktree", async (t) => {
  const harness = await makeHarness({ offline: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "pending"), "pending offline")
  harness.control.offline = false
  await harness.coordinator.setKeep(TARGET, true)
  const record = await harness.coordinator.cleanup(TARGET)
  assert.equal(record.status, "retained")
  assert.equal(record.reason.code, "CLEANUP_KEPT")
  assert.equal(record.keep, true)
  assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), true)
  assert.equal(harness.remote.world.cleanupCount, 0)
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.keep, true)
  assert.equal(persisted.reason.code, "CLEANUP_KEPT")
})

test("clearing keep rechecks retained records and never revives a removed record", async (t) => {
  const pendingHarness = await makeHarness({ offline: true })
  t.after(pendingHarness.cleanupDir)
  await pendingHarness.archive()
  await waitFor(exists(pendingHarness, TARGET, "pending"), "pending offline")
  pendingHarness.control.offline = false
  await pendingHarness.coordinator.setKeep(TARGET, true)
  const removed = await pendingHarness.coordinator.setKeep(TARGET, false)
  assert.equal(removed.status, "removed")
  assert.equal(removed.keep, false)
  assert.equal(pendingHarness.remote.world.cleanupCount, 1)
  assert.equal(pendingHarness.remote.world.worktrees.some((item) => item.path === WORKTREE), false)
  const persistedRemoved = readState(pendingHarness.profileDir).records[0]
  assert.equal(persistedRemoved.status, "removed")
  assert.equal(persistedRemoved.keep, false)

  await assert.rejects(
    () => pendingHarness.coordinator.setKeep(TARGET, true),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_REMOVED",
  )
  await assert.rejects(
    () => pendingHarness.coordinator.setKeep(TARGET, false),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_REMOVED",
  )
  const unchangedRemoved = pendingHarness.coordinator.get(TARGET)
  assert.equal(unchangedRemoved.status, "removed")
  assert.equal(unchangedRemoved.keep, false)
  assert.equal(unchangedRemoved.updatedAt, removed.updatedAt)
  const persistedUnchanged = readState(pendingHarness.profileDir).records[0]
  assert.equal(persistedUnchanged.status, "removed")
  assert.equal(persistedUnchanged.keep, false)
  assert.equal(persistedUnchanged.updatedAt, removed.updatedAt)
  assert.equal(pendingHarness.remote.world.cleanupCount, 1)

  const dirtyHarness = await makeHarness({ fakeOptions: { dirty: [WORKTREE] } })
  t.after(dirtyHarness.cleanupDir)
  await dirtyHarness.archive()
  await waitFor(exists(dirtyHarness, TARGET, "retained"), "dirty retained")
  assert.equal(dirtyHarness.remote.world.cleanupCount, 1)
  const keptDirty = await dirtyHarness.coordinator.setKeep(TARGET, true)
  assert.equal(keptDirty.reason.code, "CLEANUP_KEPT")
  const rechecked = await dirtyHarness.coordinator.setKeep(TARGET, false)
  assert.equal(rechecked.status, "retained")
  assert.equal(rechecked.reason.code, "WORKTREE_DIRTY")
  assert.equal(rechecked.keep, false)
  assert.equal(rechecked.attempts, 2)
  assert.equal(dirtyHarness.remote.world.cleanupCount, 2)
})

test("a legacy record without an execution snapshot stays compatible with dsh-remote cleanup", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  t.after(() => {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true })
    } catch {
      /* best effort for a test directory */
    }
  })
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "pending",
      reason: null,
      attempts: 1,
      updatedAt: 1600000000000,
    },
  ])
  const harness = await makeHarness({ profileDir })
  t.after(harness.cleanupDir)
  const record = await waitFor(exists(harness, TARGET, "removed"), "legacy removed")
  assert.deepEqual(record.execution, { provider: "dsh-remote" })
  assert.equal(record.provider, "dsh-remote")
  assert.equal(record.attempts, 2)
  assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), false)
  await waitFor(persistedStatus(harness, "removed"), "legacy removed persisted")
  const persisted = readState(harness.profileDir).records[0]
  assert.deepEqual(persisted.execution, { provider: "dsh-remote" })
  assert.equal(persisted.provider, "dsh-remote")
})

test("persisted execution, provider and keep fields are validated", async (t) => {
  const base = {
    version: 1,
    sessionId: TARGET,
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    sourceSessionId: SOURCE,
    machineId: MACHINE,
    status: "retained",
    reason: { code: "CLEANUP_KEPT", message: "kept" },
    attempts: 1,
    updatedAt: 1600000000000,
  }
  const validDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(validDir, [
    { ...base, execution: { provider: "ssh", sshAlias: "deploy-host" }, provider: "ssh", keep: true },
  ])
  const valid = await makeHarness({ profileDir: validDir })
  t.after(valid.cleanupDir)
  const loaded = valid.coordinator.get(TARGET)
  assert.equal(loaded.status, "retained")
  assert.equal(loaded.keep, true)
  assert.deepEqual(loaded.execution, { provider: "ssh", sshAlias: "deploy-host" })
  assert.equal(loaded.provider, "ssh")
  await valid.emitStatus()
  assert.equal(valid.remote.world.cleanupCount, 0)

  const damagedCases = [
    { name: "missing ssh alias", fields: { execution: { provider: "ssh" } } },
    {
      name: "unexpected execution key",
      fields: { execution: { provider: "ssh", sshAlias: "deploy-host", extra: true } },
    },
    { name: "unknown provider", fields: { execution: { provider: "local" } } },
    { name: "ssh provider without execution", fields: { provider: "ssh" } },
    {
      name: "provider mismatch",
      fields: { execution: { provider: "ssh", sshAlias: "deploy-host" }, provider: "dsh-remote" },
    },
    { name: "non-boolean keep", fields: { keep: "yes" } },
  ]
  for (const entry of damagedCases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
    const file = writeState(dir, [{ ...base, ...entry.fields }])
    const original = fs.readFileSync(file, "utf8")
    const harness = await makeHarness({ profileDir: dir })
    t.after(harness.cleanupDir)
    assert.equal(harness.coordinator.get(TARGET), undefined, entry.name)
    const record = await harness.coordinator.cleanup(TARGET)
    assert.equal(record.status, "blocked", entry.name)
    assert.equal(record.reason.code, "CLEANUP_STATE_UNAVAILABLE", entry.name)
    assert.equal(fs.readFileSync(file, "utf8"), original, entry.name)
    assert.equal(harness.remote.runs.length, 0, entry.name)
  }
})

test("setKeep validates its input and does not create a record for an unknown session", async (t) => {
  const harness = await makeHarness()
  t.after(harness.cleanupDir)
  await assert.rejects(harness.coordinator.setKeep("  ", true), (error) => error?.code === "INVALID_IDENTITY")
  await assert.rejects(harness.coordinator.setKeep(TARGET, "yes"), (error) => error?.code === "INVALID_KEEP")
  const missing = await harness.coordinator.setKeep("session-none", false)
  assert.equal(missing.status, "blocked")
  assert.equal(missing.reason.code, "CLEANUP_NOT_FOUND")
  assert.equal(harness.coordinator.get("session-none"), undefined)
  assert.equal(fs.existsSync(path.join(harness.profileDir, "dsh-remote-worktree", "cleanup.json")), false)
  assert.equal(harness.remote.world.cleanupCount, 0)
})

function removedRecord(overrides = {}) {
  const record = {
    version: 1,
    sessionId: TARGET,
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    sourceSessionId: SOURCE,
    machineId: MACHINE,
    status: "removed",
    reason: null,
    attempts: 1,
    updatedAt: 1600000000000,
    execution: { provider: "dsh-remote" },
    provider: "dsh-remote",
    ...overrides,
  }
  for (const key of Object.keys(record)) {
    if (record[key] === undefined) delete record[key]
  }
  return record
}

async function seedRemoved(t, overrides = {}, harnessOptions = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [removedRecord(overrides)])
  const harness = await makeHarness({ profileDir, prime: false, ...harnessOptions })
  t.after(harness.cleanupDir)
  return harness
}

async function removedHarness(t, options = {}) {
  const harness = await makeHarness(options)
  t.after(harness.cleanupDir)
  await harness.archive()
  await waitFor(exists(harness, TARGET, "removed"), "removed record")
  await waitFor(persistedStatus(harness, "removed"), "removed persisted")
  harness.archived.delete(TARGET)
  await harness.unarchive()
  return harness
}

test("restoring a removed worktree reattaches its retained branch, retains the record, and cleanup can remove it again", async (t) => {
  const harness = await removedHarness(t)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(harness.remote.world.branches.has(BRANCH), true)
  assert.notEqual(harness.remote.world.records.get(SHORT).removed, null)

  const restored = await harness.coordinator.restore(TARGET)
  assert.equal(restored.status, "retained")
  assert.equal(restored.reason.code, "WORKTREE_RESTORED")
  assert.equal(restored.reason.message.includes("run cleanup again"), true)
  assert.equal(restored.repository, REPO)
  assert.equal(restored.worktreePath, WORKTREE)
  assert.equal(restored.branch, BRANCH)
  assert.equal(restored.machineId, MACHINE)
  assert.deepEqual(restored.execution, { provider: "dsh-remote" })
  assert.equal(harness.remote.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
  assert.equal(harness.remote.world.worktrees.find((entry) => entry.path === WORKTREE).branch, BRANCH)
  assert.equal(harness.remote.world.branches.has(BRANCH), true)
  assert.equal(harness.remote.world.records.get(SHORT).removed, null)
  assert.deepEqual(harness.ensureCalls, [
    { remotePath: WORKTREE, machineId: MACHINE, register: false },
  ])
  assert.equal(harness.remote.runs.some((command) => command.includes(RECORD_MARKERS.restorePrepare)), true)
  assert.equal(harness.remote.runs.some((command) => command.includes(RECORD_MARKERS.restoreCommit)), true)
  const prepareRun = harness.remote.runs.filter((command) => command.includes(RECORD_MARKERS.restorePrepare)).at(-1)
  assert.ok(prepareRun.includes('git -C "$repo" worktree add "$path" "$branch"'))
  assert.ok(!prepareRun.includes("--force"))
  assert.ok(!prepareRun.includes("reset --hard"))
  await waitFor(() => persistedStatus(harness, "retained")() && readState(harness.profileDir).records[0].reason.code === "WORKTREE_RESTORED", "restored persisted")
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.reason.code, "WORKTREE_RESTORED")

  const inUse = await harness.coordinator.cleanup(TARGET)
  assert.equal(inUse.status, "retained")
  assert.equal(inUse.reason.code, "CLEANUP_SESSION_ACTIVE")
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(harness.remote.world.records.get(SHORT).removed, null)
  assert.equal(harness.remote.world.cleanupCount, 1)

  harness.archived.add(TARGET)
  await harness.archive()
  const cleaned = await waitFor(exists(harness, TARGET, "removed"), "re-archived removed")
  assert.equal(cleaned.status, "removed")
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(harness.remote.world.branches.has(BRANCH), true)
  assert.notEqual(harness.remote.world.records.get(SHORT).removed, null)
  assert.equal(harness.remote.world.cleanupCount, 2)
  await waitFor(persistedStatus(harness, "removed"), "removed again persisted")
})

test("restore keeps the removed record when the worktree path or branch is already occupied", async (t) => {
  const occupiedPath = await removedHarness(t)
  occupiedPath.remote.runs.length = 0
  occupiedPath.remote.world.occupied.add(WORKTREE)
  await assert.rejects(
    () => occupiedPath.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RESTORE_CONFLICT",
  )
  assert.equal(occupiedPath.coordinator.get(TARGET).status, "removed")
  assert.equal(occupiedPath.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(occupiedPath.remote.world.occupied.has(WORKTREE), true)
  assert.notEqual(occupiedPath.remote.world.records.get(SHORT).removed, null)
  assert.equal(occupiedPath.ensureCalls.length, 0)
  assert.equal(readState(occupiedPath.profileDir).records[0].status, "removed")
  assert.equal(occupiedPath.remote.runs.some((command) => command.includes(RECORD_MARKERS.restoreCommit)), false)

  const occupiedBranch = await removedHarness(t)
  occupiedBranch.remote.runs.length = 0
  occupiedBranch.remote.world.worktrees.push({ path: "/work/other-wt", branch: BRANCH })
  await assert.rejects(
    () => occupiedBranch.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RESTORE_CONFLICT",
  )
  assert.equal(occupiedBranch.coordinator.get(TARGET).status, "removed")
  assert.equal(occupiedBranch.remote.world.branches.has(BRANCH), true)
  assert.equal(occupiedBranch.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(occupiedBranch.remote.world.worktrees.some((entry) => entry.branch === BRANCH), true)
  assert.notEqual(occupiedBranch.remote.world.records.get(SHORT).removed, null)
  assert.equal(occupiedBranch.ensureCalls.length, 0)
})

test("restore keeps the removed record when ownership records or the tombstone are missing or damaged", async (t) => {
  const missingCreated = await removedHarness(t)
  missingCreated.remote.world.records.get(SHORT).created = null
  await assert.rejects(
    () => missingCreated.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RECORD_MISSING",
  )
  assert.equal(missingCreated.coordinator.get(TARGET).status, "removed")
  assert.equal(missingCreated.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)

  const damagedClaim = await removedHarness(t)
  damagedClaim.remote.world.records.get(SHORT).unreadable = true
  await assert.rejects(
    () => damagedClaim.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RECORD_UNREADABLE",
  )
  assert.equal(damagedClaim.coordinator.get(TARGET).status, "removed")
  assert.equal(damagedClaim.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)

  const conflictedTombstone = await removedHarness(t)
  conflictedTombstone.remote.world.records.get(SHORT).removed = '{"version":1'
  await assert.rejects(
    () => conflictedTombstone.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RECORD_CONFLICT",
  )
  assert.equal(conflictedTombstone.coordinator.get(TARGET).status, "removed")
  assert.equal(conflictedTombstone.remote.world.records.get(SHORT).removed, '{"version":1')
  assert.equal(conflictedTombstone.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)

  const damagedTombstone = await removedHarness(t)
  damagedTombstone.remote.world.records.get(SHORT).removed = '{"version":1\u0000'
  await assert.rejects(
    () => damagedTombstone.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RECORD_UNREADABLE",
  )
  assert.equal(damagedTombstone.coordinator.get(TARGET).status, "removed")
  assert.equal(damagedTombstone.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  for (const harness of [missingCreated, damagedClaim, conflictedTombstone, damagedTombstone]) {
    assert.equal(harness.ensureCalls.length, 0)
  }
})

test("an offline restore failure keeps the removed record and reports the transport failure", async (t) => {
  const harness = await removedHarness(t)
  harness.remote.runs.length = 0
  const before = harness.coordinator.get(TARGET)
  harness.control.offline = true
  await assert.rejects(
    () => harness.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "REMOTE_COMMAND_FAILED" && error.message.includes("network unreachable"),
  )
  const after = harness.coordinator.get(TARGET)
  assert.equal(after.status, "removed")
  assert.equal(after.reason, null)
  assert.equal(after.updatedAt, before.updatedAt)
  assert.equal(readState(harness.profileDir).records[0].status, "removed")
  assert.equal(harness.ensureCalls.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(harness.remote.world.branches.has(BRANCH), true)
  assert.notEqual(harness.remote.world.records.get(SHORT).removed, null)

  harness.control.offline = false
  const restored = await harness.coordinator.restore(TARGET)
  assert.equal(restored.status, "retained")
  assert.equal(restored.reason.code, "WORKTREE_RESTORED")
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
})

test("restore refuses pending or blocked records and unsupported execution or missing machine snapshots", async (t) => {
  const pending = await makeHarness({ offline: true })
  t.after(pending.cleanupDir)
  await pending.archive()
  await waitFor(exists(pending, TARGET, "pending"), "pending record")
  pending.remote.runs.length = 0
  await assert.rejects(
    () => pending.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_NOT_REMOVED",
  )
  assert.equal(pending.coordinator.get(TARGET).status, "pending")
  assert.equal(pending.remote.runs.length, 0)
  assert.equal(pending.ensureCalls.length, 0)

  const blocked = await seedRemoved(t, {
    status: "blocked",
    reason: { code: "WORKTREE_DIRTY", message: "dirty worktree" },
  })
  await assert.rejects(
    () => blocked.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_NOT_REMOVED",
  )
  assert.equal(blocked.coordinator.get(TARGET).status, "blocked")
  assert.equal(blocked.remote.runs.length, 0)
  assert.equal(blocked.ensureCalls.length, 0)

  const legacy = await seedRemoved(t, { execution: undefined, provider: undefined })
  await assert.rejects(
    () => legacy.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_EXECUTION_UNSUPPORTED",
  )
  assert.equal(legacy.coordinator.get(TARGET).status, "removed")
  assert.equal(legacy.remote.runs.length, 0)
  assert.equal(legacy.ensureCalls.length, 0)

  const ssh = await seedRemoved(t, {
    execution: { provider: "ssh", sshAlias: "deploy-host" },
    provider: "ssh",
  })
  await assert.rejects(
    () => ssh.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_EXECUTION_UNSUPPORTED",
  )
  assert.equal(ssh.remote.runs.length, 0)
  assert.equal(ssh.ensureCalls.length, 0)

  const noMachine = await seedRemoved(t, { machineId: null })
  await assert.rejects(
    () => noMachine.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_MACHINE_UNRECORDED",
  )
  assert.equal(noMachine.coordinator.get(TARGET).status, "removed")
  assert.equal(noMachine.remote.runs.length, 0)
  assert.equal(noMachine.ensureCalls.length, 0)
})

test("restore fails closed before any remote command when the Session cwd is not the recorded mirror", async (t) => {
  const mismatched = await seedRemoved(t, {}, { targetCwd: "/mirror/other" })
  await assert.rejects(
    () => mismatched.coordinator.restore(TARGET),
    (error) =>
      error instanceof HandoffFailure &&
      error.code === "WORKTREE_SESSION_CWD_MISMATCH" &&
      error.message.includes("Do not continue in the wrong directory"),
  )
  assert.equal(mismatched.coordinator.get(TARGET).status, "removed")
  assert.equal(mismatched.remote.runs.length, 0)
  assert.equal(mismatched.ensureCalls.length, 0)
  assert.equal(readState(mismatched.profileDir).records[0].status, "removed")

  const missing = await seedRemoved(t, {}, { targetCwd: null })
  await assert.rejects(
    () => missing.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_SESSION_CWD_UNVERIFIED",
  )
  assert.equal(missing.coordinator.get(TARGET).status, "removed")
  assert.equal(missing.remote.runs.length, 0)
  assert.equal(missing.ensureCalls.length, 0)
})

test("restore never runs a remote command when the recorded machine no longer matches a mirror", async (t) => {
  const projects = [makeProject()]
  const harness = await removedHarness(t, { projects })
  harness.remote.runs.length = 0
  projects.splice(0, projects.length, makeProject({ machineId: "m2" }))
  await assert.rejects(
    () => harness.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_MIRROR_UNAVAILABLE",
  )
  assert.equal(harness.coordinator.get(TARGET).status, "removed")
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.ensureCalls.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.notEqual(harness.remote.world.records.get(SHORT).removed, null)
})

test("restore keeps the removed record when the mirror cannot be re-established and adopts its own prepared tree on retry", async (t) => {
  const ensureRemote = { result: { machineId: "m2", remotePath: WORKTREE, localMirror: MIRROR } }
  const mismatched = await removedHarness(t, { ensureRemote })
  await assert.rejects(
    () => mismatched.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_MIRROR_MISMATCH",
  )
  assert.equal(mismatched.coordinator.get(TARGET).status, "removed")
  assert.equal(mismatched.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.notEqual(mismatched.remote.world.records.get(SHORT).removed, null)
  assert.equal(readState(mismatched.profileDir).records[0].status, "removed")
  ensureRemote.result = undefined
  const adopted = await mismatched.coordinator.restore(TARGET)
  assert.equal(adopted.status, "retained")
  assert.equal(adopted.reason.code, "WORKTREE_RESTORED")
  assert.equal(mismatched.remote.world.records.get(SHORT).removed, null)
  assert.equal(mismatched.remote.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
  assert.equal(mismatched.ensureCalls.length, 2)

  const failing = await removedHarness(t, { ensureRemote: { error: new Error("mirror offline") } })
  await assert.rejects(
    () => failing.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_MIRROR_UNAVAILABLE",
  )
  assert.equal(failing.coordinator.get(TARGET).status, "removed")
  assert.notEqual(failing.remote.world.records.get(SHORT).removed, null)

  const missingCapability = await removedHarness(t, { noEnsureRemoteWorkspace: true })
  missingCapability.remote.runs.length = 0
  await assert.rejects(
    () => missingCapability.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "CAPABILITY_MISSING",
  )
  assert.equal(missingCapability.coordinator.get(TARGET).status, "removed")
  assert.equal(missingCapability.remote.runs.length, 0)
})

test("restore refuses a mirror response that omits or empties the machine id or remote path", async (t) => {
  const cases = [
    { name: "missing machineId", result: { remotePath: WORKTREE, localMirror: MIRROR } },
    { name: "null machineId", result: { machineId: null, remotePath: WORKTREE, localMirror: MIRROR } },
    { name: "empty machineId", result: { machineId: "", remotePath: WORKTREE, localMirror: MIRROR } },
    { name: "missing remotePath", result: { machineId: MACHINE, localMirror: MIRROR } },
    { name: "empty remotePath", result: { machineId: MACHINE, remotePath: "", localMirror: MIRROR } },
  ]
  for (const entry of cases) {
    const harness = await removedHarness(t, { ensureRemote: { result: entry.result } })
    await assert.rejects(
      () => harness.coordinator.restore(TARGET),
      (error) => error instanceof HandoffFailure && error.code === "WORKTREE_MIRROR_MISMATCH",
      entry.name,
    )
    assert.equal(harness.coordinator.get(TARGET).status, "removed", entry.name)
    assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), true, entry.name)
    assert.notEqual(harness.remote.world.records.get(SHORT).removed, null, entry.name)
    assert.equal(readState(harness.profileDir).records[0].status, "removed", entry.name)
  }
})

test("an interrupted restore commit is adopted idempotently on retry and a tombstone failure keeps the tree", async (t) => {
  const interrupted = await removedHarness(t, { fakeOptions: { drops: ["restore-commit-after"] } })
  await assert.rejects(
    () => interrupted.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "REMOTE_COMMAND_FAILED",
  )
  assert.equal(interrupted.coordinator.get(TARGET).status, "removed")
  assert.equal(interrupted.remote.world.records.get(SHORT).removed, null)
  assert.equal(interrupted.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(interrupted.remote.world.branches.has(BRANCH), true)
  assert.equal(readState(interrupted.profileDir).records[0].status, "removed")
  const adopted = await interrupted.coordinator.restore(TARGET)
  assert.equal(adopted.status, "retained")
  assert.equal(adopted.reason.code, "WORKTREE_RESTORED")
  assert.equal(interrupted.remote.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)

  const tombstone = await removedHarness(t, { fakeOptions: { failRestoreTombstone: true } })
  await assert.rejects(
    () => tombstone.coordinator.restore(TARGET),
    (error) => error instanceof HandoffFailure && error.code === "WORKTREE_RECORD_UNWRITTEN",
  )
  assert.equal(tombstone.coordinator.get(TARGET).status, "removed")
  assert.notEqual(tombstone.remote.world.records.get(SHORT).removed, null)
  assert.equal(tombstone.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(readState(tombstone.profileDir).records[0].status, "removed")
  tombstone.remote.world.failRestoreTombstone = false
  const retried = await tombstone.coordinator.restore(TARGET)
  assert.equal(retried.status, "retained")
  assert.equal(tombstone.remote.world.records.get(SHORT).removed, null)
  assert.equal(tombstone.remote.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
})

test("registerWorktree records an active handed-off worktree and stays idempotent", async (t) => {
  const harness = await makeHarness({ prime: false })
  t.after(harness.cleanupDir)
  const input = {
    sessionId: "session-handoff",
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    sourceSessionId: SOURCE,
    machineId: MACHINE,
    execution: { provider: "dsh-remote" },
    provider: "dsh-remote",
    localMirror: MIRROR,
    sourceWorkspaceId: "ws-handoff",
  }
  const record = await harness.coordinator.registerWorktree(input)
  assert.equal(record.version, 1)
  assert.equal(record.sessionId, "session-handoff")
  assert.equal(record.status, "pending")
  assert.equal(record.reason, null)
  assert.equal(record.attempts, 0)
  assert.equal(record.phase, "active")
  assert.equal(record.remoteState, "present")
  assert.equal(record.localState, "present")
  assert.equal(record.localMirror, MIRROR)
  assert.equal(record.sourceWorkspaceId, "ws-handoff")
  assert.equal(record.machineId, MACHINE)
  assert.equal(record.worktreePath, WORKTREE)
  assert.equal(record.branch, BRANCH)
  assert.equal(record.sourceSessionId, SOURCE)
  assert.deepEqual(record.execution, { provider: "dsh-remote" })
  assert.equal(record.provider, "dsh-remote")
  assert.equal(record.createdAt, 1700000000000)
  assert.equal(record.lastCheckedAt, 1700000000000)
  assert.equal(record.updatedAt, 1700000000000)
  const persisted = readState(harness.profileDir).records
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].phase, "active")
  assert.equal(persisted[0].remoteState, "present")
  assert.equal(persisted[0].localState, "present")

  const listed = await harness.coordinator.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].sessionId, "session-handoff")
  assert.equal(listed[0].phase, "active")
  const repeated = await harness.coordinator.registerWorktree(input)
  assert.deepEqual(repeated, record)
  assert.equal(readState(harness.profileDir).records.length, 1)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)

  const unknownMirror = await harness.coordinator.registerWorktree({
    ...input,
    sessionId: "session-unknown-mirror",
    localMirror: null,
    sourceWorkspaceId: "ws-other",
  })
  assert.equal(unknownMirror.localMirror, null)
  assert.equal(unknownMirror.localState, "unknown")
  assert.equal(unknownMirror.sourceWorkspaceId, "ws-other")

  await assert.rejects(
    harness.coordinator.registerWorktree({ ...input, sessionId: "session-bad", worktreePath: "  " }),
    (error) => error instanceof HandoffFailure && error.code === "INVALID_REGISTRATION",
  )
  await assert.rejects(
    harness.coordinator.registerWorktree({ ...input, sessionId: " " }),
    (error) => error instanceof HandoffFailure && error.code === "INVALID_IDENTITY",
  )
  await assert.rejects(
    harness.coordinator.registerWorktree({
      ...input,
      sessionId: "session-bad-provider",
      provider: "ssh",
    }),
    (error) => error instanceof HandoffFailure && error.code === "EXECUTION_REF_INVALID",
  )
  assert.equal(
    readState(harness.profileDir).records.some((entry) => entry.sessionId === "session-bad"),
    false,
  )
  assert.equal(harness.remote.world.cleanupCount, 0)
})

test("registerWorktree refuses to register a worktree whose record was already removed", async (t) => {
  const harness = await removedHarness(t)
  await assert.rejects(
    harness.coordinator.registerWorktree({
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      localMirror: MIRROR,
    }),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_REMOVED",
  )
  assert.equal(harness.coordinator.get(TARGET).status, "removed")
  assert.equal(readState(harness.profileDir).records[0].status, "removed")
})

test("archive records the archived phase and honors archiveCleanup=false before any remote cleanup", async (t) => {
  const harness = await makeHarness({ settings: makeSettings({ archiveCleanup: false }) })
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "retained"), "disabled archive cleanup")
  await waitFor(
    () => {
      try {
        return readState(harness.profileDir).records[0]?.reason?.code === "ARCHIVE_CLEANUP_DISABLED"
      } catch {
        return false
      }
    },
    "disabled archive cleanup persisted",
  )
  assert.equal(record.reason.code, "ARCHIVE_CLEANUP_DISABLED")
  assert.equal(record.phase, "archived")
  assert.equal(record.archivedAt, 1700000000000)
  assert.equal(record.remoteState, "present")
  assert.equal(record.localState, "present")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(harness.remote.runs.length, 0)
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.reason.code, "ARCHIVE_CLEANUP_DISABLED")
  assert.equal(persisted.phase, "archived")
  assert.equal(persisted.archivedAt, 1700000000000)
  assert.equal(persisted.remoteState, "present")
  assert.equal(persisted.localState, "present")
})

test("keep wins over archiveCleanup=false and keeps the recorded worktree archived", async (t) => {
  const harness = await makeHarness({
    settings: makeSettings({ archiveCleanup: false }),
    offline: true,
  })
  t.after(harness.cleanupDir)
  const kept = await harness.coordinator.setKeep(TARGET, true)
  assert.equal(kept.status, "retained")
  assert.equal(kept.reason.code, "CLEANUP_KEPT")
  assert.equal(kept.keep, true)
  await harness.archive()
  const archived = await waitFor(
    () => {
      const record = harness.coordinator.get(TARGET)
      if (record?.phase !== "archived" || record?.archivedAt === undefined) return undefined
      try {
        const persistedRecord = readState(harness.profileDir).records[0]
        return persistedRecord?.phase === "archived" &&
          persistedRecord?.reason?.code === "CLEANUP_KEPT"
          ? record
          : undefined
      } catch {
        return undefined
      }
    },
    "kept archived record",
  )
  assert.equal(archived.status, "retained")
  assert.equal(archived.reason.code, "CLEANUP_KEPT")
  assert.equal(archived.keep, true)
  assert.equal(archived.phase, "archived")
  assert.equal(archived.archivedAt, 1700000000000)
  assert.equal(archived.remoteState, "not-applicable")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(harness.remote.runs.length, 0)
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.reason.code, "CLEANUP_KEPT")
  assert.equal(persisted.keep, true)
  assert.equal(persisted.phase, "archived")
})

test("removing an archived worktree records phase, remote/local state and lastCheckedAt", async (t) => {
  const harness = await makeHarness()
  t.after(harness.cleanupDir)
  await harness.archive()
  const record = await waitFor(exists(harness, TARGET, "removed"), "removed record")
  await waitFor(
    () => {
      try {
        return readState(harness.profileDir).records[0]?.phase === "removed"
      } catch {
        return false
      }
    },
    "removed state persisted",
  )
  assert.equal(record.phase, "removed")
  assert.equal(record.remoteState, "removed")
  assert.equal(record.localState, "present")
  assert.equal(record.localMirror, MIRROR)
  assert.equal(typeof record.archivedAt, "number")
  assert.equal(record.lastCheckedAt, 1700000000000)
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.phase, "removed")
  assert.equal(persisted.remoteState, "removed")
  assert.equal(persisted.localState, "present")
  assert.equal(persisted.lastCheckedAt, 1700000000000)
})

test("manual cleanup retains an active or kept worktree without running remote commands", async (t) => {
  const harness = await makeHarness()
  t.after(harness.cleanupDir)
  await harness.coordinator.registerWorktree({
    sessionId: "session-active",
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    sourceSessionId: SOURCE,
    machineId: MACHINE,
    localMirror: MIRROR,
    sourceWorkspaceId: "ws-active",
  })
  const active = await harness.coordinator.cleanup("session-active")
  assert.equal(active.status, "retained")
  assert.equal(active.reason.code, "CLEANUP_SESSION_ACTIVE")
  assert.equal(active.phase, "active")
  assert.equal(active.remoteState, "present")
  assert.equal(active.localState, "present")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(readState(harness.profileDir).records.some((entry) => entry.sessionId === "session-active" && entry.reason?.code === "CLEANUP_SESSION_ACTIVE"), true)

  await harness.coordinator.setKeep(TARGET, true)
  const kept = await harness.coordinator.cleanup(TARGET)
  assert.equal(kept.status, "retained")
  assert.equal(kept.reason.code, "CLEANUP_KEPT")
  assert.equal(kept.keep, true)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  const persisted = readState(harness.profileDir).records.find((entry) => entry.sessionId === TARGET)
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.reason.code, "CLEANUP_KEPT")
  assert.equal(persisted.keep, true)
})

test("the quota enforcer runs after archive and reconnect attempts and its errors never block cleanup", async (t) => {
  const harness = await makeHarness({ offline: true, workspaceId: "ws-quota" })
  t.after(harness.cleanupDir)
  const calls = []
  harness.coordinator.setQuotaEnforcer((workspaceId) => {
    calls.push(workspaceId)
    throw new Error("quota enforcement failed")
  })
  await harness.archive()
  const pending = await waitFor(exists(harness, TARGET, "pending"), "pending archived record")
  await waitFor(() => calls.length >= 1, "quota enforcer after archive attempt")
  assert.equal(pending.phase, "archived")
  assert.equal(pending.sourceWorkspaceId, "ws-quota")
  assert.equal(calls.length, 1)
  assert.equal(calls[0], "ws-quota")

  harness.coordinator.setQuotaEnforcer(async (workspaceId) => {
    calls.push(workspaceId)
    throw new Error("async quota enforcement failed")
  })
  harness.control.offline = false
  await harness.emitStatus()
  const removed = await waitFor(exists(harness, TARGET, "removed"), "removed after reconnect")
  await waitFor(() => calls.length >= 2, "quota enforcer after reconnect attempt")
  assert.equal(removed.phase, "removed")
  assert.equal(removed.remoteState, "removed")
  assert.equal(calls.length, 2)
  assert.equal(calls[1], "ws-quota")
  assert.equal(harness.remote.world.cleanupCount, 1)
  harness.coordinator.setQuotaEnforcer(undefined)
  await harness.emitStatus()
  assert.equal(calls.length, 2)
})

test("restore updates phase and state fields for a removed worktree", async (t) => {
  const harness = await removedHarness(t)
  const removed = harness.coordinator.get(TARGET)
  assert.equal(removed.status, "removed")
  assert.equal(removed.phase, "removed")
  assert.equal(removed.remoteState, "removed")
  assert.equal(removed.localState, "present")
  assert.equal(typeof removed.lastCheckedAt, "number")
  const restored = await harness.coordinator.restore(TARGET)
  assert.equal(restored.status, "retained")
  assert.equal(restored.reason.code, "WORKTREE_RESTORED")
  assert.equal(restored.phase, "active")
  assert.equal("archivedAt" in restored, false)
  assert.equal(restored.remoteState, "present")
  assert.equal(restored.localState, "present")
  assert.equal(restored.keep, removed.keep)
  assert.equal(restored.lastCheckedAt, 1700000000000)
  await waitFor(
    () => readState(harness.profileDir).records[0]?.reason?.code === "WORKTREE_RESTORED",
    "restored state persisted",
  )
  const persisted = readState(harness.profileDir).records[0]
  assert.equal(persisted.phase, "active")
  assert.equal("archivedAt" in persisted, false)
  assert.equal(persisted.remoteState, "present")
  assert.equal(persisted.localState, "present")
  assert.equal(persisted.lastCheckedAt, 1700000000000)
})

test("restore preserves keep and clears the archived phase even while the Session stays archived", async (t) => {
  const original = await removedHarness(t)
  original.dispose()
  const stored = readState(original.profileDir).records[0]
  writeState(original.profileDir, [{ ...stored, keep: true }])
  const reopened = await makeHarness({
    profileDir: original.profileDir,
    prime: false,
    remote: original.remote,
    archived: [],
  })
  t.after(reopened.cleanupDir)
  const cleanupBefore = reopened.remote.world.cleanupCount
  const restored = await reopened.coordinator.restore(TARGET)
  assert.equal(restored.status, "retained")
  assert.equal(restored.reason.code, "WORKTREE_RESTORED")
  assert.equal(restored.keep, true)
  assert.equal(restored.phase, "active")
  assert.equal(restored.remoteState, "present")
  assert.equal(restored.localState, "present")
  assert.equal(restored.lastCheckedAt, 1700000000000)
  await waitFor(
    () => readState(reopened.profileDir).records[0]?.reason?.code === "WORKTREE_RESTORED",
    "restored keep persisted",
  )
  assert.equal(readState(reopened.profileDir).records[0].keep, true)
  const kept = await reopened.coordinator.cleanup(TARGET)
  assert.equal(kept.status, "retained")
  assert.equal(kept.reason.code, "CLEANUP_KEPT")
  assert.equal(kept.keep, true)
  assert.equal(reopened.remote.world.cleanupCount, cleanupBefore)

  const archivedBase = await removedHarness(t)
  archivedBase.dispose()
  const archivedSettings = makeSettings({ archiveCleanup: false })
  const archivedHarness = await makeHarness({
    profileDir: archivedBase.profileDir,
    prime: false,
    remote: archivedBase.remote,
    archived: [TARGET],
    settings: archivedSettings,
  })
  t.after(archivedHarness.cleanupDir)
  archivedHarness.archived.add(TARGET)
  const archivedRestored = await archivedHarness.coordinator.restore(TARGET)
  assert.equal(archivedRestored.status, "retained")
  assert.equal(archivedRestored.reason.code, "WORKTREE_RESTORED")
  assert.equal(archivedRestored.phase, "active")
  assert.equal("archivedAt" in archivedRestored, false)
  assert.equal(archivedRestored.remoteState, "present")
  assert.equal(archivedRestored.localState, "present")
  assert.equal(archivedRestored.lastCheckedAt, 1700000000000)
  await waitFor(
    () => readState(archivedHarness.profileDir).records[0]?.reason?.code === "WORKTREE_RESTORED",
    "archived restore persisted",
  )
  const persistedRestored = readState(archivedHarness.profileDir).records[0]
  assert.equal(persistedRestored.phase, "active")
  assert.equal("archivedAt" in persistedRestored, false)
  await archivedHarness.archive()
  const rearchived = await waitFor(exists(archivedHarness, TARGET, "retained"), "re-archived retained")
  assert.equal(rearchived.reason.code, "ARCHIVE_CLEANUP_DISABLED")
  assert.equal(rearchived.phase, "archived")
  assert.equal(typeof rearchived.archivedAt, "number")
  assert.equal(archivedHarness.remote.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  await waitFor(
    () => readState(archivedHarness.profileDir).records[0]?.phase === "archived",
    "re-archived persisted",
  )
  assert.equal(readState(archivedHarness.profileDir).records[0].reason.code, "ARCHIVE_CLEANUP_DISABLED")
})

function mirrorRemovedRecord(overrides = {}) {
  return {
    phase: "removed",
    archivedAt: 1700000000000,
    remoteState: "removed",
    localState: "present",
    localMirror: MIRROR,
    sourceWorkspaceId: "ws-mirror",
    lastCheckedAt: 1600000000000,
    ...overrides,
  }
}

test("cleanupLocalMirror deletes the unique mirror of a removed archived worktree and records localState removed", async (t) => {
  const settings = makeSettings({ archiveCleanup: false, localMirrorCleanup: true })
  const projects = [
    makeProject(),
    makeProject({ dir: "/mirror/other", remotePath: "/work/other", machineId: "m2" }),
  ]
  const harness = await seedRemoved(t, mirrorRemovedRecord(), { settings, projects })
  assert.equal(harness.localDeletes.length, 0)
  assert.equal(harness.remote.runs.length, 0)
  await assert.rejects(
    harness.coordinator.cleanupLocalMirror("  "),
    (error) => error instanceof HandoffFailure && error.code === "INVALID_IDENTITY",
  )
  const missing = await harness.coordinator.cleanupLocalMirror("session-none")
  assert.equal(missing.status, "blocked")
  assert.equal(missing.reason.code, "CLEANUP_NOT_FOUND")
  assert.equal(harness.localDeletes.length, 0)

  const record = await harness.coordinator.cleanupLocalMirror(TARGET)
  assert.deepEqual(harness.localDeletes, [
    { localMirror: MIRROR, deleteSessions: false, force: false },
  ])
  assert.equal(record.status, "removed")
  assert.equal(record.reason, null)
  assert.equal(record.phase, "removed")
  assert.equal(record.remoteState, "removed")
  assert.equal(record.localState, "removed")
  assert.equal(record.localMirror, MIRROR)
  assert.equal(record.lastCheckedAt, 1700000000000)
  assert.equal(record.updatedAt, 1700000000000)
  assert.deepEqual(settings.calls.resolved, ["ws-mirror"])
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.cleanupCount, 0)
  const persisted = readState(harness.profileDir).records.find((entry) => entry.sessionId === TARGET)
  assert.equal(persisted.status, "removed")
  assert.equal(persisted.phase, "removed")
  assert.equal(persisted.remoteState, "removed")
  assert.equal(persisted.localState, "removed")
  assert.equal(persisted.localMirror, MIRROR)
  assert.equal(persisted.reason, null)
  assert.equal(persisted.lastCheckedAt, 1700000000000)
})

test("cleanupLocalMirror refuses every unsafe precondition without deleting the mirror", async (t) => {
  const settings = () => makeSettings({ localMirrorCleanup: true })
  const cases = [
    {
      name: "kept worktree",
      overrides: mirrorRemovedRecord({ keep: true }),
      options: { settings: settings() },
      keep: true,
      code: "CLEANUP_KEPT",
    },
    {
      name: "active Session",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), archived: [] },
      code: "CLEANUP_SESSION_ACTIVE",
    },
    {
      name: "archived phase",
      overrides: mirrorRemovedRecord({ phase: "archived" }),
      options: { settings: settings() },
      expectedPhase: "archived",
      code: "WORKTREE_NOT_REMOVED",
    },
    {
      name: "remote state present",
      overrides: mirrorRemovedRecord({ remoteState: "present" }),
      options: { settings: settings() },
      expectedRemoteState: "present",
      code: "WORKTREE_NOT_REMOVED",
    },
    {
      name: "legacy removed record without phase or state",
      overrides: { localMirror: MIRROR, sourceWorkspaceId: "ws-mirror" },
      options: { settings: settings() },
      legacy: true,
      code: "WORKTREE_NOT_REMOVED",
    },
    {
      name: "settings disabled",
      overrides: mirrorRemovedRecord(),
      options: { settings: makeSettings({ localMirrorCleanup: false }) },
      code: "LOCAL_MIRROR_CLEANUP_DISABLED",
    },
    {
      name: "settings missing",
      overrides: mirrorRemovedRecord(),
      options: {},
      code: "LOCAL_MIRROR_CLEANUP_DISABLED",
    },
    {
      name: "settings unavailable",
      overrides: mirrorRemovedRecord(),
      options: {
        settings: makeSettings(
          { localMirrorCleanup: true },
          { available: false, unavailableReason: "settings offline" },
        ),
      },
      code: "SETTINGS_UNAVAILABLE",
      message: "settings offline",
    },
    {
      name: "settings resolution failure",
      overrides: mirrorRemovedRecord(),
      options: { settings: makeSettings({}, { error: new Error("settings failed") }) },
      code: "SETTINGS_UNAVAILABLE",
    },
    {
      name: "mirror missing",
      overrides: mirrorRemovedRecord({ localMirror: null }),
      options: { settings: settings() },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "mirror unmatched",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "mirror matched more than once",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [makeProject(), makeProject()] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "mirror remote path mismatch",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [makeProject({ remotePath: "/work/other" })] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "legacy mirror entry with null machine id",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [makeProject({ machineId: null })] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "mirror entry with empty machine id",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [makeProject({ machineId: "" })] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "mirror machine mismatch",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [makeProject({ machineId: "m2" })] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "dshRemote service missing",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), noDshRemote: true },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "registered workspace path",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), workspaceList: [{ id: "ws-home", path: MIRROR }] },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "registered workspace environment directory",
      overrides: mirrorRemovedRecord(),
      options: {
        settings: settings(),
        workspaceList: [{ id: "ws-home", defaultEnvironmentId: "env-1" }],
        workspaceEnvironments: {
          async mainDirectory(id) {
            return id === "env-1" ? MIRROR : "/elsewhere"
          },
        },
      },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "another Session working in the mirror",
      overrides: mirrorRemovedRecord(),
      options: {
        settings: settings(),
        extraHeaders: [{ id: "session-other", cwd: MIRROR + "/nested" }],
      },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "terminal working in the mirror",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), terminals: [{ id: "term-1", cwd: MIRROR }] },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "unreadable terminal list",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), terminals: [], terminalsError: true },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "unavailable Session list",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), noSessionQuery: true },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "missing local mirror deletion capability",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), noDeleteLocalMirror: true },
      code: "CAPABILITY_MISSING",
    },
    {
      name: "local mirror deletion failure",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), deleteLocalMirror: "error" },
      deletes: 1,
      code: "LOCAL_MIRROR_CLEANUP_FAILED",
      message: "mirror deletion failed",
    },
  ]
  for (const entry of cases) {
    const harness = await seedRemoved(t, entry.overrides, entry.options)
    const record = await harness.coordinator.cleanupLocalMirror(TARGET)
    const expectedPhase = entry.legacy ? undefined : entry.expectedPhase ?? "removed"
    const expectedRemoteState = entry.legacy
      ? undefined
      : entry.expectedRemoteState ?? "removed"
    const expectedLocalState = entry.legacy
      ? undefined
      : entry.expectedLocalState ?? "present"
    assert.equal(record.status, "removed", entry.name)
    assert.equal(record.phase, expectedPhase, entry.name)
    assert.equal(record.remoteState, expectedRemoteState, entry.name)
    assert.equal(record.localState, expectedLocalState, entry.name)
    assert.equal(record.keep, entry.keep, entry.name)
    assert.equal(record.reason.code, entry.code, entry.name)
    if (entry.message !== undefined) {
      assert.equal(record.reason.message, entry.message, entry.name)
    }
    assert.equal(record.lastCheckedAt, 1700000000000, entry.name)
    assert.equal(record.updatedAt, 1700000000000, entry.name)
    assert.equal(harness.localDeletes.length, entry.deletes ?? 0, entry.name)
    if (entry.deletes) {
      assert.deepEqual(
        harness.localDeletes[0],
        { localMirror: MIRROR, deleteSessions: false, force: false },
        entry.name,
      )
    }
    assert.equal(harness.remote.runs.length, 0, entry.name)
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
    const persisted = readState(harness.profileDir).records.find(
      (item) => item.sessionId === TARGET,
    )
    assert.equal(persisted.status, "removed", entry.name)
    assert.equal(persisted.phase, expectedPhase, entry.name)
    assert.equal(persisted.remoteState, expectedRemoteState, entry.name)
    assert.equal(persisted.localState, expectedLocalState, entry.name)
    assert.equal(persisted.reason.code, entry.code, entry.name)
    assert.equal(persisted.lastCheckedAt, 1700000000000, entry.name)
  }
})

test("cleanupLocalMirror fails closed when the workspace registry cannot prove the mirror is unused", async (t) => {
  const cases = [
    { name: "missing registry", options: { noWorkspaceRegistry: true } },
    { name: "unreadable registry", options: { workspaceListError: true } },
    { name: "registry without a list capability", options: {}, mutate: (harness) => {
      harness.services.workspaceRegistry.list = undefined
    } },
  ]
  for (const entry of cases) {
    const harness = await seedRemoved(t, mirrorRemovedRecord(), {
      settings: makeSettings({ localMirrorCleanup: true }),
      ...entry.options,
    })
    entry.mutate?.(harness)
    const record = await harness.coordinator.cleanupLocalMirror(TARGET)
    assert.equal(record.status, "removed", entry.name)
    assert.equal(record.localState, "present", entry.name)
    assert.equal(record.reason.code, "CAPABILITY_MISSING", entry.name)
    assert.equal(harness.localDeletes.length, 0, entry.name)
    assert.equal(harness.remote.runs.length, 0, entry.name)
    const persisted = readState(harness.profileDir).records[0]
    assert.equal(persisted.status, "removed", entry.name)
    assert.equal(persisted.localState, "present", entry.name)
    assert.equal(persisted.reason.code, "CAPABILITY_MISSING", entry.name)
  }
})

test("no blank cleanup record is persisted for an archived Session without a verified worktree target", async (t) => {
  const cases = [
    { name: "unbound Session", options: { projects: [] } },
    { name: "Session without a cwd", options: { targetCwd: null } },
  ]
  for (const entry of cases) {
    const harness = await makeHarness({
      settings: makeSettings({ archiveCleanup: false }),
      ...entry.options,
    })
    t.after(harness.cleanupDir)
    await harness.archive()
    await settle(30)
    assert.equal(harness.coordinator.get(TARGET), undefined, entry.name)
    assert.equal(
      fs.existsSync(path.join(harness.profileDir, "dsh-remote-worktree", "cleanup.json")),
      false,
      entry.name,
    )
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
    assert.equal(harness.remote.runs.length, 0, entry.name)
    assert.equal(
      harness.remote.world.worktrees.some((item) => item.path === WORKTREE),
      true,
      entry.name,
    )
  }
})

test("archive target resolution failures do not persist a record for an arbitrary archived Session", async (t) => {
  const cases = [
    { name: "CAPABILITY_MISSING", options: { noDshRemote: true } },
    {
      name: "ALIAS_UNUSABLE",
      options: { projects: [makeProject({ alias: "" })] },
    },
    {
      name: "SOURCE_AMBIGUOUS",
      options: { projects: [makeProject(), makeProject()] },
    },
    {
      name: "REMOTE_PATH_UNUSABLE",
      options: { projects: [makeProject({ remotePath: "relative/worktree" })] },
    },
    {
      name: "listRemoteProjects throws",
      options: {
        projects: () => {
          throw new Error("projects offline")
        },
      },
    },
  ]
  for (const entry of cases) {
    const harness = await makeHarness(entry.options)
    t.after(harness.cleanupDir)
    await harness.archive()
    await harness.settle(30)
    assert.equal(harness.coordinator.get(TARGET), undefined, entry.name)
    assert.equal(
      fs.existsSync(path.join(harness.profileDir, "dsh-remote-worktree", "cleanup.json")),
      false,
      entry.name,
    )
    assert.equal(harness.remote.runs.length, 0, entry.name)
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
  }
})

test("archive target resolution failure still blocks an existing record with a worktree identity", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: "",
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "dirty" },
      attempts: 1,
      updatedAt: 1600000000000,
      phase: "active",
      remoteState: "present",
      localState: "unknown",
    },
  ])
  const harness = await makeHarness({ profileDir, noDshRemote: true })
  t.after(harness.cleanupDir)
  await harness.archive()
  const blocked = await waitFor(exists(harness, TARGET, "blocked"), "existing record blocked")
  assert.equal(blocked.reason.code, "CAPABILITY_MISSING")
  assert.equal(blocked.repository, REPO)
  assert.equal(blocked.branch, BRANCH)
  assert.equal(blocked.phase, "archived")
  assert.equal(harness.remote.runs.length, 0)
  await waitFor(persistedStatus(harness, "blocked"), "blocked persisted")
})

test("legacy blank cleanup records are marked not-applicable so they do not count toward space", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: "",
      worktreePath: "",
      branch: "",
      sourceSessionId: "",
      machineId: null,
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "dirty" },
      attempts: 1,
      updatedAt: 1600000000000,
    },
    {
      version: 1,
      sessionId: "session-legacy-removed",
      repository: "",
      worktreePath: "",
      branch: "",
      sourceSessionId: "",
      machineId: null,
      status: "removed",
      reason: null,
      attempts: 1,
      updatedAt: 1600000000000,
      phase: "removed",
      remoteState: "removed",
      localState: "removed",
    },
  ])
  const harness = await makeHarness({ profileDir, prime: false })
  t.after(harness.cleanupDir)
  const blank = harness.coordinator.get(TARGET)
  assert.ok(blank)
  assert.equal(blank.remoteState, "not-applicable")
  assert.equal(blank.localState, "not-applicable")
  const removed = harness.coordinator.get("session-legacy-removed")
  assert.ok(removed)
  assert.equal(removed.remoteState, "removed")
  assert.equal(removed.localState, "removed")
})

test("a reconnect retry resolves archiveCleanup before touching a pending worktree", async (t) => {
  const raw = { archiveCleanup: true }
  const settings = makeSettings(raw)
  const harness = await makeHarness({ offline: true, settings, workspaceId: "ws-b3" })
  t.after(harness.cleanupDir)
  await harness.archive()
  const pending = await waitFor(exists(harness, TARGET, "pending"), "pending record")
  assert.equal(pending.phase, "archived")
  await waitFor(() => harness.control.closed >= 1, "first attempt finished")
  await waitFor(persistedStatus(harness, "pending"), "pending persisted")
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), true)

  raw.archiveCleanup = false
  harness.control.offline = false
  await harness.emitStatus()
  const retained = await waitFor(
    () => {
      const record = harness.coordinator.get(TARGET)
      return record && record.status === "retained" && record.reason?.code === "ARCHIVE_CLEANUP_DISABLED"
        ? record
        : undefined
    },
    "retained after disabling archive cleanup",
  )
  assert.equal(retained.phase, "archived")
  assert.equal(retained.attempts, 1)
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), true)
  assert.deepEqual(settings.calls.resolved, ["ws-b3", "ws-b3"])
  await waitFor(
    () => {
      const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
      return persisted?.status === "retained" && persisted?.reason?.code === "ARCHIVE_CLEANUP_DISABLED"
    },
    "retained persisted",
  )
  const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(persisted.phase, "archived")
})

test("startup retry resolves archiveCleanup before deleting a pending worktree", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    {
      version: 1,
      sessionId: TARGET,
      repository: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      sourceSessionId: SOURCE,
      machineId: MACHINE,
      status: "pending",
      reason: { code: "REMOTE_COMMAND_FAILED", message: "network unreachable" },
      attempts: 1,
      updatedAt: 1600000000000,
      execution: { provider: "dsh-remote" },
      provider: "dsh-remote",
    },
  ])
  const settings = makeSettings({ archiveCleanup: false })
  const harness = await makeHarness({ profileDir, prime: false, settings, workspaceId: "ws-start" })
  t.after(harness.cleanupDir)
  const retained = await waitFor(
    () => {
      const record = harness.coordinator.get(TARGET)
      return record && record.status === "retained" && record.reason?.code === "ARCHIVE_CLEANUP_DISABLED"
        ? record
        : undefined
    },
    "startup retry retained with archive cleanup disabled",
  )
  assert.equal(retained.phase, "archived")
  assert.equal(retained.archivedAt, 1700000000000)
  assert.equal(retained.attempts, 1)
  assert.deepEqual(settings.calls.resolved, ["ws-start"])
  assert.equal(harness.remote.world.cleanupCount, 0)
  assert.equal(harness.remote.runs.length, 0)
  await waitFor(
    () => {
      const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
      return persisted?.status === "retained" && persisted?.reason?.code === "ARCHIVE_CLEANUP_DISABLED"
    },
    "startup retry retained persisted",
  )
  const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(persisted.phase, "archived")
})

test("manual cleanup normalizes padded machine identities", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    removedRecord({
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "dirty" },
      machineId: " m1 ",
      phase: "archived",
      archivedAt: 1700000000000,
      remoteState: "present",
      localState: "present",
      localMirror: MIRROR,
    }),
  ])
  const harness = await makeHarness({ profileDir })
  t.after(harness.cleanupDir)
  const record = await harness.coordinator.cleanup(TARGET)
  assert.equal(record.status, "removed")
  assert.equal(record.phase, "removed")
  assert.equal(record.remoteState, "removed")
  assert.equal(harness.remote.world.cleanupCount, 1)
  assert.equal(harness.remote.world.worktrees.some((item) => item.path === WORKTREE), false)
})

test("cleanupLocalMirror matches machine identities with surrounding whitespace", async (t) => {
  const harness = await seedRemoved(t, mirrorRemovedRecord({ machineId: " m1 " }), {
    settings: makeSettings({ localMirrorCleanup: true }),
    projects: [makeProject({ machineId: "m1" })],
  })
  const record = await harness.coordinator.cleanupLocalMirror(TARGET)
  assert.equal(record.status, "removed")
  assert.equal(record.localState, "removed")
  assert.equal(record.reason, null)
  assert.equal(harness.localDeletes.length, 1)
  assert.deepEqual(harness.localDeletes[0], {
    localMirror: MIRROR,
    deleteSessions: false,
    force: false,
  })
})

test("cleanupLocalMirror refuses when deleteRemoteWorkspace reports the mirror was not removed", async (t) => {
  const cases = [
    {
      name: "removedMirror false",
      result: { ok: true, removedMirror: false },
      localState: "present",
      reason: "LOCAL_MIRROR_CLEANUP_FAILED",
    },
    {
      name: "removedMirror true",
      result: { ok: true, removedMirror: true },
      localState: "removed",
      reason: null,
    },
  ]
  for (const entry of cases) {
    const harness = await seedRemoved(t, mirrorRemovedRecord(), {
      settings: makeSettings({ localMirrorCleanup: true }),
      deleteLocalMirror: () => entry.result,
    })
    const record = await harness.coordinator.cleanupLocalMirror(TARGET)
    assert.equal(harness.localDeletes.length, 1, entry.name)
    assert.deepEqual(
      harness.localDeletes[0],
      { localMirror: MIRROR, deleteSessions: false, force: false },
      entry.name,
    )
    assert.equal(record.status, "removed", entry.name)
    assert.equal(record.phase, "removed", entry.name)
    assert.equal(record.remoteState, "removed", entry.name)
    assert.equal(record.localState, entry.localState, entry.name)
    assert.equal(record.reason === null ? null : record.reason.code, entry.reason, entry.name)
    assert.equal(harness.remote.runs.length, 0, entry.name)
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
    const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
    assert.equal(persisted.status, "removed", entry.name)
    assert.equal(persisted.phase, "removed", entry.name)
    assert.equal(persisted.remoteState, "removed", entry.name)
    assert.equal(persisted.localState, entry.localState, entry.name)
    assert.equal(persisted.reason === null ? null : persisted.reason.code, entry.reason, entry.name)
  }
})

test("cleanupLocalMirror auto mode needs a positive quota and stays independent of the manual switch", async (t) => {
  const projects = [
    makeProject(),
    makeProject({ dir: "/mirror/other", remotePath: "/work/other", machineId: "m2" }),
  ]
  const autoSettings = makeSettings({ archiveCleanup: false, localMirrorCleanup: false, localMirrorQuotaGiB: 1 })
  const auto = await seedRemoved(t, mirrorRemovedRecord(), { settings: autoSettings, projects })
  const removed = await auto.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  assert.equal(removed.localState, "removed")
  assert.equal(removed.reason, null)
  assert.equal(removed.status, "removed")
  assert.equal(auto.localDeletes.length, 1)
  assert.deepEqual(auto.localDeletes[0], { localMirror: MIRROR, deleteSessions: false, force: false })
  assert.deepEqual(autoSettings.calls.resolved, ["ws-mirror"])
  const autoPersisted = readState(auto.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(autoPersisted.localState, "removed")

  const manualSettings = makeSettings({ archiveCleanup: false, localMirrorCleanup: false, localMirrorQuotaGiB: 1 })
  const manual = await seedRemoved(t, mirrorRemovedRecord(), { settings: manualSettings, projects })
  const blocked = await manual.coordinator.cleanupLocalMirror(TARGET)
  assert.equal(blocked.localState, "present")
  assert.equal(blocked.reason.code, "LOCAL_MIRROR_CLEANUP_DISABLED")
  assert.equal(manual.localDeletes.length, 0)

  const manualOnlySettings = makeSettings({ archiveCleanup: false, localMirrorCleanup: true, localMirrorQuotaGiB: 0 })
  const manualOnly = await seedRemoved(t, mirrorRemovedRecord(), { settings: manualOnlySettings, projects })
  const manualRemoved = await manualOnly.coordinator.cleanupLocalMirror(TARGET)
  assert.equal(manualRemoved.localState, "removed")
  assert.equal(manualOnly.localDeletes.length, 1)

  const autoBlockedSettings = makeSettings({ archiveCleanup: false, localMirrorCleanup: true, localMirrorQuotaGiB: 0 })
  const autoBlocked = await seedRemoved(t, mirrorRemovedRecord(), { settings: autoBlockedSettings, projects })
  const autoOutcome = await autoBlocked.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  assert.equal(autoOutcome.localState, "present")
  assert.equal(autoOutcome.reason.code, "LOCAL_MIRROR_QUOTA_DISABLED")
  assert.equal(
    autoOutcome.reason.message,
    "Automatic local mirror cleanup is disabled by the effective local mirror quota; the mirror was left in place.",
  )
  assert.equal(autoBlocked.localDeletes.length, 0)
})

test("cleanupLocalMirror auto mode reports quota-disabled and settings failures without deleting the mirror", async (t) => {
  const cases = [
    {
      name: "quota zero",
      options: { settings: makeSettings({ localMirrorQuotaGiB: 0 }), projects: [makeProject()] },
      code: "LOCAL_MIRROR_QUOTA_DISABLED",
    },
    {
      name: "quota missing",
      options: { settings: makeSettings({ localMirrorQuotaGiB: undefined }), projects: [makeProject()] },
      code: "LOCAL_MIRROR_QUOTA_DISABLED",
    },
    {
      name: "quota fractional",
      options: { settings: makeSettings({ localMirrorQuotaGiB: 0.5 }), projects: [makeProject()] },
      code: "LOCAL_MIRROR_QUOTA_DISABLED",
    },
    {
      name: "settings missing",
      options: { projects: [makeProject()] },
      code: "LOCAL_MIRROR_QUOTA_DISABLED",
    },
    {
      name: "settings unavailable",
      options: {
        settings: makeSettings(
          { localMirrorQuotaGiB: 1 },
          { available: false, unavailableReason: "settings offline" },
        ),
        projects: [makeProject()],
      },
      code: "SETTINGS_UNAVAILABLE",
      message: "settings offline",
    },
    {
      name: "settings resolution failure",
      options: { settings: makeSettings({}, { error: new Error("settings failed") }), projects: [makeProject()] },
      code: "SETTINGS_UNAVAILABLE",
      message: "The worktree settings are unavailable; the worktree was left in place.",
    },
    {
      name: "settings handoff failure",
      options: {
        settings: makeSettings({}, { error: new HandoffFailure("SETTINGS_INVALID", "invalid settings file") }),
        projects: [makeProject()],
      },
      code: "SETTINGS_INVALID",
      message: "invalid settings file",
    },
  ]
  for (const entry of cases) {
    const harness = await seedRemoved(t, mirrorRemovedRecord(), entry.options)
    const record = await harness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
    assert.equal(record.status, "removed", entry.name)
    assert.equal(record.localState, "present", entry.name)
    assert.equal(record.reason.code, entry.code, entry.name)
    if (entry.message !== undefined) {
      assert.equal(record.reason.message, entry.message, entry.name)
    }
    assert.equal(record.lastCheckedAt, 1700000000000, entry.name)
    assert.equal(record.updatedAt, 1700000000000, entry.name)
    assert.equal(harness.localDeletes.length, 0, entry.name)
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
    const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
    assert.equal(persisted.localState, "present", entry.name)
    assert.equal(persisted.reason.code, entry.code, entry.name)
  }
})

test("cleanupLocalMirror auto mode keeps every safety gate", async (t) => {
  const settings = () => makeSettings({ localMirrorQuotaGiB: 1, localMirrorCleanup: false })
  const cases = [
    {
      name: "kept worktree",
      overrides: mirrorRemovedRecord({ keep: true }),
      options: { settings: settings() },
      code: "CLEANUP_KEPT",
    },
    {
      name: "active Session",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), archived: [] },
      code: "CLEANUP_SESSION_ACTIVE",
    },
    {
      name: "archived phase",
      overrides: mirrorRemovedRecord({ phase: "archived" }),
      options: { settings: settings() },
      code: "WORKTREE_NOT_REMOVED",
    },
    {
      name: "remote state present",
      overrides: mirrorRemovedRecord({ remoteState: "present" }),
      options: { settings: settings() },
      code: "WORKTREE_NOT_REMOVED",
    },
    {
      name: "mirror missing",
      overrides: mirrorRemovedRecord({ localMirror: null }),
      options: { settings: settings() },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "mirror unmatched",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), projects: [makeProject({ dir: "/mirror/other" })] },
      code: "CLEANUP_MIRROR_UNAVAILABLE",
    },
    {
      name: "registered workspace path",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), workspaceList: [{ id: "ws-home", path: MIRROR }] },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "terminal working in the mirror",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), terminals: [{ id: "term-1", cwd: MIRROR }] },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "another Session working in the mirror",
      overrides: mirrorRemovedRecord(),
      options: {
        settings: settings(),
        extraHeaders: [{ id: "session-other", cwd: MIRROR + "/nested" }],
      },
      code: "LOCAL_MIRROR_IN_USE",
    },
    {
      name: "missing local mirror deletion capability",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), noDeleteLocalMirror: true },
      code: "CAPABILITY_MISSING",
    },
    {
      name: "local mirror deletion failure",
      overrides: mirrorRemovedRecord(),
      options: { settings: settings(), deleteLocalMirror: "error" },
      deletes: 1,
      code: "LOCAL_MIRROR_CLEANUP_FAILED",
      message: "mirror deletion failed",
    },
  ]
  for (const entry of cases) {
    const harness = await seedRemoved(t, entry.overrides, entry.options)
    const record = await harness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
    assert.equal(record.status, "removed", entry.name)
    assert.equal(record.localState, "present", entry.name)
    assert.equal(record.reason.code, entry.code, entry.name)
    if (entry.message !== undefined) {
      assert.equal(record.reason.message, entry.message, entry.name)
    }
    assert.equal(record.keep, entry.overrides.keep, entry.name)
    assert.equal(harness.localDeletes.length, entry.deletes ?? 0, entry.name)
    assert.equal(harness.remote.world.cleanupCount, 0, entry.name)
    const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
    assert.equal(persisted.localState, "present", entry.name)
    assert.equal(persisted.reason.code, entry.code, entry.name)
  }
})

test("cleanupLocalMirror auto mode never triggers the local mirror quota notifier", async (t) => {
  const settings = makeSettings({ archiveCleanup: false, localMirrorQuotaGiB: 1 })
  const harness = await seedRemoved(t, mirrorRemovedRecord(), {
    settings,
    projects: [makeProject()],
  })
  const calls = []
  harness.coordinator.setLocalMirrorQuotaEnforcer((scope) => {
    calls.push(scope)
  })
  const record = await harness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  assert.equal(record.localState, "removed")
  assert.equal(harness.localDeletes.length, 1)
  await settle()
  assert.deepEqual(calls, [])
  const blockedHarness = await seedRemoved(t, mirrorRemovedRecord(), {
    settings: makeSettings({ archiveCleanup: false, localMirrorQuotaGiB: 0 }),
    projects: [makeProject()],
  })
  blockedHarness.coordinator.setLocalMirrorQuotaEnforcer((scope) => {
    calls.push(scope)
  })
  const blocked = await blockedHarness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  assert.equal(blocked.reason.code, "LOCAL_MIRROR_QUOTA_DISABLED")
  await settle()
  assert.deepEqual(calls, [])
})

test("the local mirror quota notifier fires after archive, removal confirmation and manual cleanup, dedupes in flight, and swallows errors", async (t) => {
  const harness = await makeHarness({
    offline: true,
    workspaceId: "ws-local-quota",
    settings: makeSettings({ localMirrorQuotaGiB: 1 }),
  })
  t.after(harness.cleanupDir)
  const calls = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  harness.coordinator.setLocalMirrorQuotaEnforcer((scope) => {
    calls.push(scope)
    if (calls.length === 1) throw new Error("sync local quota failure")
    if (calls.length === 2) return Promise.reject(new Error("async local quota failure"))
    return gate
  })
  await harness.archive()
  const pending = await waitFor(exists(harness, TARGET, "pending"), "pending archived record")
  await waitFor(() => calls.length >= 2, "local mirror quota notifier after archive attempt")
  assert.equal(pending.sourceWorkspaceId, "ws-local-quota")
  assert.deepEqual(calls.slice(0, 2), [null, "ws-local-quota"])

  harness.control.offline = false
  await harness.emitStatus()
  const removed = await waitFor(exists(harness, TARGET, "removed"), "removed after reconnect")
  await waitFor(() => calls.length >= 3, "local mirror quota notifier after removal confirmation")
  assert.equal(removed.phase, "removed")
  assert.equal(removed.remoteState, "removed")
  assert.equal(calls.includes(null), true)
  assert.equal(calls.includes("ws-local-quota"), true)
  const beforeDedup = calls.length
  await harness.coordinator.cleanup(TARGET)
  assert.equal(calls.length, beforeDedup, "in-flight scopes are not notified twice")
  release()
  await settle()
  await harness.coordinator.cleanup(TARGET)
  await waitFor(() => calls.length > beforeDedup, "local mirror quota notifier after manual cleanup")
  assert.equal(calls.slice(-2).includes(null), true)
  assert.equal(calls.slice(-2).includes("ws-local-quota"), true)
  const afterManual = calls.length
  harness.coordinator.setLocalMirrorQuotaEnforcer(undefined)
  await harness.coordinator.cleanup(TARGET)
  await settle()
  assert.equal(calls.length, afterManual)
})

function sparseMirror(dirPath, bytes) {
  fs.mkdirSync(dirPath, { recursive: true })
  const file = path.join(dirPath, "blob.bin")
  fs.writeFileSync(file, "")
  if (process.platform === "win32") {
    execFileSync("fsutil", ["sparse", "setflag", file], { stdio: "ignore" })
  }
  fs.truncateSync(file, bytes)
  return dirPath
}

test("cleanupLocalMirror serializes concurrent manual and auto calls and keeps concurrent field updates", async (t) => {
  const gate = makeGate()
  let deleteCalls = 0
  const settings = makeSettings({ archiveCleanup: false, localMirrorCleanup: true, localMirrorQuotaGiB: 1 })
  const harness = await seedRemoved(t, mirrorRemovedRecord(), {
    settings,
    projects: [makeProject()],
    deleteLocalMirror: async () => {
      deleteCalls += 1
      if (deleteCalls > 1) throw new Error("the local mirror was deleted twice")
      await gate.promise
      return { ok: true }
    },
  })
  const manualCall = harness.coordinator.cleanupLocalMirror(TARGET)
  const autoCall = harness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  await waitFor(() => harness.localDeletes.length === 1, "the gated local mirror deletion")
  await settle()
  assert.equal(harness.localDeletes.length, 1)
  assert.equal(deleteCalls, 1)
  assert.equal(await harness.coordinator.dismiss(TARGET), true)
  assert.equal(harness.coordinator.get(TARGET).noticeDismissed, true)
  gate.resolve()
  const [manual, auto] = await Promise.all([manualCall, autoCall])
  assert.equal(deleteCalls, 1)
  assert.equal(harness.localDeletes.length, 1)
  for (const record of [manual, auto]) {
    assert.equal(record.status, "removed")
    assert.equal(record.phase, "removed")
    assert.equal(record.remoteState, "removed")
    assert.equal(record.localState, "removed")
    assert.equal(record.reason, null)
    assert.equal(record.noticeDismissed, true)
    assert.equal(record.lastCheckedAt, 1700000000000)
  }
  const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(persisted.localState, "removed")
  assert.equal(persisted.reason, null)
  assert.equal(persisted.noticeDismissed, true)
})

test("cleanupLocalMirror success is not overwritten by a concurrent refused caller", async (t) => {
  const gate = makeGate()
  const settings = makeSettings({ archiveCleanup: false, localMirrorCleanup: false, localMirrorQuotaGiB: 1 })
  let deleteCalls = 0
  const harness = await seedRemoved(t, mirrorRemovedRecord(), {
    settings,
    projects: [makeProject()],
    deleteLocalMirror: async () => {
      deleteCalls += 1
      if (deleteCalls > 1) throw new Error("the local mirror was deleted twice")
      await gate.promise
      return { ok: true }
    },
  })
  const autoCall = harness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  const manualCall = harness.coordinator.cleanupLocalMirror(TARGET)
  await waitFor(() => harness.localDeletes.length === 1, "the auto local mirror deletion")
  gate.resolve()
  const [auto, manual] = await Promise.all([autoCall, manualCall])
  assert.equal(deleteCalls, 1)
  assert.equal(harness.localDeletes.length, 1)
  assert.equal(auto.localState, "removed")
  assert.equal(auto.reason, null)
  assert.equal(manual.localState, "removed")
  assert.equal(manual.reason, null)
  assert.equal(harness.coordinator.get(TARGET).localState, "removed")
  assert.equal(harness.coordinator.get(TARGET).reason, null)
  const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(persisted.localState, "removed")
  assert.equal(persisted.reason, null)

  const secondSettings = makeSettings({
    archiveCleanup: false,
    localMirrorCleanup: false,
    localMirrorQuotaGiB: 1,
  })
  const second = await seedRemoved(t, mirrorRemovedRecord(), {
    settings: secondSettings,
    projects: [makeProject()],
  })
  const refusedCall = second.coordinator.cleanupLocalMirror(TARGET)
  const succeedingCall = second.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  const [refused, succeeded] = await Promise.all([refusedCall, succeedingCall])
  assert.equal(second.localDeletes.length, 1)
  assert.equal(refused.reason.code, "LOCAL_MIRROR_CLEANUP_DISABLED")
  assert.equal(succeeded.localState, "removed")
  assert.equal(succeeded.reason, null)
  assert.equal(second.coordinator.get(TARGET).localState, "removed")
  assert.equal(second.coordinator.get(TARGET).reason, null)
  const secondPersisted = readState(second.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(secondPersisted.localState, "removed")
  assert.equal(secondPersisted.reason, null)
})

test("cleanupLocalMirror is idempotent after the mirror is removed", async (t) => {
  const settings = makeSettings({ archiveCleanup: false, localMirrorCleanup: true, localMirrorQuotaGiB: 1 })
  const harness = await seedRemoved(t, mirrorRemovedRecord(), {
    settings,
    projects: [makeProject()],
  })
  const first = await harness.coordinator.cleanupLocalMirror(TARGET)
  assert.equal(first.localState, "removed")
  assert.equal(harness.localDeletes.length, 1)
  const before = JSON.stringify(readState(harness.profileDir))
  harness.archived.delete(TARGET)
  settings.calls.resolved.length = 0
  const manualAgain = await harness.coordinator.cleanupLocalMirror(TARGET)
  const autoAgain = await harness.coordinator.cleanupLocalMirror(TARGET, { auto: true })
  assert.equal(manualAgain.localState, "removed")
  assert.equal(manualAgain.reason, null)
  assert.equal(autoAgain.localState, "removed")
  assert.equal(autoAgain.reason, null)
  assert.equal(harness.localDeletes.length, 1)
  assert.equal(settings.calls.resolved.length, 0)
  assert.equal(JSON.stringify(readState(harness.profileDir)), before)
})

test("SpaceCoordinator global and workspace local quota passes share one cleanup coordinator safely", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-space-"))
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort for a test directory */
    }
  })
  const mirrorDir = sparseMirror(path.join(root, "mirror"), 1100 * 1024 * 1024)
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cleanup-"))
  writeState(profileDir, [
    removedRecord(
      mirrorRemovedRecord({
        localMirror: mirrorDir,
        sourceWorkspaceId: "ws-scope",
        archivedAt: 100,
      }),
    ),
  ])
  const gate = makeGate()
  let deleteCalls = 0
  const settings = makeSettings({ archiveCleanup: false, localMirrorCleanup: false, localMirrorQuotaGiB: 1 })
  const harness = await makeHarness({
    profileDir,
    prime: false,
    settings,
    projects: [makeProject({ dir: mirrorDir })],
    deleteLocalMirror: async () => {
      deleteCalls += 1
      if (deleteCalls > 1) throw new Error("the local mirror was deleted twice")
      await gate.promise
      return { ok: true }
    },
  })
  t.after(harness.cleanupDir)
  const space = new SpaceCoordinator({
    ctx: harness.ctx,
    settings,
    cleanup: harness.coordinator,
    now: () => 1700000000000,
  })
  let cleanupEntries = 0
  let markSecondEntry
  const secondEntry = new Promise((resolve) => {
    markSecondEntry = resolve
  })
  const originalCleanupLocalMirror = harness.coordinator.cleanupLocalMirror
  harness.coordinator.cleanupLocalMirror = async function (...args) {
    cleanupEntries += 1
    if (cleanupEntries === 2) markSecondEntry()
    return originalCleanupLocalMirror.apply(this, args)
  }
  t.after(() => {
    harness.coordinator.cleanupLocalMirror = originalCleanupLocalMirror
  })
  const globalPass = space.enforceLocalMirrorQuota(null)
  const workspacePass = space.enforceLocalMirrorQuota("ws-scope")
  await waitFor(() => harness.localDeletes.length === 1, "the Space local mirror deletion")
  await waitFor(() => cleanupEntries === 2, "both Space passes to enter cleanupLocalMirror")
  await secondEntry
  assert.equal(cleanupEntries, 2)
  assert.equal(harness.localDeletes.length, 1)
  gate.resolve()
  const [globalResult, workspaceResult] = await Promise.all([globalPass, workspacePass])
  assert.equal(deleteCalls, 1)
  assert.equal(harness.localDeletes.length, 1)
  assert.equal(cleanupEntries, 2)
  for (const result of [globalResult, workspaceResult]) {
    assert.equal(result.stoppedReason, "within-quota")
    assert.equal(result.retained.includes(TARGET), false)
  }
  const finalRecord = harness.coordinator.get(TARGET)
  assert.equal(finalRecord.localState, "removed")
  assert.equal(finalRecord.reason, null)
  const persisted = readState(harness.profileDir).records.find((item) => item.sessionId === TARGET)
  assert.equal(persisted.localState, "removed")
  assert.equal(persisted.reason, null)
})
