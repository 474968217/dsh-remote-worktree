/**
 * Workspace space accounting and retention quota enforcement.
 *
 * The coordinator measures the two endpoints of every persisted plugin worktree record:
 * the remote worktree on the recorded machine (bounded `du -skx` over the recorded provider)
 * and the paired local dsh-remote mirror (a non-following bounded traversal). Measurements
 * are observations only: a failed, cancelled, truncated or ambiguous measurement is reported
 * as unknown (null) and never as zero, and a snapshot with an unknown size is incomplete.
 *
 * Quota enforcement is deliberately conservative: it runs only when every remote size in scope
 * is known and the remote total is over the effective workspace/global quota (local sizes and
 * local failures are display-only and never block remote cleanup), re-reads both the quota policy and the latest
 * cleanup record before every deletion, delegates removal to the cleanup coordinator (so every
 * ownership and safety check still applies), and never removes the local mirror.
 * Local mirror quota enforcement is a separate pass: it only considers removed records whose
 * local mirror is still present and over the effective local mirror quota, delegates every
 * deletion to the cleanup coordinator's automatic local mirror cleanup, and never blocks or
 * depends on remote measurement completeness.
 */
import { isValidQuotaGiB } from './config.js'
import type { SettingsStore } from './config.js'
import { createExecutionRunner, normalizeExecutionRef } from './execution.js'
import { HandoffFailure, OK_MARKER, dshRemoteApi, isUsableAlias, normalizeRemotePath, shq } from './remote.js'
import type { RemoteRunner, RemoteTarget } from './remote.js'
import type {
  CleanupPhase,
  CleanupRecord,
  CleanupStatus,
  CleanupTargetState,
  ExecutionRef,
  SettingsScope,
} from './types.js'

/** Bytes in one GiB; quotaGiB is validated by the settings layer. */
export const SPACE_GIB_BYTES = 1024 * 1024 * 1024

/** Upper bound for one remote `du` measurement; a timeout is reported as unknown. */
export const SPACE_MEASURE_TIMEOUT_MS = 30_000

/** Entries visited by one local mirror walk before the measurement is abandoned as unknown. */
export const LOCAL_MEASURE_ENTRY_LIMIT = 50_000

/** Why an enforcement pass stopped before removing every eligible candidate. */
export type SpaceStopReason =
  | 'quota-disabled'
  | 'within-quota'
  | 'incomplete-measurement'
  | 'no-candidates'
  | 'settings-changed'
  | 'cancelled'
  | 'cleanup-failed'

/** Why a record is not an eligible quota candidate. */
export type SpaceIneligibleReason =
  | 'not-archived'
  | 'kept'
  | 'already-removed'
  | 'remote-not-present'
  | 'size-unknown'

export interface SpaceCounts {
  readonly total: number
  readonly active: number
  readonly archived: number
  readonly pending: number
  readonly retained: number
  readonly blocked: number
  readonly removed: number
  readonly eligible: number
}

export interface SpaceMeasurementRecord {
  readonly sessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
  readonly machineId: string | null
  readonly sourceWorkspaceId: string | null
  readonly phase: CleanupPhase | null
  readonly status: CleanupStatus
  readonly keep: boolean
  readonly archivedAt: number | null
  readonly remoteState: CleanupTargetState | null
  readonly localState: CleanupTargetState | null
  readonly localMirror: string | null
  /** Remote worktree bytes; 0 when the remote target is already removed or not applicable; null when unknown. */
  readonly remoteBytes: number | null
  /** Local mirror bytes; 0 when no local mirror applies; null when unknown. */
  readonly localBytes: number | null
  readonly eligible: boolean
  readonly ineligibleReason: SpaceIneligibleReason | null
}

export interface SpaceGroup {
  readonly machineId: string | null
  readonly repository: string
  /** The source workspace these records belong to; null for records without one. */
  readonly workspaceId: string | null
  readonly records: readonly SpaceMeasurementRecord[]
  /** Sum of known remote sizes in this group; `complete` says whether any size is unknown. */
  readonly remoteBytes: number
  /** Sum of known local sizes in this group; `complete` says whether any size is unknown. */
  readonly localBytes: number
  readonly complete: boolean
  readonly eligibleCount: number
}

export interface SpaceSnapshot {
  readonly workspaceId: string | null
  readonly measuredAt: number
  readonly quotaGiB: number
  readonly quotaBytes: number
  readonly quotaEnabled: boolean
  readonly localQuotaGiB: number
  readonly localQuotaBytes: number
  readonly localQuotaEnabled: boolean
  readonly settingsScope: SettingsScope
  readonly records: readonly SpaceMeasurementRecord[]
  readonly groups: readonly SpaceGroup[]
  /** Sum of measured remote bytes in scope; this is the quota basis. */
  readonly usedBytes: number
  /** Sum of measured local mirror bytes in scope. */
  readonly usedLocalBytes: number
  /** Every remote size in scope is known. */
  readonly remoteComplete: boolean
  /** Every local size in scope is known. */
  readonly localComplete: boolean
  /** Both endpoints are measured; quota enforcement requires only `remoteComplete`. */
  readonly complete: boolean
  /** True when the quota is enabled and the complete remote measurement exceeds it. */
  readonly overQuota: boolean
  /** True when the local mirror quota is enabled and the complete local measurement exceeds it. */
  readonly overLocalQuota: boolean
  /** The latest local mirror quota enforcement result for this scope; memory only, null before any pass. */
  readonly localEnforcement: SpaceLocalEnforcement | null
  readonly counts: SpaceCounts
}

export interface SpaceLocalEnforcement {
  readonly at: number
  readonly removed: string[]
  readonly retained: string[]
  readonly stoppedReason: SpaceStopReason
}

export interface SpaceEnforcementResult {
  readonly workspaceId: string | null
  /** The snapshot the enforcement pass started from; re-read the snapshot after removals. */
  readonly snapshot: SpaceSnapshot
  /** Eligible candidate session ids whose cleanup reported the worktree removed. */
  readonly removed: readonly string[]
  /** Eligible candidate session ids that remain after the pass; disjoint from `removed`. */
  readonly retained: readonly string[]
  readonly stoppedReason: SpaceStopReason
}

export interface SpaceLocalEnforcementResult {
  readonly workspaceId: string | null
  readonly at: number
  /** The snapshot the enforcement pass started from; re-read the snapshot after removals. */
  readonly snapshot: SpaceSnapshot
  /** Candidate session ids whose automatic local mirror cleanup reported the mirror removed. */
  readonly removed: readonly string[]
  /** Candidate session ids that remain after the pass; disjoint from `removed`. */
  readonly retained: readonly string[]
  readonly stoppedReason: SpaceStopReason
}

export interface SpaceCleanupSource {
  list(): Promise<CleanupRecord[]>
  cleanup(sessionId: string): Promise<CleanupRecord>
  /** Optional for compatibility with older mocks; automatic local mirror cleanup when present. */
  cleanupLocalMirror?(sessionId: string, options?: { auto?: boolean }): Promise<CleanupRecord>
  get?(sessionId: string): CleanupRecord | undefined
}

export interface SpaceCoordinatorOptions {
  readonly ctx?: any
  readonly settings: SettingsStore
  readonly cleanup: SpaceCleanupSource
  readonly lifetime?: AbortSignal
  readonly createRunner?: (target: RemoteTarget) => RemoteRunner
  readonly now?: () => number
  /** Test seam; the production default is LOCAL_MEASURE_ENTRY_LIMIT. */
  readonly localEntryLimit?: number
}

function normalizeScope(workspaceId: unknown): string | null {
  if (workspaceId === undefined || workspaceId === null) return null
  if (typeof workspaceId === 'string' && workspaceId.length === 0) return null
  return typeof workspaceId === 'string' ? workspaceId : String(workspaceId)
}

function normalizedWorkspaceId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  return value
}

function normalizedMachineId(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const text = String(value)
  return text.length === 0 ? null : text
}

function normalizedArchivedAt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function scopeKey(scope: string | null): string {
  return scope === null ? '\u0000global' : `w:${scope}`
}

/** The normalized absolute remote path of a worktree target, or null when the value is not usable. */
function strictRemotePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null
  const normalized = normalizeRemotePath(value)
  if (!normalized.startsWith('/') || normalized === '/' || normalized === '//') return null
  return normalized
}

/**
 * Whether a record has a remote target that can be measured and removed at all. A target that is
 * absent, removed, unverified, relative, empty, or without a machine is not applicable: it counts
 * as zero bytes and never as an unknown size, so a malformed record cannot poison the whole quota.
 */
function isRemoteApplicable(record: CleanupRecord): boolean {
  if (record.status === 'removed') return false
  if (record.remoteState !== 'present') return false
  if (strictRemotePath(record.worktreePath) === null) return false
  if (normalizedMachineId(record.machineId) === null) return false
  return true
}

function isTargetState(value: unknown): value is CleanupTargetState {
  return value === 'present' || value === 'removed' || value === 'unknown' || value === 'not-applicable'
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : ''
}

/** Parse `du -skx` output into bytes; anything ambiguous is unknown. */
function parseDuBytes(stdout: unknown): number | null {
  const text = String(stdout ?? '').split(OK_MARKER).join('')
  const dataLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (dataLines.length !== 1) return null
  const match = /^(\d+)(?:[ \t]|$)/.exec(dataLines[0])
  if (match === null) return null
  const kib = Number(match[1])
  if (!Number.isSafeInteger(kib) || kib < 0) return null
  const bytes = kib * 1024
  return Number.isSafeInteger(bytes) ? bytes : null
}

let fsModule: Promise<any> | null = null
let pathModule: Promise<any> | null = null

async function loadFs(): Promise<any> {
  if (fsModule === null) {
    const specifier: string = 'node:fs/promises'
    fsModule = import(specifier).catch(() => null)
  }
  return fsModule
}

async function loadPath(): Promise<any> {
  if (pathModule === null) {
    const specifier: string = 'node:path'
    pathModule = import(specifier).catch(() => null)
  }
  return pathModule
}

/**
 * Estimate one local mirror's file bytes without following symlinks or junctions.
 * The walk is bounded by `entryLimit` entries and aborts on cancellation; the root itself
 * must be a real directory (a linked root is unknown, never followed).
 */
async function measureLocalMirror(
  input: string,
  signal: AbortSignal,
  entryLimit: number,
): Promise<number | null> {
  if (signal.aborted) return null
  const fsp = await loadFs()
  const nodePath = await loadPath()
  if (!fsp || typeof fsp.lstat !== 'function' || typeof fsp.readdir !== 'function') return null
  if (!nodePath || typeof nodePath.join !== 'function') return null
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) return null
  let rootStat: any
  try {
    rootStat = await fsp.lstat(input)
  } catch (error: any) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 0
    return null
  }
  if (!rootStat || rootStat.isSymbolicLink?.() === true || rootStat.isDirectory?.() !== true) return null
  let bytes = 0
  let entries = 0
  const stack: string[] = [input]
  while (stack.length > 0) {
    if (signal.aborted) return null
    const dir = stack.pop() as string
    let items: any
    try {
      items = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return null
    }
    if (!Array.isArray(items)) return null
    for (const item of items) {
      if (signal.aborted) return null
      entries += 1
      if (entries > entryLimit) return null
      const name = typeof item?.name === 'string' ? item.name : ''
      if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
        return null
      }
      let linked = false
      try {
        linked = typeof item?.isSymbolicLink === 'function' && item.isSymbolicLink() === true
      } catch {
        return null
      }
      if (linked) continue
      const child = nodePath.join(dir, name)
      let stat: any
      try {
        stat = await fsp.lstat(child)
      } catch {
        return null
      }
      if (!stat) return null
      let childLinked = false
      try {
        childLinked = typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink() === true
      } catch {
        return null
      }
      if (childLinked) continue
      if (typeof stat.isDirectory === 'function' && stat.isDirectory() === true) {
        stack.push(child)
        continue
      }
      if (typeof stat.isFile === 'function' && stat.isFile() === true) {
        const size = Number(stat.size)
        if (!Number.isSafeInteger(size) || size < 0) return null
        bytes += size
        if (!Number.isSafeInteger(bytes)) return null
      }
    }
  }
  return bytes
}

function classifyEligibility(
  record: CleanupRecord,
  remoteBytes: number | null,
): { eligible: boolean; reason: SpaceIneligibleReason | null } {
  if (record.phase !== 'archived') return { eligible: false, reason: 'not-archived' }
  if (record.keep === true) return { eligible: false, reason: 'kept' }
  if (record.status === 'removed') return { eligible: false, reason: 'already-removed' }
  if (!isRemoteApplicable(record)) return { eligible: false, reason: 'remote-not-present' }
  if (remoteBytes === null) return { eligible: false, reason: 'size-unknown' }
  return { eligible: true, reason: null }
}

function compareCandidates(left: SpaceMeasurementRecord, right: SpaceMeasurementRecord): number {
  const leftAt = left.archivedAt === null ? Number.POSITIVE_INFINITY : left.archivedAt
  const rightAt = right.archivedAt === null ? Number.POSITIVE_INFINITY : right.archivedAt
  if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1
  if (left.sessionId === right.sessionId) return 0
  return left.sessionId < right.sessionId ? -1 : 1
}

function stillEligible(candidate: SpaceMeasurementRecord, latest: CleanupRecord): boolean {
  if (latest.phase !== 'archived') return false
  if (latest.keep === true) return false
  if (latest.status === 'removed') return false
  if (latest.remoteState !== 'present') return false
  if (normalizeRemotePath(latest.worktreePath ?? '') !== candidate.worktreePath) return false
  if (normalizedMachineId(latest.machineId) !== candidate.machineId) return false
  if (normalizeRemotePath(latest.repository ?? '') !== candidate.repository) return false
  if (normalizedArchivedAt(latest.archivedAt) !== candidate.archivedAt) return false
  if (normalizedWorkspaceId(latest.sourceWorkspaceId) !== candidate.sourceWorkspaceId) return false
  return true
}

/** A local mirror quota candidate: removed, not kept, still has a present local mirror with known bytes. */
function isLocalCandidate(record: SpaceMeasurementRecord): boolean {
  if (record.phase !== 'removed' || record.remoteState !== 'removed' || record.status !== 'removed') return false
  if (record.keep === true) return false
  if (record.localState === 'removed' || record.localState === 'not-applicable') return false
  if (record.localMirror === null) return false
  if (record.localBytes === null || record.localBytes <= 0) return false
  return true
}

function stillLocalCandidate(candidate: SpaceMeasurementRecord, latest: CleanupRecord): boolean {
  if (latest.phase !== 'removed' || latest.remoteState !== 'removed' || latest.status !== 'removed') return false
  if (latest.keep === true) return false
  if (latest.localState === 'removed' || latest.localState === 'not-applicable') return false
  const mirror = typeof latest.localMirror === 'string' && latest.localMirror.length > 0 ? latest.localMirror : null
  if (mirror === null || mirror !== candidate.localMirror) return false
  if (normalizedWorkspaceId(latest.sourceWorkspaceId) !== candidate.sourceWorkspaceId) return false
  if (normalizedArchivedAt(latest.archivedAt) !== candidate.archivedAt) return false
  if (normalizedMachineId(latest.machineId) !== candidate.machineId) return false
  if (normalizeRemotePath(latest.worktreePath ?? '') !== candidate.worktreePath) return false
  if (normalizeRemotePath(latest.repository ?? '') !== candidate.repository) return false
  return true
}

/**
 * Measures persisted worktree records and enforces the remote retention quota.
 * All methods are safe to call concurrently; enforcement is single-flight per workspace scope.
 */
export class SpaceCoordinator {
  private readonly ctx: any
  private readonly settings: SettingsStore
  private readonly cleanup: SpaceCleanupSource
  private readonly lifetime: AbortSignal
  private readonly createRunner: ((target: RemoteTarget) => RemoteRunner) | undefined
  private readonly now: () => number
  private readonly localEntryLimit: number
  private readonly enforcement = new Map<string, Promise<SpaceEnforcementResult>>()
  private readonly localRuns = new Map<string, Promise<SpaceLocalEnforcementResult>>()
  private readonly lastLocalEnforcement = new Map<string, SpaceLocalEnforcement>()

  constructor(options: SpaceCoordinatorOptions) {
    if (!options || typeof options !== 'object') {
      throw new HandoffFailure('SPACE_OPTIONS_INVALID', 'The space coordinator needs an options object.')
    }
    if (!options.settings || typeof options.settings.resolve !== 'function') {
      throw new HandoffFailure('SPACE_OPTIONS_INVALID', 'The space coordinator needs a settings store.')
    }
    if (
      !options.cleanup ||
      typeof options.cleanup.list !== 'function' ||
      typeof options.cleanup.cleanup !== 'function'
    ) {
      throw new HandoffFailure('SPACE_OPTIONS_INVALID', 'The space coordinator needs cleanup list and cleanup operations.')
    }
    this.ctx = options.ctx
    this.settings = options.settings
    this.cleanup = options.cleanup
    this.lifetime = options.lifetime instanceof AbortSignal ? options.lifetime : new AbortController().signal
    this.createRunner = typeof options.createRunner === 'function' ? options.createRunner : undefined
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.localEntryLimit =
      typeof options.localEntryLimit === 'number' &&
      Number.isInteger(options.localEntryLimit) &&
      options.localEntryLimit > 0
        ? options.localEntryLimit
        : LOCAL_MEASURE_ENTRY_LIMIT
  }

  /** Measure the space of the persisted records in one workspace scope (or all records). */
  async snapshot(workspaceId?: string | null): Promise<SpaceSnapshot> {
    const scope = normalizeScope(workspaceId)
    const resolved = await this.settings.resolve(scope)
    const quotaGiB = resolved?.settings?.quotaGiB
    if (!isValidQuotaGiB(quotaGiB)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The effective worktree quota is not a valid GiB value.')
    }
    const quotaEnabled = quotaGiB > 0
    const quotaBytes = quotaEnabled ? quotaGiB * SPACE_GIB_BYTES : 0
    const rawLocalQuota = resolved?.settings?.localMirrorQuotaGiB
    const localQuotaGiB = rawLocalQuota === undefined ? 0 : rawLocalQuota
    if (!isValidQuotaGiB(localQuotaGiB)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The effective local mirror quota is not a valid GiB value.')
    }
    const localQuotaEnabled = localQuotaGiB > 0
    const localQuotaBytes = localQuotaEnabled ? localQuotaGiB * SPACE_GIB_BYTES : 0

    let listed: CleanupRecord[]
    try {
      const value = await this.cleanup.list()
      listed = Array.isArray(value) ? value : []
    } catch (error) {
      if (error instanceof HandoffFailure) throw error
      throw new HandoffFailure(
        'SPACE_SNAPSHOT_FAILED',
        errorMessage(error) || 'The persisted worktree records could not be listed for the space snapshot.',
      )
    }
    const scoped = listed
      .filter((record): record is CleanupRecord => {
        if (!record || typeof record !== 'object') return false
        if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) return false
        if (scope === null) return true
        return normalizedWorkspaceId(record.sourceWorkspaceId) === scope
      })
      .slice()
      .sort((left, right) =>
        left.sessionId === right.sessionId ? 0 : left.sessionId < right.sessionId ? -1 : 1,
      )

    const projects = await this.listRemoteProjects()
    const localCache = new Map<string, number | null>()
    const records: SpaceMeasurementRecord[] = []
    const counts: { total: number; active: number; archived: number; pending: number; retained: number; blocked: number; removed: number; eligible: number } = {
      total: 0,
      active: 0,
      archived: 0,
      pending: 0,
      retained: 0,
      blocked: 0,
      removed: 0,
      eligible: 0,
    }
    let usedBytes = 0
    let usedLocalBytes = 0
    let remoteComplete = true
    let localComplete = true

    for (const record of scoped) {
      const remoteApplicable = isRemoteApplicable(record)
      let remoteBytes: number | null
      if (!remoteApplicable) {
        remoteBytes = 0
      } else {
        remoteBytes = await this.measureRemoteBytes(record, projects)
        if (remoteBytes === null) remoteComplete = false
      }

      const localMirror =
        typeof record.localMirror === 'string' && record.localMirror.length > 0 ? record.localMirror : null
      const localApplicable =
        localMirror !== null && record.localState !== 'removed' && record.localState !== 'not-applicable'
      let localBytes: number | null
      if (!localApplicable) {
        localBytes = 0
      } else if (localCache.has(localMirror as string)) {
        localBytes = localCache.get(localMirror as string) ?? null
        if (localBytes === null) localComplete = false
      } else {
        localBytes = await measureLocalMirror(localMirror as string, this.lifetime, this.localEntryLimit)
        localCache.set(localMirror as string, localBytes)
        if (localBytes === null) localComplete = false
      }

      if (remoteBytes !== null) usedBytes += remoteBytes
      if (localBytes !== null) usedLocalBytes += localBytes

      const eligibility = classifyEligibility(record, remoteBytes)
      const measurement: SpaceMeasurementRecord = {
        sessionId: record.sessionId,
        repository: normalizeRemotePath(record.repository ?? ''),
        worktreePath: normalizeRemotePath(record.worktreePath ?? ''),
        branch: typeof record.branch === 'string' ? record.branch : '',
        machineId: normalizedMachineId(record.machineId),
        sourceWorkspaceId: normalizedWorkspaceId(record.sourceWorkspaceId),
        phase: record.phase ?? null,
        status: record.status,
        keep: record.keep === true,
        archivedAt: normalizedArchivedAt(record.archivedAt),
        remoteState: isTargetState(record.remoteState) ? record.remoteState : null,
        localState: isTargetState(record.localState) ? record.localState : null,
        localMirror,
        remoteBytes,
        localBytes,
        eligible: eligibility.eligible,
        ineligibleReason: eligibility.reason,
      }
      records.push(measurement)
      counts.total += 1
      if (measurement.phase === 'active') counts.active += 1
      if (measurement.phase === 'archived') counts.archived += 1
      if (measurement.status === 'pending') counts.pending += 1
      if (measurement.status === 'retained') counts.retained += 1
      if (measurement.status === 'blocked') counts.blocked += 1
      if (measurement.status === 'removed') counts.removed += 1
      if (measurement.eligible) counts.eligible += 1
    }

    const groups = buildGroups(records)
    const complete = remoteComplete && localComplete
    return {
      workspaceId: scope,
      measuredAt: this.now(),
      quotaGiB,
      quotaBytes,
      quotaEnabled,
      localQuotaGiB,
      localQuotaBytes,
      localQuotaEnabled,
      settingsScope: resolved.scope,
      records,
      groups,
      usedBytes,
      usedLocalBytes,
      remoteComplete,
      localComplete,
      complete,
      overQuota: quotaEnabled && remoteComplete && usedBytes > quotaBytes,
      overLocalQuota: localQuotaEnabled && localComplete && usedLocalBytes > localQuotaBytes,
      localEnforcement: this.localEnforcementFor(scope),
      counts,
    }
  }

  /**
   * Enforce the remote retention quota for one workspace scope (or globally).
   * Concurrent calls for the same scope share one in-flight pass.
   */
  enforceQuota(workspaceId?: string | null): Promise<SpaceEnforcementResult> {
    const scope = normalizeScope(workspaceId)
    const key = scope === null ? '\u0000global' : `w:${scope}`
    const existing = this.enforcement.get(key)
    if (existing !== undefined) return existing
    const task = this.runEnforcement(scope).finally(() => {
      if (this.enforcement.get(key) === task) this.enforcement.delete(key)
    })
    this.enforcement.set(key, task)
    return task
  }

  /**
   * Enforce the local mirror quota for one workspace scope (or globally) by delegating every
   * deletion to the cleanup coordinator's automatic local mirror cleanup. Concurrent calls for
   * the same scope share one in-flight pass. The result is also kept in memory for snapshots.
   */
  enforceLocalMirrorQuota(workspaceId?: string | null): Promise<SpaceLocalEnforcementResult> {
    const scope = normalizeScope(workspaceId)
    const key = scopeKey(scope)
    const existing = this.localRuns.get(key)
    if (existing !== undefined) return existing
    const task = this.runLocalEnforcement(scope).finally(() => {
      if (this.localRuns.get(key) === task) this.localRuns.delete(key)
    })
    this.localRuns.set(key, task)
    return task
  }

  private localEnforcementFor(scope: string | null): SpaceLocalEnforcement | null {
    const value = this.lastLocalEnforcement.get(scopeKey(scope))
    if (value === undefined) return null
    return {
      at: value.at,
      removed: [...value.removed],
      retained: [...value.retained],
      stoppedReason: value.stoppedReason,
    }
  }

  private async runLocalEnforcement(scope: string | null): Promise<SpaceLocalEnforcementResult> {
    const snapshot = await this.snapshot(scope)
    const candidates = snapshot.records.filter((record) => isLocalCandidate(record)).slice().sort(compareCandidates)
    const removed: string[] = []
    let stoppedReason: SpaceStopReason | null = null
    let usedLocalBytes = snapshot.usedLocalBytes

    if (this.lifetime.aborted) stoppedReason = 'cancelled'
    else if (!snapshot.localQuotaEnabled) stoppedReason = 'quota-disabled'
    else if (!snapshot.localComplete) stoppedReason = 'incomplete-measurement'
    else if (usedLocalBytes <= snapshot.localQuotaBytes) stoppedReason = 'within-quota'
    else if (candidates.length === 0) stoppedReason = 'no-candidates'
    else {
      for (const candidate of candidates) {
        if (this.lifetime.aborted) {
          stoppedReason = 'cancelled'
          break
        }
        if (usedLocalBytes <= snapshot.localQuotaBytes) {
          stoppedReason = 'within-quota'
          break
        }
        let refreshed: any
        try {
          refreshed = await this.settings.resolve(scope)
        } catch {
          stoppedReason = 'settings-changed'
          break
        }
        const nextLocalQuotaGiB = refreshed?.settings?.localMirrorQuotaGiB ?? 0
        if (!isValidQuotaGiB(nextLocalQuotaGiB) || nextLocalQuotaGiB !== snapshot.localQuotaGiB) {
          stoppedReason = 'settings-changed'
          break
        }
        let latest: CleanupRecord | undefined
        try {
          latest = await this.readLatestRecord(candidate.sessionId)
        } catch {
          stoppedReason = 'cleanup-failed'
          break
        }
        if (latest === undefined || !stillLocalCandidate(candidate, latest)) continue
        if (this.lifetime.aborted) {
          stoppedReason = 'cancelled'
          break
        }
        const cleanupLocalMirror = this.cleanup.cleanupLocalMirror
        if (typeof cleanupLocalMirror !== 'function') {
          stoppedReason = 'cleanup-failed'
          break
        }
        let outcome: CleanupRecord
        try {
          outcome = await cleanupLocalMirror.call(this.cleanup, candidate.sessionId, { auto: true })
        } catch {
          stoppedReason = 'cleanup-failed'
          break
        }
        if (outcome && typeof outcome === 'object' && outcome.localState === 'removed') {
          removed.push(candidate.sessionId)
          const size = candidate.localBytes === null ? 0 : candidate.localBytes
          usedLocalBytes = Math.max(0, usedLocalBytes - size)
        }
        if (this.lifetime.aborted) {
          stoppedReason = 'cancelled'
          break
        }
      }
      if (stoppedReason === null) {
        stoppedReason = usedLocalBytes <= snapshot.localQuotaBytes ? 'within-quota' : 'no-candidates'
      }
    }

    const removedSet = new Set(removed)
    const retained = candidates
      .filter((record) => !removedSet.has(record.sessionId))
      .map((record) => record.sessionId)
    const at = this.now()
    this.lastLocalEnforcement.set(scopeKey(scope), {
      at,
      removed: [...removed],
      retained: [...retained],
      stoppedReason,
    })
    return { workspaceId: scope, at, snapshot, removed, retained, stoppedReason }
  }

  private async runEnforcement(scope: string | null): Promise<SpaceEnforcementResult> {
    const snapshot = await this.snapshot(scope)
    const candidates = snapshot.records.filter((record) => record.eligible).slice().sort(compareCandidates)
    const removed: string[] = []
    let stoppedReason: SpaceStopReason | null = null
    let usedBytes = snapshot.usedBytes

    if (this.lifetime.aborted) stoppedReason = 'cancelled'
    else if (!snapshot.quotaEnabled) stoppedReason = 'quota-disabled'
    else if (!snapshot.remoteComplete) stoppedReason = 'incomplete-measurement'
    else if (!snapshot.overQuota) stoppedReason = 'within-quota'
    else if (candidates.length === 0) stoppedReason = 'no-candidates'
    else {
      for (const candidate of candidates) {
        if (this.lifetime.aborted) {
          stoppedReason = 'cancelled'
          break
        }
        if (usedBytes <= snapshot.quotaBytes) {
          stoppedReason = 'within-quota'
          break
        }
        let refreshed: any
        try {
          refreshed = await this.settings.resolve(scope)
        } catch {
          stoppedReason = 'settings-changed'
          break
        }
        const nextQuotaGiB = refreshed?.settings?.quotaGiB
        if (!isValidQuotaGiB(nextQuotaGiB) || nextQuotaGiB !== snapshot.quotaGiB) {
          stoppedReason = 'settings-changed'
          break
        }
        let latest: CleanupRecord | undefined
        try {
          latest = await this.readLatestRecord(candidate.sessionId)
        } catch {
          stoppedReason = 'cleanup-failed'
          break
        }
        if (latest === undefined || !stillEligible(candidate, latest)) continue
        if (this.lifetime.aborted) {
          stoppedReason = 'cancelled'
          break
        }
        let outcome: CleanupRecord
        try {
          outcome = await this.cleanup.cleanup(candidate.sessionId)
        } catch {
          stoppedReason = 'cleanup-failed'
          break
        }
        if (outcome && outcome.status === 'removed') {
          removed.push(candidate.sessionId)
          const size = candidate.remoteBytes === null ? 0 : candidate.remoteBytes
          usedBytes = Math.max(0, usedBytes - size)
        }
        if (this.lifetime.aborted) {
          stoppedReason = 'cancelled'
          break
        }
      }
      if (stoppedReason === null) {
        stoppedReason = usedBytes <= snapshot.quotaBytes ? 'within-quota' : 'no-candidates'
      }
    }

    const removedSet = new Set(removed)
    const retained = candidates
      .filter((record) => !removedSet.has(record.sessionId))
      .map((record) => record.sessionId)
    return { workspaceId: scope, snapshot, removed, retained, stoppedReason }
  }

  private async readLatestRecord(sessionId: string): Promise<CleanupRecord | undefined> {
    if (typeof this.cleanup.get === 'function') {
      try {
        const value = this.cleanup.get(sessionId)
        return value && typeof value === 'object' ? value : undefined
      } catch (error) {
        throw new HandoffFailure(
          'CLEANUP_STATE_UNAVAILABLE',
          errorMessage(error) || 'The latest cleanup record could not be re-read before removal.',
        )
      }
    }
    const listed = await this.cleanup.list()
    if (!Array.isArray(listed)) return undefined
    return listed.find((record) => record && record.sessionId === sessionId)
  }

  private async listRemoteProjects(): Promise<any[]> {
    const api = dshRemoteApi(this.ctx)
    if (typeof api?.listRemoteProjects !== 'function') return []
    try {
      const listed = await api.listRemoteProjects()
      if (!Array.isArray(listed)) return []
      return listed.filter((project: any) => typeof project?.dir === 'string' && project.dir.length > 0)
    } catch {
      return []
    }
  }

  private async measureRemoteBytes(record: CleanupRecord, projects: readonly any[]): Promise<number | null> {
    if (this.lifetime.aborted) return null
    const worktreePath = strictRemotePath(record.worktreePath)
    if (worktreePath === null) return null
    const machine = normalizedMachineId(record.machineId)
    if (machine === null) return null
    const matches = projects.filter((project: any) => {
      if (normalizeRemotePath(String(project?.remotePath ?? '')) !== worktreePath) return false
      const projectMachine = project?.machineId == null ? '' : String(project.machineId)
      return projectMachine.length > 0 && projectMachine === machine
    })
    if (matches.length !== 1) return null
    const project = matches[0]
    const alias = String(project.alias ?? '')
    if (!isUsableAlias(alias)) return null
    const target: RemoteTarget = {
      machineId: machine,
      alias,
      host: String(project.host ?? ''),
      port: Number(project.port) || 22,
      username: String(project.username ?? ''),
      remotePath: worktreePath,
      localMirror: String(project.dir),
    }
    const refValue: ExecutionRef | { provider: 'dsh-remote' | 'ssh' } =
      record.execution !== undefined ? record.execution : { provider: record.provider ?? 'dsh-remote' }
    const ref = normalizeExecutionRef(refValue)
    if (ref === null) return null
    let runner: RemoteRunner
    try {
      runner = this.createRunner
        ? this.createRunner(target)
        : createExecutionRunner(ref, { ctx: this.ctx, dshRemoteTarget: target })
      if (!runner || typeof runner.run !== 'function') return null
    } catch {
      return null
    }

    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer: any = setTimeout(abort, SPACE_MEASURE_TIMEOUT_MS)
    if (typeof timer?.unref === 'function') timer.unref()
    this.lifetime.addEventListener('abort', abort, { once: true })
    if (this.lifetime.aborted) abort()
    try {
      const command = `du -skx ${shq(worktreePath)} && printf '${OK_MARKER}'`
      const running = Promise.resolve()
        .then(() => runner.run(command, controller.signal))
        .then(
          (result) => result,
          () => null,
        )
      const interrupted = new Promise<null>((resolve) => {
        if (controller.signal.aborted) {
          resolve(null)
          return
        }
        controller.signal.addEventListener('abort', () => resolve(null), { once: true })
      })
      const result = await Promise.race([running, interrupted])
      if (!result || result.ok !== true) return null
      return parseDuBytes(result.stdout)
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      this.lifetime.removeEventListener('abort', abort)
      try {
        await runner.close()
      } catch {
        /* the runner is already gone */
      }
    }
  }
}

function buildGroups(records: readonly SpaceMeasurementRecord[]): SpaceGroup[] {
  const buckets = new Map<string, SpaceMeasurementRecord[]>()
  for (const record of records) {
    const key = `${record.machineId ?? ''}\u0000${record.sourceWorkspaceId ?? ''}\u0000${record.repository}`
    const bucket = buckets.get(key)
    if (bucket) bucket.push(record)
    else buckets.set(key, [record])
  }
  const keys = Array.from(buckets.keys()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const groups: SpaceGroup[] = []
  for (const key of keys) {
    const bucket = buckets.get(key) as SpaceMeasurementRecord[]
    const first = bucket[0]
    let remoteBytes = 0
    let localBytes = 0
    let complete = true
    let eligibleCount = 0
    for (const record of bucket) {
      if (record.remoteBytes === null || record.localBytes === null) complete = false
      if (record.remoteBytes !== null) remoteBytes += record.remoteBytes
      if (record.localBytes !== null) localBytes += record.localBytes
      if (record.eligible) eligibleCount += 1
    }
    groups.push({
      machineId: first.machineId,
      repository: first.repository,
      workspaceId: first.sourceWorkspaceId,
      records: bucket,
      remoteBytes,
      localBytes,
      complete,
      eligibleCount,
    })
  }
  return groups
}
