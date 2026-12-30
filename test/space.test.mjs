import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  SpaceCoordinator,
  SPACE_GIB_BYTES,
  SPACE_MEASURE_TIMEOUT_MS,
  LOCAL_MEASURE_ENTRY_LIMIT,
} from "../dist/space.js"
import { HandoffFailure } from "../dist/remote.js"

const GIB = SPACE_GIB_BYTES
const KIB_PER_GIB = 1024 * 1024
const MACHINE = "machine-1"
const REPO = "/work/demo"
const WORKSPACE = "workspace-1"
const MIRROR = "/mirror/worktree"

function worktreePath(sessionId) {
  return `${REPO}/.worktrees/${sessionId}`
}

function makeProject(worktree, machineId = MACHINE) {
  return {
    dir: `/mirror${worktree.replace(/\//g, "_")}`,
    remotePath: worktree,
    alias: "demo-host",
    host: "demo.example.org",
    port: 22,
    username: "dev",
    machineId,
  }
}

function record(overrides = {}) {
  const sessionId = overrides.sessionId ?? "s-1"
  return {
    version: 1,
    sessionId,
    repository: REPO,
    worktreePath: worktreePath(sessionId),
    branch: `rwt/${sessionId}`,
    sourceSessionId: `source-${sessionId}`,
    machineId: MACHINE,
    status: "pending",
    reason: null,
    attempts: 0,
    updatedAt: 1000,
    provider: "dsh-remote",
    keep: false,
    phase: "archived",
    archivedAt: 100,
    sourceWorkspaceId: WORKSPACE,
    localMirror: null,
    remoteState: "present",
    localState: "not-applicable",
    ...overrides,
  }
}

function makeSettings(quota, hooks = {}) {
  const store = {
    calls: [],
    async resolve(workspaceId) {
      store.calls.push(workspaceId ?? null)
      if (hooks.onResolve) return await hooks.onResolve(workspaceId, store.calls.length)
      const value = typeof quota === "function" ? quota(workspaceId, store.calls.length) : quota
      const localQuota =
        typeof hooks.localQuota === "function"
          ? hooks.localQuota(workspaceId, store.calls.length)
          : hooks.localQuota === undefined
            ? 0
            : hooks.localQuota
      return {
        settings: { quotaGiB: value, localMirrorQuotaGiB: localQuota },
        scope: workspaceId ? "workspace" : "global",
      }
    },
  }
  return store
}

function makeCleanup(records, options = {}) {
  const byId = new Map(records.map((item) => [item.sessionId, { ...item }]))
  const calls = { list: 0, cleanup: [] }
  const coordinator = {
    calls,
    records: byId,
    async list() {
      calls.list += 1
      if (options.onList) await options.onList(coordinator)
      return Array.from(byId.values()).map((item) => ({ ...item }))
    },
    async cleanup(sessionId) {
      calls.cleanup.push(sessionId)
      if (options.onCleanup) {
        const override = await options.onCleanup(sessionId, coordinator)
        if (override !== undefined) return override
      }
      const existing = byId.get(sessionId)
      if (!existing) throw new HandoffFailure("CLEANUP_NOT_FOUND", "The cleanup record does not exist.")
      if (options.retain?.has(sessionId)) {
        const retained = {
          ...existing,
          status: "retained",
          reason: { code: "CLEANUP_RETAINED", message: "kept" },
          updatedAt: existing.updatedAt + 1,
        }
        byId.set(sessionId, retained)
        return { ...retained }
      }
      const removed = {
        ...existing,
        status: "removed",
        remoteState: "removed",
        reason: null,
        updatedAt: existing.updatedAt + 1,
      }
      byId.set(sessionId, removed)
      return { ...removed }
    },
  }
  if (options.withGet !== false) {
    calls.get = 0
    coordinator.get = (sessionId) => {
      calls.get += 1
      const existing = byId.get(sessionId)
      if (!existing) return undefined
      if (options.beforeGet) options.beforeGet(sessionId, existing)
      return { ...existing }
    }
  }
  return coordinator
}

function makeCtx(projects) {
  return {
    get(name) {
      if (name !== "dshRemote") return undefined
      return {
        async listRemoteProjects() {
          return projects
        },
      }
    },
  }
}

function makeRunners(sizes, hooks = {}) {
  const created = []
  const factory = (target) => {
    const runner = {
      target,
      commands: [],
      closed: false,
      async run(command, signal) {
        runner.commands.push(command)
        if (hooks.onRun) {
          const override = await hooks.onRun({ target, command, signal, runner })
          if (override !== undefined) return override
        }
        const value = typeof sizes === "function" ? sizes(target) : sizes[target.remotePath]
        if (value === "fail") return { ok: false, stdout: "", stderr: "du: cannot access" }
        if (value === "throw") throw new Error("runner failed")
        if (value === "truncated") {
          return { ok: false, stdout: `2048\t${target.remotePath}`, stderr: "output truncated" }
        }
        if (value === "bad") return { ok: true, stdout: "garbage\n", stderr: "" }
        if (value === undefined) throw new Error(`No fake du size for ${target.remotePath}`)
        const kib = Number(value)
        if (!Number.isSafeInteger(kib) || kib < 0) throw new Error("bad fake size")
        return { ok: true, stdout: `${kib}\t${target.remotePath}\n__RWT_OK__`, stderr: "" }
      },
      async close() {
        runner.closed = true
      },
    }
    created.push(runner)
    return runner
  }
  factory.created = created
  return factory
}

function makeSpace(options) {
  const records = options.records ?? []
  const projects =
    options.projects ?? records.map((item) => makeProject(item.worktreePath, item.machineId ?? MACHINE))
  const settings = options.settings ?? makeSettings(options.quota ?? 1)
  const cleanup = options.cleanup ?? makeCleanup(records)
  const runners = options.runners ?? makeRunners(options.sizes ?? {}, options.runnerHooks)
  const coordinator = new SpaceCoordinator({
    ctx: options.ctx ?? makeCtx(projects),
    settings,
    cleanup,
    lifetime: options.lifetime ?? new AbortController().signal,
    createRunner: runners,
    now: options.now ?? (() => 4242),
    localEntryLimit: options.localEntryLimit,
  })
  return { coordinator, settings, cleanup, runners }
}

test("the space constants stay sane", () => {
  assert.equal(GIB, 1024 * 1024 * 1024)
  assert.equal(SPACE_MEASURE_TIMEOUT_MS, 30_000)
  assert.equal(LOCAL_MEASURE_ENTRY_LIMIT, 50_000)
})

test("snapshot filters by workspace, groups by machine and normalized repository, and measures both endpoints", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-space-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mirrorDir = path.join(root, "mirror")
  fs.mkdirSync(mirrorDir)
  fs.writeFileSync(path.join(mirrorDir, "a.bin"), Buffer.alloc(100))
  const first = record({
    sessionId: "s-1",
    repository: "/work/demo/",
    archivedAt: 100,
    localMirror: mirrorDir,
    localState: "present",
  })
  const second = record({
    sessionId: "s-2",
    repository: "\\\\work\\\\demo",
    phase: "active",
    archivedAt: undefined,
    localMirror: mirrorDir,
    localState: "removed",
  })
  const third = record({
    sessionId: "s-3",
    repository: "/work/other",
    machineId: "machine-2",
    sourceWorkspaceId: "workspace-2",
    worktreePath: "/work/other/.worktrees/s-3",
    archivedAt: 50,
  })
  const records = [first, second, third]
  const projects = [
    makeProject(first.worktreePath, MACHINE),
    makeProject(second.worktreePath, MACHINE),
    makeProject(third.worktreePath, "machine-2"),
  ]
  const setup = makeSpace({
    records,
    projects,
    quota: 5,
    sizes: {
      [first.worktreePath]: 1024,
      [second.worktreePath]: 2048,
      [third.worktreePath]: 512,
    },
  })
  const snapshot = await setup.coordinator.snapshot("workspace-1")
  assert.equal(snapshot.workspaceId, "workspace-1")
  assert.equal(snapshot.measuredAt, 4242)
  assert.equal(snapshot.quotaGiB, 5)
  assert.equal(snapshot.quotaBytes, 5 * GIB)
  assert.equal(snapshot.quotaEnabled, true)
  assert.equal(snapshot.settingsScope, "workspace")
  assert.deepEqual(snapshot.records.map((item) => item.sessionId), ["s-1", "s-2"])
  assert.equal(snapshot.groups.length, 1)
  const group = snapshot.groups[0]
  assert.equal(group.machineId, MACHINE)
  assert.equal(group.repository, REPO)
  assert.equal(group.workspaceId, WORKSPACE)
  assert.deepEqual(group.records.map((item) => item.sessionId), ["s-1", "s-2"])
  assert.equal(group.remoteBytes, (1024 + 2048) * 1024)
  assert.equal(group.localBytes, 100)
  assert.equal(group.complete, true)
  assert.equal(group.eligibleCount, 1)
  assert.equal(snapshot.usedBytes, (1024 + 2048) * 1024)
  assert.equal(snapshot.usedLocalBytes, 100)
  assert.equal(snapshot.remoteComplete, true)
  assert.equal(snapshot.localComplete, true)
  assert.equal(snapshot.complete, true)
  assert.equal(snapshot.overQuota, false)
  assert.deepEqual(snapshot.counts, {
    total: 2,
    active: 1,
    archived: 1,
    pending: 2,
    retained: 0,
    blocked: 0,
    removed: 0,
    eligible: 1,
  })
  const measuredFirst = snapshot.records[0]
  assert.equal(measuredFirst.repository, REPO)
  assert.equal(measuredFirst.remoteBytes, 1024 * 1024)
  assert.equal(measuredFirst.localBytes, 100)
  assert.equal(measuredFirst.eligible, true)
  assert.equal(measuredFirst.ineligibleReason, null)
  const measuredSecond = snapshot.records[1]
  assert.equal(measuredSecond.remoteBytes, 2048 * 1024)
  assert.equal(measuredSecond.localBytes, 0)
  assert.equal(measuredSecond.eligible, false)
  assert.equal(measuredSecond.ineligibleReason, "not-archived")
  assert.equal(setup.runners.created.length, 2)
  assert.equal(
    setup.runners.created[0].commands[0],
    `du -skx '/work/demo/.worktrees/s-1' && printf '__RWT_OK__'`,
  )
  assert.equal(setup.runners.created.every((runner) => runner.closed), true)

  const global = await setup.coordinator.snapshot()
  assert.equal(global.workspaceId, null)
  assert.equal(global.settingsScope, "global")
  assert.equal(global.records.length, 3)
  assert.deepEqual(global.groups.map((item) => item.machineId), ["machine-1", "machine-2"])
  assert.equal(global.usedBytes, (1024 + 2048 + 512) * 1024)
  assert.equal(global.counts.total, 3)
  assert.equal(global.counts.archived, 2)

  const empty = await setup.coordinator.snapshot("")
  assert.equal(empty.workspaceId, null)
  assert.equal(empty.records.length, 3)

  const other = await setup.coordinator.snapshot("workspace-2")
  assert.equal(other.records.length, 1)
  assert.equal(other.records[0].sessionId, "s-3")
  assert.deepEqual(setup.settings.calls, ["workspace-1", null, null, "workspace-2"])
})

test("counts summarize phases and statuses with a recent measurement time", async () => {
  const records = [
    record({ sessionId: "s-1", phase: "active", status: "pending", archivedAt: undefined, remoteState: "not-applicable" }),
    record({ sessionId: "s-2", phase: "archived", status: "retained", remoteState: "not-applicable" }),
    record({ sessionId: "s-3", phase: "archived", status: "blocked", remoteState: "not-applicable" }),
    record({ sessionId: "s-4", phase: "removed", status: "removed", remoteState: "removed" }),
  ]
  const setup = makeSpace({ records, quota: 3, now: () => 7777 })
  const snapshot = await setup.coordinator.snapshot()
  assert.equal(snapshot.measuredAt, 7777)
  assert.equal(snapshot.workspaceId, null)
  assert.equal(snapshot.settingsScope, "global")
  assert.equal(snapshot.quotaGiB, 3)
  assert.equal(snapshot.quotaBytes, 3 * GIB)
  assert.equal(snapshot.remoteComplete, true)
  assert.equal(snapshot.complete, true)
  assert.equal(snapshot.usedBytes, 0)
  assert.equal(snapshot.overQuota, false)
  assert.deepEqual(snapshot.counts, {
    total: 4,
    active: 1,
    archived: 2,
    pending: 1,
    retained: 1,
    blocked: 1,
    removed: 1,
    eligible: 0,
  })
})

test("quota 0 disables the quota and performs no removals", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
  ]
  const setup = makeSpace({
    records,
    quota: 0,
    sizes: { [records[0].worktreePath]: 2 * KIB_PER_GIB, [records[1].worktreePath]: 2 * KIB_PER_GIB },
  })
  const snapshot = await setup.coordinator.snapshot()
  assert.equal(snapshot.quotaEnabled, false)
  assert.equal(snapshot.quotaBytes, 0)
  assert.equal(snapshot.overQuota, false)
  const result = await setup.coordinator.enforceQuota()
  assert.equal(result.stoppedReason, "quota-disabled")
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ["s-1", "s-2"])
  assert.deepEqual(setup.cleanup.calls.cleanup, [])
  assert.equal(setup.cleanup.calls.list, 2)
})

test("a snapshot within quota retains every worktree", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
  ]
  const setup = makeSpace({
    records,
    quota: 2,
    sizes: { [records[0].worktreePath]: 512 * 1024, [records[1].worktreePath]: 512 * 1024 },
  })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.equal(result.snapshot.overQuota, false)
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ["s-1", "s-2"])
  assert.deepEqual(setup.cleanup.calls.cleanup, [])
})

test("oldest archivedAt goes first, sessionId breaks ties, and removal stops once within quota", async () => {
  const records = [
    record({ sessionId: "s-d", archivedAt: 300 }),
    record({ sessionId: "s-b", archivedAt: 200 }),
    record({ sessionId: "s-a", archivedAt: 200 }),
    record({ sessionId: "s-c", archivedAt: 100 }),
  ]
  const sizes = {}
  for (const item of records) sizes[item.worktreePath] = 400_000
  const setup = makeSpace({ records, quota: 1, sizes })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-c", "s-a"])
  assert.deepEqual(result.retained, ["s-b", "s-d"])
  assert.deepEqual(setup.cleanup.calls.cleanup, ["s-c", "s-a"])
  assert.equal(setup.cleanup.calls.get, 2)
  assert.equal(setup.settings.calls.length, 3)
})

test("kept, active, removed, unverified-state and ineligible records are skipped while an eligible one is removed", async () => {
  const records = [
    record({ sessionId: "s-keep", archivedAt: 1, keep: true }),
    record({ sessionId: "s-active", archivedAt: 2, phase: "active" }),
    record({ sessionId: "s-removed", archivedAt: 3, status: "removed", remoteState: "removed" }),
    record({ sessionId: "s-unknown", archivedAt: 4, remoteState: "unknown" }),
    record({ sessionId: "s-sel", archivedAt: 10 }),
  ]
  const setup = makeSpace({
    records,
    quota: 1,
    sizes: {
      [records[0].worktreePath]: 1024,
      [records[1].worktreePath]: 1024,
      [records[3].worktreePath]: 1024,
      [records[4].worktreePath]: KIB_PER_GIB + 1024,
    },
    projects: records
      .filter((item) => item.sessionId !== "s-removed")
      .map((item) => makeProject(item.worktreePath, MACHINE)),
  })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-sel"])
  assert.deepEqual(result.retained, [])
  assert.deepEqual(setup.cleanup.calls.cleanup, ["s-sel"])
  const byId = new Map(result.snapshot.records.map((item) => [item.sessionId, item]))
  assert.equal(byId.get("s-keep").ineligibleReason, "kept")
  assert.equal(byId.get("s-active").ineligibleReason, "not-archived")
  assert.equal(byId.get("s-removed").ineligibleReason, "already-removed")
  assert.equal(byId.get("s-removed").remoteBytes, 0)
  assert.equal(byId.get("s-unknown").ineligibleReason, "remote-not-present")
  assert.equal(byId.get("s-unknown").remoteBytes, 0)
  assert.equal(byId.get("s-sel").eligible, true)
  assert.equal(byId.get("s-sel").ineligibleReason, null)
  assert.equal(result.snapshot.counts.eligible, 1)
  assert.deepEqual(
    setup.runners.created.map((runner) => runner.target.remotePath).sort(),
    [
      "/work/demo/.worktrees/s-active",
      "/work/demo/.worktrees/s-keep",
      "/work/demo/.worktrees/s-sel",
    ].sort(),
  )
})

test("empty, relative, machine-less and unverified targets count as zero instead of poisoning the quota", async () => {
  const validSize = KIB_PER_GIB + 1024
  const records = [
    record({ sessionId: "s-valid", archivedAt: 1 }),
    record({ sessionId: "s-empty-path", archivedAt: 2, worktreePath: "" }),
    record({ sessionId: "s-blank-path", archivedAt: 3, worktreePath: "   " }),
    record({ sessionId: "s-relative", archivedAt: 4, worktreePath: "work/demo" }),
    record({ sessionId: "s-empty-machine", archivedAt: 5, machineId: "" }),
    record({ sessionId: "s-unknown-state", archivedAt: 6, remoteState: "unknown" }),
    record({ sessionId: "s-absent-state", archivedAt: 7, remoteState: undefined }),
  ]
  const setup = makeSpace({
    records,
    quota: 1,
    projects: [makeProject(records[0].worktreePath)],
    sizes: { [records[0].worktreePath]: validSize },
  })
  const snapshot = await setup.coordinator.snapshot("workspace-1")
  assert.equal(snapshot.remoteComplete, true)
  assert.equal(snapshot.localComplete, true)
  assert.equal(snapshot.complete, true)
  assert.equal(snapshot.usedBytes, validSize * 1024)
  assert.equal(snapshot.overQuota, true)
  const byId = new Map(snapshot.records.map((item) => [item.sessionId, item]))
  assert.equal(byId.get("s-valid").eligible, true)
  assert.equal(byId.get("s-valid").remoteBytes, validSize * 1024)
  for (const id of [
    "s-empty-path",
    "s-blank-path",
    "s-relative",
    "s-empty-machine",
    "s-unknown-state",
    "s-absent-state",
  ]) {
    assert.equal(byId.get(id).remoteBytes, 0, id)
    assert.equal(byId.get(id).eligible, false, id)
    assert.equal(byId.get(id).ineligibleReason, "remote-not-present", id)
  }
  assert.equal(setup.runners.created.length, 1)
  assert.equal(setup.runners.created[0].target.remotePath, records[0].worktreePath)
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-valid"])
  assert.deepEqual(result.retained, [])
  assert.deepEqual(setup.cleanup.calls.cleanup, ["s-valid"])
})

test("global groups separate records from different source workspaces with the same machine and repository", async () => {
  const first = record({ sessionId: "s-a", sourceWorkspaceId: "workspace-1", archivedAt: 1 })
  const second = record({
    sessionId: "s-b",
    sourceWorkspaceId: "workspace-2",
    repository: `${REPO}/`,
    archivedAt: 2,
  })
  const third = record({
    sessionId: "s-c",
    sourceWorkspaceId: "workspace-1",
    repository: "\\\\work\\\\demo",
    archivedAt: 3,
  })
  const setup = makeSpace({
    records: [first, second, third],
    quota: 10,
    sizes: { [first.worktreePath]: 1024, [second.worktreePath]: 2048, [third.worktreePath]: 4096 },
  })
  const snapshot = await setup.coordinator.snapshot()
  assert.equal(snapshot.workspaceId, null)
  assert.equal(snapshot.records.length, 3)
  assert.equal(snapshot.groups.length, 2)
  const byWorkspace = new Map(snapshot.groups.map((item) => [item.workspaceId, item]))
  assert.deepEqual(Array.from(byWorkspace.keys()).sort(), ["workspace-1", "workspace-2"])
  const one = byWorkspace.get("workspace-1")
  assert.equal(one.machineId, MACHINE)
  assert.equal(one.repository, REPO)
  assert.deepEqual(one.records.map((item) => item.sessionId), ["s-a", "s-c"])
  assert.equal(one.remoteBytes, (1024 + 4096) * 1024)
  assert.equal(one.complete, true)
  assert.equal(one.eligibleCount, 2)
  const two = byWorkspace.get("workspace-2")
  assert.equal(two.machineId, MACHINE)
  assert.equal(two.repository, REPO)
  assert.deepEqual(two.records.map((item) => item.sessionId), ["s-b"])
  assert.equal(two.remoteBytes, 2048 * 1024)
  assert.equal(two.eligibleCount, 1)
  assert.equal(snapshot.usedBytes, (1024 + 2048 + 4096) * 1024)

  const scoped = await setup.coordinator.snapshot("workspace-1")
  assert.equal(scoped.groups.length, 1)
  assert.equal(scoped.groups[0].workspaceId, "workspace-1")
  assert.deepEqual(scoped.groups[0].records.map((item) => item.sessionId), ["s-a", "s-c"])
})

test("restored and still-active records are measured but never auto-removed", async () => {
  const records = [
    record({ sessionId: "s-restored", phase: "active", archivedAt: undefined, status: "retained" }),
    record({ sessionId: "s-active", phase: "active", archivedAt: 50, status: "pending" }),
    record({ sessionId: "s-archived", phase: "archived", archivedAt: 10, status: "pending" }),
  ]
  const setup = makeSpace({
    records,
    quota: 1,
    sizes: {
      [records[0].worktreePath]: 300_000,
      [records[1].worktreePath]: 300_000,
      [records[2].worktreePath]: 800_000,
    },
  })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-archived"])
  assert.deepEqual(result.retained, [])
  assert.deepEqual(setup.cleanup.calls.cleanup, ["s-archived"])
  assert.equal(setup.runners.created.length, 3)
  const byId = new Map(result.snapshot.records.map((item) => [item.sessionId, item]))
  assert.equal(byId.get("s-restored").remoteBytes, 300_000 * 1024)
  assert.equal(byId.get("s-restored").eligible, false)
  assert.equal(byId.get("s-restored").ineligibleReason, "not-archived")
  assert.equal(byId.get("s-active").eligible, false)
  assert.equal(byId.get("s-active").ineligibleReason, "not-archived")
  assert.equal(byId.get("s-archived").eligible, true)

  const racedItem = record({ sessionId: "s-raced", archivedAt: 1 })
  const racedCleanup = makeCleanup([racedItem], {
    beforeGet(_sessionId, existing) {
      existing.phase = "active"
      existing.archivedAt = undefined
    },
  })
  const raced = makeSpace({
    records: [racedItem],
    quota: 1,
    sizes: { [racedItem.worktreePath]: KIB_PER_GIB + 1024 },
    cleanup: racedCleanup,
  })
  const racedResult = await raced.coordinator.enforceQuota("workspace-1")
  assert.equal(racedResult.stoppedReason, "no-candidates")
  assert.deepEqual(racedResult.removed, [])
  assert.deepEqual(racedResult.retained, ["s-raced"])
  assert.deepEqual(racedCleanup.calls.cleanup, [])
})

test("an unknown remote size makes the measurement incomplete and blocks enforcement", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
  ]
  const setup = makeSpace({
    records,
    quota: 1,
    sizes: { [records[0].worktreePath]: 600_000, [records[1].worktreePath]: "fail" },
  })
  const snapshot = await setup.coordinator.snapshot("workspace-1")
  assert.equal(snapshot.remoteComplete, false)
  assert.equal(snapshot.complete, false)
  assert.equal(snapshot.overQuota, false)
  assert.equal(snapshot.usedBytes, 600_000 * 1024)
  assert.equal(snapshot.records[1].remoteBytes, null)
  assert.equal(snapshot.records[1].ineligibleReason, "size-unknown")
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "incomplete-measurement")
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ["s-1"])
  assert.deepEqual(setup.cleanup.calls.cleanup, [])
})

test("a local measurement failure or linked mirror never blocks remote quota enforcement and the local mirror survives", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-space-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const realMirror = path.join(root, "mirror")
  fs.mkdirSync(realMirror)
  fs.writeFileSync(path.join(realMirror, "a.bin"), Buffer.alloc(12))
  const linkedMirror = path.join(root, "mirror-link")
  fs.symlinkSync(realMirror, linkedMirror, process.platform === "win32" ? "junction" : "dir")
  const item = record({
    sessionId: "s-1",
    archivedAt: 1,
    localMirror: linkedMirror,
    localState: "present",
  })
  const setup = makeSpace({
    records: [item],
    quota: 1,
    sizes: { [item.worktreePath]: KIB_PER_GIB + 1024 },
  })
  const snapshot = await setup.coordinator.snapshot("workspace-1")
  assert.equal(snapshot.remoteComplete, true)
  assert.equal(snapshot.localComplete, false)
  assert.equal(snapshot.complete, false)
  assert.equal(snapshot.overQuota, true)
  assert.equal(snapshot.records[0].remoteBytes, (KIB_PER_GIB + 1024) * 1024)
  assert.equal(snapshot.records[0].localBytes, null)
  assert.equal(snapshot.records[0].eligible, true)
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-1"])
  assert.deepEqual(result.retained, [])
  assert.deepEqual(setup.cleanup.calls.cleanup, ["s-1"])
  assert.equal(fs.existsSync(realMirror), true)
  assert.equal(fs.existsSync(path.join(realMirror, "a.bin")), true)
  assert.equal(fs.lstatSync(linkedMirror).isSymbolicLink(), true)
})

test("re-reading settings before each deletion stops enforcement when the quota policy changes", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
    record({ sessionId: "s-3", archivedAt: 3 }),
    record({ sessionId: "s-4", archivedAt: 4 }),
  ]
  const sizes = {}
  for (const item of records) sizes[item.worktreePath] = 400_000
  const settings = makeSettings((_workspaceId, call) => (call >= 3 ? 100 : 1))
  const setup = makeSpace({ records, quota: 1, sizes, settings })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "settings-changed")
  assert.deepEqual(result.removed, ["s-1"])
  assert.deepEqual(result.retained, ["s-2", "s-3", "s-4"])
  assert.deepEqual(setup.cleanup.calls.cleanup, ["s-1"])
  assert.equal(settings.calls.length, 3)
})

test("enforcement is single-flight per scope and independent across scopes", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
  ]
  const sizes = {}
  for (const item of records) sizes[item.worktreePath] = 600_000
  let releaseGate
  const gate = new Promise((resolve) => {
    releaseGate = resolve
  })
  const cleanup = makeCleanup(records, {
    async onCleanup(sessionId) {
      if (sessionId === "s-1") await gate
      return undefined
    },
  })
  const setup = makeSpace({ records, quota: 1, sizes, cleanup })
  const first = setup.coordinator.enforceQuota("workspace-1")
  const second = setup.coordinator.enforceQuota("workspace-1")
  assert.equal(first, second)
  const otherScope = setup.coordinator.enforceQuota("workspace-other")
  assert.notEqual(otherScope, first)
  const otherResult = await otherScope
  assert.equal(otherResult.stoppedReason, "within-quota")
  releaseGate()
  const [left, right] = await Promise.all([first, second])
  assert.equal(left, right)
  assert.equal(left.stoppedReason, "within-quota")
  assert.deepEqual(left.removed, ["s-1"])
  assert.deepEqual(left.retained, ["s-2"])
  assert.deepEqual(cleanup.calls.cleanup, ["s-1"])
  assert.equal(setup.settings.calls.filter((called) => called === "workspace-1").length, 2)
  const later = setup.coordinator.enforceQuota("workspace-1")
  assert.notEqual(later, first)
  await later
})

test("cancellation through the lifetime signal stops later removals and aborts an in-flight pass", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
    record({ sessionId: "s-3", archivedAt: 3 }),
    record({ sessionId: "s-4", archivedAt: 4 }),
  ]
  const sizes = {}
  for (const item of records) sizes[item.worktreePath] = 400_000
  const controller = new AbortController()
  const cleanup = makeCleanup(records, {
    async onCleanup(sessionId) {
      if (sessionId === "s-1") controller.abort()
      return undefined
    },
  })
  const setup = makeSpace({ records, quota: 1, sizes, cleanup, lifetime: controller.signal })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "cancelled")
  assert.deepEqual(result.removed, ["s-1"])
  assert.deepEqual(result.retained, ["s-2", "s-3", "s-4"])
  assert.deepEqual(cleanup.calls.cleanup, ["s-1"])
})

test("an already aborted lifetime reports cancelled without running cleanup", async () => {
  const item = record({ sessionId: "s-1", archivedAt: 1 })
  const controller = new AbortController()
  controller.abort()
  const setup = makeSpace({
    records: [item],
    quota: 1,
    sizes: { [item.worktreePath]: KIB_PER_GIB + 1024 },
    lifetime: controller.signal,
  })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "cancelled")
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, [])
  assert.deepEqual(setup.cleanup.calls.cleanup, [])
  assert.equal(setup.runners.created.length, 0)
  assert.equal(result.snapshot.remoteComplete, false)
})

test("aborting during a remote measurement reports unknown without throwing", async () => {
  const controller = new AbortController()
  let started
  const running = new Promise((resolve) => {
    started = resolve
  })
  const item = record({ sessionId: "s-1", archivedAt: 1 })
  const setup = makeSpace({
    records: [item],
    quota: 1,
    sizes: { [item.worktreePath]: 1024 },
    lifetime: controller.signal,
    runnerHooks: {
      async onRun({ signal }) {
        started()
        await new Promise((resolve) => {
          if (signal.aborted) {
            resolve(undefined)
            return
          }
          signal.addEventListener("abort", () => resolve(undefined), { once: true })
        })
        throw new Error("aborted")
      },
    },
  })
  const pending = setup.coordinator.snapshot("workspace-1")
  await running
  controller.abort()
  const snapshot = await pending
  assert.equal(snapshot.remoteComplete, false)
  assert.equal(snapshot.complete, false)
  assert.equal(snapshot.records[0].remoteBytes, null)
  assert.equal(snapshot.records[0].ineligibleReason, "size-unknown")
  assert.equal(setup.runners.created.length, 1)
  assert.equal(setup.runners.created[0].closed, true)
})

test("remote measurement failures and ambiguous matches are unknown, while non-applicable targets are zero", async () => {
  const records = [
    record({ sessionId: "s-fail", archivedAt: 1 }),
    record({ sessionId: "s-throw", archivedAt: 2 }),
    record({ sessionId: "s-trunc", archivedAt: 3 }),
    record({ sessionId: "s-bad", archivedAt: 4 }),
    record({ sessionId: "s-missing", archivedAt: 5 }),
    record({ sessionId: "s-ambig", archivedAt: 6 }),
    record({ sessionId: "s-rel", archivedAt: 7, worktreePath: "relative/worktree" }),
    record({ sessionId: "s-nomachine", archivedAt: 8, machineId: null }),
    record({ sessionId: "s-removed", archivedAt: 9, status: "removed", remoteState: "removed" }),
    record({ sessionId: "s-quote", archivedAt: 10, worktreePath: "/work/demo/it's tree" }),
    record({ sessionId: "s-empty-path", archivedAt: 11, worktreePath: "" }),
    record({ sessionId: "s-empty-machine", archivedAt: 12, machineId: "" }),
  ]
  const byId = new Map(records.map((item) => [item.sessionId, item]))
  const projects = [
    makeProject(byId.get("s-fail").worktreePath),
    makeProject(byId.get("s-throw").worktreePath),
    makeProject(byId.get("s-trunc").worktreePath),
    makeProject(byId.get("s-bad").worktreePath),
    makeProject(byId.get("s-ambig").worktreePath),
    makeProject(byId.get("s-ambig").worktreePath),
    makeProject(byId.get("s-rel").worktreePath),
    makeProject(byId.get("s-nomachine").worktreePath),
    makeProject(byId.get("s-quote").worktreePath),
  ]
  const setup = makeSpace({
    records,
    quota: 1,
    projects,
    sizes: {
      [byId.get("s-fail").worktreePath]: "fail",
      [byId.get("s-throw").worktreePath]: "throw",
      [byId.get("s-trunc").worktreePath]: "truncated",
      [byId.get("s-bad").worktreePath]: "bad",
      [byId.get("s-quote").worktreePath]: 3,
    },
  })
  const snapshot = await setup.coordinator.snapshot("workspace-1")
  const measured = new Map(snapshot.records.map((item) => [item.sessionId, item]))
  for (const id of ["s-fail", "s-throw", "s-trunc", "s-bad", "s-missing", "s-ambig"]) {
    assert.equal(measured.get(id).remoteBytes, null, id)
    assert.equal(measured.get(id).eligible, false, id)
    assert.equal(measured.get(id).ineligibleReason, "size-unknown", id)
  }
  for (const id of ["s-rel", "s-nomachine", "s-empty-path", "s-empty-machine"]) {
    assert.equal(measured.get(id).remoteBytes, 0, id)
    assert.equal(measured.get(id).eligible, false, id)
    assert.equal(measured.get(id).ineligibleReason, "remote-not-present", id)
  }
  assert.equal(measured.get("s-removed").remoteBytes, 0)
  assert.equal(measured.get("s-removed").ineligibleReason, "already-removed")
  assert.equal(measured.get("s-quote").remoteBytes, 3072)
  assert.equal(measured.get("s-quote").eligible, true)
  assert.equal(snapshot.remoteComplete, false)
  assert.equal(snapshot.complete, false)
  assert.equal(snapshot.usedBytes, 3072)
  assert.equal(snapshot.overQuota, false)
  assert.equal(setup.runners.created.length, 5)
  const quoteRunner = setup.runners.created.find((runner) => runner.target.remotePath === "/work/demo/it's tree")
  assert.ok(quoteRunner)
  assert.equal(
    quoteRunner.commands[0],
    "du -skx '/work/demo/it'\\''s tree' && printf '__RWT_OK__'",
  )
  assert.equal(setup.runners.created.every((runner) => runner.closed), true)
})

test("a local mirror is measured without following links and bounded by the entry limit", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-space-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mirrorDir = path.join(root, "mirror")
  fs.mkdirSync(path.join(mirrorDir, "sub", "deep"), { recursive: true })
  fs.writeFileSync(path.join(mirrorDir, "a.bin"), Buffer.alloc(7))
  fs.writeFileSync(path.join(mirrorDir, "sub", "b.bin"), Buffer.alloc(5))
  fs.writeFileSync(path.join(mirrorDir, "sub", "deep", "c.bin"), Buffer.alloc(3))
  const external = path.join(root, "external")
  fs.mkdirSync(external)
  fs.writeFileSync(path.join(external, "big.bin"), Buffer.alloc(1000))
  const linkType = process.platform === "win32" ? "junction" : "dir"
  fs.symlinkSync(external, path.join(mirrorDir, "linked"), linkType)
  const rootLink = path.join(root, "mirror-link")
  fs.symlinkSync(mirrorDir, rootLink, linkType)
  const missing = path.join(root, "missing")
  const records = [
    record({ sessionId: "s-real", archivedAt: 1, remoteState: "not-applicable", localState: "present", localMirror: mirrorDir }),
    record({ sessionId: "s-linkroot", archivedAt: 2, remoteState: "not-applicable", localState: "present", localMirror: rootLink }),
    record({ sessionId: "s-missing", archivedAt: 3, remoteState: "not-applicable", localState: "present", localMirror: missing }),
    record({ sessionId: "s-removed-local", archivedAt: 4, remoteState: "not-applicable", localState: "removed", localMirror: missing }),
    record({ sessionId: "s-no-local", archivedAt: 5, remoteState: "not-applicable", localState: "present", localMirror: null }),
  ]
  const setup = makeSpace({ records, quota: 1 })
  const snapshot = await setup.coordinator.snapshot("workspace-1")
  const measured = new Map(snapshot.records.map((item) => [item.sessionId, item]))
  assert.equal(measured.get("s-real").localBytes, 15)
  assert.equal(measured.get("s-linkroot").localBytes, null)
  assert.equal(measured.get("s-missing").localBytes, 0)
  assert.equal(measured.get("s-removed-local").localBytes, 0)
  assert.equal(measured.get("s-no-local").localBytes, 0)
  assert.equal(snapshot.usedLocalBytes, 15)
  assert.equal(snapshot.remoteComplete, true)
  assert.equal(snapshot.localComplete, false)
  assert.equal(snapshot.complete, false)
  assert.equal(snapshot.usedBytes, 0)
  assert.equal(setup.runners.created.length, 0)

  const limitDir = path.join(root, "limit-two")
  fs.mkdirSync(limitDir)
  fs.writeFileSync(path.join(limitDir, "1.bin"), Buffer.alloc(4))
  fs.writeFileSync(path.join(limitDir, "2.bin"), Buffer.alloc(4))
  const overLimitDir = path.join(root, "limit-three")
  fs.mkdirSync(overLimitDir)
  fs.writeFileSync(path.join(overLimitDir, "1.bin"), Buffer.alloc(4))
  fs.writeFileSync(path.join(overLimitDir, "2.bin"), Buffer.alloc(4))
  fs.writeFileSync(path.join(overLimitDir, "3.bin"), Buffer.alloc(4))
  const limitRecords = [
    record({ sessionId: "s-two", archivedAt: 1, remoteState: "not-applicable", localState: "present", localMirror: limitDir }),
    record({ sessionId: "s-three", archivedAt: 2, remoteState: "not-applicable", localState: "present", localMirror: overLimitDir }),
  ]
  const limited = makeSpace({ records: limitRecords, quota: 1, localEntryLimit: 2 })
  const limitedSnapshot = await limited.coordinator.snapshot("workspace-1")
  const limitedById = new Map(limitedSnapshot.records.map((item) => [item.sessionId, item]))
  assert.equal(limitedById.get("s-two").localBytes, 8)
  assert.equal(limitedById.get("s-three").localBytes, null)
  assert.equal(limitedSnapshot.localComplete, false)
})

test("snapshot propagates settings and cleanup listing failures as HandoffFailure", async () => {
  const item = record({ sessionId: "s-1" })
  const base = makeCleanup([item])
  const settingsFailure = new SpaceCoordinator({
    ctx: makeCtx([]),
    settings: {
      async resolve() {
        throw new HandoffFailure("SETTINGS_UNAVAILABLE", "settings locked")
      },
    },
    cleanup: base,
    lifetime: new AbortController().signal,
    createRunner: makeRunners({}),
  })
  await assert.rejects(
    () => settingsFailure.snapshot("workspace-1"),
    (error) => error instanceof HandoffFailure && error.code === "SETTINGS_UNAVAILABLE",
  )
  assert.equal(base.calls.list, 0)

  const listingFailure = new SpaceCoordinator({
    ctx: makeCtx([]),
    settings: makeSettings(1),
    cleanup: {
      async list() {
        throw new Error("state disk unreadable")
      },
      async cleanup() {
        throw new Error("unused")
      },
    },
    lifetime: new AbortController().signal,
    createRunner: makeRunners({}),
  })
  await assert.rejects(
    () => listingFailure.snapshot(),
    (error) =>
      error instanceof HandoffFailure &&
      error.code === "SPACE_SNAPSHOT_FAILED" &&
      error.message.includes("state disk unreadable"),
  )

  const handoffListing = new SpaceCoordinator({
    ctx: makeCtx([]),
    settings: makeSettings(1),
    cleanup: {
      async list() {
        throw new HandoffFailure("CLEANUP_STATE_UNAVAILABLE", "cleanup busy")
      },
      async cleanup() {
        throw new Error("unused")
      },
    },
    lifetime: new AbortController().signal,
    createRunner: makeRunners({}),
  })
  await assert.rejects(
    () => handoffListing.snapshot(),
    (error) => error instanceof HandoffFailure && error.code === "CLEANUP_STATE_UNAVAILABLE",
  )

  const invalidQuota = new SpaceCoordinator({
    ctx: makeCtx([]),
    settings: makeSettings(1.5),
    cleanup: makeCleanup([item]),
    lifetime: new AbortController().signal,
    createRunner: makeRunners({}),
  })
  await assert.rejects(
    () => invalidQuota.snapshot(),
    (error) => error instanceof HandoffFailure && error.code === "SETTINGS_INVALID",
  )
})

test("a candidate changed after measurement is skipped, and list() re-reads when get() is unavailable", async () => {
  const changedItem = record({ sessionId: "s-1", archivedAt: 1 })
  const changedCleanup = makeCleanup([changedItem], {
    beforeGet(sessionId, existing) {
      if (sessionId === "s-1") existing.keep = true
    },
  })
  const changed = makeSpace({
    records: [changedItem],
    quota: 1,
    sizes: { [changedItem.worktreePath]: KIB_PER_GIB + 1024 },
    cleanup: changedCleanup,
  })
  const changedResult = await changed.coordinator.enforceQuota("workspace-1")
  assert.equal(changedResult.stoppedReason, "no-candidates")
  assert.deepEqual(changedResult.removed, [])
  assert.deepEqual(changedResult.retained, ["s-1"])
  assert.deepEqual(changedCleanup.calls.cleanup, [])
  assert.equal(changedCleanup.calls.get, 1)

  const fallbackItem = record({ sessionId: "s-2", archivedAt: 1 })
  const fallbackCleanup = makeCleanup([fallbackItem], { withGet: false })
  const fallback = makeSpace({
    records: [fallbackItem],
    quota: 1,
    sizes: { [fallbackItem.worktreePath]: KIB_PER_GIB + 1024 },
    cleanup: fallbackCleanup,
  })
  const fallbackResult = await fallback.coordinator.enforceQuota("workspace-1")
  assert.equal(fallbackResult.stoppedReason, "within-quota")
  assert.deepEqual(fallbackResult.removed, ["s-2"])
  assert.deepEqual(fallbackCleanup.calls.cleanup, ["s-2"])
  assert.equal(fallbackCleanup.calls.list, 2)
})

test("a candidate that cleanup retains is not subtracted and enforcement continues to the next candidate", async () => {
  const records = [
    record({ sessionId: "s-1", archivedAt: 1 }),
    record({ sessionId: "s-2", archivedAt: 2 }),
    record({ sessionId: "s-3", archivedAt: 3 }),
  ]
  const sizes = {}
  for (const item of records) sizes[item.worktreePath] = 500_000
  const cleanup = makeCleanup(records, { retain: new Set(["s-1"]) })
  const setup = makeSpace({ records, quota: 1, sizes, cleanup })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-2"])
  assert.deepEqual(result.retained, ["s-1", "s-3"])
  assert.deepEqual(cleanup.calls.cleanup, ["s-1", "s-2"])
})

test("a cleanup failure stops enforcement and reports cleanup-failed", async () => {
  const item = record({ sessionId: "s-1", archivedAt: 1 })
  const cleanup = makeCleanup([item], {
    async onCleanup() {
      throw new Error("cleanup exploded")
    },
  })
  const setup = makeSpace({
    records: [item],
    quota: 1,
    sizes: { [item.worktreePath]: KIB_PER_GIB + 1024 },
    cleanup,
  })
  const result = await setup.coordinator.enforceQuota("workspace-1")
  assert.equal(result.stoppedReason, "cleanup-failed")
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ["s-1"])
  assert.deepEqual(cleanup.calls.cleanup, ["s-1"])
})

const MIB = 1024 * 1024

function sparseMirror(root, name, bytes) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "data.bin")
  fs.writeFileSync(file, "")
  if (process.platform === "win32") {
    execFileSync("fsutil", ["sparse", "setflag", file], { stdio: "ignore" })
  }
  fs.truncateSync(file, bytes)
  return dir
}

function localRecord(overrides = {}) {
  return record({
    status: "removed",
    phase: "removed",
    remoteState: "removed",
    localState: "present",
    localMirror: null,
    ...overrides,
  })
}

function makeLocalCleanup(records, handlers = {}) {
  const byId = new Map(records.map((item) => [item.sessionId, { ...item }]))
  const calls = { list: 0, cleanupLocalMirror: [], get: 0 }
  const coordinator = {
    calls,
    records: byId,
    async list() {
      calls.list += 1
      return Array.from(byId.values()).map((item) => ({ ...item }))
    },
    async cleanup(sessionId) {
      throw new Error(`unexpected worktree cleanup call for ${sessionId}`)
    },
    get(sessionId) {
      calls.get += 1
      if (handlers.onGet) handlers.onGet(sessionId, byId)
      const existing = byId.get(sessionId)
      return existing ? { ...existing } : undefined
    },
    async cleanupLocalMirror(sessionId, options) {
      calls.cleanupLocalMirror.push({ sessionId, options })
      if (handlers.cleanupLocalMirror) {
        const override = await handlers.cleanupLocalMirror(sessionId, options, coordinator)
        if (override !== undefined) return override
      }
      const existing = byId.get(sessionId)
      if (!existing) throw new HandoffFailure("CLEANUP_NOT_FOUND", "The cleanup record does not exist.")
      const removed = { ...existing, localState: "removed", reason: null, updatedAt: existing.updatedAt + 1 }
      byId.set(sessionId, removed)
      return { ...removed }
    },
  }
  if (handlers.noLocalCleanup) delete coordinator.cleanupLocalMirror
  return coordinator
}

async function withRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-space-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

test("local mirror quota 0 disables local enforcement and reports the new snapshot fields", async (t) => {
  const root = await withRoot(t)
  const mirror = sparseMirror(root, "mirror", GIB + 4096)
  const records = [localRecord({ sessionId: "s-1", archivedAt: 10, localMirror: mirror })]
  const cleanup = makeLocalCleanup(records)
  const setup = makeSpace({ records, cleanup, quota: 1, settings: makeSettings(1, { localQuota: 0 }) })
  const snapshot = await setup.coordinator.snapshot()
  assert.equal(snapshot.localQuotaGiB, 0)
  assert.equal(snapshot.localQuotaBytes, 0)
  assert.equal(snapshot.localQuotaEnabled, false)
  assert.equal(snapshot.overLocalQuota, false)
  assert.equal(snapshot.localEnforcement, null)
  assert.equal(snapshot.usedLocalBytes, GIB + 4096)
  assert.equal(snapshot.localComplete, true)
  const result = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "quota-disabled")
  assert.equal(result.workspaceId, null)
  assert.equal(result.at, 4242)
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ["s-1"])
  assert.deepEqual(cleanup.calls.cleanupLocalMirror, [])
  assert.equal(cleanup.calls.list, 2)
  const after = await setup.coordinator.snapshot()
  assert.deepEqual(after.localEnforcement, {
    at: 4242,
    removed: [],
    retained: ["s-1"],
    stoppedReason: "quota-disabled",
  })
})

test("local enforcement reports within-quota and no-candidates without deleting anything", async (t) => {
  const root = await withRoot(t)
  const small = sparseMirror(root, "small", 1024)
  const smallRecords = [localRecord({ sessionId: "s-1", archivedAt: 10, localMirror: small })]
  const smallCleanup = makeLocalCleanup(smallRecords)
  const within = makeSpace({
    records: smallRecords,
    cleanup: smallCleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const snapshot = await within.coordinator.snapshot()
  assert.equal(snapshot.localQuotaGiB, 1)
  assert.equal(snapshot.localQuotaBytes, GIB)
  assert.equal(snapshot.localQuotaEnabled, true)
  assert.equal(snapshot.overLocalQuota, false)
  const withinResult = await within.coordinator.enforceLocalMirrorQuota()
  assert.equal(withinResult.stoppedReason, "within-quota")
  assert.deepEqual(withinResult.removed, [])
  assert.deepEqual(withinResult.retained, ["s-1"])
  assert.deepEqual(smallCleanup.calls.cleanupLocalMirror, [])

  const big = sparseMirror(root, "archived-big", GIB + 4096)
  const archivedRecords = [
    record({
      sessionId: "s-archived",
      archivedAt: 10,
      phase: "archived",
      status: "retained",
      remoteState: "removed",
      localState: "present",
      localMirror: big,
    }),
  ]
  const archivedCleanup = makeLocalCleanup(archivedRecords)
  const noCandidates = makeSpace({
    records: archivedRecords,
    cleanup: archivedCleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const over = await noCandidates.coordinator.snapshot()
  assert.equal(over.overLocalQuota, true)
  const noCandidateResult = await noCandidates.coordinator.enforceLocalMirrorQuota()
  assert.equal(noCandidateResult.stoppedReason, "no-candidates")
  assert.deepEqual(noCandidateResult.removed, [])
  assert.deepEqual(noCandidateResult.retained, [])
  assert.deepEqual(archivedCleanup.calls.cleanupLocalMirror, [])
})

test("local enforcement removes the oldest archivedAt first, breaks ties by sessionId, and stops once within quota", async (t) => {
  const root = await withRoot(t)
  const records = [
    localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, "old", 700 * MIB) }),
    localRecord({ sessionId: "s-mid", archivedAt: 200, localMirror: sparseMirror(root, "mid", 500 * MIB) }),
    localRecord({ sessionId: "s-new", archivedAt: 300, localMirror: sparseMirror(root, "new", 200 * MIB) }),
  ]
  const cleanup = makeLocalCleanup(records)
  const setup = makeSpace({
    records,
    cleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const result = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-old"])
  assert.deepEqual(result.retained, ["s-mid", "s-new"])
  assert.deepEqual(cleanup.calls.cleanupLocalMirror, [{ sessionId: "s-old", options: { auto: true } }])
  assert.equal(result.snapshot.overLocalQuota, true)
  assert.equal(result.snapshot.usedLocalBytes, 1400 * MIB)
  const after = await setup.coordinator.snapshot()
  assert.equal(after.usedLocalBytes, 700 * MIB)
  assert.equal(after.overLocalQuota, false)
  assert.deepEqual(after.localEnforcement, {
    at: 4242,
    removed: ["s-old"],
    retained: ["s-mid", "s-new"],
    stoppedReason: "within-quota",
  })
  const second = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(second.stoppedReason, "within-quota")
  assert.deepEqual(second.removed, [])
  assert.deepEqual(second.retained, ["s-mid", "s-new"])
  assert.equal(cleanup.calls.cleanupLocalMirror.length, 1)

  const tieRecords = [
    localRecord({ sessionId: "s-2", archivedAt: 100, localMirror: sparseMirror(root, "tie-2", 400 * MIB) }),
    localRecord({ sessionId: "s-1", archivedAt: 100, localMirror: sparseMirror(root, "tie-1", 400 * MIB) }),
    localRecord({ sessionId: "s-3", archivedAt: 100, localMirror: sparseMirror(root, "tie-3", 600 * MIB) }),
  ]
  const tieCleanup = makeLocalCleanup(tieRecords)
  const ties = makeSpace({
    records: tieRecords,
    cleanup: tieCleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const tieResult = await ties.coordinator.enforceLocalMirrorQuota()
  assert.equal(tieResult.stoppedReason, "within-quota")
  assert.deepEqual(tieResult.removed, ["s-1"])
  assert.deepEqual(tieResult.retained, ["s-2", "s-3"])
  assert.deepEqual(
    tieCleanup.calls.cleanupLocalMirror.map((call) => call.sessionId),
    ["s-1"],
  )
})

test("a safety rejection is retained and local enforcement continues to the next candidate", async (t) => {
  const root = await withRoot(t)
  const records = [
    localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, "old", 700 * MIB) }),
    localRecord({ sessionId: "s-mid", archivedAt: 200, localMirror: sparseMirror(root, "mid", 500 * MIB) }),
    localRecord({ sessionId: "s-new", archivedAt: 300, localMirror: sparseMirror(root, "new", 200 * MIB) }),
  ]
  const cleanup = makeLocalCleanup(records, {
    cleanupLocalMirror(sessionId, _options, coordinator) {
      if (sessionId !== "s-old") return undefined
      const existing = coordinator.records.get(sessionId)
      const retained = {
        ...existing,
        localState: "present",
        reason: { code: "LOCAL_MIRROR_IN_USE", message: "in use" },
        updatedAt: existing.updatedAt + 1,
      }
      coordinator.records.set(sessionId, retained)
      return { ...retained }
    },
  })
  const setup = makeSpace({
    records,
    cleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const result = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-mid"])
  assert.deepEqual(result.retained, ["s-old", "s-new"])
  assert.deepEqual(
    cleanup.calls.cleanupLocalMirror.map((call) => call.sessionId),
    ["s-old", "s-mid"],
  )
})

test("unexpected local cleanup errors stop with cleanup-failed", async (t) => {
  const root = await withRoot(t)
  const makeSetup = (handlers) => {
    const records = [
      localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, `m-${handlers.tag}-old`, 700 * MIB) }),
      localRecord({ sessionId: "s-mid", archivedAt: 200, localMirror: sparseMirror(root, `m-${handlers.tag}-mid`, 500 * MIB) }),
    ]
    const cleanup = makeLocalCleanup(records, handlers)
    const setup = makeSpace({
      records,
      cleanup,
      quota: 1,
      settings: makeSettings(1, { localQuota: 1 }),
    })
    return { cleanup, setup }
  }
  const thrown = makeSetup({
    tag: "throw",
    async cleanupLocalMirror() {
      throw new Error("local cleanup exploded")
    },
  })
  const thrownResult = await thrown.setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(thrownResult.stoppedReason, "cleanup-failed")
  assert.deepEqual(thrownResult.removed, [])
  assert.deepEqual(thrownResult.retained, ["s-old", "s-mid"])
  assert.equal(thrown.cleanup.calls.cleanupLocalMirror.length, 1)

  const getter = makeSetup({
    tag: "get",
    onGet() {
      throw new Error("record read failed")
    },
  })
  const getterResult = await getter.setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(getterResult.stoppedReason, "cleanup-failed")
  assert.deepEqual(getterResult.removed, [])
  assert.deepEqual(getterResult.retained, ["s-old", "s-mid"])
  assert.equal(getter.cleanup.calls.cleanupLocalMirror.length, 0)

  const missing = makeSetup({ tag: "missing", noLocalCleanup: true })
  const missingResult = await missing.setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(missingResult.stoppedReason, "cleanup-failed")
  assert.deepEqual(missingResult.removed, [])
  assert.deepEqual(missingResult.retained, ["s-old", "s-mid"])
  assert.equal(missing.cleanup.calls.cleanupLocalMirror.length, 0)
})

test("a candidate changed after measurement is skipped and the next candidate is cleaned", async (t) => {
  const root = await withRoot(t)
  const records = [
    localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, "old", 700 * MIB) }),
    localRecord({ sessionId: "s-mid", archivedAt: 200, localMirror: sparseMirror(root, "mid", 500 * MIB) }),
    localRecord({ sessionId: "s-new", archivedAt: 300, localMirror: sparseMirror(root, "new", 200 * MIB) }),
  ]
  const cleanup = makeLocalCleanup(records, {
    onGet(sessionId, byId) {
      if (sessionId !== "s-old") return
      const existing = byId.get(sessionId)
      byId.set(sessionId, { ...existing, localState: "removed" })
    },
  })
  const setup = makeSpace({
    records,
    cleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const result = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-mid"])
  assert.deepEqual(result.retained, ["s-old", "s-new"])
  assert.deepEqual(
    cleanup.calls.cleanupLocalMirror.map((call) => call.sessionId),
    ["s-mid"],
  )
})

test("local enforcement stops with settings-changed when the local quota changes before deletion", async (t) => {
  const root = await withRoot(t)
  const records = [
    localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, "old", 700 * MIB) }),
    localRecord({ sessionId: "s-mid", archivedAt: 200, localMirror: sparseMirror(root, "mid", 500 * MIB) }),
  ]
  const cleanup = makeLocalCleanup(records)
  const changedSettings = makeSettings(1, { localQuota: (_workspaceId, call) => (call === 1 ? 1 : 2) })
  const changed = makeSpace({ records, cleanup, quota: 1, settings: changedSettings })
  const result = await changed.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "settings-changed")
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ["s-old", "s-mid"])
  assert.deepEqual(cleanup.calls.cleanupLocalMirror, [])
  assert.equal((await changed.coordinator.snapshot()).localEnforcement.stoppedReason, "settings-changed")

  const failingSettings = makeSettings(1, {
    onResolve(_workspaceId, call) {
      if (call >= 2) throw new HandoffFailure("SETTINGS_UNAVAILABLE", "settings locked")
      return { settings: { quotaGiB: 1, localMirrorQuotaGiB: 1 }, scope: "global" }
    },
  })
  const failingRecords = [localRecord({ sessionId: "s-only", archivedAt: 100, localMirror: sparseMirror(root, "only", 1200 * MIB) })]
  const failingCleanup = makeLocalCleanup(failingRecords)
  const failingSetup = makeSpace({ records: failingRecords, cleanup: failingCleanup, quota: 1, settings: failingSettings })
  const failingResult = await failingSetup.coordinator.enforceLocalMirrorQuota()
  assert.equal(failingResult.stoppedReason, "settings-changed")
  assert.deepEqual(failingCleanup.calls.cleanupLocalMirror, [])
})

test("cancellation stops local enforcement before and during deletion", async (t) => {
  const root = await withRoot(t)
  const preRecords = [
    localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, "pre-old", 700 * MIB) }),
  ]
  const preCleanup = makeLocalCleanup(preRecords)
  const preController = new AbortController()
  preController.abort()
  const pre = makeSpace({
    records: preRecords,
    cleanup: preCleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
    lifetime: preController.signal,
  })
  const preResult = await pre.coordinator.enforceLocalMirrorQuota()
  assert.equal(preResult.stoppedReason, "cancelled")
  assert.deepEqual(preResult.removed, [])
  assert.deepEqual(preResult.retained, [])
  assert.deepEqual(preCleanup.calls.cleanupLocalMirror, [])

  const controller = new AbortController()
  const records = [
    localRecord({ sessionId: "s-old", archivedAt: 100, localMirror: sparseMirror(root, "dur-old", 700 * MIB) }),
    localRecord({ sessionId: "s-mid", archivedAt: 200, localMirror: sparseMirror(root, "dur-mid", 500 * MIB) }),
  ]
  const cleanup = makeLocalCleanup(records, {
    async cleanupLocalMirror(sessionId, _options, coordinator) {
      controller.abort()
      const existing = coordinator.records.get(sessionId)
      const removed = { ...existing, localState: "removed", reason: null }
      coordinator.records.set(sessionId, removed)
      return { ...removed }
    },
  })
  const setup = makeSpace({
    records,
    cleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
    lifetime: controller.signal,
  })
  const result = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "cancelled")
  assert.deepEqual(result.removed, ["s-old"])
  assert.deepEqual(result.retained, ["s-mid"])
  assert.deepEqual(
    cleanup.calls.cleanupLocalMirror.map((call) => call.sessionId),
    ["s-old"],
  )
})

test("an incomplete local measurement blocks local enforcement but never remote enforcement", async (t) => {
  const root = await withRoot(t)
  const linkType = process.platform === "win32" ? "junction" : "dir"
  const target = sparseMirror(root, "linked-target", 100 * MIB)
  const linkRoot = path.join(root, "linked-root")
  fs.symlinkSync(target, linkRoot, linkType)
  const big = sparseMirror(root, "big", 1200 * MIB)
  const localRecords = [
    localRecord({ sessionId: "s-cand", archivedAt: 100, localMirror: big }),
    localRecord({ sessionId: "s-link", archivedAt: 200, localMirror: linkRoot }),
  ]
  const localCleanup = makeLocalCleanup(localRecords)
  const localSetup = makeSpace({
    records: localRecords,
    cleanup: localCleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const localResult = await localSetup.coordinator.enforceLocalMirrorQuota()
  assert.equal(localResult.snapshot.localComplete, false)
  assert.equal(localResult.stoppedReason, "incomplete-measurement")
  assert.deepEqual(localResult.removed, [])
  assert.deepEqual(localResult.retained, ["s-cand"])
  assert.deepEqual(localCleanup.calls.cleanupLocalMirror, [])

  const remoteItem = record({
    sessionId: "s-remote",
    archivedAt: 100,
    phase: "archived",
    status: "pending",
    remoteState: "present",
    localState: "not-applicable",
    localMirror: null,
  })
  const localBad = localRecord({ sessionId: "s-link", archivedAt: 200, localMirror: linkRoot })
  const remoteRecords = [remoteItem, localBad]
  const remoteCleanup = makeCleanup(remoteRecords)
  const remoteSetup = makeSpace({
    records: remoteRecords,
    cleanup: remoteCleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
    sizes: { [remoteItem.worktreePath]: 2 * KIB_PER_GIB },
  })
  const remoteSnapshot = await remoteSetup.coordinator.snapshot()
  assert.equal(remoteSnapshot.localComplete, false)
  assert.equal(remoteSnapshot.remoteComplete, true)
  assert.equal(remoteSnapshot.overQuota, true)
  const remoteResult = await remoteSetup.coordinator.enforceQuota()
  assert.equal(remoteResult.stoppedReason, "within-quota")
  assert.deepEqual(remoteResult.removed, ["s-remote"])
})

test("a missing mirror root measures 0 bytes and never becomes a deletion candidate", async (t) => {
  const root = await withRoot(t)
  const records = [
    localRecord({
      sessionId: "s-zero",
      archivedAt: 100,
      localMirror: path.join(root, "missing-root"),
    }),
    localRecord({ sessionId: "s-big", archivedAt: 200, localMirror: sparseMirror(root, "big", GIB + MIB) }),
  ]
  const cleanup = makeLocalCleanup(records)
  const setup = makeSpace({
    records,
    cleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const snapshot = await setup.coordinator.snapshot()
  const byId = new Map(snapshot.records.map((item) => [item.sessionId, item]))
  assert.equal(byId.get("s-zero").localBytes, 0)
  assert.equal(byId.get("s-big").localBytes, GIB + MIB)
  assert.equal(snapshot.localComplete, true)
  assert.equal(snapshot.overLocalQuota, true)
  const result = await setup.coordinator.enforceLocalMirrorQuota()
  assert.equal(result.stoppedReason, "within-quota")
  assert.deepEqual(result.removed, ["s-big"])
  assert.deepEqual(result.retained, [])
  assert.deepEqual(
    cleanup.calls.cleanupLocalMirror.map((call) => call.sessionId),
    ["s-big"],
  )
})

test("workspace and global local mirror enforcement use their own scope, settings and last result", async (t) => {
  const root = await withRoot(t)
  const records = [
    localRecord({
      sessionId: "s-a",
      archivedAt: 100,
      sourceWorkspaceId: "ws-a",
      localMirror: sparseMirror(root, "a", 1200 * MIB),
    }),
    localRecord({
      sessionId: "s-b",
      archivedAt: 200,
      sourceWorkspaceId: "ws-b",
      localMirror: sparseMirror(root, "b", 1200 * MIB),
    }),
  ]
  const cleanup = makeLocalCleanup(records)
  const settings = makeSettings(1, { localQuota: (workspaceId) => (workspaceId === "ws-b" ? 0 : 1) })
  const setup = makeSpace({ records, cleanup, quota: 1, settings })
  const wsBSnapshot = await setup.coordinator.snapshot("ws-b")
  assert.equal(wsBSnapshot.workspaceId, "ws-b")
  assert.equal(wsBSnapshot.records.length, 1)
  assert.equal(wsBSnapshot.localQuotaGiB, 0)
  assert.equal(wsBSnapshot.localQuotaEnabled, false)
  assert.equal(wsBSnapshot.usedLocalBytes, 1200 * MIB)
  assert.equal(wsBSnapshot.overLocalQuota, false)
  const wsBResult = await setup.coordinator.enforceLocalMirrorQuota("ws-b")
  assert.equal(wsBResult.stoppedReason, "quota-disabled")
  assert.deepEqual(wsBResult.removed, [])
  assert.deepEqual(wsBResult.retained, ["s-b"])
  assert.deepEqual(cleanup.calls.cleanupLocalMirror, [])

  const wsASnapshot = await setup.coordinator.snapshot("ws-a")
  assert.equal(wsASnapshot.records.length, 1)
  assert.equal(wsASnapshot.localQuotaGiB, 1)
  assert.equal(wsASnapshot.localQuotaEnabled, true)
  assert.equal(wsASnapshot.overLocalQuota, true)
  const wsAResult = await setup.coordinator.enforceLocalMirrorQuota("ws-a")
  assert.equal(wsAResult.stoppedReason, "within-quota")
  assert.deepEqual(wsAResult.removed, ["s-a"])
  assert.deepEqual(wsAResult.retained, [])
  assert.deepEqual(
    cleanup.calls.cleanupLocalMirror.map((call) => call.sessionId),
    ["s-a"],
  )
  const wsBAfter = await setup.coordinator.snapshot("ws-b")
  assert.equal(wsBAfter.records[0].localState, "present")
  assert.deepEqual(wsBAfter.localEnforcement, {
    at: 4242,
    removed: [],
    retained: ["s-b"],
    stoppedReason: "quota-disabled",
  })
  const wsAAfter = await setup.coordinator.snapshot("ws-a")
  assert.deepEqual(wsAAfter.localEnforcement, {
    at: 4242,
    removed: ["s-a"],
    retained: [],
    stoppedReason: "within-quota",
  })

  const globalResult = await setup.coordinator.enforceLocalMirrorQuota(null)
  assert.equal(globalResult.workspaceId, null)
  assert.equal(globalResult.snapshot.records.length, 2)
  assert.equal(globalResult.stoppedReason, "within-quota")
  assert.deepEqual(globalResult.removed, ["s-b"])
  assert.deepEqual(globalResult.retained, [])
  const globalSnapshot = await setup.coordinator.snapshot()
  assert.equal(globalSnapshot.usedLocalBytes, 0)
  assert.deepEqual(globalSnapshot.localEnforcement, {
    at: 4242,
    removed: ["s-b"],
    retained: [],
    stoppedReason: "within-quota",
  })
})

test("local mirror enforcement is single-flight per scope and independent across scopes", async (t) => {
  const root = await withRoot(t)
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const records = [
    localRecord({ sessionId: "s-a", archivedAt: 100, sourceWorkspaceId: "ws-a", localMirror: sparseMirror(root, "a", 700 * MIB) }),
    localRecord({ sessionId: "s-a2", archivedAt: 150, sourceWorkspaceId: "ws-a", localMirror: sparseMirror(root, "a2", 600 * MIB) }),
    localRecord({ sessionId: "s-b", archivedAt: 200, sourceWorkspaceId: "ws-b", localMirror: sparseMirror(root, "b", 1200 * MIB) }),
  ]
  const cleanup = makeLocalCleanup(records, {
    async cleanupLocalMirror(sessionId, _options, coordinator) {
      await gate
      const existing = coordinator.records.get(sessionId)
      const removed = { ...existing, localState: "removed", reason: null }
      coordinator.records.set(sessionId, removed)
      return { ...removed }
    },
  })
  const setup = makeSpace({
    records,
    cleanup,
    quota: 1,
    settings: makeSettings(1, { localQuota: 1 }),
  })
  const first = setup.coordinator.enforceLocalMirrorQuota("ws-a")
  const second = setup.coordinator.enforceLocalMirrorQuota("ws-a")
  assert.equal(first, second)
  const other = setup.coordinator.enforceLocalMirrorQuota("ws-b")
  assert.notEqual(first, other)
  await waitUntil(() => cleanup.calls.cleanupLocalMirror.length >= 2)
  release()
  const [firstResult, secondResult, otherResult] = await Promise.all([first, second, other])
  assert.equal(firstResult, secondResult)
  assert.equal(firstResult.stoppedReason, "within-quota")
  assert.deepEqual(firstResult.removed, ["s-a"])
  assert.equal(otherResult.stoppedReason, "within-quota")
  assert.deepEqual(otherResult.removed, ["s-b"])
  assert.deepEqual(otherResult.retained, [])
  assert.equal(cleanup.calls.cleanupLocalMirror.length, 2)
})

test("snapshot validates the local mirror quota setting and defaults a missing field to zero", async () => {
  const item = localRecord({ sessionId: "s-1", archivedAt: 100, localMirror: null })
  for (const invalid of [-1, 1.5, "1", null]) {
    const settings = makeSettings(1, { localQuota: invalid })
    const setup = makeSpace({ records: [item], quota: 1, settings })
    await assert.rejects(
      () => setup.coordinator.snapshot(),
      (error) => {
        assert.equal(error instanceof HandoffFailure, true)
        assert.equal(error.code, "SETTINGS_INVALID")
        assert.equal(error.message, "The effective local mirror quota is not a valid GiB value.")
        return true
      },
      `invalid local quota ${String(invalid)}`,
    )
  }
  const missing = makeSpace({
    records: [item],
    quota: 1,
    settings: makeSettings(1, {
      onResolve() {
        return { settings: { quotaGiB: 1 }, scope: "global" }
      },
    }),
  })
  const snapshot = await missing.coordinator.snapshot()
  assert.equal(snapshot.localQuotaGiB, 0)
  assert.equal(snapshot.localQuotaBytes, 0)
  assert.equal(snapshot.localQuotaEnabled, false)
  assert.equal(snapshot.overLocalQuota, false)
})
