import { BRANCH_MARKER, OK_MARKER, PATH_MARKER, RECORD_MARKERS } from "../dist/remote.js"

/**
 * A unit-test stand-in for the remote host. It interprets the scripts this plugin sends instead of
 * running a shell, so it proves the decision logic only; the remote behaviour itself is verified in
 * an authorized temporary repository, never by this double. Values containing a single quote are
 * not supported.
 */

const CONTAINER = "/dsh-remote-worktree/"

function quoted(command) {
  return [...command.matchAll(/'([^']*)'/g)].map((match) => match[1])
}

/** The short id of the record a command addresses, or null when it addresses none. */
function recordShortId(command) {
  for (const token of quoted(command)) {
    const index = token.indexOf(CONTAINER)
    if (index < 0) continue
    const segment = token.slice(index + CONTAINER.length).split('/')[0]
    if (segment.length > 0) return segment
  }
  return null
}

/** One shell variable the operation script assigns, or null. */
function assigned(command, name) {
  const match = command.match(new RegExp("\\b" + name + "='([^']*)'"))
  return match ? match[1] : null
}

function payloadOf(command) {
  return assigned(command, 'payload') ?? (command.match(/printf '%s' '([^']*)'/) ?? [])[1] ?? null
}

function stageOf(command) {
  if (command.includes(RECORD_MARKERS.restoreInspect)) return 'restoreInspect'
  if (command.includes(RECORD_MARKERS.restorePrepare)) return 'restore'
  if (command.includes(RECORD_MARKERS.restoreVerify)) return 'restore'
  if (command.includes(RECORD_MARKERS.restoreCommit)) return 'restore'
  if (command.includes(RECORD_MARKERS.cleanupMode)) return 'cleanup'
  if (command.includes(RECORD_MARKERS.claimMissing)) return 'inspect'
  if (command.includes(RECORD_MARKERS.baseBranch)) return 'head'
  if (command.includes(RECORD_MARKERS.scanBegin)) return 'scan'
  if (
    command.includes(RECORD_MARKERS.locked) ||
    command.includes(RECORD_MARKERS.created) ||
    command.includes(RECORD_MARKERS.reused) ||
    command.includes(RECORD_MARKERS.recovered)
  ) {
    return 'operation'
  }
  if (command.includes(RECORD_MARKERS.claimed)) return 'claim'
  if (command.includes(RECORD_MARKERS.lockFree)) return 'state'
  if (command.includes(RECORD_MARKERS.claimEnd)) return 'reread'
  if (command.includes('rev-parse --git-common-dir')) return 'common'
  if (command.includes(RECORD_MARKERS.top)) return 'identity'
  if (command.includes('worktree list --porcelain')) return 'list'
  if (command.includes('[ -e ')) return 'path'
  if (command.includes('show-ref --verify --quiet')) return 'branch'
  return 'other'
}

function ok(text) {
  return { ok: true, stdout: `${text}${OK_MARKER}`, stderr: '' }
}

function lost() {
  return { ok: false, stdout: '', stderr: 'ssh: connection lost' }
}

/** The records of every other Session in the container, in the order the shell glob reads them. */
/** A shell command substitution drops NUL bytes, so a record read that way loses them. */
function substituted(text) {
  return text.replace(/\u0000/g, '')
}

/** Whether the plugin's guard would refuse these bytes instead of reading them. */
function damaged(text) {
  return text.includes('\u0000')
}

function foreignEntries(world, container, ownShortId) {
  const keys = [...world.records.keys()].filter((key) => key !== ownShortId).sort()
  const entries = []
  for (const key of keys) {
    const record = world.records.get(key)
    if (record.claim !== null) {
      entries.push({ file: `${container}/${key}/claim.json`, text: record.claim, unreadable: record.unreadable, damaged: damaged(record.claim) })
    }
  }
  for (const key of keys) {
    const record = world.records.get(key)
    if (record.created !== null) {
      entries.push({ file: `${container}/${key}/created.json`, text: record.created, unreadable: record.unreadable, damaged: damaged(record.created) })
    }
  }
  return entries
}

/** A digest of exactly what a scan read; the operation recomputes it inside its lock. */
function fakeDigest(entries) {
  const text = entries.map((entry) => `${entry.file}\n${substituted(entry.text)}\n`).join('')
  let sum = 0
  for (let index = 0; index < text.length; index += 1) sum = (sum * 31 + text.charCodeAt(index)) >>> 0
  return `${sum} ${text.length}`
}

export function createFakeRemote(options = {}) {
  const repo = options.repo ?? '/work/demo'
  const world = {
    repo,
    repoTop: options.repoTop ?? repo,
    repoPhysical: options.repoPhysical ?? repo,
    commonDir: options.commonDir ?? `${repo}/.git`,
    worktrees: (options.listed ?? []).map((entry) => ({ path: entry.path, branch: entry.branch ?? null })),
    worktreeTop: new Map(Object.entries(options.worktreeTop ?? {})),
    treeCommon: new Map(Object.entries(options.treeCommon ?? {})),
    unusable: new Set(options.unusable ?? []),
    occupied: new Set(options.occupied ?? []),
    branches: new Set(options.branches ?? []),
    branchHeads: new Map(Object.entries(options.branchHeads ?? {})),
    records: new Map(
      Object.entries(options.records ?? {}).map(([key, value]) => [
        key,
        {
          claim: value.claim ?? null,
          created: value.created ?? null,
          base: value.base ?? null,
          removed: value.removed ?? null,
          lock: value.lock ?? false,
          unreadable: value.unreadable ?? false,
          baseUnreadable: value.baseUnreadable ?? false,
          removedUnreadable: value.removedUnreadable ?? false,
        },
      ]),
    ),
    headBranch: options.headBranch === undefined ? 'main' : options.headBranch,
    headCommit: options.headCommit ?? 'a'.repeat(40),
    baseBranches: new Set(options.baseBranches ?? [options.headBranch === undefined ? 'main' : options.headBranch]),
    knownCommits: new Set([
      ...(options.knownCommits ?? [options.headCommit ?? 'a'.repeat(40)]),
      ...Object.values(options.branchHeads ?? {}),
      ...Object.values(options.worktreeHead ?? {}),
    ]),
    dirty: new Set(options.dirty ?? []),
    statusFailed: new Set(options.statusFailed ?? []),
    submodules: new Set(options.submodules ?? []),
    modulesFailed: new Set(options.modulesFailed ?? []),
    gitLocked: new Set(options.gitLocked ?? []),
    looseBranches: new Set(options.looseBranches ?? []),
    failCleanupRemove: options.failCleanupRemove ?? false,
    failTombstone: options.failTombstone ?? false,
    failRestoreAdd: options.failRestoreAdd ?? false,
    failRestoreTombstone: options.failRestoreTombstone ?? false,
    restoreLocked: options.restoreLocked ?? false,
    worktreeHead: new Map(Object.entries(options.worktreeHead ?? {})),
    failBaseWrite: options.failBaseWrite ?? false,
    cleanupLocked: options.cleanupLocked ?? false,
    beforeCleanup: options.beforeCleanup ?? null,
    drops: [...(options.drops ?? [])],
    flockMissing: options.flockMissing ?? false,
    lockUnavailable: options.lockUnavailable ?? false,
    failAdd: options.failAdd ?? false,
    unverifiedAdd: options.unverifiedAdd ?? false,
    failCreatedWrite: options.failCreatedWrite ?? false,
    hideLockInState: options.hideLockInState ?? false,
    digestMissing: options.digestMissing ?? false,
    scanDrop: options.scanDrop ?? null,
    holdLock: options.holdLock ?? null,
    onLock: options.onLock ?? null,
    beforeClaim: options.beforeClaim ?? null,
    beforeCreate: options.beforeCreate ?? null,
    addCount: 0,
    recoverCount: 0,
    cleanupCount: 0,
    restoreCount: 0,
    runs: [],
    closed: false,
  }

  const consume = (name) => {
    const index = world.drops.indexOf(name)
    if (index < 0) return false
    world.drops.splice(index, 1)
    return true
  }

  return {
    world,
    runs: world.runs,
    get closed() {
      return world.closed
    },
    async run(command) {
      world.runs.push(command)
      const stage = stageOf(command)
      if (stage === 'inspect') {
        const shortId = recordShortId(command)
        const record = world.records.get(shortId) ?? null
        let text = ''
        if (record === null || record.claim === null) text += RECORD_MARKERS.claimMissing
        else if (record.unreadable || damaged(record.claim)) text += RECORD_MARKERS.claimUnreadable
        else text += `${RECORD_MARKERS.claim}${substituted(record.claim)}${RECORD_MARKERS.claimEnd}`
        if (record === null || record.created === null) text += RECORD_MARKERS.createdMissing
        else if (record.unreadable || damaged(record.created)) text += RECORD_MARKERS.createdUnreadable
        else text += `${RECORD_MARKERS.createdFile}${substituted(record.created)}${RECORD_MARKERS.createdEnd}`
        const base = record?.base ?? null
        if (base === null) text += RECORD_MARKERS.baseMissing
        else if (record?.baseUnreadable || damaged(base)) text += RECORD_MARKERS.baseUnreadable
        else text += `${RECORD_MARKERS.baseFile}${substituted(base)}${RECORD_MARKERS.baseEnd}`
        return ok(text)
      }
      if (stage === 'restoreInspect') {
        const shortId = recordShortId(command)
        const record = world.records.get(shortId) ?? null
        let text = ''
        if (record === null || record.claim === null) text += RECORD_MARKERS.claimMissing
        else if (record.unreadable || damaged(record.claim)) text += RECORD_MARKERS.claimUnreadable
        else text += `${RECORD_MARKERS.claim}${substituted(record.claim)}${RECORD_MARKERS.claimEnd}`
        if (record === null || record.created === null) text += RECORD_MARKERS.createdMissing
        else if (record.unreadable || damaged(record.created)) text += RECORD_MARKERS.createdUnreadable
        else text += `${RECORD_MARKERS.createdFile}${substituted(record.created)}${RECORD_MARKERS.createdEnd}`
        const base = record?.base ?? null
        if (base === null) text += RECORD_MARKERS.baseMissing
        else if (record?.baseUnreadable || damaged(base)) text += RECORD_MARKERS.baseUnreadable
        else text += `${RECORD_MARKERS.baseFile}${substituted(base)}${RECORD_MARKERS.baseEnd}`
        const removed = record?.removed ?? null
        if (removed === null) text += RECORD_MARKERS.restoreTombstoneMissing
        else if (record.removedUnreadable || damaged(removed)) text += RECORD_MARKERS.removedUnreadable
        else text += `${RECORD_MARKERS.removedFile}${substituted(removed)}@${RECORD_MARKERS.removedEnd}`
        return ok(text)
      }
      if (stage === 'restore') {
        const shortId = recordShortId(command)
        const record = world.records.get(shortId) ?? null
        const mode = command.includes(RECORD_MARKERS.restorePrepare)
          ? 'prepare'
          : command.includes(RECORD_MARKERS.restoreVerify)
            ? 'verify'
            : 'commit'
        const payload = assigned(command, 'payload')
        const basePayload = assigned(command, 'basepayload')
        const removedPayload = assigned(command, 'removedpayload')
        const expected = assigned(command, 'expected')
        const path = assigned(command, 'path')
        const branch = assigned(command, 'branch')
        const basebranch = assigned(command, 'basebranch')
        const basecommit = assigned(command, 'basecommit')
        const root = assigned(command, 'root')
        const container = assigned(command, 'container')
        world.restoreCount += 1
        if (world.flockMissing) return ok(RECORD_MARKERS.flockMissing)
        if (world.lockUnavailable) return ok(RECORD_MARKERS.lockFailed)
        if (world.restoreLocked || record?.lock) return ok(RECORD_MARKERS.locked)
        const claim = record?.claim ?? null
        if (record === null || claim === null || record.unreadable || damaged(claim)) {
          return ok(RECORD_MARKERS.claimUnreadable)
        }
        if (claim !== payload) return ok(RECORD_MARKERS.claimMismatch)
        const created = record.created ?? null
        if (created === null || record.unreadable || damaged(created)) {
          return ok(RECORD_MARKERS.createdUnreadable)
        }
        if (created !== payload) return ok(RECORD_MARKERS.createdMismatch)
        const base = record.base ?? null
        if (base === null || record.baseUnreadable || damaged(base)) return ok(RECORD_MARKERS.baseUnknown)
        if (base !== basePayload) return ok(RECORD_MARKERS.baseUnknown)
        const removed = record.removed ?? null
        if (mode === 'prepare') {
          if (removed === null) return ok(RECORD_MARKERS.restoreTombstoneMissing)
          if (record.removedUnreadable || damaged(removed)) return ok(RECORD_MARKERS.removedUnreadable)
          if (removed !== removedPayload) return ok(RECORD_MARKERS.removedConflict)
        } else if (mode === 'verify') {
          if (removed !== null) return ok(RECORD_MARKERS.removedConflict)
        } else if (removed !== null) {
          if (record.removedUnreadable || damaged(removed)) return ok(RECORD_MARKERS.removedUnreadable)
          if (removed !== removedPayload) return ok(RECORD_MARKERS.removedConflict)
        }
        if (!expected || world.digestMissing) return ok(RECORD_MARKERS.scanUnverifiable)
        const entries = foreignEntries(world, container, shortId)
        if (entries.some((entry) => entry.unreadable || entry.damaged)) {
          return ok(RECORD_MARKERS.recoverScanFailed)
        }
        if (fakeDigest(entries) !== expected) return ok(RECORD_MARKERS.recordsChanged)
        const baseFailure = () => {
          if (!basebranch) return RECORD_MARKERS.baseUnknown
          if (!world.baseBranches.has(basebranch) && !world.branches.has(basebranch)) {
            return RECORD_MARKERS.baseUnknown
          }
          if (!world.knownCommits.has(basecommit)) return RECORD_MARKERS.baseUnknown
          return null
        }
        const baseProblem = baseFailure()
        if (baseProblem) return ok(baseProblem)
        const verifyTree = () => {
          const ours = world.worktrees.filter((entry) => entry.path === path).length
          const onbranch = world.worktrees.filter((entry) => entry.branch === branch).length
          if (ours !== 1 || onbranch !== 1) return RECORD_MARKERS.restoreConflict
          const registered = world.worktrees.find((entry) => entry.path === path)
          if (!registered || registered.branch !== branch) return RECORD_MARKERS.restoreConflict
          const top = world.worktreeTop.get(path) ?? path
          if (world.unusable.has(path) || top !== path) return RECORD_MARKERS.restoreUnverified
          const treeCommon = world.treeCommon.get(path) ?? world.commonDir
          if (treeCommon !== root) return RECORD_MARKERS.restoreConflict
          if (world.gitLocked.has(path)) return RECORD_MARKERS.cleanupInUse
          if (!world.branches.has(branch)) return RECORD_MARKERS.branchMissing
          const branchRef = world.branchHeads.get(branch) ?? world.worktreeHead.get(path) ?? basecommit
          const head = world.worktreeHead.get(path) ?? world.branchHeads.get(branch) ?? basecommit
          if (head !== branchRef) return RECORD_MARKERS.restoreUnverified
          if (world.looseBranches.has(branch) || !world.knownCommits.has(head)) {
            return RECORD_MARKERS.baseUnknown
          }
          if (world.statusFailed.has(path)) return RECORD_MARKERS.cleanupStatusFailed
          if (world.dirty.has(path)) return RECORD_MARKERS.cleanupDirty
          return null
        }
        if (mode === 'prepare') {
          const ours = world.worktrees.filter((entry) => entry.path === path).length
          const onbranch = world.worktrees.filter((entry) => entry.branch === branch).length
          const branchExisting = world.branches.has(branch)
          const pathExists = ours > 0 || world.occupied.has(path)
          if (ours === 0 && onbranch === 0 && !pathExists) {
            if (branchExisting) {
              if (world.looseBranches.has(branch)) return ok(RECORD_MARKERS.baseUnknown)
              if (world.failRestoreAdd) return ok(RECORD_MARKERS.restoreAddFailed)
              world.worktrees.push({ path, branch })
            } else {
              if (world.failRestoreAdd) return ok(RECORD_MARKERS.restoreAddFailed)
              world.worktrees.push({ path, branch })
              world.branches.add(branch)
            }
          }
          const problem = verifyTree()
          if (problem) return ok(problem)
          return ok(RECORD_MARKERS.restoreReady)
        }
        const problem = verifyTree()
        if (problem) return ok(problem)
        if (mode === 'verify') return ok(RECORD_MARKERS.restoreReady)
        if (removed !== null) {
          if (world.failRestoreTombstone) return ok(RECORD_MARKERS.restoreTombstoneFailed)
          record.removed = null
        }
        if (consume('restore-commit-after')) return lost()
        return ok(RECORD_MARKERS.restored)
      }
      if (stage === 'head') {
        return ok(
          `${RECORD_MARKERS.baseBranch}${world.headBranch ?? ''}${RECORD_MARKERS.baseCommit}${world.headCommit ?? ''}`,
        )
      }
      if (stage === 'cleanup') {
        const shortId = recordShortId(command)
        const record = world.records.get(shortId) ?? null
        const payload = assigned(command, 'payload')
        const basePayload = assigned(command, 'basepayload')
        const removedPayload = assigned(command, 'removedpayload')
        const expected = assigned(command, 'expected')
        const path = assigned(command, 'path')
        const branch = assigned(command, 'branch')
        const basebranch = assigned(command, 'basebranch')
        const basecommit = assigned(command, 'basecommit')
        const root = assigned(command, 'root')
        const container = assigned(command, 'container')
        world.cleanupCount += 1
        world.beforeCleanup?.(world)
        if (world.flockMissing) return ok(RECORD_MARKERS.flockMissing)
        if (world.lockUnavailable) return ok(RECORD_MARKERS.lockFailed)
        if (world.cleanupLocked) return ok(RECORD_MARKERS.locked)
        const claim = record?.claim ?? null
        if (record === null || claim === null || record.unreadable || damaged(claim)) {
          return ok(RECORD_MARKERS.claimUnreadable)
        }
        if (claim !== payload) return ok(RECORD_MARKERS.claimMismatch)
        const created = record.created ?? null
        if (created === null || record.unreadable || damaged(created)) {
          return ok(RECORD_MARKERS.createdUnreadable)
        }
        if (created !== payload) return ok(RECORD_MARKERS.createdMismatch)
        const base = record.base ?? null
        if (base === null || record.baseUnreadable || damaged(base)) return ok(RECORD_MARKERS.baseUnknown)
        if (base !== basePayload) return ok(RECORD_MARKERS.baseUnknown)
        if (!expected || world.digestMissing) return ok(RECORD_MARKERS.scanUnverifiable)
        const entries = foreignEntries(world, container, shortId)
        if (entries.some((entry) => entry.unreadable || entry.damaged)) {
          return ok(RECORD_MARKERS.recoverScanFailed)
        }
        if (fakeDigest(entries) !== expected) return ok(RECORD_MARKERS.recordsChanged)
        const ours = world.worktrees.filter((entry) => entry.path === path).length
        const onbranch = world.worktrees.filter((entry) => entry.branch === branch).length
        const branchExisting = world.branches.has(branch)
        const pathExists = ours > 0 || world.occupied.has(path)
        const verifyBase = () => {
          if (!basebranch) return RECORD_MARKERS.baseUnknown
          if (!world.baseBranches.has(basebranch) && !world.branches.has(basebranch)) {
            return RECORD_MARKERS.baseUnknown
          }
          if (!world.knownCommits.has(basecommit)) return RECORD_MARKERS.baseUnknown
          if (!world.branches.has(branch)) return RECORD_MARKERS.branchMissing
          if (world.looseBranches.has(branch)) return RECORD_MARKERS.baseUnknown
          return null
        }
        const writeTombstone = () => {
          if (world.failTombstone) return RECORD_MARKERS.recordFailed
          record.removed = removedPayload
          return null
        }
        const finish = (text) => (consume('cleanup-after') ? lost() : ok(text))
        const removed = record.removed ?? null
        if (removed !== null) {
          if (record.removedUnreadable || damaged(removed)) return ok(RECORD_MARKERS.removedUnreadable)
          const tombstone = `${RECORD_MARKERS.removedFile}${removed}@${RECORD_MARKERS.removedEnd}`
          if (ours === 0 && !pathExists) {
            return finish(`${tombstone}${RECORD_MARKERS.alreadyRemoved}`)
          }
          return ok(`${tombstone}${RECORD_MARKERS.removedConflict}`)
        }
        if (ours === 0) {
          if (pathExists) return ok(RECORD_MARKERS.pathTaken)
          if (onbranch !== 0) return ok(RECORD_MARKERS.recoverBranchElsewhere)
          if (branchExisting) {
            const baseFailure = verifyBase()
            if (baseFailure) return ok(baseFailure)
          }
          const failure = writeTombstone()
          if (failure) return ok(failure)
          return finish(
            `${RECORD_MARKERS.removedFile}${removedPayload}@${RECORD_MARKERS.removedEnd}${RECORD_MARKERS.alreadyRemoved}`,
          )
        }
        if (ours !== 1) return ok(RECORD_MARKERS.recoverTreeCount)
        if (onbranch !== 1) return ok(RECORD_MARKERS.recoverBranchElsewhere)
        const top = world.worktreeTop.get(path) ?? path
        if (world.unusable.has(path) || top !== path) return ok(RECORD_MARKERS.recoverCommon)
        const treeCommon = world.treeCommon.get(path) ?? world.commonDir
        if (treeCommon !== root) return ok(RECORD_MARKERS.recoverCommon)
        if (world.gitLocked.has(path)) return ok(RECORD_MARKERS.cleanupInUse)
        const baseFailure = verifyBase()
        if (baseFailure) return ok(baseFailure)
        if (world.statusFailed.has(path)) return ok(RECORD_MARKERS.cleanupStatusFailed)
        if (world.dirty.has(path)) return ok(RECORD_MARKERS.cleanupDirty)
        if (world.modulesFailed.has(path)) return ok(RECORD_MARKERS.cleanupStatusFailed)
        if (world.submodules.has(path)) return ok(RECORD_MARKERS.cleanupSubmodule)
        if (world.failCleanupRemove) return ok(RECORD_MARKERS.cleanupRemoveFailed)
        world.worktrees.splice(0, world.worktrees.length, ...world.worktrees.filter((entry) => entry.path !== path))
        const failure = writeTombstone()
        if (failure) return ok(failure)
        return finish(RECORD_MARKERS.removed)
      }
      if (stage === 'claim') {
        const shortId = recordShortId(command)
        const payload = payloadOf(command)
        world.beforeClaim?.(world)
        if (consume('claim')) return lost()
        const record = world.records.get(shortId)
        if (record && record.claim !== null) return ok(RECORD_MARKERS.claimTaken)
        world.records.set(shortId, {
          claim: payload,
          created: record?.created ?? null,
          base: record?.base ?? null,
          removed: record?.removed ?? null,
          lock: record?.lock ?? false,
          unreadable: record?.unreadable ?? false,
          baseUnreadable: record?.baseUnreadable ?? false,
          removedUnreadable: record?.removedUnreadable ?? false,
        })
        return ok(RECORD_MARKERS.claimed)
      }
      if (stage === 'operation') {
        const shortId = recordShortId(command)
        const record = world.records.get(shortId) ?? null
        const payload = payloadOf(command)
        const path = assigned(command, 'path')
        const branch = assigned(command, 'branch')
        world.beforeCreate?.(world)
        if (world.flockMissing) return ok(RECORD_MARKERS.flockMissing)
        if (world.lockUnavailable) return ok(RECORD_MARKERS.lockFailed)
        if (consume('create-before')) return lost()
        if (!record || record.lock) return ok(RECORD_MARKERS.locked)
        record.lock = true
        world.onLock?.()
        if (world.holdLock) await world.holdLock
        try {
          if (record.claim === null) return ok(RECORD_MARKERS.claimUnreadable)
          if (damaged(record.claim)) return ok(RECORD_MARKERS.claimUnreadable)
          if (record.claim !== payload) return ok(RECORD_MARKERS.claimMismatch)
          if (record.created !== null) {
            if (damaged(record.created)) return ok(RECORD_MARKERS.createdUnreadable)
            return ok(record.created === payload ? RECORD_MARKERS.reused : RECORD_MARKERS.createdMismatch)
          }
          const tree = world.worktrees.find((entry) => entry.path === path)
          let mode = 'create'
          if (tree || world.occupied.has(path)) {
            mode = 'recover'
            if (!tree) return ok(RECORD_MARKERS.pathTaken)
            const samePath = world.worktrees.filter((entry) => entry.path === path).length
            if (samePath !== 1) return ok(RECORD_MARKERS.recoverTreeCount)
            const onBranch = world.worktrees.filter((entry) => entry.branch === branch).length
            if (onBranch !== 1) return ok(RECORD_MARKERS.recoverBranchElsewhere)
            const expected = assigned(command, 'expected')
            if (!expected || world.digestMissing) return ok(RECORD_MARKERS.scanUnverifiable)
            const entries = foreignEntries(world, assigned(command, 'container'), shortId)
            if (entries.some((entry) => entry.unreadable || entry.damaged)) return ok(RECORD_MARKERS.recoverScanFailed)
            if (fakeDigest(entries) !== expected) return ok(RECORD_MARKERS.recordsChanged)
            const treeCommon = world.treeCommon.get(path) ?? world.commonDir
            if (treeCommon !== world.commonDir) return ok(RECORD_MARKERS.recoverCommon)
         } else {
            const expected = assigned(command, 'expected')
            if (!expected || world.digestMissing) return ok(RECORD_MARKERS.scanUnverifiable)
            const entries = foreignEntries(world, assigned(command, 'container'), shortId)
            if (entries.some((entry) => entry.unreadable || entry.damaged)) return ok(RECORD_MARKERS.recoverScanFailed)
            if (fakeDigest(entries) !== expected) return ok(RECORD_MARKERS.recordsChanged)
           if (world.branches.has(branch)) return ok(RECORD_MARKERS.branchTaken)
            const basepayload = assigned(command, 'basepayload') ?? ''
            if (
              basepayload &&
              ((world.headBranch ?? '') !== assigned(command, 'basebranch') ||
                world.headCommit !== assigned(command, 'basecommit'))
            ) {
              return ok(RECORD_MARKERS.baseChanged)
            }
            if (world.failAdd) return ok(RECORD_MARKERS.addFailed)
            world.addCount += 1
            world.worktrees.push({ path, branch })
            world.branches.add(branch)
            if (consume('create-after-add')) return lost()
          }
          const top = world.worktreeTop.get(path) ?? path
          if (world.unusable.has(path) || top !== path) return ok(RECORD_MARKERS.addUnverified)
          const registered = world.worktrees.find((entry) => entry.path === path)
          if (!registered || registered.branch !== branch) return ok(RECORD_MARKERS.addUnverified)
          if (world.unverifiedAdd) return ok(RECORD_MARKERS.addUnverified)
          const basepayload = assigned(command, 'basepayload') ?? ''
          if (mode === 'create' && basepayload) {
            const existingBase = record.base ?? null
            if (existingBase !== null) {
              if (damaged(existingBase) || existingBase !== basepayload) {
                return ok(RECORD_MARKERS.baseUnknown)
              }
            } else if (!world.failBaseWrite) {
              record.base = basepayload
            }
          }
          if (world.failCreatedWrite) return ok(RECORD_MARKERS.recordFailed)
          record.created = payload
          if (mode === 'recover') world.recoverCount += 1
          if (consume('create-after-complete')) return lost()
          return ok(mode === 'recover' ? RECORD_MARKERS.recovered : RECORD_MARKERS.created)
        } finally {
          record.lock = false
        }
      }
      if (stage === 'scan') {
        const shortId = recordShortId(command)
        const container = assigned(command, 'container')
        const nonce = assigned(command, 'nonce')
        const entries = foreignEntries(world, container, shortId)
        if (entries.some((entry) => entry.unreadable || entry.damaged)) return ok(RECORD_MARKERS.recoverScanFailed)
        let text = `${RECORD_MARKERS.scanBegin}${nonce}\n`
        let scanned = 0
        for (const entry of entries) {
          scanned += 1
          text += `${RECORD_MARKERS.scanRecord}${nonce} ${scanned} ${entry.file}\n${substituted(entry.text)}\n${RECORD_MARKERS.scanRecordEnd}${nonce}\n`
        }
        if (world.scanDrop === 'record') {
          scanned += 1
          text += `${RECORD_MARKERS.scanRecord}${nonce} ${scanned} ${container}/ghost/claim.json\n{"version":1`
        }
        if (world.scanDrop !== 'end') {
          const count = world.scanDrop === 'count' ? scanned + 1 : scanned
          text += `${RECORD_MARKERS.scanEnd}${nonce} ${count}\n`
        }
        if (world.digestMissing) text += RECORD_MARKERS.scanDigestMissing
        else if (world.scanDrop !== 'digest') text += `${RECORD_MARKERS.scanDigest}${fakeDigest(entries)}\n`
        return ok(text)
      }
      if (stage === 'reread') {
        const record = world.records.get(recordShortId(command))
        const text = record && !record.unreadable && record.claim !== null ? record.claim : ''
        return ok(`${RECORD_MARKERS.claim}${text}${RECORD_MARKERS.claimEnd}`)
      }
      if (stage === 'state') {
        if (world.flockMissing) return ok(RECORD_MARKERS.flockMissing)
        const record = world.records.get(recordShortId(command))
        if (!record) return ok(RECORD_MARKERS.lockFree)
        let text = ''
        if (record.claim !== null) text += `${RECORD_MARKERS.claim}${record.claim}${RECORD_MARKERS.claimEnd}`
        if (record.created !== null) {
          text += `${RECORD_MARKERS.createdFile}${record.created}${RECORD_MARKERS.createdEnd}`
        }
        text += record.lock && !world.hideLockInState ? RECORD_MARKERS.lockHeld : RECORD_MARKERS.lockFree
        return ok(text)
      }
      if (stage === 'common') {
        const dir = assigned(command, 'repo') ?? (command.match(/git -C '([^']*)'/) ?? [])[1]
        return ok(`${dir === world.repo ? world.commonDir : `${dir}/.git`}\n`)
      }
      if (stage === 'identity') {
        const dir = (command.match(/git -C '([^']*)'/) ?? [])[1]
        const isRepo = dir === world.repo
        const isWorktree = world.worktrees.some((entry) => entry.path === dir)
        if (world.unusable.has(dir) || (!isRepo && !isWorktree)) return ok(RECORD_MARKERS.topFailed)
        const top = isRepo ? world.repoTop : (world.worktreeTop.get(dir) ?? dir)
        const physical = isRepo ? world.repoPhysical : dir
        return ok(`${RECORD_MARKERS.top}${top}${RECORD_MARKERS.physical}${physical}`)
      }
      if (stage === 'list') {
        const text = world.worktrees
          .map((entry) =>
            entry.branch ? `worktree ${entry.path}\nbranch refs/heads/${entry.branch}\n` : `worktree ${entry.path}\ndetached\n`,
          )
          .join('')
        return ok(text)
      }
      if (stage === 'path') {
        const path = (command.match(/\[ -e '([^']*)' \]/) ?? [])[1]
        return ok(world.occupied.has(path) ? PATH_MARKER : '')
      }
      if (stage === 'branch') {
        const branch = (command.match(/refs\/heads\/([^']*)'/) ?? [])[1]
        return ok(world.branches.has(branch) ? BRANCH_MARKER : '')
      }
      return ok('')
    },
    async close() {
      world.closed = true
    },
  }
}
