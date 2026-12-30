import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  HandoffFailure,
  OK_MARKER,
  RECORD_MARKERS,
  SHORT_ID_PATTERN,
  bridgeAnchors,
  createRemoteRunner,
  discoverWorktreeOwnership,
  ensureRemoteWorktree,
  commitRemoteWorktreeRestore,
  inspectRemoteRestore,
  isUsableAlias,
  loadDeckBridge,
  normalizeRemotePath,
  operationScript,
  ownershipRecord,
  parseWorktreeList,
  poolConfig,
  prepareRemoteWorktreeRestore,
  realpathOf,
  removeRemoteWorktree,
  resolveSourceTarget,
  resolveWorktreeOwnership,
  sanitizeSubmoduleFailure,
  shq,
  shortSessionId,
  worktreeBaseRecord,
  worktreeLocation,
  worktreeRemovedRecord,
} from "../dist/remote.js"
import { createFakeRemote } from "./fake-remote.mjs"

const REPO = "/work/demo"
const SESSION = "session-alpha"
const OTHER = "session-beta"
const SHORT = shortSessionId(SESSION)
const { worktreePath: WORKTREE, branch: BRANCH } = worktreeLocation(REPO, SHORT)
const RECORD_DIR = `${REPO}/.git/dsh-remote-worktree/${SHORT}`
const signal = new AbortController().signal

function recordOf(session = SESSION, repository = REPO, path = WORKTREE, branch = BRANCH) {
  return JSON.stringify(ownershipRecord(session, repository, path, branch))
}

async function failsWith(code, action) {
  try {
    await action()
  } catch (error) {
    assert.ok(error instanceof HandoffFailure, `expected a HandoffFailure, got ${error}`)
    assert.equal(error.code, code)
    return error
  }
  assert.fail(`expected ${code}`)
}

function claimedAny(runner) {
  return runner.runs.some((command) => command.includes(RECORD_MARKERS.claimed))
}

test("shortSessionId derives one stable twelve-digit name", () => {
  assert.equal(shortSessionId(SESSION), shortSessionId(SESSION))
  assert.match(shortSessionId(SESSION), SHORT_ID_PATTERN)
  assert.notEqual(shortSessionId(SESSION), shortSessionId(OTHER))
})

test("worktreeLocation places one tree beside its repository", () => {
  assert.deepEqual(worktreeLocation(REPO, SHORT), {
    worktreePath: `/work/.dsh-worktrees/demo/${SHORT}`,
    branch: `dsh/${SHORT}`,
  })
  assert.throws(
    () => worktreeLocation("demo", SHORT),
    (error) => error instanceof HandoffFailure && error.code === "REMOTE_PATH_UNUSABLE",
  )
})

test("shq quotes one argument for a POSIX shell", () => {
  assert.equal(shq(REPO), "'/work/demo'")
  assert.equal(shq("a'b"), "'a'\\''b'")
})

test("normalizeRemotePath collapses separators", () => {
  assert.equal(normalizeRemotePath("/work//demo/"), "/work/demo")
  assert.equal(normalizeRemotePath("/"), "/")
})

test("parseWorktreeList reads paths and branches", () => {
  const text = ["worktree /work/demo", "branch refs/heads/main", "", "worktree /work/other", "detached", ""].join("\n")
  assert.deepEqual(parseWorktreeList(text), [
    { path: "/work/demo", branch: "main" },
    { path: "/work/other", branch: null },
  ])
})

test("creates the worktree and records its ownership", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: true })
  assert.equal(runner.world.addCount, 1)
  const record = runner.world.records.get(SHORT)
  assert.equal(record.claim, recordOf())
  assert.equal(record.created, recordOf())
  assert.equal(record.lock, false)
  const operation = runner.runs.find((command) => command.includes(RECORD_MARKERS.created))
  assert.ok(operation.includes(`branch=${shq(BRANCH)}`))
  assert.ok(operation.includes(`path=${shq(WORKTREE)}`))
  assert.ok(operation.includes('worktree add -b "$branch" "$path" HEAD'))
  assert.ok(runner.runs.some((command) => command.includes(shq(RECORD_DIR))))
})

test("a confirmed tree of the same Session is reused", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const first = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  const second = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.equal(first.created, true)
  assert.deepEqual(second, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(runner.world.addCount, 1)
})

test("a held operation lock refuses reuse of a confirmed tree", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    listed: [{ path: WORKTREE, branch: BRANCH }],
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), lock: true } },
  })
  await failsWith("WORKTREE_LOCKED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("reuse refuses when another record already claims the tree", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    listed: [{ path: WORKTREE, branch: BRANCH }],
    records: {
      [SHORT]: { claim: recordOf(), created: recordOf() },
      [shortSessionId(OTHER)]: { claim: recordOf(OTHER) },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("reuse refuses when another record cannot be read", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    listed: [{ path: WORKTREE, branch: BRANCH }],
    records: {
      [SHORT]: { claim: recordOf(), created: recordOf() },
      [shortSessionId(OTHER)]: { claim: recordOf(OTHER), unreadable: true },
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a worktree listed after many others is still found", async () => {
  const others = Array.from({ length: 20 }, (_, index) => ({
    path: `/work/other-${index}`,
    branch: `other-${index}`,
  }))
  const runner = createFakeRemote({
    repo: REPO,
    listed: [...others, { path: WORKTREE, branch: BRANCH }],
    records: { [SHORT]: { claim: recordOf(), created: recordOf() } },
  })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(runner.world.addCount, 0)
})

test("a branch held by a later worktree refuses creation", async () => {
  const others = Array.from({ length: 20 }, (_, index) => ({
    path: `/work/other-${index}`,
    branch: `other-${index}`,
  }))
  const runner = createFakeRemote({
    repo: REPO,
    listed: [...others, { path: "/work/elsewhere", branch: BRANCH }],
    records: { [SHORT]: { claim: recordOf() } },
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("an attempt interrupted before the creation reuses its own claim", async () => {
  const claim = recordOf()
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim } } })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: true })
  assert.equal(runner.world.records.get(SHORT).claim, claim)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
  assert.equal(runner.world.addCount, 1)
  assert.equal(claimedAny(runner), false)
})

test("a tree without an ownership record is refused and never backfilled", async () => {
  const runner = createFakeRemote({ repo: REPO, listed: [{ path: WORKTREE, branch: BRANCH }] })
  await failsWith("WORKTREE_RECORD_MISSING", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.size, 0)
  assert.equal(runner.world.addCount, 0)
  assert.equal(claimedAny(runner), false)
})

test("another Session record is never overwritten or reused", async () => {
  const claim = recordOf(OTHER)
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim } } })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  const record = runner.world.records.get(SHORT)
  assert.equal(record.claim, claim)
  assert.equal(record.created, null)
  assert.equal(runner.world.addCount, 0)
})

test("a record of another repository is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf(SESSION, "/work/other") } } })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("an unreadable claim is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: "{ not json" } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a creation record without its worktree is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf(), created: recordOf() } } })
  await failsWith("WORKTREE_RECORD_MISMATCH", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a response lost after the add is recovered by a retry of the same claim", async () => {
  const runner = createFakeRemote({ repo: REPO, drops: ["create-after-add"] })
  await failsWith("REMOTE_COMMAND_FAILED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 1)
  assert.equal(runner.world.records.get(SHORT).created, null)
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(runner.world.addCount, 1)
  assert.equal(runner.world.recoverCount, 1)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("a response lost after a complete creation is recovered by a retry", async () => {
  const runner = createFakeRemote({ repo: REPO, drops: ["create-after-complete"] })
  await failsWith("REMOTE_COMMAND_FAILED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(runner.world.addCount, 1)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("a response lost before the creation reached the remote leaves nothing behind", async () => {
  const runner = createFakeRemote({ repo: REPO, drops: ["create-before"] })
  await failsWith("REMOTE_COMMAND_FAILED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.equal(result.created, true)
  assert.equal(runner.world.addCount, 1)
})

test("a claim that never reached the remote leaves nothing behind", async () => {
  const runner = createFakeRemote({ repo: REPO, drops: ["claim"] })
  await failsWith("REMOTE_COMMAND_FAILED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.size, 0)
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.equal(result.created, true)
  assert.equal(runner.world.addCount, 1)
})

test("a held operation lock refuses a retry", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf(), lock: true } } })
  await failsWith("WORKTREE_LOCKED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("an operation lock taken during the transaction refuses the creation", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), lock: true } },
    hideLockInState: true,
  })
  await failsWith("WORKTREE_LOCKED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("concurrent retries of one claim create exactly one tree", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  let locked
  const started = new Promise((resolve) => {
    locked = resolve
  })
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    holdLock: held,
    onLock: () => locked(),
  })
  const first = ensureRemoteWorktree(runner, REPO, SESSION, signal)
  await started
  const second = ensureRemoteWorktree(runner, REPO, SESSION, signal).then(
    () => "resolved",
    (error) => error.code,
  )
  const outcome = await second
  open()
  const result = await first
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: true })
  assert.equal(outcome, "WORKTREE_LOCKED")
  assert.equal(runner.world.addCount, 1)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("an occupied identity path is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, occupied: [WORKTREE] })
  await failsWith("WORKTREE_PATH_OCCUPIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.size, 0)
  assert.equal(runner.world.addCount, 0)
})

test("a branch without a worktree is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, branches: [BRANCH] })
  await failsWith("WORKTREE_BRANCH_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.size, 0)
  assert.equal(runner.world.addCount, 0)
})

test("a path that appears during the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => world.occupied.add(WORKTREE),
  })
  await failsWith("WORKTREE_PATH_OCCUPIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a branch that appears during the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => world.branches.add(BRANCH),
  })
  await failsWith("WORKTREE_BRANCH_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a tree on another branch that appears during the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => world.worktrees.push({ path: WORKTREE, branch: "dsh/other" }),
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a tree with this Session's identity that appears during the operation is adopted", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => world.worktrees.push({ path: WORKTREE, branch: BRANCH }),
  })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.recoverCount, 1)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("a creation record that appears during the operation is reused when it matches", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.records.get(SHORT).created = recordOf()
    },
  })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.recoverCount, 0)
})

test("a creation record of another identity that appears during the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.records.get(SHORT).created = recordOf(OTHER)
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a record claimed by another attempt first is refused", async () => {
  const foreign = recordOf(OTHER)
  const runner = createFakeRemote({
    repo: REPO,
    beforeClaim: (world) => world.records.set(SHORT, { claim: foreign, created: null, lock: false }),
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.get(SHORT).claim, foreign)
  assert.equal(runner.world.addCount, 0)
})

test("a repository path inside another repository is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, repoTop: "/work", repoPhysical: REPO })
  await failsWith("REPO_MISMATCH", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a path that is no repository is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, unusable: [REPO] })
  await failsWith("REPO_MISMATCH", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a symlinked repository path is accepted and recorded canonically", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    repoTop: "/real/demo",
    repoPhysical: "/real/demo",
    commonDir: "/real/demo/.git",
  })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.equal(result.created, true)
  const record = JSON.parse(runner.world.records.get(SHORT).claim)
  assert.equal(record.repository, "/real/demo")
  assert.ok(runner.runs.some((command) => command.includes(shq(`/real/demo/.git/dsh-remote-worktree/${SHORT}`))))
})

test("an empty Session identity is refused", async () => {
  const runner = createFakeRemote({ repo: REPO })
  await failsWith("INVALID_IDENTITY", () => ensureRemoteWorktree(runner, REPO, "", signal))
  assert.deepEqual(runner.runs, [])
})

test("a tree on another branch is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf() } },
    listed: [{ path: WORKTREE, branch: "dsh/other" }],
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
})

test("a branch held by another path is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf() } },
    listed: [
      { path: WORKTREE, branch: BRANCH },
      { path: "/work/other", branch: BRANCH },
    ],
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
})

test("a path that is no worktree root is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf() } },
    listed: [{ path: WORKTREE, branch: BRANCH }],
    worktreeTop: { [WORKTREE]: "/elsewhere" },
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
})

test("a relative git directory is resolved against the repository", async () => {
  const runner = createFakeRemote({ repo: REPO, commonDir: ".git" })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.equal(result.created, true)
  assert.ok(runner.runs.some((command) => command.includes(shq(RECORD_DIR))))
})

test("a repository without a git directory cannot hold a record", async () => {
  const runner = createFakeRemote({ repo: REPO, commonDir: "" })
  await failsWith("WORKTREE_RECORD_LOCATION_UNUSABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.size, 0)
})

test("a refused add records nothing", async () => {
  const runner = createFakeRemote({ repo: REPO, failAdd: true })
  await failsWith("WORKTREE_ADD_FAILED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.get(SHORT).created, null)
  assert.equal(runner.world.worktrees.length, 0)
  assert.equal(runner.world.addCount, 0)
})

test("an unverified tree is left in place without a creation record", async () => {
  const runner = createFakeRemote({ repo: REPO, unverifiedAdd: true })
  await failsWith("WORKTREE_UNCONFIRMED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.get(SHORT).created, null)
  assert.equal(runner.world.worktrees.length, 1)
  assert.equal(runner.world.addCount, 1)
})

test("a creation record that cannot be written leaves the tree unadopted", async () => {
  const runner = createFakeRemote({ repo: REPO, failCreatedWrite: true })
  await failsWith("WORKTREE_RECORD_UNWRITTEN", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.get(SHORT).created, null)
  assert.equal(runner.world.worktrees.length, 1)
})

test("an interrupted claim publication leaves nothing that blocks a retry", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [SHORT]: {} } })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: true })
  assert.equal(runner.world.records.get(SHORT).claim, recordOf())
  const claim = runner.runs.find((command) => command.includes(RECORD_MARKERS.claimed))
  assert.ok(claim.includes("mktemp"))
  assert.match(claim, /\bln\s/)
})

test("a host without flock refuses to operate", async () => {
  const runner = createFakeRemote({ repo: REPO, flockMissing: true })
  await failsWith("WORKTREE_LOCK_UNAVAILABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.records.size, 0)
  assert.equal(runner.world.addCount, 0)
})

test("a lock that cannot be opened refuses to operate", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    lockUnavailable: true,
  })
  await failsWith("WORKTREE_LOCK_UNAVAILABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a claim that vanished before the transaction is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.records.get(SHORT).claim = null
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a claim of another identity inside the transaction is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.records.get(SHORT).claim = recordOf(OTHER)
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("recovery refuses a path that is registered twice", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.worktrees.push({ path: WORKTREE, branch: BRANCH })
      world.worktrees.push({ path: WORKTREE, branch: BRANCH })
    },
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("recovery refuses a branch another tree also holds", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.worktrees.push({ path: WORKTREE, branch: BRANCH })
      world.worktrees.push({ path: "/work/other", branch: BRANCH })
    },
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("recovery refuses a tree whose common git directory differs", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    treeCommon: { [WORKTREE]: "/other/.git" },
    beforeCreate: (world) => world.worktrees.push({ path: WORKTREE, branch: BRANCH }),
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("recovery refuses a path another record already claims", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: { claim: recordOf() },
      [shortSessionId(OTHER)]: { claim: recordOf(OTHER) },
    },
    beforeCreate: (world) => world.worktrees.push({ path: WORKTREE, branch: BRANCH }),
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("recovery refuses when another record cannot be read", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: { claim: recordOf() },
      [shortSessionId(OTHER)]: { claim: recordOf(OTHER), unreadable: true },
    },
    beforeCreate: (world) => world.worktrees.push({ path: WORKTREE, branch: BRANCH }),
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("concurrent recovery of one claim completes exactly one record", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  let locked
  const started = new Promise((resolve) => {
    locked = resolve
  })
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    listed: [{ path: WORKTREE, branch: BRANCH }],
    holdLock: held,
    onLock: () => locked(),
  })
  const first = ensureRemoteWorktree(runner, REPO, SESSION, signal)
  await started
  const second = ensureRemoteWorktree(runner, REPO, SESSION, signal).then(
    () => "resolved",
    (error) => error.code,
  )
  const outcome = await second
  open()
  const result = await first
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: false })
  assert.equal(outcome, "WORKTREE_LOCKED")
  assert.equal(runner.world.recoverCount, 1)
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("the SSH pool is configured with every field its contract requires", async () => {
  const target = {
    machineId: null,
    alias: "example-host",
    host: "example.org",
    port: 2222,
    username: "demo",
    remotePath: REPO,
    localMirror: "/mirror/demo",
  }
  assert.deepEqual(poolConfig(target), {
    host: "example-host",
    port: 2222,
    username: "demo",
    backend: "openssh",
    maxOutputChars: 200000,
  })
  const seen = []
  class Pool {
    constructor(configuration, options) {
      seen.push({ configuration, options })
    }
    async exec(command, options) {
      seen.push({ command, options })
      return { code: 0, stdout: `remote output\n${OK_MARKER}`, stderr: "" }
    }
    async close() {
      seen.push({ closed: true })
    }
  }
  const runner = createRemoteRunner(target, { Pool })
  const result = await runner.run("printf 'remote output'", signal)
  assert.equal(result.ok, true)
  assert.ok(result.stdout.includes("remote output"))
  assert.deepEqual(seen[0].configuration, poolConfig(target))
  assert.equal(seen[1].options.timeoutMs, 120000)
  assert.equal(seen[1].options.signal, signal)
  await runner.close()
  assert.deepEqual(seen[2], { closed: true })
})

test("remote output beyond the capture limit is never reported as a complete result", async () => {
  const target = {
    machineId: null,
    alias: "example-host",
    host: "example.org",
    port: 2222,
    username: "demo",
    remotePath: REPO,
    localMirror: "/mirror/demo",
  }
  let payload = ""
  class Pool {
    async exec() {
      return { code: 0, stdout: payload, stderr: "" }
    }
    async close() {}
  }
  const runner = createRemoteRunner(target, { Pool })
  payload = `${'a'.repeat(200000 - OK_MARKER.length)}${OK_MARKER}`
  const exact = await runner.run("printf 'exact'", signal)
  assert.equal(exact.ok, true)
  assert.equal(exact.stdout.length, 200000)
  payload = `${'a'.repeat(200001 - OK_MARKER.length)}${OK_MARKER}`
  const oversized = await runner.run("printf 'oversized'", signal)
  assert.equal(oversized.ok, false)
  assert.equal(oversized.stdout.length, 200000)
})

test("an oversized worktree list fails closed before anything is created", async () => {
  const target = {
    machineId: null,
    alias: "example-host",
    host: "example.org",
    port: 2222,
    username: "demo",
    remotePath: REPO,
    localMirror: "/mirror/demo",
  }
  const fake = createFakeRemote({ repo: REPO })
  class Pool {
    async exec(command) {
      const result = await fake.run(command)
      if (command.includes("worktree list --porcelain")) {
        const padding = Array.from(
          { length: 5000 },
          (_, index) => `worktree /work/other-${index}\nbranch refs/heads/other-${index}\n`,
        ).join("")
        return { code: 0, stdout: `${padding}${result.stdout}`, stderr: "" }
      }
      return { code: 0, stdout: result.stdout, stderr: result.stderr }
    }
    async close() {}
  }
  const runner = createRemoteRunner(target, { Pool })
  await failsWith("REMOTE_COMMAND_FAILED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(fake.world.records.size, 0)
  assert.equal(fake.world.addCount, 0)
  assert.ok(fake.runs.some((command) => command.includes("worktree list --porcelain")))
  await runner.close()
})

const FOREIGN = shortSessionId(OTHER)

test("another record that claims this path is found even when its JSON escapes it", async () => {
  const repo = '/work/de"mo'
  const { worktreePath, branch } = worktreeLocation(repo, SHORT)
  const runner = createFakeRemote({
    repo,
    records: {
      [SHORT]: { claim: recordOf(SESSION, repo, worktreePath, branch) },
      [FOREIGN]: { claim: recordOf(OTHER, repo, worktreePath, branch) },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, repo, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("another record that claims this path is found through an equivalent JSON escape", async () => {
  const escaped = recordOf(OTHER, REPO, WORKTREE, BRANCH).replace(/\//g, "\\u002f")
  const runner = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: { claim: recordOf() },
      [FOREIGN]: { claim: escaped },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("another record that claims this branch is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: { claim: recordOf() },
      [FOREIGN]: { claim: recordOf(OTHER, REPO, "/work/other-tree", BRANCH) },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("another record of this Session is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: { claim: recordOf() },
      [FOREIGN]: { claim: recordOf(SESSION, REPO, "/work/other-tree", "dsh/other") },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("an unrelated record of another Session does not block the creation", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [FOREIGN]: { claim: recordOf(OTHER, REPO, "/work/other-tree", "dsh/other") } },
  })
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: true })
  assert.equal(runner.world.addCount, 1)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("a scan of many other Session records above the former cap still creates the worktree", async () => {
  const records = {}
  for (let index = 0; index < 40; index += 1) {
    const session = `session-other-${index}`
    const short = shortSessionId(session)
    const { worktreePath, branch } = worktreeLocation(REPO, short)
    const record = recordOf(session, REPO, worktreePath, branch)
    records[short] = { claim: record, created: record }
  }
  const fake = createFakeRemote({ repo: REPO, records })
  const scanLengths = []
  const runner = {
    async run(command) {
      const result = await fake.run(command)
      if (command.includes(RECORD_MARKERS.scanBegin)) scanLengths.push(result.stdout.length)
      return result
    },
    close: () => fake.close(),
  }
  const result = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.deepEqual(result, { worktreePath: WORKTREE, branch: BRANCH, created: true })
  assert.equal(fake.world.addCount, 1)
  assert.equal(fake.world.records.get(SHORT).created, recordOf())
  assert.ok(scanLengths.length > 0, "the scan ran")
  for (const length of scanLengths) {
    assert.ok(length > 4000, `the scan output (${length}) exceeds the former cap`)
    assert.ok(length <= 200000, `the scan output (${length}) stays inside the current cap`)
  }
})

test("an empty record of another Session is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [FOREIGN]: { claim: "" } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a record of another Session that is not JSON is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, records: { [FOREIGN]: { claim: "not json" } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a record of another Session without a field is refused", async () => {
  const partial = JSON.stringify({ version: 1, sourceSessionId: OTHER, repository: REPO, worktreePath: "/work/other-tree" })
  const runner = createFakeRemote({ repo: REPO, records: { [FOREIGN]: { claim: partial } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a record of another Session of another version is refused", async () => {
  const other = { ...ownershipRecord(OTHER, REPO, "/work/other-tree", "dsh/other"), version: 2 }
  const runner = createFakeRemote({ repo: REPO, records: { [FOREIGN]: { claim: JSON.stringify(other) } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a record whose bytes a command substitution would change is refused", async () => {
  const damaged = `${recordOf(OTHER, REPO, "/work/other-tree", "dsh/other")}\u0000junk`
  const runner = createFakeRemote({ repo: REPO, records: { [FOREIGN]: { claim: damaged } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a record with a NUL inside its JSON is refused", async () => {
  const embedded = recordOf(OTHER, REPO, "/work/other-tree", "dsh/other").replace('"version":1', '"version":1\u0000')
  const runner = createFakeRemote({ repo: REPO, records: { [FOREIGN]: { claim: embedded } } })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a claim of this Session that is damaged during the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.records.get(SHORT).claim = `${recordOf()}\u0000junk`
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.worktrees.length, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a creation record of this Session that is damaged during the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    beforeCreate: (world) => {
      world.records.get(SHORT).created = `${recordOf()}\u0000junk`
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.worktrees.length, 0)
})

test("a damaged record of another Session inside the operation is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    listed: [{ path: WORKTREE, branch: BRANCH }],
    beforeCreate: (world) => {
      world.records.set(FOREIGN, {
        claim: `${recordOf(OTHER, REPO, "/work/other-tree", "dsh/other")}\u0000junk`,
        created: null,
        lock: false,
        unreadable: false,
      })
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.recoverCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a scan that loses its end marker is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, scanDrop: "end" })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a scan whose count disagrees is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, scanDrop: "count" })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a scan with an unterminated record is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, scanDrop: "record" })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("a scan without its digest is refused", async () => {
  const runner = createFakeRemote({ repo: REPO, scanDrop: "digest" })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
})

test("records that change between the scan and the operation are refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    listed: [{ path: WORKTREE, branch: BRANCH }],
    beforeCreate: (world) => {
      world.records.set(FOREIGN, {
        claim: recordOf(OTHER, REPO, "/work/other-tree", "dsh/other"),
        created: null,
        lock: false,
        unreadable: false,
      })
    },
  })
  await failsWith("WORKTREE_RECORDS_CHANGED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.recoverCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
})

test("a host that cannot digest the records refuses to adopt a tree", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() } },
    listed: [{ path: WORKTREE, branch: BRANCH }],
    digestMissing: true,
  })
  await failsWith("WORKTREE_SCAN_UNAVAILABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.recoverCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("every record read is checked for damaged bytes", async () => {
  const runner = createFakeRemote({ repo: REPO })
  await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  const scan = runner.runs.find((command) => command.includes(RECORD_MARKERS.scanBegin))
  const operation = runner.runs.find((command) => command.includes(RECORD_MARKERS.locked))
  assert.ok(scan, "the scan command was sent")
  assert.ok(operation, "the operation command was sent")
  for (const command of [scan, operation]) {
    assert.ok(command.includes("cksum"), "the digest is taken")
    assert.ok(command.includes("tr -d"), "NUL bytes are detected")
  }
  assert.ok(scan.includes(RECORD_MARKERS.recoverScanFailed))
  assert.ok(operation.includes(RECORD_MARKERS.claimUnreadable))
  assert.ok(operation.includes(RECORD_MARKERS.createdUnreadable))
})

test("a record that appears while a tree is created stops the creation", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    beforeCreate: (world) => {
      world.records.set(FOREIGN, {
        claim: recordOf(OTHER, REPO, WORKTREE, BRANCH),
        created: null,
        lock: false,
        unreadable: false,
      })
    },
  })
  await failsWith("WORKTREE_RECORDS_CHANGED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 0)
  assert.equal(runner.world.records.get(FOREIGN).claim, recordOf(OTHER, REPO, WORKTREE, BRANCH))
})

test("a host that cannot digest the records refuses to create a tree", async () => {
  const runner = createFakeRemote({ repo: REPO, digestMissing: true })
  await failsWith("WORKTREE_SCAN_UNAVAILABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 0)
})

test("a record that cannot be read while a tree is created is refused", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    beforeCreate: (world) => {
      world.records.set(FOREIGN, {
        claim: recordOf(OTHER, REPO, "/work/other-tree", "dsh/other"),
        created: null,
        lock: false,
        unreadable: true,
      })
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("a record with damaged bytes stops a creation", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    beforeCreate: (world) => {
      world.records.set(FOREIGN, {
        claim: recordOf(OTHER, REPO, "/work/other-tree", "dsh/other") + "\u0000junk",
        created: null,
        lock: false,
        unreadable: false,
      })
    },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("the operation verifies the records of other Sessions inside the lock", async () => {
  const runner = createFakeRemote({ repo: REPO })
  await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  const operation = runner.runs.find((command) => command.includes(RECORD_MARKERS.locked))
  assert.ok(operation.includes("rwt_records"), "the operation verifies the records")
  assert.ok(operation.lastIndexOf("rwt_records") < operation.indexOf("worktree add"), "the records are verified before the tree is created")
})

function projectOf(alias) {
  return {
    dir: "/mirror/demo",
    host: "example.org",
    port: 22,
    username: "demo",
    remotePath: "/work/demo",
    alias,
    machineId: "m1",
  }
}

test("isUsableAlias refuses blanks and pattern characters", () => {
  assert.equal(isUsableAlias("demo"), true)
  assert.equal(isUsableAlias("demo-1.example"), true)
  assert.equal(isUsableAlias(""), false)
  assert.equal(isUsableAlias("a b"), false)
  assert.equal(isUsableAlias("a\tb"), false)
  assert.equal(isUsableAlias("a*"), false)
  assert.equal(isUsableAlias("a?"), false)
  assert.equal(isUsableAlias("a!"), false)
  assert.equal(isUsableAlias("a,b"), false)
})

test("a mirror without a usable SSH alias is refused", async () => {
  const ctx = ctxWith([projectOf("bad alias")])
  const error = await failsWith("ALIAS_UNUSABLE", () => resolveSourceTarget(ctx, "/mirror/demo/src"))
  assert.match(error.message, /usable SSH alias/)
})

test("a usable alias resolves the remote target", async () => {
  const ctx = ctxWith([projectOf("demo")])
  const target = await resolveSourceTarget(ctx, "/mirror/demo/src")
  assert.equal(target.alias, "demo")
  assert.equal(target.remotePath, "/work/demo")
  assert.equal(target.machineId, "m1")
  assert.equal(target.localMirror, "/mirror/demo")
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

/** A Host context whose `get` answers the dshRemote service and nothing else. */
function ctxWith(projects) {
  return cordisCtx({
    get: (name) =>
      name === "dshRemote"
        ? {
            async listRemoteProjects() {
              return projects
            },
          }
        : undefined,
  })
}

test("a context that refuses the direct property still resolves through get", async () => {
  const ctx = ctxWith([projectOf("demo")])
  assert.throws(() => ctx.dshRemote, /without inject/)
  const target = await resolveSourceTarget(ctx, "/mirror/demo/src")
  assert.equal(target.alias, "demo")
  assert.equal(target.localMirror, "/mirror/demo")
})

test("a Host without an active dshRemote service fails closed", async () => {
  // Not provided at all, and a provider that is not active: `get` answers undefined for both.
  await failsWith("CAPABILITY_MISSING", () =>
    resolveSourceTarget(cordisCtx({ get: () => undefined }), "/mirror/demo/src"),
  )
  // Provided, but without the method this handoff needs.
  await failsWith("CAPABILITY_MISSING", () =>
    resolveSourceTarget(cordisCtx({ get: () => ({}) }), "/mirror/demo/src"),
  )
  // A reflection layer that cannot answer.
  await failsWith("CAPABILITY_MISSING", () =>
    resolveSourceTarget(
      {
        get() {
          throw new Error("the reflection layer is unavailable")
        },
      },
      "/mirror/demo/src",
    ),
  )
  // No reflection layer at all.
  await failsWith("CAPABILITY_MISSING", () => resolveSourceTarget({}, "/mirror/demo/src"))
})

/** The published spelling of a junctioned mirror beside the physical one the Host records. */
const JUNCTION = {
  "/mirror/demo": "/real/demo",
  "/real/demo": "/real/demo",
}
const physical = (value) => JUNCTION[value] ?? value

test("a Session that runs in the physical spelling of a junctioned mirror resolves", async () => {
  const ctx = ctxWith([projectOf("demo")])
  const target = await resolveSourceTarget(ctx, "/real/demo/src", { realpath: physical })
  assert.equal(target.alias, "demo")
  assert.equal(target.remotePath, "/work/demo")
  assert.equal(target.machineId, "m1")
  assert.equal(target.localMirror, "/mirror/demo")
})

test("the deepest mirror owns a Session that runs inside a nested mirror", async () => {
  const outer = { ...projectOf("outer"), dir: "/mirror", remotePath: "/work" }
  const ctx = ctxWith([outer, projectOf("demo")])
  const target = await resolveSourceTarget(ctx, "/mirror/demo/src", { realpath: (value) => value })
  assert.equal(target.alias, "demo")
  assert.equal(target.remotePath, "/work/demo")
})

test("two mirrors at the same depth stay ambiguous", async () => {
  const twin = { ...projectOf("demo"), dir: "/real/demo" }
  const ctx = ctxWith([projectOf("demo"), twin])
  await failsWith("SOURCE_AMBIGUOUS", () =>
    resolveSourceTarget(ctx, "/real/demo/src", { realpath: physical }),
  )
})

test("a working directory outside every mirror fails closed and says what was checked", async () => {
  const ctx = ctxWith([projectOf("demo")])
  const error = await failsWith("SOURCE_NOT_BOUND", () =>
    resolveSourceTarget(ctx, "/elsewhere/src", { realpath: (value) => value }),
  )
  assert.match(error.message, /not inside any remote workspace mirror/)
  assert.match(error.message, /checked 1 mirror\b/)
})

test("realpathOf answers null where no file system can resolve a path", () => {
  assert.equal(realpathOf(null, "/mirror/demo"), null)
  assert.equal(realpathOf({}, "/mirror/demo"), null)
  assert.equal(
    realpathOf(
      {
        realpathSync: () => {
          throw new Error("ENOENT")
        },
      },
      "/mirror/demo",
    ),
    null,
  )
  assert.equal(realpathOf({ realpathSync: (value) => value }, ""), null)
})

test("the default resolver reads the physical spelling from the file system", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-mirror-"))
  const real = path.join(base, "real")
  const link = path.join(base, "link")
  fs.mkdirSync(path.join(real, "src"), { recursive: true })
  try {
    fs.symlinkSync(real, link, "junction")
  } catch {
    fs.rmSync(base, { recursive: true, force: true })
    t.skip("this platform refuses a junction")
    return
  }
  try {
    const ctx = ctxWith([{ ...projectOf("demo"), dir: link }])
    const target = await resolveSourceTarget(ctx, path.join(real, "src"))
    assert.equal(target.localMirror, link)
    assert.equal(target.alias, "demo")
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("a symbolic link that leaves the mirror binds no repository", async () => {
  const escaping = { "/mirror/demo": "/real/demo", "/mirror/demo/link": "/outside/target" }
  const ctx = ctxWith([projectOf("demo")])
  const error = await failsWith("SOURCE_NOT_BOUND", () =>
    resolveSourceTarget(ctx, "/mirror/demo/link", { realpath: (value) => escaping[value] ?? value }),
  )
  assert.match(error.message, /checked 1 mirror\b/)
})

test("case folding follows the Host platform", async () => {
  const ctx = ctxWith([{ ...projectOf("demo"), dir: "/work/demo" }])
  const realpath = (value) => value
  // A POSIX host tells the two spellings apart, and so does a host whose platform is unknown.
  await failsWith("SOURCE_NOT_BOUND", () =>
    resolveSourceTarget(ctx, "/work/Demo/src", { realpath, platform: "linux" }),
  )
  await failsWith("SOURCE_NOT_BOUND", () =>
    resolveSourceTarget(ctx, "/work/Demo/src", { realpath, platform: null }),
  )
  const target = await resolveSourceTarget(ctx, "/work/Demo/src", { realpath, platform: "win32" })
  assert.equal(target.alias, "demo")
  assert.equal(target.localMirror, "/work/demo")
})

test("a mirror whose physical spelling is unknown falls back to the written one", async () => {
  const ctx = ctxWith([projectOf("demo")])
  const target = await resolveSourceTarget(ctx, "/mirror/demo/src", {
    realpath: (value) => (value === "/mirror/demo" ? null : value),
    platform: "linux",
  })
  assert.equal(target.alias, "demo")
  assert.equal(target.localMirror, "/mirror/demo")
})

const BRIDGE_TARGET = {
  alias: "example-host",
  port: 2222,
  username: "demo",
  remotePath: REPO,
  localMirror: "/mirror/demo",
}

/** A synthetic profile whose node_modules holds one dsh-remote-shaped package. */
function syntheticProfile(bridgeSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-profile-"))
  const packageDir = path.join(dir, "node_modules", "dsh-remote")
  fs.mkdirSync(path.join(packageDir, "lib"), { recursive: true })
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      name: "dsh-remote",
      version: "0.0.0-synthetic",
      type: "module",
      exports: { "./deck-bridge": "./lib/deck-bridge.js" },
    }),
  )
  fs.writeFileSync(path.join(packageDir, "lib", "deck-bridge.js"), bridgeSource)
  return dir
}

function removeProfile(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* the temporary directory stays */
  }
}

const POOL_SOURCE = [
  "export const seen = []",
  "export class SystemOpenSshPool {",
  "  constructor(config, options) {",
  "    seen.push({ config, options })",
  "  }",
  "  async exec(command, options) {",
  "    seen.push({ command, options })",
  `    return { code: 0, stdout: "pool output\\n${OK_MARKER}", stderr: "" }`,
  "  }",
  "  async close() {",
  "    seen.push({ closed: true })",
  "  }",
  "}",
  "",
].join("\n")

/** A Host context whose `get` answers the profile context and nothing else. */
function profileCtx(profile) {
  return cordisCtx({
    get: (name) => (name === "profileContext" ? profile : undefined),
  })
}

test("the bridge anchors follow DSH's own order and drop duplicates", () => {
  const profile = { dir: "/profile", installAnchor: "/app/package.json" }
  assert.deepEqual(bridgeAnchors(profileCtx(profile)), ["/app/package.json", "/profile/package.json"])
  const loader = cordisCtx({
    get: (name) => (name === "loader" ? { context: profile } : undefined),
  })
  assert.deepEqual(bridgeAnchors(loader), ["/app/package.json", "/profile/package.json"])
  const both = cordisCtx({
    get: (name) =>
      name === "profileContext" ? profile : name === "loader" ? { context: { dir: "/other" } } : undefined,
  })
  assert.deepEqual(bridgeAnchors(both), ["/app/package.json", "/profile/package.json", "/other/package.json"])
  assert.deepEqual(bridgeAnchors(cordisCtx({ get: () => undefined })), [])
  assert.deepEqual(bridgeAnchors({}), [])
})

test("the deck bridge resolves from the profile manifest when the app anchor cannot", async () => {
  const dir = syntheticProfile(POOL_SOURCE)
  try {
    const ctx = profileCtx({ dir, installAnchor: path.join(dir, "app", "package.json") })
    const bridge = await loadDeckBridge(ctx)
    assert.equal(typeof bridge.SystemOpenSshPool, "function")
  } finally {
    removeProfile(dir)
  }
})

test("a runner without an injected pool builds it from the resolved bridge", async () => {
  const dir = syntheticProfile(POOL_SOURCE)
  try {
    const ctx = profileCtx({ dir, installAnchor: path.join(dir, "app", "package.json") })
    const bridge = await loadDeckBridge(ctx)
    const runner = createRemoteRunner(BRIDGE_TARGET, { ctx })
    const result = await runner.run("printf 'pool output'", signal)
    assert.equal(result.ok, true)
    assert.ok(result.stdout.includes("pool output"))
    assert.deepEqual(bridge.seen[0].config, poolConfig(BRIDGE_TARGET))
    await runner.close()
    assert.deepEqual(bridge.seen.at(-1), { closed: true })
  } finally {
    removeProfile(dir)
  }
})

test("a Host without a profile context or a resolvable bridge fails closed", async () => {
  await failsWith("CAPABILITY_MISSING", () => loadDeckBridge(cordisCtx({ get: () => undefined })))
  await failsWith("CAPABILITY_MISSING", () => loadDeckBridge({}))
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-empty-"))
  try {
    await failsWith("CAPABILITY_MISSING", () => loadDeckBridge(profileCtx({ dir: empty })))
  } finally {
    removeProfile(empty)
  }
  const runner = createRemoteRunner(BRIDGE_TARGET)
  await failsWith("CAPABILITY_MISSING", () => runner.run("printf 'x'", signal))
})

test("a bridge without a pool class fails closed", async () => {
  const dir = syntheticProfile("export const SystemOpenSshPool = 42\n")
  try {
    const ctx = profileCtx({ dir })
    const error = await failsWith("CAPABILITY_MISSING", () =>
      createRemoteRunner(BRIDGE_TARGET, { ctx }).run("printf 'x'", signal),
    )
    assert.match(error.message, /SystemOpenSshPool/)
  } finally {
    removeProfile(dir)
  }
})

const BASE_BRANCH = "main"
const BASE_COMMIT = "a".repeat(40)

function baseOf(session = SESSION, repository = REPO, path = WORKTREE, branch = BRANCH, baseBranch = BASE_BRANCH, baseCommit = BASE_COMMIT, createdAt = 111) {
  return JSON.stringify(worktreeBaseRecord(session, repository, path, branch, baseBranch, baseCommit, createdAt))
}

function bindingOf(overrides = {}) {
  return { sourceSessionId: SESSION, repository: REPO, worktreePath: WORKTREE, branch: BRANCH, ...overrides }
}

function targetOf(overrides = {}) {
  return { ...bindingOf(), baseBranch: BASE_BRANCH, baseCommit: BASE_COMMIT, createdAt: 111, ...overrides }
}

function recordEntry(claim = null, created = null, extra = {}) {
  return {
    claim,
    created,
    base: null,
    removed: null,
    lock: false,
    unreadable: false,
    baseUnreadable: false,
    removedUnreadable: false,
    ...extra,
  }
}

/** The cleanup script frames the tombstone JSON as <json>@<end>; make the test double emit that protocol. */
function withFramedTombstones(runner) {
  const run = runner.run.bind(runner)
  runner.run = async (command) => {
    const result = await run(command)
    if (typeof result?.stdout !== "string") return result
    const from = result.stdout.indexOf(RECORD_MARKERS.removedFile)
    if (from < 0) return result
    const start = from + RECORD_MARKERS.removedFile.length
    const to = result.stdout.indexOf(RECORD_MARKERS.removedEnd, start)
    if (to < 0) return result
    if (result.stdout.slice(start, to).endsWith("@")) return result
    return { ...result, stdout: `${result.stdout.slice(0, to)}@${result.stdout.slice(to)}` }
  }
  return runner
}

async function primed(extra = {}) {
  const runner = withFramedTombstones(createFakeRemote({ repo: REPO, ...extra }))
  await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  const target = await resolveWorktreeOwnership(runner, bindingOf(), signal)
  return { runner, target }
}

async function cleanupOf(extra = {}) {
  const { runner, target } = await primed(extra)
  const outcome = await removeRemoteWorktree(runner, target, signal)
  return { runner, target, outcome }
}

function assertRetainedTree(runner, outcome, code) {
  assert.equal(outcome.status, "retained")
  assert.equal(outcome.reason.code, code)
  assert.ok(outcome.reason.message.length > 0)
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.equal(runner.world.records.get(SHORT).removed, null)
}

test("baseline and tombstone records keep the v1 identity fields", () => {
  assert.deepEqual(worktreeBaseRecord(SESSION, REPO, WORKTREE, BRANCH, null, BASE_COMMIT, 42), {
    version: 1,
    sourceSessionId: SESSION,
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    baseBranch: null,
    baseCommit: BASE_COMMIT,
    createdAt: 42,
  })
  assert.deepEqual(worktreeRemovedRecord(bindingOf(), 43), {
    version: 1,
    sourceSessionId: SESSION,
    repository: REPO,
    worktreePath: WORKTREE,
    branch: BRANCH,
    removedAt: 43,
  })
})

test("creating a worktree records its baseline beside untouched v1 records", async () => {
  const { runner, target } = await primed()
  const record = runner.world.records.get(SHORT)
  assert.equal(record.claim, recordOf())
  assert.equal(record.created, recordOf())
  const base = JSON.parse(record.base)
  assert.equal(base.version, 1)
  assert.equal(base.sourceSessionId, SESSION)
  assert.equal(base.repository, REPO)
  assert.equal(base.worktreePath, WORKTREE)
  assert.equal(base.branch, BRANCH)
  assert.equal(base.baseBranch, BASE_BRANCH)
  assert.equal(base.baseCommit, BASE_COMMIT)
  assert.ok(Number.isFinite(base.createdAt))
  assert.deepEqual(target, { ...bindingOf(), baseBranch: BASE_BRANCH, baseCommit: BASE_COMMIT, createdAt: base.createdAt })
  assert.ok(runner.runs.some((command) => command.includes("symbolic-ref --quiet --short HEAD")))
})

test("a detached HEAD without a configured base branch refuses creation", async () => {
  const runner = createFakeRemote({ repo: REPO, headBranch: null })
  await failsWith("SOURCE_BRANCH_UNRESOLVED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  const record = runner.world.records.get(SHORT)
  assert.notEqual(record, undefined)
  assert.equal(record.created, null)
  assert.equal(record.base, null)
  assert.equal(runner.world.addCount, 0)
  assert.deepEqual(runner.world.worktrees, [])
  assert.equal(runner.world.branches.has(BRANCH), false)
})

test("creation refuses when the repository moves off the captured baseline", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    beforeCreate: (world) => {
      world.headBranch = "release"
    },
  })
  await failsWith("WORKTREE_BASE_CHANGED", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.worktrees.length, 0)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

test("creation refuses a conflicting pre-existing base record", async () => {
  const conflicting = baseOf(SESSION, REPO, WORKTREE, BRANCH, "release", BASE_COMMIT, 1)
  const runner = createFakeRemote({
    repo: REPO,
    beforeClaim: (world) => {
      world.records.set(SHORT, recordEntry(recordOf(), null, { base: conflicting }))
    },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => ensureRemoteWorktree(runner, REPO, SESSION, signal))
  const record = runner.world.records.get(SHORT)
  assert.equal(record.created, null)
  assert.equal(record.base, conflicting)
})

test("a failed baseline write does not fail creation and cleanup later keeps the tree", async () => {
  const runner = createFakeRemote({ repo: REPO, failBaseWrite: true })
  const created = await ensureRemoteWorktree(runner, REPO, SESSION, signal)
  assert.equal(created.created, true)
  const record = runner.world.records.get(SHORT)
  assert.equal(record.created, recordOf())
  assert.equal(record.base, null)
  await failsWith("WORKTREE_BASE_UNKNOWN", () => resolveWorktreeOwnership(runner, bindingOf(), signal))
  const outcome = await removeRemoteWorktree(runner, targetOf(), signal)
  assert.equal(outcome.status, "retained")
  assert.equal(outcome.reason.code, "WORKTREE_BASE_UNKNOWN")
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(runner.world.branches.has(BRANCH), true)
})

test("resolveWorktreeOwnership verifies identity and returns the recorded baseline", async () => {
  const { runner, target } = await primed()
  assert.equal(target.sourceSessionId, SESSION)
  assert.equal(target.repository, REPO)
  assert.equal(target.worktreePath, WORKTREE)
  assert.equal(target.branch, BRANCH)
  assert.equal(target.baseBranch, BASE_BRANCH)
  assert.equal(target.baseCommit, BASE_COMMIT)
  assert.ok(Number.isFinite(target.createdAt))
  assert.equal(runner.world.cleanupCount, 0)
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => resolveWorktreeOwnership(runner, bindingOf({ branch: "dsh/" + shortSessionId(OTHER) }), signal))
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => resolveWorktreeOwnership(runner, bindingOf({ worktreePath: "/work/other-wt" }), signal))
  await failsWith("REPO_MISMATCH", () => resolveWorktreeOwnership(runner, bindingOf({ repository: "/work/other" }), signal))
  await failsWith("INVALID_IDENTITY", () => resolveWorktreeOwnership(runner, bindingOf({ sourceSessionId: "" }), signal))
})

test("resolveWorktreeOwnership refuses missing, unreadable and conflicting records", async () => {
  await failsWith("WORKTREE_RECORD_MISSING", () => resolveWorktreeOwnership(createFakeRemote({ repo: REPO }), bindingOf(), signal))
  const missingCreated = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf() } } })
  await failsWith("WORKTREE_RECORD_MISSING", () => resolveWorktreeOwnership(missingCreated, bindingOf(), signal))
  const damaged = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() + String.fromCharCode(0), created: recordOf(), base: baseOf() } },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => resolveWorktreeOwnership(damaged, bindingOf(), signal))
  const unreadable = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(), unreadable: true } },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => resolveWorktreeOwnership(unreadable, bindingOf(), signal))
  const conflict = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(OTHER, REPO, WORKTREE, BRANCH), base: baseOf() } },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => resolveWorktreeOwnership(conflict, bindingOf(), signal))
  const baseMissing = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf(), created: recordOf() } } })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => resolveWorktreeOwnership(baseMissing, bindingOf(), signal))
  const baseUnreadable = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(), baseUnreadable: true } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => resolveWorktreeOwnership(baseUnreadable, bindingOf(), signal))
  const foreignBase = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(OTHER, REPO, WORKTREE, BRANCH) } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => resolveWorktreeOwnership(foreignBase, bindingOf(), signal))
})

test("a clean worktree is removed with a tombstone while its branch stays", async () => {
  const { runner, target, outcome } = await cleanupOf()
  assert.deepEqual(outcome, { status: "removed", reason: null })
  const record = runner.world.records.get(SHORT)
  assert.equal(record.claim, recordOf())
  assert.equal(record.created, recordOf())
  const removed = JSON.parse(record.removed)
  assert.equal(removed.version, 1)
  assert.equal(removed.sourceSessionId, SESSION)
  assert.equal(removed.repository, REPO)
  assert.equal(removed.worktreePath, WORKTREE)
  assert.equal(removed.branch, BRANCH)
  assert.ok(Number.isFinite(removed.removedAt))
  assert.deepEqual(removed, worktreeRemovedRecord(target, removed.removedAt))
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(runner.world.branches.has(BRANCH), true)
  const cleanup = runner.runs.filter((command) => command.includes(RECORD_MARKERS.cleanupMode)).at(-1)
  assert.ok(cleanup.includes("flock -n 9"))
  assert.ok(cleanup.includes('git -C "$repo" worktree remove -- "$path"'))
  assert.ok(cleanup.includes("rev-parse --git-path modules"))
  assert.ok(cleanup.includes('[ -e "$modules" ] || [ -L "$modules" ]'))
  assert.ok(cleanup.includes("merge-base --is-ancestor"))
  assert.ok(cleanup.includes("status --porcelain=v1 --untracked-files=all --ignore-submodules=none"))
  assert.ok(!cleanup.includes("--force"))
  assert.ok(!cleanup.includes("branch -d"))
  assert.ok(!cleanup.includes("branch -D"))
  assert.ok(!cleanup.includes('merge-base --is-ancestor "refs/heads/$branch" "refs/heads/$basebranch"'))
  assert.ok(!cleanup.includes("submodule status"))
  assert.ok(!cleanup.includes(".gitmodules"))
  assert.ok(!cleanup.includes("UNMERGED"))
  assert.ok(!cleanup.includes("BRANCH_DELETE"))
  assert.deepEqual(await removeRemoteWorktree(runner, target, signal), { status: "already_removed", reason: null })
  assert.equal(runner.world.branches.has(BRANCH), true)
})

test("cleanup frames its tombstone with the @ separator and is idempotent on retry", async () => {
  const { runner, target, outcome } = await cleanupOf()
  assert.deepEqual(outcome, { status: "removed", reason: null })
  const cleanup = runner.runs.filter((command) => command.includes(RECORD_MARKERS.cleanupMode)).at(-1)
  assert.ok(cleanup.includes(`${RECORD_MARKERS.removedFile}%s@${RECORD_MARKERS.removedEnd}`))
  const printed = []
  const run = runner.run
  runner.run = async (command) => {
    const result = await run(command)
    printed.push(result.stdout)
    return result
  }
  assert.deepEqual(await removeRemoteWorktree(runner, target, signal), { status: "already_removed", reason: null })
  assert.ok(
    printed.some((stdout) =>
      stdout.includes(`${RECORD_MARKERS.removedFile}${runner.world.records.get(SHORT).removed}@${RECORD_MARKERS.removedEnd}`),
    ),
  )
  assert.ok(printed.some((stdout) => stdout.includes(RECORD_MARKERS.alreadyRemoved)))
})

test("a tombstone frame with a missing or altered @ separator is rejected", async () => {
  for (const alter of [
    (stdout) => stdout.replace(`@${RECORD_MARKERS.removedEnd}`, RECORD_MARKERS.removedEnd),
    (stdout) => stdout.replace(`@${RECORD_MARKERS.removedEnd}`, `@@${RECORD_MARKERS.removedEnd}`),
    (stdout) => stdout.replace(`@${RECORD_MARKERS.removedEnd}`, ` @${RECORD_MARKERS.removedEnd}`),
  ]) {
    const { runner, target } = await primed()
    runner.world.worktrees.splice(0)
    runner.world.branches.delete(BRANCH)
    const tombstone = JSON.stringify(worktreeRemovedRecord(target, 9))
    runner.world.records.get(SHORT).removed = tombstone
    const run = runner.run
    runner.run = async (command) => {
      const result = await run(command)
      return typeof result?.stdout === "string" ? { ...result, stdout: alter(result.stdout) } : result
    }
    const outcome = await removeRemoteWorktree(runner, target, signal)
    assert.equal(outcome.status, "retained")
    assert.equal(outcome.reason.code, "WORKTREE_RECORD_UNREADABLE")
    assert.equal(runner.world.records.get(SHORT).removed, tombstone)
  }
})

test("a framed tombstone conflicts while the tree or path remains and accepts a retained branch", async () => {
  const tombstone = JSON.stringify(worktreeRemovedRecord(bindingOf(), 9))
  const tree = await primed()
  tree.runner.world.records.get(SHORT).removed = tombstone
  const treeOutcome = await removeRemoteWorktree(tree.runner, tree.target, signal)
  assert.equal(treeOutcome.status, "retained")
  assert.equal(treeOutcome.reason.code, "WORKTREE_RECORD_CONFLICT")
  assert.equal(tree.runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(tree.runner.world.branches.has(BRANCH), true)
  assert.equal(tree.runner.world.records.get(SHORT).removed, tombstone)
  const branch = await primed()
  branch.runner.world.worktrees.splice(0)
  branch.runner.world.records.get(SHORT).removed = tombstone
  const branchOutcome = await removeRemoteWorktree(branch.runner, branch.target, signal)
  assert.deepEqual(branchOutcome, { status: "already_removed", reason: null })
  assert.equal(branch.runner.world.branches.has(BRANCH), true)
  assert.equal(branch.runner.world.records.get(SHORT).removed, tombstone)
  const occupied = await primed()
  occupied.runner.world.worktrees.splice(0)
  occupied.runner.world.branches.delete(BRANCH)
  occupied.runner.world.occupied.add(WORKTREE)
  occupied.runner.world.records.get(SHORT).removed = tombstone
  const occupiedOutcome = await removeRemoteWorktree(occupied.runner, occupied.target, signal)
  assert.equal(occupiedOutcome.status, "retained")
  assert.equal(occupiedOutcome.reason.code, "WORKTREE_RECORD_CONFLICT")
  assert.equal(occupied.runner.world.records.get(SHORT).removed, tombstone)
})

test("a cleanup retry after a lost response is idempotent", async () => {
  const { runner, target } = await primed({ drops: ["cleanup-after"] })
  await failsWith("REMOTE_COMMAND_FAILED", () => removeRemoteWorktree(runner, target, signal))
  const record = runner.world.records.get(SHORT)
  assert.ok(record.removed)
  assert.equal(runner.world.worktrees.length, 0)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.deepEqual(await removeRemoteWorktree(runner, target, signal), { status: "already_removed", reason: null })
  assert.equal(runner.world.cleanupCount, 2)
  assert.deepEqual(await removeRemoteWorktree(runner, target, signal), { status: "already_removed", reason: null })
  assert.equal(runner.world.cleanupCount, 3)
})

test("an absent worktree with a retained branch is tombstoned and reported already removed", async () => {
  const { runner, target } = await primed()
  runner.world.worktrees.splice(0)
  const outcome = await removeRemoteWorktree(runner, target, signal)
  assert.deepEqual(outcome, { status: "already_removed", reason: null })
  assert.equal(runner.world.branches.has(BRANCH), true)
  const removed = JSON.parse(runner.world.records.get(SHORT).removed)
  assert.deepEqual(removed, worktreeRemovedRecord(target, removed.removedAt))
})

test("a vanished worktree and branch without a tombstone is reported already removed", async () => {
  const { runner, target } = await primed()
  runner.world.worktrees.splice(0)
  runner.world.branches.delete(BRANCH)
  const outcome = await removeRemoteWorktree(runner, target, signal)
  assert.deepEqual(outcome, { status: "already_removed", reason: null })
  const removed = JSON.parse(runner.world.records.get(SHORT).removed)
  assert.deepEqual(removed, worktreeRemovedRecord(target, removed.removedAt))
})

test("an occupied path without a worktree is retained", async () => {
  const { runner, target } = await primed()
  runner.world.worktrees.splice(0)
  runner.world.branches.delete(BRANCH)
  runner.world.occupied.add(WORKTREE)
  const outcome = await removeRemoteWorktree(runner, target, signal)
  assert.equal(outcome.status, "retained")
  assert.equal(outcome.reason.code, "WORKTREE_PATH_OCCUPIED")
  assert.equal(runner.world.records.get(SHORT).removed, null)
})

test("cleanup retains a worktree whose state cannot be proven safe", async () => {
  const cases = [
    [{ dirty: [WORKTREE] }, "WORKTREE_DIRTY"],
    [{ submodules: [WORKTREE] }, "WORKTREE_SUBMODULE"],
    [{ modulesFailed: [WORKTREE] }, "WORKTREE_OWNERSHIP_UNVERIFIED"],
    [{ gitLocked: [WORKTREE] }, "WORKTREE_IN_USE"],
    [{ statusFailed: [WORKTREE] }, "WORKTREE_OWNERSHIP_UNVERIFIED"],
    [{ looseBranches: [BRANCH] }, "WORKTREE_BASE_UNKNOWN"],
  ]
  for (const [options, code] of cases) {
    const { runner, outcome } = await cleanupOf(options)
    assert.equal(runner.world.cleanupCount, 1)
    assertRetainedTree(runner, outcome, code)
  }
})

test("an unmerged branch does not retain a clean worktree and keeps its commits", async () => {
  const ahead = "b".repeat(40)
  const { runner, target, outcome } = await cleanupOf({ branchHeads: { [BRANCH]: ahead } })
  assert.deepEqual(outcome, { status: "removed", reason: null })
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.equal(runner.world.branchHeads.get(BRANCH), ahead)
  const removed = JSON.parse(runner.world.records.get(SHORT).removed)
  assert.deepEqual(removed, worktreeRemovedRecord(target, removed.removedAt))
})

test("cleanup retains a worktree when its recorded baseline cannot be resolved", async () => {
  const missingBranch = await primed()
  missingBranch.runner.world.baseBranches.delete(BASE_BRANCH)
  assertRetainedTree(missingBranch.runner, await removeRemoteWorktree(missingBranch.runner, missingBranch.target, signal), "WORKTREE_BASE_UNKNOWN")
  const missingCommit = await primed()
  missingCommit.runner.world.knownCommits.delete(BASE_COMMIT)
  assertRetainedTree(missingCommit.runner, await removeRemoteWorktree(missingCommit.runner, missingCommit.target, signal), "WORKTREE_BASE_UNKNOWN")
  const baseMissing = await primed()
  baseMissing.runner.world.records.get(SHORT).base = null
  assertRetainedTree(baseMissing.runner, await removeRemoteWorktree(baseMissing.runner, baseMissing.target, signal), "WORKTREE_BASE_UNKNOWN")
  const baseMismatch = await primed()
  baseMismatch.runner.world.records.get(SHORT).base = baseOf(SESSION, REPO, WORKTREE, BRANCH, "release", BASE_COMMIT, 222)
  assertRetainedTree(baseMismatch.runner, await removeRemoteWorktree(baseMismatch.runner, baseMismatch.target, signal), "WORKTREE_BASE_UNKNOWN")
  const baseDamaged = await primed()
  baseDamaged.runner.world.records.get(SHORT).base = baseOf() + String.fromCharCode(0)
  assertRetainedTree(baseDamaged.runner, await removeRemoteWorktree(baseDamaged.runner, baseDamaged.target, signal), "WORKTREE_BASE_UNKNOWN")
  const absent = await primed()
  absent.runner.world.worktrees.splice(0)
  absent.runner.world.baseBranches.delete(BASE_BRANCH)
  const absentOutcome = await removeRemoteWorktree(absent.runner, absent.target, signal)
  assert.equal(absentOutcome.status, "retained")
  assert.equal(absentOutcome.reason.code, "WORKTREE_BASE_UNKNOWN")
  assert.equal(absent.runner.world.branches.has(BRANCH), true)
  assert.equal(absent.runner.world.records.get(SHORT).removed, null)
})

test("cleanup retains a worktree whose branch disappeared", async () => {
  const { runner, target } = await primed()
  runner.world.branches.delete(BRANCH)
  const outcome = await removeRemoteWorktree(runner, target, signal)
  assert.equal(outcome.status, "retained")
  assert.equal(outcome.reason.code, "WORKTREE_BRANCH_MISSING")
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(runner.world.branches.has(BRANCH), false)
  assert.equal(runner.world.records.get(SHORT).removed, null)
})

test("cleanup refuses when the record lock cannot be held", async () => {
  const locked = await cleanupOf({ cleanupLocked: true })
  assertRetainedTree(locked.runner, locked.outcome, "WORKTREE_LOCKED")
  const unavailable = await cleanupOf({
    beforeCleanup: (world) => {
      world.lockUnavailable = true
    },
  })
  assertRetainedTree(unavailable.runner, unavailable.outcome, "WORKTREE_LOCK_UNAVAILABLE")
  const noFlock = await cleanupOf({
    beforeCleanup: (world) => {
      world.flockMissing = true
    },
  })
  assertRetainedTree(noFlock.runner, noFlock.outcome, "WORKTREE_LOCK_UNAVAILABLE")
})

test("cleanup retains a worktree whose records no longer match", async () => {
  const tampered = await primed()
  tampered.runner.world.records.get(SHORT).claim = recordOf(OTHER, REPO, WORKTREE, BRANCH)
  assertRetainedTree(tampered.runner, await removeRemoteWorktree(tampered.runner, tampered.target, signal), "WORKTREE_RECORD_CONFLICT")
  const missingCreated = await primed()
  missingCreated.runner.world.records.get(SHORT).created = null
  assertRetainedTree(missingCreated.runner, await removeRemoteWorktree(missingCreated.runner, missingCreated.target, signal), "WORKTREE_RECORD_UNREADABLE")
  const damagedClaim = await primed()
  damagedClaim.runner.world.records.get(SHORT).claim = recordOf() + String.fromCharCode(0)
  assertRetainedTree(damagedClaim.runner, await removeRemoteWorktree(damagedClaim.runner, damagedClaim.target, signal), "WORKTREE_RECORD_UNREADABLE")
  const changed = await primed()
  changed.runner.world.beforeCleanup = (world) => {
    world.records.set(shortSessionId(OTHER), recordEntry(recordOf(OTHER, REPO, "/work/other-wt", "dsh/" + shortSessionId(OTHER)), null))
  }
  assertRetainedTree(changed.runner, await removeRemoteWorktree(changed.runner, changed.target, signal), "WORKTREE_RECORDS_CHANGED")
  const conflict = await primed()
  conflict.runner.world.records.set(shortSessionId(OTHER), recordEntry(recordOf(OTHER, REPO, "/work/other-wt", BRANCH), null))
  const conflictOutcome = await removeRemoteWorktree(conflict.runner, conflict.target, signal)
  assertRetainedTree(conflict.runner, conflictOutcome, "WORKTREE_RECORD_CONFLICT")
  assert.equal(conflict.runner.world.cleanupCount, 0)
})

test("cleanup retains on conflicting or unreadable tombstones", async () => {
  const conflict = await primed()
  const tombstone = JSON.stringify(worktreeRemovedRecord(bindingOf(), 9))
  conflict.runner.world.records.get(SHORT).removed = tombstone
  const conflictOutcome = await removeRemoteWorktree(conflict.runner, conflict.target, signal)
  assert.equal(conflictOutcome.status, "retained")
  assert.equal(conflictOutcome.reason.code, "WORKTREE_RECORD_CONFLICT")
  assert.equal(conflict.runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(conflict.runner.world.branches.has(BRANCH), true)
  assert.equal(conflict.runner.world.records.get(SHORT).removed, tombstone)
  const unreadable = await primed()
  unreadable.runner.world.records.get(SHORT).removed = tombstone + String.fromCharCode(0)
  const unreadableOutcome = await removeRemoteWorktree(unreadable.runner, unreadable.target, signal)
  assert.equal(unreadableOutcome.status, "retained")
  assert.equal(unreadableOutcome.reason.code, "WORKTREE_RECORD_UNREADABLE")
  assert.equal(unreadable.runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  const foreign = await primed()
  foreign.runner.world.worktrees.splice(0)
  foreign.runner.world.branches.delete(BRANCH)
  const foreignTombstone = JSON.stringify(worktreeRemovedRecord(bindingOf({ worktreePath: "/work/other-wt" }), 9))
  foreign.runner.world.records.get(SHORT).removed = foreignTombstone
  const foreignOutcome = await removeRemoteWorktree(foreign.runner, foreign.target, signal)
  assert.equal(foreignOutcome.status, "retained")
  assert.equal(foreignOutcome.reason.code, "WORKTREE_RECORD_CONFLICT")
  assert.equal(foreign.runner.world.records.get(SHORT).removed, foreignTombstone)
})

test("removeRemoteWorktree retains targets whose ownership or baseline cannot be verified", async () => {
  const { runner } = await primed()
  const beforeRuns = runner.runs.length
  for (const bad of [
    targetOf({ baseBranch: null }),
    targetOf({ baseBranch: "" }),
    targetOf({ baseCommit: "not-a-commit" }),
    targetOf({ baseCommit: "a".repeat(39) }),
    targetOf({ createdAt: Number.NaN }),
  ]) {
    const outcome = await removeRemoteWorktree(runner, bad, signal)
    assert.equal(outcome.status, "retained")
    assert.equal(outcome.reason.code, "WORKTREE_BASE_UNKNOWN")
  }
  assert.equal(runner.runs.length, beforeRuns)
  const beforeCleanup = runner.world.cleanupCount
  for (const bad of [
    targetOf({ branch: "dsh/" + shortSessionId(OTHER) }),
    targetOf({ worktreePath: "/work/other-wt" }),
    targetOf({ repository: "/work/other" }),
  ]) {
    const outcome = await removeRemoteWorktree(runner, bad, signal)
    assert.equal(outcome.status, "retained")
    assert.equal(outcome.reason.code, "WORKTREE_OWNERSHIP_UNVERIFIED")
  }
  assert.equal(runner.world.cleanupCount, beforeCleanup)
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.equal(runner.world.records.get(SHORT).removed, null)
  await failsWith("INVALID_IDENTITY", () => removeRemoteWorktree(runner, targetOf({ sourceSessionId: "" }), signal))
})

test("cleanup retains a worktree that is registered under another path", async () => {
  const { runner, target } = await primed()
  const moved = WORKTREE + "-moved"
  runner.world.worktrees[0].path = moved
  const outcome = await removeRemoteWorktree(runner, target, signal)
  assert.equal(outcome.status, "retained")
  assert.equal(outcome.reason.code, "WORKTREE_OWNERSHIP_UNVERIFIED")
  assert.equal(runner.world.worktrees[0].path, moved)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.equal(runner.world.records.get(SHORT).removed, null)
})

test("a refused worktree removal retains everything", async () => {
  const { runner, outcome } = await cleanupOf({ failCleanupRemove: true })
  assertRetainedTree(runner, outcome, "WORKTREE_REMOVE_FAILED")
})

test("a failed tombstone write is recognized on retry after deletion", async () => {
  const { runner, target, outcome } = await cleanupOf({ failTombstone: true })
  assert.equal(outcome.status, "retained")
  assert.equal(outcome.reason.code, "WORKTREE_RECORD_UNWRITTEN")
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.equal(runner.world.records.get(SHORT).removed, null)
  runner.world.failTombstone = false
  assert.deepEqual(await removeRemoteWorktree(runner, target, signal), { status: "already_removed", reason: null })
  const removed = JSON.parse(runner.world.records.get(SHORT).removed)
  assert.deepEqual(removed, worktreeRemovedRecord(target, removed.removedAt))
})

test("restore reattaches a retained branch without resetting its commits", async () => {
  const ahead = "b".repeat(40)
  const { runner } = await cleanupOf()
  runner.world.branchHeads.set(BRANCH, ahead)
  runner.world.knownCommits.add(ahead)
  const plan = await inspectRemoteRestore(runner, bindingOf(), signal)
  assert.notEqual(plan.removedPayload, null)
  const prepared = await prepareRemoteWorktreeRestore(runner, plan, signal)
  assert.deepEqual(prepared, { status: "prepared", reason: null })
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.equal(runner.world.branchHeads.get(BRANCH), ahead)
  const prepareRun = runner.runs.filter((command) => command.includes(RECORD_MARKERS.restorePrepare)).at(-1)
  assert.ok(prepareRun.includes('git -C "$repo" worktree add "$path" "$branch"'))
  assert.ok(!prepareRun.includes("--force"))
  assert.ok(!prepareRun.includes("reset --hard"))
  const committed = await commitRemoteWorktreeRestore(runner, plan, signal)
  assert.deepEqual(committed, { status: "restored", reason: null })
  assert.equal(runner.world.records.get(SHORT).removed, null)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
  assert.equal(runner.world.worktrees.find((entry) => entry.path === WORKTREE).branch, BRANCH)
  assert.equal(runner.world.branchHeads.get(BRANCH), ahead)
})

test("restore creates a missing branch at the recorded baseline for a legacy tombstone", async () => {
  const { runner } = await cleanupOf()
  runner.world.branches.delete(BRANCH)
  const plan = await inspectRemoteRestore(runner, bindingOf(), signal)
  const prepared = await prepareRemoteWorktreeRestore(runner, plan, signal)
  assert.deepEqual(prepared, { status: "prepared", reason: null })
  assert.equal(runner.world.branches.has(BRANCH), true)
  const prepareRun = runner.runs.filter((command) => command.includes(RECORD_MARKERS.restorePrepare)).at(-1)
  assert.ok(prepareRun.includes('git -C "$repo" worktree add -b "$branch" "$path" "$basecommit"'))
  assert.ok(!prepareRun.includes("--force"))
  const committed = await commitRemoteWorktreeRestore(runner, plan, signal)
  assert.deepEqual(committed, { status: "restored", reason: null })
  assert.equal(runner.world.records.get(SHORT).removed, null)
  assert.equal(runner.world.worktrees.filter((entry) => entry.path === WORKTREE).length, 1)
})

test("restore fails closed when a retained branch diverges from the recorded baseline", async () => {
  const { runner } = await cleanupOf()
  runner.world.looseBranches.add(BRANCH)
  const plan = await inspectRemoteRestore(runner, bindingOf(), signal)
  const prepared = await prepareRemoteWorktreeRestore(runner, plan, signal)
  assert.equal(prepared.status, "retained")
  assert.equal(prepared.reason.code, "WORKTREE_BASE_UNKNOWN")
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), false)
  assert.equal(runner.world.branches.has(BRANCH), true)
  assert.notEqual(runner.world.records.get(SHORT).removed, null)
})

test("restore adopts an existing tree on its branch with commits past the baseline and rejects a moved branch", async () => {
  const ahead = "b".repeat(40)
  const { runner } = await cleanupOf()
  runner.world.branchHeads.set(BRANCH, ahead)
  runner.world.knownCommits.add(ahead)
  runner.world.worktrees.push({ path: WORKTREE, branch: BRANCH })
  runner.world.worktreeHead.set(WORKTREE, ahead)
  const plan = await inspectRemoteRestore(runner, bindingOf(), signal)
  const prepared = await prepareRemoteWorktreeRestore(runner, plan, signal)
  assert.deepEqual(prepared, { status: "prepared", reason: null })
  const committed = await commitRemoteWorktreeRestore(runner, plan, signal)
  assert.deepEqual(committed, { status: "restored", reason: null })

  const moved = await cleanupOf()
  const other = "c".repeat(40)
  moved.runner.world.branchHeads.set(BRANCH, ahead)
  moved.runner.world.knownCommits.add(ahead)
  moved.runner.world.worktrees.push({ path: WORKTREE, branch: BRANCH })
  moved.runner.world.worktreeHead.set(WORKTREE, other)
  const movedPlan = await inspectRemoteRestore(moved.runner, bindingOf(), signal)
  const rejected = await prepareRemoteWorktreeRestore(moved.runner, movedPlan, signal)
  assert.equal(rejected.status, "retained")
  assert.equal(rejected.reason.code, "WORKTREE_OWNERSHIP_UNVERIFIED")
  assert.notEqual(moved.runner.world.records.get(SHORT).removed, null)
})

test("discoverWorktreeOwnership derives the verified target from a worktree path alone", async () => {
  const { runner, target } = await primed()
  const discovered = await discoverWorktreeOwnership(runner, WORKTREE, signal)
  assert.deepEqual(discovered, target)
  assert.equal(runner.world.cleanupCount, 0)
  assert.equal(runner.world.addCount, 1)
  assert.deepEqual(await discoverWorktreeOwnership(runner, `/work//.dsh-worktrees//demo/${SHORT}/`, signal), target)
  const linked = await primed({ repoTop: "/work/real-demo", repoPhysical: "/work/real-demo" })
  const linkedTarget = await discoverWorktreeOwnership(linked.runner, WORKTREE, signal)
  assert.equal(linkedTarget.repository, "/work/real-demo")
  assert.deepEqual(linkedTarget, linked.target)
  assert.deepEqual(await removeRemoteWorktree(runner, discovered, signal), { status: "removed", reason: null })
  const after = await discoverWorktreeOwnership(runner, WORKTREE, signal)
  assert.ok(after)
  assert.deepEqual(await removeRemoteWorktree(runner, after, signal), { status: "already_removed", reason: null })
})

test("discoverWorktreeOwnership derives a nested repository path", async () => {
  const nestedRepo = "/work/group/demo"
  const runner = createFakeRemote({ repo: nestedRepo })
  const created = await ensureRemoteWorktree(runner, nestedRepo, SESSION, signal)
  assert.equal(created.worktreePath, `/work/group/.dsh-worktrees/demo/${SHORT}`)
  const discovered = await discoverWorktreeOwnership(runner, created.worktreePath, signal)
  assert.equal(discovered.sourceSessionId, SESSION)
  assert.equal(discovered.repository, nestedRepo)
  assert.equal(discovered.worktreePath, created.worktreePath)
  assert.equal(discovered.branch, created.branch)
  assert.equal(discovered.baseBranch, BASE_BRANCH)
  assert.equal(discovered.baseCommit, BASE_COMMIT)
  assert.ok(Number.isFinite(discovered.createdAt))
})

test("discoverWorktreeOwnership returns null for paths outside the plugin layout without touching the remote", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const before = runner.runs.length
  const cases = [
    REPO,
    "/work/other",
    "/work/.dsh-worktrees/demo",
    "/work/.dsh-worktrees/demo/" + "A".repeat(12),
    "/work/.dsh-worktrees/demo/" + "a".repeat(11),
    "/work/.dsh-worktrees/demo/" + "a".repeat(13),
    `/work/.dsh-worktrees/demo/${SHORT}/extra`,
    `/work/.dsh-worktrees/./${SHORT}`,
    `/work/.dsh-worktrees/../${SHORT}`,
    `work/.dsh-worktrees/demo/${SHORT}`,
    `/.dsh-worktrees/${SHORT}`,
    "",
    "/",
  ]
  for (const value of cases) {
    assert.equal(await discoverWorktreeOwnership(runner, value, signal), null, JSON.stringify(value))
  }
  assert.equal(await discoverWorktreeOwnership(runner, undefined, signal), null)
  assert.equal(runner.runs.length, before)
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.cleanupCount, 0)
})

test("discoverWorktreeOwnership refuses a path whose repository cannot be verified", async () => {
  const runner = createFakeRemote({ repo: REPO })
  await failsWith("REPO_MISMATCH", () => discoverWorktreeOwnership(runner, `/work/.dsh-worktrees/other/${SHORT}`, signal))
  const other = createFakeRemote({ repo: "/work/real-demo" })
  await failsWith("REPO_MISMATCH", () => discoverWorktreeOwnership(other, WORKTREE, signal))
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.cleanupCount, 0)
  assert.equal(runner.world.worktrees.length, 0)
})

test("discoverWorktreeOwnership fails closed on missing or unreadable records", async () => {
  const missing = createFakeRemote({ repo: REPO })
  await failsWith("WORKTREE_RECORD_MISSING", () => discoverWorktreeOwnership(missing, WORKTREE, signal))
  const missingCreated = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf(), base: baseOf() } } })
  await failsWith("WORKTREE_RECORD_MISSING", () => discoverWorktreeOwnership(missingCreated, WORKTREE, signal))
  const damagedClaim = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf() + String.fromCharCode(0), created: recordOf(), base: baseOf() } },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => discoverWorktreeOwnership(damagedClaim, WORKTREE, signal))
  const unreadable = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(), unreadable: true } },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => discoverWorktreeOwnership(unreadable, WORKTREE, signal))
  const damagedCreated = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf() + String.fromCharCode(0), base: baseOf() } },
  })
  await failsWith("WORKTREE_RECORD_UNREADABLE", () => discoverWorktreeOwnership(damagedCreated, WORKTREE, signal))
  const baseMissing = createFakeRemote({ repo: REPO, records: { [SHORT]: { claim: recordOf(), created: recordOf() } } })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(baseMissing, WORKTREE, signal))
  const baseUnreadable = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(), baseUnreadable: true } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(baseUnreadable, WORKTREE, signal))
  const baseDamaged = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf() + String.fromCharCode(0) } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(baseDamaged, WORKTREE, signal))
  const foreignBase = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(OTHER, REPO, WORKTREE, BRANCH) } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(foreignBase, WORKTREE, signal))
  const detachedBase = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(SESSION, REPO, WORKTREE, BRANCH, null) } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(detachedBase, WORKTREE, signal))
  const badCommit = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(), base: baseOf(SESSION, REPO, WORKTREE, BRANCH, BASE_BRANCH, "a".repeat(39)) } },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(badCommit, WORKTREE, signal))
  for (const runner of [missing, missingCreated, damagedClaim, unreadable, damagedCreated, baseMissing, baseUnreadable, baseDamaged, foreignBase, detachedBase, badCommit]) {
    assert.equal(runner.world.addCount, 0)
    assert.equal(runner.world.cleanupCount, 0)
  }
})

test("discoverWorktreeOwnership fails closed on conflicting records and mismatched short ids", async () => {
  const conflictCreated = createFakeRemote({
    repo: REPO,
    records: { [SHORT]: { claim: recordOf(), created: recordOf(OTHER, REPO, WORKTREE, BRANCH), base: baseOf() } },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => discoverWorktreeOwnership(conflictCreated, WORKTREE, signal))
  const conflictRepo = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: {
        claim: recordOf(SESSION, "/work/other", WORKTREE, BRANCH),
        created: recordOf(SESSION, "/work/other", WORKTREE, BRANCH),
        base: baseOf(),
      },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => discoverWorktreeOwnership(conflictRepo, WORKTREE, signal))
  const conflictBranch = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: {
        claim: recordOf(SESSION, REPO, WORKTREE, "feature"),
        created: recordOf(SESSION, REPO, WORKTREE, "feature"),
        base: baseOf(),
      },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => discoverWorktreeOwnership(conflictBranch, WORKTREE, signal))
  const conflictPath = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: {
        claim: recordOf(SESSION, REPO, "/work/other-wt", BRANCH),
        created: recordOf(SESSION, REPO, "/work/other-wt", BRANCH),
        base: baseOf(SESSION, REPO, "/work/other-wt", BRANCH),
      },
    },
  })
  await failsWith("WORKTREE_RECORD_CONFLICT", () => discoverWorktreeOwnership(conflictPath, WORKTREE, signal))
  const foreignSession = createFakeRemote({
    repo: REPO,
    records: {
      [SHORT]: {
        claim: recordOf(OTHER, REPO, WORKTREE, BRANCH),
        created: recordOf(OTHER, REPO, WORKTREE, BRANCH),
        base: baseOf(OTHER, REPO, WORKTREE, BRANCH),
      },
    },
  })
  await failsWith("WORKTREE_OWNERSHIP_UNVERIFIED", () => discoverWorktreeOwnership(foreignSession, WORKTREE, signal))
  for (const runner of [conflictCreated, conflictRepo, conflictBranch, conflictPath, foreignSession]) {
    assert.equal(runner.world.addCount, 0)
    assert.equal(runner.world.cleanupCount, 0)
    assert.equal(runner.world.worktrees.length, 0)
  }
})

test("discoverWorktreeOwnership refuses a detached baseline record", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    listed: [{ path: WORKTREE, branch: BRANCH }],
    branches: [BRANCH],
    records: {
      [SHORT]: recordEntry(recordOf(), recordOf(), {
        base: baseOf(SESSION, REPO, WORKTREE, BRANCH, null, BASE_COMMIT, 111),
      }),
    },
  })
  await failsWith("WORKTREE_BASE_UNKNOWN", () => discoverWorktreeOwnership(runner, WORKTREE, signal))
  assert.equal(runner.world.cleanupCount, 0)
  assert.equal(runner.world.worktrees.some((entry) => entry.path === WORKTREE), true)
  assert.equal(runner.world.branches.has(BRANCH), true)
})

test("a configured base branch and submodules are recorded with the execution snapshot", async () => {
  const execution = { provider: "ssh", sshAlias: "demo-host" }
  const runner = createFakeRemote({
    repo: REPO,
    headBranch: "develop",
    beforeCreate(world) {
      world.headBranch = "release"
    },
  })
  const created = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    baseBranch: "release",
    submodules: true,
    execution,
    reportBaseline: true,
  })
  assert.equal(created.created, true)
  assert.equal(created.repository, REPO)
  assert.equal(created.baseBranch, "release")
  assert.equal(created.baseCommit, BASE_COMMIT)
  assert.deepEqual(created.execution, execution)
  const record = runner.world.records.get(SHORT)
  const base = JSON.parse(record.base)
  assert.equal(base.baseBranch, "release")
  assert.equal(base.baseCommit, BASE_COMMIT)
  assert.deepEqual(base.execution, execution)
  const headRun = runner.runs.find((command) => command.includes(RECORD_MARKERS.baseBranch))
  assert.ok(headRun.includes("refs/heads/release^{commit}"))
  assert.ok(!headRun.includes("symbolic-ref --quiet --short HEAD"))
  const operation = runner.runs.find((command) => command.includes("submodule update --init --recursive"))
  assert.ok(operation)
  assert.ok(operation.indexOf("submodule update --init --recursive") < operation.indexOf(RECORD_MARKERS.created))
  const ownership = await resolveWorktreeOwnership(runner, bindingOf(), signal)
  assert.equal(ownership.baseBranch, "release")
  assert.equal(ownership.baseCommit, BASE_COMMIT)
  assert.deepEqual(ownership.execution, execution)
})

test("a failed submodule initialization writes no creation record and a retry creates the worktree", async () => {
  const runner = createFakeRemote({ repo: REPO })
  let failSubmodule = true
  const run = runner.run.bind(runner)
  runner.run = async (command, signal) => {
    if (failSubmodule && command.includes("submodule update --init --recursive")) {
      return { ok: true, stdout: RECORD_MARKERS.submoduleFailed, stderr: "" }
    }
    return run(command, signal)
  }
  await failsWith("WORKTREE_SUBMODULE_FAILED", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { submodules: true }),
  )
  const failed = runner.world.records.get(SHORT)
  assert.notEqual(failed.claim, null)
  assert.equal(failed.created, null)
  assert.equal(failed.base, null)
  assert.equal(runner.world.addCount, 0)
  assert.deepEqual(runner.world.worktrees, [])
  assert.equal(runner.world.branches.has(BRANCH), false)
  failSubmodule = false
  const created = await ensureRemoteWorktree(runner, REPO, SESSION, signal, { submodules: true })
  assert.equal(created.created, true)
  assert.equal(runner.world.addCount, 1)
  const record = runner.world.records.get(SHORT)
  assert.equal(record.created, recordOf())
  const base = JSON.parse(record.base)
  assert.equal(base.baseBranch, BASE_BRANCH)
})

test("a retry after a failed submodule initialization recovers the existing tree", async () => {
  const runner = createFakeRemote({
    repo: REPO,
    listed: [{ path: WORKTREE, branch: BRANCH }],
    branches: [BRANCH],
    records: { [SHORT]: recordEntry(recordOf(), null, { base: baseOf() }) },
  })
  let failSubmodule = true
  const run = runner.run.bind(runner)
  runner.run = async (command, signal) => {
    if (failSubmodule && command.includes("submodule update --init --recursive")) {
      return { ok: true, stdout: RECORD_MARKERS.submoduleFailed, stderr: "" }
    }
    return run(command, signal)
  }
  await failsWith("WORKTREE_SUBMODULE_FAILED", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { submodules: true }),
  )
  const failed = runner.world.records.get(SHORT)
  assert.equal(failed.created, null)
  assert.equal(runner.world.recoverCount, 0)
  failSubmodule = false
  const recovered = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    reportBaseline: true,
  })
  assert.equal(recovered.created, false)
  assert.equal(recovered.baseBranch, BASE_BRANCH)
  assert.equal(recovered.baseCommit, BASE_COMMIT)
  assert.equal(runner.world.recoverCount, 1)
  assert.equal(runner.world.addCount, 0)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
})

test("ensureRemoteWorktree rejects invalid options before touching the remote host", async () => {
  const runner = createFakeRemote({ repo: REPO })
  await failsWith("SETTINGS_INVALID", () => ensureRemoteWorktree(runner, REPO, SESSION, signal, { baseBranch: 42 }))
  await failsWith("SETTINGS_INVALID", () => ensureRemoteWorktree(runner, REPO, SESSION, signal, { baseBranch: "bad branch" }))
  await failsWith("SETTINGS_INVALID", () => ensureRemoteWorktree(runner, REPO, SESSION, signal, { submodules: "yes" }))
  await failsWith("EXECUTION_REF_INVALID", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { execution: { provider: "dsh-remote", sshAlias: "demo-host" } }),
  )
  await failsWith("EXECUTION_REF_INVALID", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { execution: { provider: "ssh", sshAlias: "" } }),
  )
  await failsWith("EXECUTION_REF_INVALID", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { execution: { provider: "other" } }),
  )
  assert.equal(runner.runs.length, 0)
})
test("sanitizeSubmoduleFailure removes credentials and control characters while keeping Git errors", () => {
  const raw = [
    "\u001b[31mSubmodule 'sub' (https://user:secret-pass@example.invalid/team/bad.git?token=hidden-token) registered for path 'sub'\u001b[0m\r",
    "fatal: unable to access 'https://user:secret-pass@example.invalid/team/bad.git?token=hidden-token': Could not resolve host: example.invalid",
    "Authorization: Bearer top-secret-value",
    "custom https://example.invalid/path?api_key=abc123&auth=deadbeef&signature=feed#frag",
    "retry https://example.invalid/repo.git?sig=sig-secret&mode=ro",
    "password=hunter2 Bearer abc.def.ghi remote user:scp-secret@example.invalid:team/repo.git",
    "safe\u202eevil",
    "__RWT_SUBMODULE_DETAIL_END__",
    "Cloning into '/work/demo/wt/sub'...",
  ].join("\n")
  const clean = sanitizeSubmoduleFailure(raw)
  assert.match(clean, /^Submodule 'sub'/)
  assert.match(clean, /registered for path 'sub'/)
  assert.match(clean, /\?token=\[redacted\]\)/)
  assert.match(clean, /fatal: unable to access/)
  assert.match(clean, /Could not resolve host: example\.invalid/)
  assert.match(clean, /Authorization: \[redacted\]/)
  assert.match(clean, /\?api_key=\[redacted\]&auth=\[redacted\]&signature=\[redacted\]#frag/)
  assert.match(clean, /\[marker\]/)
  assert.ok(!clean.includes("secret-pass"))
  assert.ok(!clean.includes("hidden-token"))
  assert.ok(!clean.includes("top-secret-value"))
  assert.ok(!clean.includes("abc123"))
  assert.ok(!clean.includes("deadbeef"))
  assert.match(clean, /\?sig=\[redacted\]&mode=ro/)
  assert.match(clean, /password=\[redacted\] Bearer \[redacted\]/)
  assert.match(clean, /remote example\.invalid:team\/repo\.git/)
  assert.match(clean, /safeevil/)
  assert.ok(!clean.includes("sig-secret"))
  assert.ok(!clean.includes("hunter2"))
  assert.ok(!clean.includes("abc.def.ghi"))
  assert.ok(!clean.includes("scp-secret"))
  assert.ok(!clean.includes("\u202e"))
  assert.ok(!clean.includes("user:"))
  assert.ok(!clean.includes("__RWT_"))
  assert.ok(!clean.includes("\u001b"))
  assert.ok(!clean.includes("\r"))
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(clean))
})

test("sanitizeSubmoduleFailure bounds long output while keeping fatal lines", () => {
  const lines = ["noise ".repeat(200)]
  for (let index = 0; index < 40; index += 1) lines.push("fatal: failed attempt " + index + " " + "x".repeat(120))
  lines.push("tail noise")
  const clean = sanitizeSubmoduleFailure(lines.join("\n"))
  assert.ok(clean.length <= 4000)
  assert.ok(clean.endsWith("\n[truncated]"))
  assert.match(clean, /fatal: failed attempt 0/)
  assert.ok(!clean.includes("tail noise"))
})

test("a submodule failure carries a sanitized, bounded Git error detail from the marker frame", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const raw = [
    "Cloning into '/work/demo/.dsh-worktrees/demo/abc/sub'...",
    "fatal: unable to access 'https://user:secret-pass@example.invalid/team/bad.git?token=hidden-token': Could not resolve host: example.invalid",
    "Authorization: Bearer top-secret-value",
    "fatal: kept " + RECORD_MARKERS.created + " and " + RECORD_MARKERS.submoduleFailed,
    "Failed to clone 'sub'. Retry scheduled",
    "noise ".repeat(700),
  ].join("\n")
  const run = runner.run.bind(runner)
  runner.run = async (command, signal) => {
    if (command.includes("submodule update --init --recursive")) {
      return {
        ok: true,
        stdout: RECORD_MARKERS.submoduleFailed + RECORD_MARKERS.submoduleDetail + raw + RECORD_MARKERS.submoduleDetailEnd,
        stderr: "",
      }
    }
    return run(command, signal)
  }
  const error = await failsWith("WORKTREE_SUBMODULE_FAILED", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { submodules: true }),
  )
  assert.match(error.message, /could not be initialized/)
  assert.match(error.message, /fatal: unable to access/)
  assert.match(error.message, /Could not resolve host: example\.invalid/)
  assert.match(error.message, /Failed to clone 'sub'/)
  assert.match(error.message, /\[marker\]/)
  assert.ok(!error.message.includes("secret-pass"))
  assert.ok(!error.message.includes("hidden-token"))
  assert.ok(!error.message.includes("user:"))
  assert.ok(!error.message.includes("top-secret-value"))
  assert.ok(!error.message.includes("__RWT_"))
  assert.ok(!error.message.includes("noise noise"))
  assert.ok(!/[\u001b\r]/.test(error.message))
  const detail = error.message.slice(error.message.indexOf("\n") + 1)
  assert.ok(detail.length <= 4000)
  assert.ok(detail.endsWith("\n[truncated]"))
  assert.match(detail, /fatal:/)
  assert.equal(runner.world.records.get(SHORT).created, null)
})

function submoduleShell() {
  if (process.platform === "win32") {
    for (const candidate of ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files/Git/usr/bin/bash.exe"]) {
      if (fs.existsSync(candidate)) return candidate
    }
    return null
  }
  const probe = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" })
  return probe.status === 0 ? "bash" : null
}

function toShellPath(value) {
  return value.replace(/\\/g, "/")
}

function hashDirectory(root) {
  const hash = crypto.createHash("sha256")
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        hash.update(path.relative(root, full).replace(/\\/g, "/"))
        hash.update("\0")
        hash.update(fs.readFileSync(full))
        hash.update("\0")
      }
    }
  }
  walk(root)
  return hash.digest("hex")
}

function makeSubmoduleTemp(prefix) {
  const base = fs.realpathSync.native(os.tmpdir())
  return fs.realpathSync.native(fs.mkdtempSync(path.join(base, prefix)))
}

function submoduleEnv(tmp, bash) {
  const config = path.join(tmp, "gitconfig")
  fs.writeFileSync(config, "")
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) delete env[key]
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: toShellPath(config),
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    LANG: "C",
  })
  const flockProbe = spawnSync(bash, ["-c", "command -v flock"], { encoding: "utf8", env })
  if (flockProbe.status !== 0) {
    const shimDir = path.join(tmp, "bin")
    fs.mkdirSync(shimDir, { recursive: true })
    fs.writeFileSync(path.join(shimDir, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH"
    env[pathKey] = toShellPath(shimDir) + path.delimiter + (env[pathKey] ?? "")
  }
  const git = (args, cwd) => {
    const result = spawnSync(
      "git",
      [
        "-c", "core.autocrlf=false",
        "-c", "user.name=Demo",
        "-c", "user.email=demo@example.org",
        "-c", "protocol.file.allow=always",
        ...args,
      ],
      { cwd, env, encoding: "utf8", timeout: 30000 },
    )
    if (result.status !== 0) {
      throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || result.stdout || result.error))
    }
    return result.stdout.trim()
  }
  return { env, git }
}

function preflightSubmoduleShell(bash, env) {
  const result = spawnSync(
    bash,
    ["-c", "command -v git >/dev/null 2>&1 && command -v cksum >/dev/null 2>&1 && command -v mktemp >/dev/null 2>&1 && command -v dd >/dev/null 2>&1"],
    { encoding: "utf8", env },
  )
  return result.status === 0
}

function prepareSubmoduleOperation(tmp, repoName, expected) {
  const session = "session-" + repoName
  const short = shortSessionId(session)
  const repo = path.join(tmp, repoName)
  const worktree = path.join(tmp, repoName + "-worktree")
  const branch = "dsh/" + short
  const shellRepo = toShellPath(repo)
  const shellWorktree = toShellPath(worktree)
  const container = shellRepo + "/.git/dsh-remote-worktree"
  const recordDir = container + "/" + short
  fs.mkdirSync(recordDir, { recursive: true })
  const payload = JSON.stringify(ownershipRecord(session, shellRepo, shellWorktree, branch))
  const claimPath = recordDir + "/claim.json"
  const createdPath = recordDir + "/created.json"
  const basePath = recordDir + "/base.json"
  const lockPath = recordDir + "/lock"
  fs.writeFileSync(claimPath, payload)
  fs.writeFileSync(lockPath, "")
  const script = operationScript({
    repo: shellRepo,
    worktreePath: shellWorktree,
    branch,
    lockPath,
    claimPath,
    createdPath,
    basePath,
    basePayload: "",
    baseBranch: "",
    baseCommit: "",
    baseFromBranch: false,
    submodules: true,
    recordRoot: shellRepo + "/.git",
    container,
    payload,
    nonce: short,
    expected,
  })
  return { repo, worktree, branch, recordDir, createdPath, payload, script }
}

function runSubmoduleOperation(tmp, bash, env, operation) {
  const scriptFile = path.join(tmp, "operation-" + operation.branch.split("/").join("-") + ".sh")
  fs.writeFileSync(scriptFile, operation.script, "utf8")
  return spawnSync(bash, [toShellPath(scriptFile)], {
    encoding: "utf8",
    env,
    timeout: 120000,
    maxBuffer: 20 * 1024 * 1024,
  })
}

function parseSubmoduleFrame(stdout) {
  const failedAt = stdout.indexOf(RECORD_MARKERS.submoduleFailed)
  const startAt = stdout.indexOf(RECORD_MARKERS.submoduleDetail, failedAt >= 0 ? failedAt : 0)
  const endAt = stdout.lastIndexOf(RECORD_MARKERS.submoduleDetailEnd)
  if (failedAt < 0 || startAt < 0 || endAt < startAt) return { failed: failedAt >= 0, raw: "" }
  const begin = startAt + RECORD_MARKERS.submoduleDetail.length
  return { failed: true, raw: stdout.slice(begin, endAt) }
}

test("a new worktree reuses an initialized source submodule when its URL is unreachable", (t) => {
  const bash = submoduleShell()
  if (bash === null) {
    t.skip("POSIX bash is unavailable")
    return
  }
  if (spawnSync("git", ["--version"]).status !== 0) {
    t.skip("git is unavailable")
    return
  }
  const tmp = makeSubmoduleTemp("rwt-submodule-reuse-")
  try {
    const { env, git } = submoduleEnv(tmp, bash)
    if (!preflightSubmoduleShell(bash, env)) {
      t.skip("POSIX shell tools are unavailable")
      return
    }
    const source = path.join(tmp, "source-sub")
    fs.mkdirSync(source)
    git(["init", "-q", "-b", "main"], source)
    fs.writeFileSync(path.join(source, "hello.txt"), "hello\n")
    git(["add", "."], source)
    git(["commit", "-qm", "initial"], source)
    const main = path.join(tmp, "main")
    fs.mkdirSync(main)
    git(["init", "-q", "-b", "main"], main)
    fs.writeFileSync(path.join(main, "README.md"), "main\n")
    git(["add", "."], main)
    git(["commit", "-qm", "initial"], main)
    git(["remote", "add", "origin", "https://example.invalid/team/main.git"], main)
    git(["submodule", "add", "-q", toShellPath(source), "sub"], main)
    git(["commit", "-qm", "add submodule"], main)
    fs.writeFileSync(
      path.join(main, ".gitmodules"),
      ["[submodule \"sub\"]", "\tpath = sub", "\turl = ../reuse.git", ""].join("\n"),
    )
    git(["add", ".gitmodules"], main)
    git(["commit", "-qm", "relative submodule URL"], main)
    git(["config", "submodule.sub.url", "https://example.invalid/team/config.git"], main)
    const sourceBefore = {
      head: git(["rev-parse", "HEAD"], main),
      status: git(["status", "--porcelain"], main),
      config: fs.readFileSync(path.join(main, ".git", "config"), "utf8"),
      gitmodules: fs.readFileSync(path.join(main, ".gitmodules"), "utf8"),
      subGitDir: hashDirectory(path.join(main, ".git", "modules", "sub")),
      subHead: git(["rev-parse", "HEAD"], path.join(main, "sub")),
      subOrigin: git(["config", "remote.origin.url"], path.join(main, "sub")),
      subContent: fs.readFileSync(path.join(main, "sub", "hello.txt"), "utf8"),
    }
    const cksum = spawnSync(bash, ["-c", "cksum < /dev/null"], { encoding: "utf8", env })
    assert.equal(cksum.status, 0)
    const operation = prepareSubmoduleOperation(tmp, "main", cksum.stdout.trim())
    const result = runSubmoduleOperation(tmp, bash, env, operation)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const frame = parseSubmoduleFrame(result.stdout)
    assert.equal(frame.failed, false, result.stdout.slice(0, 1000))
    assert.ok(result.stdout.includes(RECORD_MARKERS.created), result.stdout.slice(0, 1000))
    assert.equal(fs.readFileSync(path.join(operation.worktree, "sub", "hello.txt"), "utf8"), "hello\n")
    assert.equal(git(["config", "remote.origin.url"], path.join(operation.worktree, "sub")), "https://example.invalid/team/reuse.git")
    assert.equal(git(["status", "--porcelain"], operation.worktree), "")
    assert.equal(git(["rev-parse", "HEAD"], main), sourceBefore.head)
    assert.equal(git(["status", "--porcelain"], main), sourceBefore.status)
    assert.equal(fs.readFileSync(path.join(main, ".git", "config"), "utf8"), sourceBefore.config)
    assert.equal(fs.readFileSync(path.join(main, ".gitmodules"), "utf8"), sourceBefore.gitmodules)
    assert.equal(hashDirectory(path.join(main, ".git", "modules", "sub")), sourceBefore.subGitDir)
    assert.equal(git(["rev-parse", "HEAD"], path.join(main, "sub")), sourceBefore.subHead)
    assert.equal(git(["config", "remote.origin.url"], path.join(main, "sub")), sourceBefore.subOrigin)
    assert.equal(fs.readFileSync(path.join(main, "sub", "hello.txt"), "utf8"), sourceBefore.subContent)
    assert.equal(fs.readFileSync(operation.createdPath, "utf8"), operation.payload)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function stageEvents() {
  const events = []
  return {
    events,
    onStage: (stage, state, reason) => {
      events.push(reason === undefined ? [stage, state] : [stage, state, reason])
    },
  }
}

test("worktree stage events follow the real creation boundaries", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const { events, onStage } = stageEvents()
  let duringOperation = null
  const run = runner.run.bind(runner)
  runner.run = async (command, signal) => {
    if (duringOperation === null && command.includes("worktree add")) duringOperation = events.slice()
    return run(command, signal)
  }
  const created = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    onStage,
  })
  assert.equal(created.created, true)
  assert.deepEqual(duringOperation, [
    ["prepare", "done"],
    ["checkout", "running"],
  ])
  assert.deepEqual(events, [
    ["prepare", "done"],
    ["checkout", "running"],
    ["checkout", "done"],
    ["submodules", "done"],
  ])
})

test("reusing an existing worktree reports skipped stages with their reasons", async () => {
  const runner = createFakeRemote({ repo: REPO })
  let submoduleRuns = 0
  const run = runner.run.bind(runner)
  runner.run = async (command, commandSignal) => {
    if (command.includes("submodule update --init --recursive")) submoduleRuns += 1
    return run(command, commandSignal)
  }
  const first = stageEvents()
  const created = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    onStage: first.onStage,
  })
  assert.equal(created.created, true)
  assert.equal(submoduleRuns, 1)
  const second = stageEvents()
  const reused = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    onStage: second.onStage,
  })
  assert.equal(reused.created, false)
  assert.deepEqual(second.events, [
    ["prepare", "done"],
    ["checkout", "skipped", "already-created"],
    ["submodules", "skipped", "already-created"],
  ])
  assert.equal(runner.world.addCount, 1)
  assert.equal(submoduleRuns, 1)
  const third = stageEvents()
  const disabled = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: false,
    onStage: third.onStage,
  })
  assert.equal(disabled.created, false)
  assert.deepEqual(third.events, [
    ["prepare", "done"],
    ["checkout", "skipped", "already-created"],
    ["submodules", "skipped", "disabled"],
  ])
  assert.equal(runner.world.addCount, 1)
  assert.equal(submoduleRuns, 1)
})

test("a failed remote submodule initialization reports the submodule stage without a fake run", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const { events, onStage } = stageEvents()
  let failSubmodule = true
  const run = runner.run.bind(runner)
  runner.run = async (command, commandSignal) => {
    if (failSubmodule && command.includes("submodule update --init --recursive")) {
      return { ok: true, stdout: RECORD_MARKERS.submoduleFailed, stderr: "" }
    }
    return run(command, commandSignal)
  }
  await failsWith("WORKTREE_SUBMODULE_FAILED", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { submodules: true, onStage }),
  )
  assert.deepEqual(events, [
    ["prepare", "done"],
    ["checkout", "running"],
    ["checkout", "done"],
    ["submodules", "failed"],
  ])
  assert.equal(runner.world.records.get(SHORT).created, null)
  failSubmodule = false
  events.length = 0
  const retried = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    onStage,
  })
  assert.equal(retried.created, true)
  assert.deepEqual(events, [
    ["prepare", "done"],
    ["checkout", "running"],
    ["checkout", "done"],
    ["submodules", "done"],
  ])
})

test("a throwing stage observer never changes worktree creation", async () => {
  const runner = createFakeRemote({ repo: REPO })
  let observed = 0
  const onStage = () => {
    observed += 1
    throw new Error("the observer failed")
  }
  const created = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    onStage,
  })
  assert.equal(created.created, true)
  assert.ok(observed >= 4)
  assert.equal(runner.world.records.get(SHORT).created, recordOf())
  const reused = await ensureRemoteWorktree(runner, REPO, SESSION, signal, {
    submodules: true,
    onStage,
  })
  assert.equal(reused.created, false)
  assert.equal(runner.world.addCount, 1)
})

test("validation failures before touching the remote host report no stage", async () => {
  const runner = createFakeRemote({ repo: REPO })
  const { events, onStage } = stageEvents()
  await failsWith("SETTINGS_INVALID", () =>
    ensureRemoteWorktree(runner, REPO, SESSION, signal, { baseBranch: "bad branch", onStage }),
  )
  assert.deepEqual(events, [])
  assert.deepEqual(runner.world.records, new Map())
})

test("a failed submodule initialization keeps the real sanitized Git error when reuse is unavailable", (t) => {
  const bash = submoduleShell()
  if (bash === null) {
    t.skip("POSIX bash is unavailable")
    return
  }
  if (spawnSync("git", ["--version"]).status !== 0) {
    t.skip("git is unavailable")
    return
  }
  const tmp = makeSubmoduleTemp("rwt-submodule-failure-")
  try {
    const { env, git } = submoduleEnv(tmp, bash)
    if (!preflightSubmoduleShell(bash, env)) {
      t.skip("POSIX shell tools are unavailable")
      return
    }
    const source = path.join(tmp, "bad-source")
    fs.mkdirSync(source)
    git(["init", "-q", "-b", "main"], source)
    fs.writeFileSync(path.join(source, "hello.txt"), "hello\n")
    git(["add", "."], source)
    git(["commit", "-qm", "initial"], source)
    const main = path.join(tmp, "main-fail")
    fs.mkdirSync(main)
    git(["init", "-q", "-b", "main"], main)
    fs.writeFileSync(path.join(main, "README.md"), "main\n")
    git(["add", "."], main)
    git(["commit", "-qm", "initial"], main)
    git(["submodule", "add", "-q", toShellPath(source), "sub"], main)
    git(["commit", "-qm", "add submodule"], main)
    const badUrl = "https://user:secret-pass@example.invalid/team/bad.git?token=hidden-token"
    fs.writeFileSync(
      path.join(main, ".gitmodules"),
      ["[submodule \"sub\"]", "\tpath = sub", "\turl = " + badUrl, ""].join("\n"),
    )
    git(["add", ".gitmodules"], main)
    git(["commit", "-qm", "unreachable submodule URL"], main)
    git(["config", "submodule.sub.url", badUrl], main)
    git(["submodule", "deinit", "-f", "--all"], main)
    fs.rmSync(path.join(main, "sub"), { recursive: true, force: true })
    fs.rmSync(path.join(main, ".git", "modules"), { recursive: true, force: true })
    const cksum = spawnSync(bash, ["-c", "cksum < /dev/null"], { encoding: "utf8", env })
    assert.equal(cksum.status, 0)
    const operation = prepareSubmoduleOperation(tmp, "main-fail", cksum.stdout.trim())
    const result = runSubmoduleOperation(tmp, bash, env, operation)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const frame = parseSubmoduleFrame(result.stdout)
    assert.equal(frame.failed, true, result.stdout.slice(0, 1000))
    assert.ok(frame.raw.includes("fatal:"), frame.raw.slice(0, 1000))
    assert.ok(frame.raw.includes("example.invalid"))
    assert.ok(frame.raw.includes("secret-pass"))
    assert.ok(frame.raw.includes("hidden-token"))
    assert.equal(result.stdout.includes(RECORD_MARKERS.created), false)
    assert.equal(fs.existsSync(operation.createdPath), false)
    const clean = sanitizeSubmoduleFailure(frame.raw)
    assert.match(clean, /fatal:/)
    assert.match(clean, /example\.invalid/)
    assert.ok(clean.length <= 4000)
    assert.ok(!clean.includes("secret-pass"))
    assert.ok(!clean.includes("hidden-token"))
    assert.ok(!clean.includes("user:"))
    assert.ok(!clean.includes("__RWT_"))
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(clean))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
