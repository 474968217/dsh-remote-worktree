/**
 * Archive cleanup coordinator: once an archived Session's remote worktree is no longer used,
 * verify ownership and occupancy, remove only what is provably this plugin's own clean merged tree,
 * and persist what was kept and why. Every uncertainty keeps the worktree.
 */
import {
  HandoffFailure,
  dshRemoteApi,
  discoverWorktreeOwnership,
  inspectRemoteRestore,
  isUsableAlias,
  normalizeRemotePath,
  prepareRemoteWorktreeRestore,
  removeRemoteWorktree,
  resolveSourceTarget,
  commitRemoteWorktreeRestore,
  verifyRemoteWorktreeRestore,
  type CleanupOutcome,
  type CleanupReason,
  type CleanupTarget,
  type RemoteRunner,
  type RemoteTarget,
  type RestoreInspection,
  type RestoreOutcome,
} from './remote.js'
import { workspaceIdOfSession } from './config.js'
import type { ResolvedSettings, SettingsStore } from './config.js'
import { createExecutionRunner, normalizeExecutionRef, resolveExecution } from './execution.js'
import { createSshRunner, probeSshHost } from './ssh.js'
import type {
  CleanupPhase,
  CleanupRecord,
  CleanupStatus,
  CleanupTargetState,
  ExecutionRef,
  HandoffState,
  ProviderKind,
} from './types.js'

export interface RegisterWorktreeInput {
  readonly sessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
  readonly sourceSessionId: string
  readonly machineId: string | null
  readonly execution?: ExecutionRef
  readonly provider?: ProviderKind
  readonly localMirror?: string | null
  readonly sourceWorkspaceId?: string | null
}

export interface CleanupCoordinatorOptions {
  readonly ctx: any
  readonly lifetime: AbortSignal
  /** Overrides the runner factory for provider 'dsh-remote' (tests or hosts with a custom transport). */
  readonly createRunner?: (target: RemoteTarget) => RemoteRunner
  /** Settings used to resolve a provider snapshot only when no handoff snapshot is available. */
  readonly settings?: SettingsStore
  /** Handoff state lookup; an existing execution snapshot is reused and never re-resolved. */
  readonly handoff?: { get(sessionId: string): HandoffState | undefined }
  readonly now?: () => number
}

interface Attempt {
  cancelled: boolean
  retryRequested: boolean
  done: Promise<void>
}

const STATE_VERSION = 1
const STATE_DIR = 'dsh-remote-worktree'
const STATE_FILE = 'cleanup.json'
const STATUSES: readonly CleanupStatus[] = ['pending', 'retained', 'removed', 'blocked']
const PHASES: readonly CleanupPhase[] = ['active', 'archived', 'restoring', 'removed']
const TARGET_STATES: readonly CleanupTargetState[] = ['present', 'removed', 'unknown', 'not-applicable']
const UNAVAILABLE_MESSAGE = 'The cleanup state cannot be persisted in the profile; the remote worktree was left in place.'
const CANCELLED_MESSAGE = 'The Session was unarchived before cleanup finished; the worktree was left in place.'
const IN_USE_MESSAGE = 'A live Session still uses the worktree; the worktree was left in place.'
const OFFLINE_MESSAGE = 'The remote host could not be reached; the worktree cleanup stays pending and is retried on reconnect.'
const KEPT_MESSAGE = 'The worktree was kept by the user; automatic cleanup will not remove it.'
const EXECUTION_UNAVAILABLE_MESSAGE = 'The execution provider could not be resolved; the worktree was left in place.'
const INVALID_EXECUTION_MESSAGE = 'The recorded execution reference is damaged or unsupported; the worktree was left in place.'
const RESTORED_MESSAGE =
  'The remote worktree was restored from its recorded ownership records and is retained; run cleanup again to remove it later.'
const SESSION_ACTIVE_MESSAGE = 'The Session is still active; cleanup is only allowed after it is archived.'
const ARCHIVE_CLEANUP_DISABLED_MESSAGE =
  'Automatic archive cleanup is disabled in the settings; the worktree was left in place.'
const LOCAL_MIRROR_CLEANUP_DISABLED_MESSAGE =
  'Local mirror cleanup is disabled in the settings; the mirror was left in place.'
const LOCAL_MIRROR_IN_USE_MESSAGE =
  'The local mirror is still registered or referenced by a Session, terminal or subagent; the mirror was left in place.'
const LOCAL_MIRROR_MISSING_MESSAGE =
  'The cleanup record identifies no local mirror; the mirror was left in place.'
const LOCAL_MIRROR_UNMATCHED_MESSAGE =
  'The local mirror does not match exactly one recorded remote workspace binding; the mirror was left in place.'
const LOCAL_MIRROR_CLEANUP_FAILED_MESSAGE =
  'The local mirror could not be deleted; the mirror was left in place.'
const LOCAL_MIRROR_QUOTA_DISABLED_MESSAGE =
  'Automatic local mirror cleanup is disabled by the effective local mirror quota; the mirror was left in place.'
const SETTINGS_UNAVAILABLE_MESSAGE =
  'The worktree settings are unavailable; the worktree was left in place.'

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneRecord(record: CleanupRecord): CleanupRecord {
  return {
    ...record,
    reason: record.reason === null ? null : { ...record.reason },
    ...(record.execution === undefined ? {} : { execution: cloneExecution(record.execution) }),
  }
}

function cloneExecution(ref: ExecutionRef): ExecutionRef {
  return ref.provider === 'ssh'
    ? { provider: 'ssh', sshAlias: typeof ref.sshAlias === 'string' ? ref.sshAlias : '' }
    : { provider: 'dsh-remote' }
}

function cancelledReason(): CleanupReason {
  return { code: 'CLEANUP_CANCELLED', message: CANCELLED_MESSAGE }
}

function inUseReason(message: string = IN_USE_MESSAGE): CleanupReason {
  return { code: 'WORKTREE_IN_USE', message }
}

function keptReason(): CleanupReason {
  return { code: 'CLEANUP_KEPT', message: KEPT_MESSAGE }
}

function restoredReason(): CleanupReason {
  return { code: 'WORKTREE_RESTORED', message: RESTORED_MESSAGE }
}

function sessionActiveReason(): CleanupReason {
  return { code: 'CLEANUP_SESSION_ACTIVE', message: SESSION_ACTIVE_MESSAGE }
}

function archiveCleanupDisabledReason(): CleanupReason {
  return { code: 'ARCHIVE_CLEANUP_DISABLED', message: ARCHIVE_CLEANUP_DISABLED_MESSAGE }
}

function localMirrorDisabledReason(): CleanupReason {
  return { code: 'LOCAL_MIRROR_CLEANUP_DISABLED', message: LOCAL_MIRROR_CLEANUP_DISABLED_MESSAGE }
}

function localMirrorQuotaDisabledReason(): CleanupReason {
  return { code: 'LOCAL_MIRROR_QUOTA_DISABLED', message: LOCAL_MIRROR_QUOTA_DISABLED_MESSAGE }
}

function localMirrorInUseReason(message: string = LOCAL_MIRROR_IN_USE_MESSAGE): CleanupReason {
  return { code: 'LOCAL_MIRROR_IN_USE', message }
}

function mirrorUnavailableReason(message: string = LOCAL_MIRROR_UNMATCHED_MESSAGE): CleanupReason {
  return { code: 'CLEANUP_MIRROR_UNAVAILABLE', message }
}

function normalizedMachineId(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

function hasBlankWorktreeIdentity(record: Pick<CleanupRecord, 'repository' | 'worktreePath' | 'branch' | 'sourceSessionId'>): boolean {
  return (
    record.repository.trim().length === 0 &&
    record.worktreePath.trim().length === 0 &&
    record.branch.trim().length === 0 &&
    record.sourceSessionId.trim().length === 0
  )
}

/** A blank record identifies no worktree target; never let it count toward remote/local space. */
function normalizeBlankTargetStates(record: CleanupRecord): CleanupRecord {
  if (!hasBlankWorktreeIdentity(record)) return record
  return {
    ...record,
    remoteState: record.remoteState === 'removed' ? 'removed' : 'not-applicable',
    localState: record.localState === 'removed' ? 'removed' : 'not-applicable',
  }
}

/** Validate the persisted envelope; a damaged or unknown state is refused, never overwritten. */
function validateEnvelope(value: unknown): CleanupRecord[] | null {
  if (!isObject(value) || value.version !== STATE_VERSION || !Array.isArray(value.records)) return null
  const records: CleanupRecord[] = []
  const seen = new Set<string>()
  for (const raw of value.records) {
    if (!isObject(raw) || raw.version !== STATE_VERSION) return null
    if (typeof raw.sessionId !== 'string' || raw.sessionId.trim().length === 0) return null
    const sessionId = raw.sessionId.trim()
    if (seen.has(sessionId)) return null
    if (typeof raw.repository !== 'string' || typeof raw.worktreePath !== 'string') return null
    if (typeof raw.branch !== 'string' || typeof raw.sourceSessionId !== 'string') return null
    if (raw.machineId !== null && typeof raw.machineId !== 'string') return null
    if (typeof raw.status !== 'string' || !STATUSES.includes(raw.status as CleanupStatus)) return null
    if (raw.reason !== null) {
      if (!isObject(raw.reason)) return null
      if (typeof raw.reason.code !== 'string' || raw.reason.code.length === 0) return null
      if (typeof raw.reason.message !== 'string') return null
    }
    if (typeof raw.attempts !== 'number' || !Number.isInteger(raw.attempts) || raw.attempts < 0) return null
    if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return null
    let execution: ExecutionRef | undefined
    if (raw.execution !== undefined) {
      const normalized = normalizeExecutionRef(raw.execution)
      if (normalized === null) return null
      execution = normalized
    }
    let provider: ProviderKind | undefined
    if (raw.provider !== undefined) {
      if (raw.provider !== 'dsh-remote' && raw.provider !== 'ssh') return null
      provider = raw.provider
      if (execution !== undefined && execution.provider !== provider) return null
      if (provider === 'ssh' && execution === undefined) return null
    }
    if (raw.keep !== undefined && typeof raw.keep !== 'boolean') return null
    let phase: CleanupPhase | undefined
    if (raw.phase !== undefined) {
      if (typeof raw.phase !== 'string' || !PHASES.includes(raw.phase as CleanupPhase)) return null
      phase = raw.phase as CleanupPhase
    }
    let archivedAt: number | undefined
    if (raw.archivedAt !== undefined) {
      if (typeof raw.archivedAt !== 'number' || !Number.isFinite(raw.archivedAt)) return null
      archivedAt = raw.archivedAt
    }
    let sourceWorkspaceId: string | null | undefined
    if (raw.sourceWorkspaceId !== undefined) {
      if (raw.sourceWorkspaceId !== null && typeof raw.sourceWorkspaceId !== 'string') return null
      sourceWorkspaceId = raw.sourceWorkspaceId
    }
    let localMirror: string | null | undefined
    if (raw.localMirror !== undefined) {
      if (raw.localMirror !== null && typeof raw.localMirror !== 'string') return null
      localMirror = raw.localMirror
    }
    let remoteState: CleanupTargetState | undefined
    if (raw.remoteState !== undefined) {
      if (typeof raw.remoteState !== 'string' || !TARGET_STATES.includes(raw.remoteState as CleanupTargetState)) {
        return null
      }
      remoteState = raw.remoteState as CleanupTargetState
    }
    let localState: CleanupTargetState | undefined
    if (raw.localState !== undefined) {
      if (typeof raw.localState !== 'string' || !TARGET_STATES.includes(raw.localState as CleanupTargetState)) {
        return null
      }
      localState = raw.localState as CleanupTargetState
    }
    let createdAt: number | undefined
    if (raw.createdAt !== undefined) {
      if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return null
      createdAt = raw.createdAt
    }
    let lastCheckedAt: number | undefined
    if (raw.lastCheckedAt !== undefined) {
      if (typeof raw.lastCheckedAt !== 'number' || !Number.isFinite(raw.lastCheckedAt)) return null
      lastCheckedAt = raw.lastCheckedAt
    }
    if (raw.noticeDismissed !== undefined && typeof raw.noticeDismissed !== 'boolean') return null
    seen.add(sessionId)
    records.push(normalizeBlankTargetStates({
      version: STATE_VERSION,
      sessionId,
      repository: raw.repository,
      worktreePath: raw.worktreePath,
      branch: raw.branch,
      sourceSessionId: raw.sourceSessionId,
      machineId: raw.machineId === null ? null : raw.machineId,
      status: raw.status as CleanupStatus,
      reason: raw.reason === null ? null : { code: raw.reason.code, message: raw.reason.message },
      attempts: raw.attempts,
      updatedAt: raw.updatedAt,
      ...(execution === undefined
        ? provider === undefined
          ? {}
          : { provider }
        : { execution, provider: provider ?? execution.provider }),
      ...(raw.keep === undefined ? {} : { keep: raw.keep as boolean }),
      ...(phase === undefined ? {} : { phase }),
      ...(archivedAt === undefined ? {} : { archivedAt }),
      ...(sourceWorkspaceId === undefined ? {} : { sourceWorkspaceId }),
      ...(localMirror === undefined ? {} : { localMirror }),
      ...(remoteState === undefined ? {} : { remoteState }),
      ...(localState === undefined ? {} : { localState }),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }),
      ...(raw.noticeDismissed === undefined ? {} : { noticeDismissed: raw.noticeDismissed as boolean }),
    }))
  }
  return records
}

function serviceOf(ctx: any, name: string): any {
  try {
    if (typeof ctx?.get !== 'function') return undefined
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function headerCwdOf(value: any): string | null {
  const cwd = value?.header?.cwd ?? value?.session?.header?.cwd ?? value?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null
}

function disposeObservation(observation: any): void {
  if (!observation) return
  try {
    const symbolDispose = (Symbol as any).dispose
    if (typeof symbolDispose === 'symbol' && typeof observation[symbolDispose] === 'function') {
      observation[symbolDispose]()
      return
    }
    if (typeof observation.dispose === 'function') observation.dispose()
  } catch {
    /* disposing a read observation must not fail cleanup */
  }
}

/**
 * Resolve a Session's current or persisted working directory without changing any state.
 * Every lookup failure is swallowed so a caller can treat an unreadable Session as unknown.
 */
export async function readSessionWorkingDirectory(
  ctx: any,
  sessionId: string,
  signal: AbortSignal,
): Promise<{ found: boolean; cwd: string | null }> {
  const sessions = serviceOf(ctx, 'sessions')
  if (typeof sessions?.get === 'function') {
    let live: any
    try {
      live = sessions.get(sessionId)
    } catch {
      live = undefined
    }
    if (live !== undefined && live !== null) {
      const workingDirectory = serviceOf(ctx, 'workingDirectory')
      if (typeof workingDirectory?.get === 'function') {
        try {
          const value = workingDirectory.get(live)
          if (typeof value === 'string' && value.length > 0) return { found: true, cwd: value }
        } catch {
          /* fall through to the Session header */
        }
      }
      const headerCwd = headerCwdOf(live)
      if (headerCwd !== null) return { found: true, cwd: headerCwd }
    }
  }
  const query = serviceOf(ctx, 'sessionQuery')
  let header: any
  let found = false
  if (typeof query?.listSessions === 'function') {
    try {
      const listed = await query.listSessions(signal)
      if (Array.isArray(listed)) {
        const match = listed.find((entry: any) => entry?.header?.id === sessionId)
        if (match?.header) {
          header = match.header
          found = true
        }
      }
    } catch {
      /* another Session lookup may still succeed */
    }
  }
  if (!header && typeof query?.readSession === 'function') {
    try {
      const read = await query.readSession(sessionId)
      const candidate = read?.session ?? read?.header
      if (candidate) {
        header = candidate
        found = true
      }
    } catch {
      /* no header could be read */
    }
  }
  if (header) {
    found = true
    const projections = serviceOf(ctx, 'sessionProjections')
    if (typeof projections?.getProjectionsFromCache === 'function') {
      try {
        const cached = projections.getProjectionsFromCache(header, ['workingDirectory', 'worktree'])
        const value = cached?.values?.workingDirectory
        if (typeof value === 'string' && value.length > 0) return { found: true, cwd: value }
      } catch {
        /* observe the Session below */
      }
    }
    if (typeof query?.observeSession === 'function') {
      let observation: any
      try {
        observation = await query.observeSession(header.id, { signal })
        const value = observation?.projections?.values?.workingDirectory
        if (typeof value === 'string' && value.length > 0) return { found: true, cwd: value }
      } catch {
        /* fall through to the header */
      } finally {
        disposeObservation(observation)
      }
    }
    const headerCwd = headerCwdOf(header)
    if (headerCwd !== null) return { found: true, cwd: headerCwd }
    return { found: true, cwd: null }
  }
  return { found, cwd: null }
}

function normalizePath(value: string): string {
  const text = String(value ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const trimmed = text.length > 1 ? text.replace(/\/+$/, '') : text
  return trimmed.length === 0 ? '' : trimmed
}

/** Whether one directory is the root or lies below it, conservatively ignoring case. */
function withinPath(child: string, root: string): boolean {
  const childText = normalizePath(child)
  const rootText = normalizePath(root)
  if (childText.length === 0 || rootText.length === 0) return false
  if (rootText === '/') return childText.startsWith('/')
  const childLower = childText.toLowerCase()
  const rootLower = rootText.toLowerCase()
  return childLower === rootLower || childLower.startsWith(rootLower + '/')
}

function mapMirrorFailure(error: unknown): CleanupReason {
  if (error instanceof HandoffFailure) return { code: error.code, message: error.message || UNAVAILABLE_MESSAGE }
  const text = error instanceof Error && error.message.length > 0 ? error.message : ''
  return {
    code: 'CLEANUP_MIRROR_UNAVAILABLE',
    message: text || 'The remote workspace mirror of the worktree could not be resolved; the worktree was left in place.',
  }
}

export class CleanupCoordinator {
  private readonly ctx: any
  private readonly lifetime: AbortSignal
  private readonly runnerOverride: ((target: RemoteTarget) => RemoteRunner) | undefined
  private readonly settings: SettingsStore | undefined
  private readonly handoff: { get(sessionId: string): HandoffState | undefined } | undefined
  private readonly now: () => number
  private readonly records = new Map<string, CleanupRecord>()
  private readonly attempts = new Map<string, Attempt>()
  private stateDir: string | null = null
  private stateFile: string | null = null
  private fsp: any = undefined
  private nodePath: any = undefined
  private writeChain: Promise<void> = Promise.resolve()
  private unavailable = false
  private unavailableMessage = ''
  private closed = false
  private remoteRegistered = false
  private readonly remoteStops = new Set<() => void>()
  private quotaEnforcer: ((workspaceId: string | null) => unknown) | undefined
  private localMirrorQuotaEnforcer: ((scope: string | null) => unknown) | undefined
  private readonly localMirrorQuotaNotifications = new Map<string, Promise<void>>()
  readonly ready: Promise<void>

  constructor(options: CleanupCoordinatorOptions) {
    this.ctx = options.ctx
    this.lifetime = options.lifetime
    this.now = options.now ?? (() => Date.now())
    this.runnerOverride = options.createRunner
    this.settings = options.settings
    this.handoff = options.handoff
    this.installLifetime()
    this.installEvents()
    this.installRemoteEvents()
    this.ready = this.initialize()
  }

  /** The persisted record of one Session, or undefined when no cleanup was ever recorded. */
  get(sessionIdInput: string): CleanupRecord | undefined {
    const sessionId = String(sessionIdInput ?? '').trim()
    if (sessionId.length === 0) return undefined
    const record = this.records.get(sessionId)
    return record === undefined ? undefined : cloneRecord(record)
  }

  /**
   * Register a handed-off worktree whose Session is active. Registration is idempotent per Session;
   * it records the remote target as present and the local mirror as present when known.
   */
  async registerWorktree(input: RegisterWorktreeInput): Promise<CleanupRecord> {
    await this.ready
    if (this.unavailable) {
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', this.unavailableMessage || UNAVAILABLE_MESSAGE)
    }
    if (!isObject(input)) {
      throw new HandoffFailure('INVALID_IDENTITY', 'The Session identity is required.')
    }
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    if (sessionId.length === 0) {
      throw new HandoffFailure('INVALID_IDENTITY', 'The Session identity is required.')
    }
    if (
      typeof input.repository !== 'string' ||
      typeof input.worktreePath !== 'string' ||
      typeof input.branch !== 'string' ||
      typeof input.sourceSessionId !== 'string' ||
      input.worktreePath.trim().length === 0 ||
      input.sourceSessionId.trim().length === 0
    ) {
      throw new HandoffFailure(
        'INVALID_REGISTRATION',
        'A registered worktree needs verified repository, worktree path, branch and source Session fields.',
      )
    }
    const machineId = input.machineId === undefined ? null : input.machineId
    if (machineId !== null && typeof machineId !== 'string') {
      throw new HandoffFailure('INVALID_REGISTRATION', 'The remote machine identity must be a string or null.')
    }
    const localMirror = input.localMirror === undefined ? null : input.localMirror
    if (localMirror !== null && typeof localMirror !== 'string') {
      throw new HandoffFailure('INVALID_REGISTRATION', 'The local mirror must be a string or null.')
    }
    const sourceWorkspaceId = input.sourceWorkspaceId === undefined ? undefined : input.sourceWorkspaceId
    if (sourceWorkspaceId !== undefined && sourceWorkspaceId !== null && typeof sourceWorkspaceId !== 'string') {
      throw new HandoffFailure('INVALID_REGISTRATION', 'The source workspace identity must be a string or null.')
    }
    let execution: ExecutionRef | undefined
    if (input.execution !== undefined) {
      const normalized = normalizeExecutionRef(input.execution)
      if (normalized === null) {
        throw new HandoffFailure('EXECUTION_REF_INVALID', INVALID_EXECUTION_MESSAGE)
      }
      execution = normalized
    }
    let provider: ProviderKind | undefined
    if (input.provider !== undefined) {
      if (input.provider !== 'dsh-remote' && input.provider !== 'ssh') {
        throw new HandoffFailure('EXECUTION_REF_INVALID', INVALID_EXECUTION_MESSAGE)
      }
      provider = input.provider
      if (execution !== undefined && execution.provider !== provider) {
        throw new HandoffFailure('EXECUTION_REF_INVALID', INVALID_EXECUTION_MESSAGE)
      }
      if (provider === 'ssh' && execution === undefined) {
        throw new HandoffFailure('EXECUTION_REF_INVALID', INVALID_EXECUTION_MESSAGE)
      }
    }
    const existing = this.records.get(sessionId)
    if (existing && (existing.status === 'removed' || existing.phase === 'removed')) {
      throw new HandoffFailure(
        'CLEANUP_REMOVED',
        'The worktree was already removed and cannot be registered as active again.',
      )
    }
    const now = this.now()
    const mirrorKnown = typeof localMirror === 'string' && localMirror.trim().length > 0
    if (!existing) {
      const localState: CleanupTargetState = mirrorKnown ? 'present' : 'unknown'
      const resolvedWorkspace =
        sourceWorkspaceId !== undefined
          ? sourceWorkspaceId
          : workspaceIdOfSession(this.ctx, sessionId)
      const record: CleanupRecord = {
        version: STATE_VERSION,
        sessionId,
        repository: input.repository,
        worktreePath: input.worktreePath,
        branch: input.branch,
        sourceSessionId: input.sourceSessionId,
        machineId,
        status: 'pending',
        reason: null,
        attempts: 0,
        updatedAt: now,
        ...(execution === undefined
          ? provider === undefined
            ? {}
            : { provider }
          : { execution: cloneExecution(execution), provider: provider ?? execution.provider }),
        phase: 'active',
        sourceWorkspaceId: resolvedWorkspace,
        localMirror,
        remoteState: 'present',
        localState,
        createdAt: now,
        lastCheckedAt: now,
      }
      this.records.set(sessionId, record)
      try {
        await this.save()
      } catch (error) {
        this.records.delete(sessionId)
        const message =
          error instanceof HandoffFailure && error.message.length > 0
            ? error.message
            : this.unavailableMessage || UNAVAILABLE_MESSAGE
        this.markUnavailable(message)
        throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', message)
      }
      return cloneRecord(record)
    }
    const resolvedWorkspace =
      sourceWorkspaceId !== undefined
        ? sourceWorkspaceId
        : existing.sourceWorkspaceId ?? workspaceIdOfSession(this.ctx, sessionId)
    const nextMirror = localMirror !== null ? localMirror : existing.localMirror ?? null
    const nextMirrorKnown = typeof nextMirror === 'string' && nextMirror.trim().length > 0
    const localState: CleanupTargetState = nextMirrorKnown
      ? 'present'
      : existing.localState === 'removed' || existing.localState === 'present'
        ? existing.localState
        : 'unknown'
    const nextExecution = execution ?? existing.execution
    const nextProvider =
      provider ?? (execution !== undefined ? execution.provider : existing.provider)
    let updated: CleanupRecord = {
      ...existing,
      repository: input.repository,
      worktreePath: input.worktreePath,
      branch: input.branch,
      sourceSessionId: input.sourceSessionId,
      machineId,
      phase: 'active',
      sourceWorkspaceId: resolvedWorkspace,
      localMirror: nextMirror,
      remoteState: existing.remoteState === 'removed' ? 'present' : existing.remoteState ?? 'present',
      localState,
      createdAt: existing.createdAt ?? now,
      lastCheckedAt: now,
      updatedAt: existing.updatedAt,
      ...(nextExecution === undefined
        ? nextProvider === undefined
          ? {}
          : { provider: nextProvider }
        : { execution: cloneExecution(nextExecution), provider: nextProvider ?? nextExecution.provider }),
    }
    const comparable = (value: CleanupRecord): string =>
      JSON.stringify({ ...value, updatedAt: 0, lastCheckedAt: 0 })
    if (comparable(updated) === comparable(existing)) return cloneRecord(existing)
    updated = { ...updated, updatedAt: now }
    this.records.set(sessionId, updated)
    try {
      await this.save()
    } catch (error) {
      this.records.set(sessionId, existing)
      const message =
        error instanceof HandoffFailure && error.message.length > 0
          ? error.message
          : this.unavailableMessage || UNAVAILABLE_MESSAGE
      this.markUnavailable(message)
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', message)
    }
    return cloneRecord(updated)
  }

  /** Install the quota enforcement callback run after archive attempts finish. Errors never block cleanup. */
  setQuotaEnforcer(enforcer: ((workspaceId: string | null) => unknown) | undefined | null): void {
    this.quotaEnforcer = typeof enforcer === 'function' ? enforcer : undefined
  }

  /** Install the local mirror quota enforcement callback; errors never block cleanup. */
  setLocalMirrorQuotaEnforcer(enforcer: ((scope: string | null) => unknown) | undefined | null): void {
    this.localMirrorQuotaEnforcer = typeof enforcer === 'function' ? enforcer : undefined
  }

  /** All persisted records, newest first; read-only clones for the cleanup list route. */
  async list(): Promise<CleanupRecord[]> {
    await this.ready
    return Array.from(this.records.values())
      .map(cloneRecord)
      .sort((left, right) => right.updatedAt - left.updatedAt)
  }

  /**
   * Explicitly delete the local dsh-remote mirror of a removed archived worktree when every
   * precondition holds. Failures leave the record removed and the mirror untouched, reporting why.
   */
  async cleanupLocalMirror(sessionIdInput: string, options?: { auto?: boolean }): Promise<CleanupRecord> {
    const sessionId = String(sessionIdInput ?? '').trim()
    const auto = options?.auto === true
    await this.ready
    if (sessionId.length === 0) {
      throw new HandoffFailure('INVALID_IDENTITY', 'The Session identity is required.')
    }
    for (;;) {
      const active = this.attempts.get(sessionId)
      if (!active) break
      await active.done
    }
    const holder: { result?: CleanupRecord; failure?: unknown; failed: boolean } = { failed: false }
    const attempt = this.startAttempt(sessionId, async () => {
      try {
        holder.result = await this.cleanupLocalMirrorLocked(sessionId, auto)
      } catch (error) {
        holder.failed = true
        holder.failure = error
        throw error
      }
    })
    await attempt.done
    if (holder.failed) throw holder.failure
    return holder.result as CleanupRecord
  }

  private async cleanupLocalMirrorLocked(sessionId: string, auto: boolean): Promise<CleanupRecord> {
    const existing = this.records.get(sessionId)
    if (this.unavailable) {
      if (existing) return cloneRecord(existing)
      return this.syntheticRecord(sessionId, 'blocked', {
        code: 'CLEANUP_STATE_UNAVAILABLE',
        message: this.unavailableMessage || UNAVAILABLE_MESSAGE,
      })
    }
    if (!existing) {
      return this.syntheticRecord(sessionId, 'blocked', {
        code: 'CLEANUP_NOT_FOUND',
        message: 'No cleanup record exists for this Session.',
      })
    }
    if (existing.localState === 'removed') return cloneRecord(existing)
    const refuse = (reason: CleanupReason): Promise<CleanupRecord> =>
      this.recordLocalMirrorFailure(sessionId, existing, reason)
    if (existing.keep === true) return refuse(keptReason())
    const archived = this.archivedSessionIds()
    if (archived === null) {
      return refuse({
        code: 'CAPABILITY_MISSING',
        message: 'The Host exposes no archived Session list to verify the local mirror cleanup.',
      })
    }
    if (!archived.has(sessionId)) return refuse(sessionActiveReason())
    if (existing.phase !== 'removed' || existing.remoteState !== 'removed' || existing.status !== 'removed') {
      return refuse({
        code: 'WORKTREE_NOT_REMOVED',
        message: 'Only a removed worktree with a removed remote target can have its local mirror cleaned.',
      })
    }
    const settingsFailure = await this.resolveLocalMirrorSettings(sessionId, existing, auto)
    if (settingsFailure !== null) return refuse(settingsFailure)
    if (typeof existing.localMirror !== 'string' || existing.localMirror.trim().length === 0) {
      return refuse(mirrorUnavailableReason(LOCAL_MIRROR_MISSING_MESSAGE))
    }
    const localMirror = existing.localMirror
    let mirrorDir: string
    try {
      mirrorDir = await this.verifyUniqueLocalMirror(existing, localMirror)
    } catch (error) {
      const mapped = mapMirrorFailure(error)
      return refuse(mapped.code === 'CLEANUP_MIRROR_UNAVAILABLE' ? mapped : mirrorUnavailableReason(mapped.message))
    }
    let registered: boolean
    try {
      registered = await this.registeredWorkspaceUsesMirror(mirrorDir)
    } catch (error) {
      return refuse(mapMirrorFailure(error))
    }
    if (registered) return refuse(localMirrorInUseReason())
    const referenced = await this.otherReferencesUseMirror(sessionId, mirrorDir)
    if (referenced) return refuse(localMirrorInUseReason(referenced === true ? LOCAL_MIRROR_IN_USE_MESSAGE : referenced))
    const api = dshRemoteApi(this.ctx)
    if (typeof api?.deleteRemoteWorkspace !== 'function') {
      return refuse({
        code: 'CAPABILITY_MISSING',
        message: 'The Host exposes no dshRemote local mirror deletion capability.',
      })
    }
    let deletion: any
    try {
      deletion = await api.deleteRemoteWorkspace({ localMirror: mirrorDir, deleteSessions: false, force: false })
    } catch (error) {
      const text = error instanceof Error && error.message.length > 0 ? error.message : ''
      return refuse({
        code: 'LOCAL_MIRROR_CLEANUP_FAILED',
        message: text || LOCAL_MIRROR_CLEANUP_FAILED_MESSAGE,
      })
    }
    if (deletion !== null && typeof deletion === 'object' && deletion.removedMirror === false) {
      return refuse({
        code: 'LOCAL_MIRROR_CLEANUP_FAILED',
        message: LOCAL_MIRROR_CLEANUP_FAILED_MESSAGE,
      })
    }
    const latest = this.records.get(sessionId) ?? existing
    if (latest.localState === 'removed') return cloneRecord(latest)
    const now = this.now()
    const updated: CleanupRecord = {
      ...latest,
      localMirror: mirrorDir,
      localState: 'removed',
      reason: null,
      updatedAt: now,
      lastCheckedAt: now,
    }
    this.records.set(sessionId, updated)
    try {
      await this.save()
    } catch {
      this.markUnavailable(UNAVAILABLE_MESSAGE)
    }
    return cloneRecord(this.records.get(sessionId) ?? updated)
  }

  /**
   * Run a fresh, complete, no-force cleanup check for one Session and return the resulting record.
   * A retained or blocked record is only rechecked when asked; a removed record stays removed.
   */
  async cleanup(sessionIdInput: string): Promise<CleanupRecord> {
    const sessionId = String(sessionIdInput ?? '').trim()
    await this.ready
    if (sessionId.length === 0) {
      throw new HandoffFailure('INVALID_IDENTITY', 'The Session identity is required.')
    }
    for (;;) {
      const active = this.attempts.get(sessionId)
      if (!active) break
      await active.done
    }
    const existing = this.records.get(sessionId)
    if (existing && existing.status === 'removed') {
      this.notifyLocalMirrorQuotaEnforcer(sessionId)
      return cloneRecord(existing)
    }
    if (this.unavailable) {
      if (existing) return cloneRecord(existing)
      return this.syntheticRecord(sessionId, 'blocked', {
        code: 'CLEANUP_STATE_UNAVAILABLE',
        message: this.unavailableMessage || UNAVAILABLE_MESSAGE,
      })
    }
    if (!existing) {
      return this.syntheticRecord(sessionId, 'blocked', {
        code: 'CLEANUP_NOT_FOUND',
        message: 'No cleanup record exists for this Session.',
      })
    }
    const activeAfterWait = this.attempts.get(sessionId)
    if (activeAfterWait) {
      await activeAfterWait.done
      const latest = this.records.get(sessionId)
      this.notifyLocalMirrorQuotaEnforcer(sessionId)
      return cloneRecord(latest ?? existing)
    }
    const attempt = this.startAttempt(sessionId, (current) => this.manualAttempt(sessionId, current))
    await attempt.done
    const result = this.records.get(sessionId) ?? existing
    this.notifyLocalMirrorQuotaEnforcer(sessionId)
    return cloneRecord(result)
  }

  /**
   * Explicitly restore the removed worktree of an unarchived Session, using only the recorded
   * execution snapshot, machine binding and remote workspace mirror. Every uncertainty leaves the
   * removed record unchanged and reports why; a success turns the record retained so a later
   * manual cleanup can remove the restored tree again.
   */
  async restore(sessionIdInput: string): Promise<CleanupRecord> {
    const sessionId = String(sessionIdInput ?? '').trim()
    await this.ready
    if (sessionId.length === 0) {
      throw new HandoffFailure('INVALID_IDENTITY', 'The Session identity is required.')
    }
    for (;;) {
      const active = this.attempts.get(sessionId)
      if (!active) break
      await active.done
    }
    const existing = this.records.get(sessionId)
    if (this.unavailable) {
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', this.unavailableMessage || UNAVAILABLE_MESSAGE)
    }
    if (!existing) {
      throw new HandoffFailure('CLEANUP_NOT_FOUND', 'No cleanup record exists for this Session.')
    }
    if (existing.status !== 'removed') {
      throw new HandoffFailure(
        'WORKTREE_NOT_REMOVED',
        'Only a removed worktree can be restored; the cleanup record was left unchanged.',
      )
    }
    const holder: { failure: unknown } = { failure: null }
    const attempt = this.startAttempt(sessionId, async () => {
      try {
        await this.restoreAttempt(sessionId)
      } catch (error) {
        holder.failure = error
      }
    })
    await attempt.done
    if (holder.failure !== null) {
      if (holder.failure instanceof HandoffFailure) throw holder.failure
      const message = holder.failure instanceof Error && holder.failure.message.length > 0 ? holder.failure.message : ''
      throw new HandoffFailure(
        'WORKTREE_RESTORE_FAILED',
        message || 'The worktree could not be restored; the cleanup record was left unchanged.',
      )
    }
    return cloneRecord(this.records.get(sessionId) ?? existing)
  }

  /** Hide the cleanup notice for one record without deleting it or cancelling background cleanup. */
  async dismiss(sessionIdInput: string): Promise<boolean> {
    const sessionId = String(sessionIdInput ?? '').trim()
    await this.ready
    if (sessionId.length === 0) return false
    if (this.unavailable) return false
    const existing = this.records.get(sessionId)
    if (!existing) return true
    if (existing.noticeDismissed === true) return true
    const updated: CleanupRecord = { ...existing, noticeDismissed: true, updatedAt: this.now() }
    this.records.set(sessionId, updated)
    try {
      await this.save()
    } catch {
      this.records.set(sessionId, existing)
      return false
    }
    return true
  }

  /**
   * Persist the user's keep choice for one Session. Keeping marks the record retained and stops
   * background cleanup; clearing it lets a pending or retained record be rechecked once. A removed
   * record keeps its recorded keep value and rejects changes. An explicit cleanup() still ignores keep.
   */
  async setKeep(sessionIdInput: string, keep: boolean): Promise<CleanupRecord> {
    const sessionId = String(sessionIdInput ?? '').trim()
    await this.ready
    if (this.unavailable) {
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', this.unavailableMessage || UNAVAILABLE_MESSAGE)
    }
    if (sessionId.length === 0) {
      throw new HandoffFailure('INVALID_IDENTITY', 'The Session identity is required.')
    }
    if (typeof keep !== 'boolean') {
      throw new HandoffFailure('INVALID_KEEP', 'The keep value must be a boolean.')
    }
    for (;;) {
      const active = this.attempts.get(sessionId)
      if (!active) break
      active.cancelled = true
      await active.done
    }
    const existing = this.records.get(sessionId)
    if (!existing) {
      if (!keep) {
        return this.syntheticRecord(sessionId, 'blocked', {
          code: 'CLEANUP_NOT_FOUND',
          message: 'No cleanup record exists for this Session.',
        })
      }
      const record: CleanupRecord = {
        ...this.emptyRecord(sessionId, '', null),
        status: 'retained',
        reason: keptReason(),
        keep: true,
      }
      this.records.set(sessionId, record)
      try {
        await this.save()
      } catch (error) {
        this.records.delete(sessionId)
        const message =
          error instanceof HandoffFailure && error.message.length > 0
            ? error.message
            : this.unavailableMessage || UNAVAILABLE_MESSAGE
        this.markUnavailable(message)
        throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', message)
      }
      return cloneRecord(record)
    }
    if (existing.status === 'removed') {
      throw new HandoffFailure(
        'CLEANUP_REMOVED',
        'The worktree was already removed; its keep choice can no longer change.',
      )
    }
    if (keep) {
      const record: CleanupRecord = {
        ...existing,
        keep: true,
        status: 'retained',
        reason: keptReason(),
        updatedAt: this.now(),
      }
      this.records.set(sessionId, record)
      try {
        await this.save()
      } catch (error) {
        this.records.set(sessionId, existing)
        const message =
          error instanceof HandoffFailure && error.message.length > 0
            ? error.message
            : this.unavailableMessage || UNAVAILABLE_MESSAGE
        this.markUnavailable(message)
        throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', message)
      }
      return cloneRecord(record)
    }
    const cleared: CleanupRecord = { ...existing, keep: false, updatedAt: this.now() }
    this.records.set(sessionId, cleared)
    try {
      await this.save()
    } catch (error) {
      this.records.set(sessionId, existing)
      const message =
        error instanceof HandoffFailure && error.message.length > 0
          ? error.message
          : this.unavailableMessage || UNAVAILABLE_MESSAGE
      this.markUnavailable(message)
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', message)
    }
    if (existing.status === 'pending' || existing.status === 'retained') {
      const attempt = this.startAttempt(sessionId, (current) => this.manualAttempt(sessionId, current))
      await attempt.done
    }
    return cloneRecord(this.records.get(sessionId) ?? cleared)
  }

  private installLifetime(): void {
    const stop = (): void => {
      this.closed = true
      this.stopRemoteSubscriptions()
    }
    if (this.lifetime.aborted) {
      stop()
      return
    }
    try {
      this.lifetime.addEventListener('abort', stop, { once: true })
    } catch {
      /* a signal without events leaves cleanup driven by the recorded state */
    }
  }

  private installEvents(): void {
    try {
      const on = this.ctx?.on
      if (typeof on !== 'function') return
      on.call(this.ctx, 'workspace/session-archived', (payload: any) => {
        this.handleArchived(payload)
      })
      on.call(this.ctx, 'workspace/session-unarchiving', (payload: any) =>
        this.handleUnarchiving(payload),
      )
    } catch {
      /* a context without events simply never schedules archive cleanup */
    }
  }

  private installRemoteEvents(): void {
    if (this.remoteRegistered || this.closed) return
    this.remoteRegistered = true
    const subscribe = (scope: any): void => {
      if (this.closed) return
      try {
        const api = dshRemoteApi(scope)
        if (typeof api?.subscribe !== 'function') return
        this.stopRemoteSubscriptions()
        let active = true
        const unsubscribe = api.subscribe((event: any) => {
          if (!active || this.closed) return
          if (event && event.type === 'status') void this.retryPending()
        })
        const stop = (): void => {
          if (!active) return
          active = false
          this.remoteStops.delete(stop)
          if (typeof unsubscribe === 'function') {
            try {
              unsubscribe()
            } catch {
              /* the remote listener may already be gone */
            }
          }
        }
        this.remoteStops.add(stop)
        if (typeof scope?.effect === 'function') {
          try {
            scope.effect(() => stop)
          } catch {
            /* the subscription still belongs to this lifetime */
          }
        }
      } catch {
        /* no remote status stream means the startup and manual checks still run */
      }
    }
    if (typeof this.ctx?.inject === 'function') {
      try {
        this.ctx.inject(['dshRemote'], (inner: any) => {
          subscribe(inner ?? this.ctx)
          // The service can become active after startupRetry already ran; retry the pending
          // records as soon as the dependency is injected instead of waiting for a status event.
          void this.retryPending()
        })
        return
      } catch {
        /* an unavailable injection falls back to the direct service lookup */
      }
    }
    subscribe(this.ctx)
  }

  private stopRemoteSubscriptions(): void {
    for (const stop of Array.from(this.remoteStops)) {
      try {
        stop()
      } catch {
        /* each listener is removed independently */
      }
    }
    this.remoteStops.clear()
  }

  private async initialize(): Promise<void> {
    try {
      await this.initializeState()
    } finally {
      this.notifyLocalMirrorQuotaEnforcer()
    }
  }

  private async initializeState(): Promise<void> {
    try {
      const fsSpecifier: string = 'node:fs/promises'
      const pathSpecifier: string = 'node:path'
      this.fsp = await import(fsSpecifier)
      this.nodePath = await import(pathSpecifier)
      if (!this.fsp || !this.nodePath) throw new Error('file access unavailable')
    } catch {
      this.markUnavailable('The Host exposes no file access for the cleanup state.')
      this.installRemoteEvents()
      return
    }
    const profile = serviceOf(this.ctx, 'profileContext')
    const dir = typeof profile?.dir === 'string' ? profile.dir.trim() : ''
    if (dir.length === 0) {
      this.markUnavailable(UNAVAILABLE_MESSAGE)
      this.installRemoteEvents()
      return
    }
    try {
      this.stateDir = this.nodePath.join(dir, STATE_DIR)
      this.stateFile = this.nodePath.join(this.stateDir, STATE_FILE)
    } catch {
      this.markUnavailable(UNAVAILABLE_MESSAGE)
      this.installRemoteEvents()
      return
    }
    let text: string
    try {
      text = await this.fsp.readFile(this.stateFile, 'utf8')
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        this.installRemoteEvents()
        this.startupRetry()
        return
      }
      this.markUnavailable(UNAVAILABLE_MESSAGE)
      this.installRemoteEvents()
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.markUnavailable('The cleanup state file is not valid JSON; it was left untouched and no worktree was removed.')
      this.installRemoteEvents()
      return
    }
    const records = validateEnvelope(parsed)
    if (records === null) {
      this.markUnavailable('The cleanup state file is damaged or invalid; it was left untouched and no worktree was removed.')
      this.installRemoteEvents()
      return
    }
    for (const record of records) this.records.set(record.sessionId, record)
    this.installRemoteEvents()
    this.startupRetry()
  }

  private startupRetry(): void {
    if (!this.closed && !this.unavailable) void this.retryPending()
  }

  private async retryPending(): Promise<void> {
    try {
      await this.ready
      if (this.closed || this.unavailable) return
      for (const record of Array.from(this.records.values())) {
        if (record.status !== 'pending') continue
        if (record.keep === true) continue
        if (record.phase === 'active') continue
        const active = this.attempts.get(record.sessionId)
        if (active) {
          // Coalesce status/reconnect events that arrive while a check is in flight;
          // the attempt schedules one follow-up check after it finishes.
          active.retryRequested = true
          continue
        }
        this.startAttempt(record.sessionId, async (attempt) => {
          try {
            const current = this.records.get(record.sessionId) ?? record
            const archiveSettings = await this.archiveSettingsBlock(record.sessionId, current)
            if (archiveSettings.block !== null) {
              const blank = hasBlankWorktreeIdentity(current)
              await this.finalize(record.sessionId, archiveSettings.block.kind, archiveSettings.block.reason, {
                phase: current.phase ?? 'archived',
                archivedAt: current.archivedAt ?? this.now(),
                remoteState:
                  current.remoteState ?? (blank ? 'not-applicable' : 'present'),
                localState:
                  current.localState ??
                  (blank ? 'not-applicable' : current.localMirror ? 'present' : 'unknown'),
              })
              return
            }
            await this.recordAttempt(record.sessionId, attempt)
          } finally {
            this.notifyQuotaEnforcer(record.sessionId)
            this.notifyLocalMirrorQuotaEnforcer(record.sessionId)
          }
        })
      }
    } catch {
      /* a failed pending sweep leaves the persisted pending records for the next reconnect */
    }
  }

  private startAttempt(sessionId: string, task: (attempt: Attempt) => Promise<void>): Attempt {
    const existing = this.attempts.get(sessionId)
    if (existing) return existing
    const attempt: Attempt = { cancelled: false, retryRequested: false, done: Promise.resolve() }
    this.attempts.set(sessionId, attempt)
    attempt.done = task(attempt)
      .catch(() => undefined)
      .then(() => undefined)
      .finally(() => {
        if (this.attempts.get(sessionId) !== attempt) return
        this.attempts.delete(sessionId)
        const record = this.records.get(sessionId)
        if (
          attempt.retryRequested &&
          !attempt.cancelled &&
          !this.closed &&
          !this.unavailable &&
          record?.status === 'pending'
        ) {
          void this.retryPending()
        }
      })
    return attempt
  }

  private handleArchived(payload: any): void {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (sessionId.length === 0) return
    void this.runArchived(sessionId)
  }

  private async runArchived(sessionId: string): Promise<void> {
    try {
      await this.ready
      if (this.closed || this.attempts.has(sessionId)) return
      this.startAttempt(sessionId, async (attempt) => {
        try {
          await this.archiveAttempt(sessionId, attempt)
        } finally {
          this.notifyQuotaEnforcer(sessionId)
          this.notifyLocalMirrorQuotaEnforcer(sessionId)
        }
      })
    } catch {
      /* the archive listener never fails the archive itself */
    }
  }

  private handleUnarchiving(payload: any): Promise<void> {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (sessionId.length === 0) return Promise.resolve()
    return this.runUnarchiving(sessionId).catch(() => undefined)
  }

  private async runUnarchiving(sessionId: string): Promise<void> {
    await this.ready
    for (;;) {
      const active = this.attempts.get(sessionId)
      if (!active) break
      active.cancelled = true
      await active.done
    }
    const record = this.records.get(sessionId)
    if (!record || record.status === 'removed') return
    if (record.status !== 'pending' && record.phase !== 'archived') return
    const base: CleanupRecord = {
      ...record,
      ...(record.status === 'pending' ? { status: 'retained' as CleanupStatus, reason: cancelledReason() } : {}),
      phase: 'active',
      remoteState: record.remoteState ?? 'present',
      localState:
        record.localState ??
        (typeof record.localMirror === 'string' && record.localMirror.length > 0 ? 'present' : 'unknown'),
      updatedAt: this.now(),
    }
    const { archivedAt: _archivedAt, ...updated } = base
    this.records.set(sessionId, updated)
    if (this.unavailable) return
    try {
      await this.save()
    } catch {
      this.markUnavailable(UNAVAILABLE_MESSAGE)
    }
  }

  private async archiveAttempt(sessionId: string, attempt: Attempt): Promise<void> {
    if (this.closed || attempt.cancelled) return
    const existing = this.records.get(sessionId)
    const freshArchive = existing === undefined
    const now = this.now()
    if (existing && existing.status === 'removed') return
    if (existing && existing.keep === true) {
      const settled =
        existing.phase === 'archived' &&
        existing.archivedAt !== undefined &&
        existing.status === 'retained' &&
        existing.reason?.code === 'CLEANUP_KEPT'
      if (settled) return
      const marked = this.archivedRecord(existing, now)
      await this.saveUpdated(sessionId, {
        ...marked,
        status: 'retained',
        reason: keptReason(),
        updatedAt: now,
      })
      return
    }
    if (existing && existing.phase !== 'active' && existing.status !== 'pending') return
    const markedExisting = existing === undefined ? undefined : this.archivedRecord(existing, now)
    const continuing = existing !== undefined && (existing.status === 'pending' || existing.phase === 'active')
    const continuingTarget =
      markedExisting !== undefined && continuing && markedExisting.worktreePath.length > 0
    let seed: CleanupRecord
    let target: RemoteTarget | undefined
    if (continuingTarget) {
      seed = markedExisting
    } else {
      if (attempt.cancelled) return
      const info = await this.archivedSessionInfo(sessionId, this.lifetime)
      if (!info.found || info.cwd === null) return
      if (attempt.cancelled) return
      try {
        target = await resolveSourceTarget(this.ctx, info.cwd)
      } catch (error) {
        // Without a resolved worktree target this is not a plugin worktree; never persist a blank
        // record for an arbitrary archived Session.
        if (error instanceof HandoffFailure && error.code === 'SOURCE_NOT_BOUND') return
        if (attempt.cancelled) return
        const current = this.records.get(sessionId) ?? existing
        if (current === undefined || hasBlankWorktreeIdentity(current)) return
        const mapped = mapMirrorFailure(error)
        await this.createBlocked(sessionId, this.archivedRecord(current, now), mapped.code, mapped.message)
        return
      }
      if (attempt.cancelled) return
      const current = this.records.get(sessionId)
      if (current && current.status !== 'pending' && current.phase !== 'active') return
      if (current && current.keep === true) {
        await this.finalize(sessionId, 'retained', keptReason())
        return
      }
      const targetSeedBase = this.archivedRecord(
        current ?? existing ?? this.emptyRecord(sessionId, target.remotePath, target.machineId),
        now,
      )
      seed = {
        ...targetSeedBase,
        worktreePath: targetSeedBase.worktreePath.length > 0 ? targetSeedBase.worktreePath : target.remotePath,
        machineId: targetSeedBase.machineId ?? target.machineId,
        localMirror: targetSeedBase.localMirror ?? target.localMirror,
        localState: targetSeedBase.localState === 'removed' ? 'removed' : 'present',
        remoteState: targetSeedBase.remoteState ?? 'present',
        sourceWorkspaceId: targetSeedBase.sourceWorkspaceId ?? workspaceIdOfSession(this.ctx, sessionId),
        updatedAt: now,
      }
    }
    const archiveSettings = await this.archiveSettingsBlock(sessionId, seed)
    const settingsBlock = archiveSettings.block
    if (settingsBlock !== null) {
      const next: CleanupRecord =
        settingsBlock.kind === 'blocked'
          ? this.blockedRecord(sessionId, seed, settingsBlock.reason.code, settingsBlock.reason.message)
          : { ...seed, status: 'retained', reason: settingsBlock.reason }
      const blank = hasBlankWorktreeIdentity(next)
      await this.saveUpdated(sessionId, {
        ...next,
        phase: 'archived',
        archivedAt: seed.archivedAt ?? now,
        remoteState: next.remoteState ?? (blank ? 'not-applicable' : 'present'),
        localState:
          next.localState ?? (blank ? 'not-applicable' : next.localMirror ? 'present' : 'unknown'),
        updatedAt: now,
      })
      return
    }
    if (continuingTarget) {
      this.records.set(sessionId, {
        ...seed,
        status: 'pending',
        reason: null,
        updatedAt: now,
      })
      await this.recordAttempt(sessionId, attempt)
      return
    }
    if (target === undefined) return
    const resolvedExecution = await this.resolveArchiveExecution(sessionId, target, archiveSettings.resolved)
    if (this.closed || attempt.cancelled) return
    if (resolvedExecution.ref === undefined) {
      const reason = resolvedExecution.reason ?? {
        code: 'EXECUTION_UNRESOLVED',
        message: EXECUTION_UNAVAILABLE_MESSAGE,
      }
      await this.createBlocked(sessionId, seed, reason.code, reason.message)
      return
    }
    if (this.unavailable) {
      this.records.set(
        sessionId,
        this.blockedRecord(
          sessionId,
          seed,
          'CLEANUP_STATE_UNAVAILABLE',
          this.unavailableMessage || UNAVAILABLE_MESSAGE,
        ),
      )
      return
    }
    const pending = this.pendingRecord(sessionId, seed, target, resolvedExecution.ref)
    this.records.set(sessionId, pending)
    try {
      await this.save()
    } catch {
      this.onPreRemoteSaveFailure(sessionId)
      return
    }
    await this.runRemoteCheck(sessionId, attempt, target, sessionId, freshArchive, true)
  }

  private async recordAttempt(sessionId: string, attempt: Attempt): Promise<void> {
    if (this.closed) return
    const record = this.records.get(sessionId)
    if (!record || record.status !== 'pending') return
    if (record.keep === true) {
      await this.finalize(sessionId, 'retained', keptReason())
      return
    }
    if (attempt.cancelled) {
      await this.finalize(sessionId, 'retained', cancelledReason())
      return
    }
    const ref = this.executionOf(record)
    if (ref === null) {
      await this.finalize(sessionId, 'blocked', {
        code: 'EXECUTION_REF_INVALID',
        message: INVALID_EXECUTION_MESSAGE,
      })
      return
    }
    const target = await this.resolveTargetOrBlock(sessionId, record, attempt)
    if (!target) return
    const pending = this.pendingRecord(sessionId, record, target, ref)
    this.records.set(sessionId, pending)
    try {
      await this.save()
    } catch {
      this.onPreRemoteSaveFailure(sessionId)
      return
    }
    await this.runRemoteCheck(sessionId, attempt, target, undefined, false, true)
  }

  private async manualAttempt(sessionId: string, attempt: Attempt): Promise<void> {
    if (this.closed) return
    const existing = this.records.get(sessionId)
    if (!existing || existing.status === 'removed') return
    if (existing.keep === true) {
      await this.finalize(sessionId, 'retained', keptReason())
      return
    }
    if (existing.phase === 'active') {
      await this.finalize(sessionId, 'retained', sessionActiveReason())
      return
    }
    if (attempt.cancelled) {
      await this.finalize(sessionId, 'retained', cancelledReason())
      return
    }
    const ref = this.executionOf(existing)
    if (ref === null) {
      await this.finalize(sessionId, 'blocked', {
        code: 'EXECUTION_REF_INVALID',
        message: INVALID_EXECUTION_MESSAGE,
      })
      return
    }
    let target: RemoteTarget
    const usablePath = normalizeRemotePath(existing.worktreePath).startsWith('/')
    if (usablePath) {
      try {
        target = await this.resolveRecordTarget(existing)
      } catch (error) {
        const mapped = mapMirrorFailure(error)
        await this.finalize(sessionId, 'blocked', mapped)
        return
      }
    } else {
      const info = await this.archivedSessionInfo(sessionId, this.lifetime)
      if (!info.found || info.cwd === null) {
        await this.finalize(sessionId, 'blocked', {
          code: 'SOURCE_NOT_BOUND',
          message: 'The Session working directory could not be resolved; the worktree was left in place.',
        })
        return
      }
      try {
        target = await resolveSourceTarget(this.ctx, info.cwd)
      } catch (error) {
        const mapped = mapMirrorFailure(error)
        await this.finalize(sessionId, 'blocked', mapped)
        return
      }
    }
    if (attempt.cancelled) {
      await this.finalize(sessionId, 'retained', cancelledReason())
      return
    }
    const pending = this.pendingRecord(sessionId, existing, target, ref)
    this.records.set(sessionId, pending)
    if (this.unavailable) {
      this.onPreRemoteSaveFailure(sessionId)
      return
    }
    try {
      await this.save()
    } catch {
      this.onPreRemoteSaveFailure(sessionId)
      return
    }
    await this.runRemoteCheck(sessionId, attempt, target, undefined, false, false)
  }

  private async resolveTargetOrBlock(
    sessionId: string,
    record: CleanupRecord,
    attempt: Attempt,
  ): Promise<RemoteTarget | null> {
    try {
      return await this.resolveRecordTarget(record)
    } catch (error) {
      if (attempt.cancelled) {
        await this.finalize(sessionId, 'retained', cancelledReason())
        return null
      }
      // dshRemote may not be ACTIVE yet when the coordinator starts and runs startupRetry.
      // A pending record stays pending (untouched) so the inject callback or a status event
      // retries it once the service is ready; no remote command has run at this point.
      if (
        error instanceof HandoffFailure &&
        error.code === 'CAPABILITY_MISSING' &&
        dshRemoteApi(this.ctx) == null
      ) {
        return null
      }
      const mapped = mapMirrorFailure(error)
      await this.finalize(sessionId, 'blocked', mapped)
      return null
    }
  }

  private async resolveRecordTarget(record: CleanupRecord): Promise<RemoteTarget> {
    const api = dshRemoteApi(this.ctx)
    if (typeof api?.listRemoteProjects !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no dshRemote service.')
    }
    const worktreePath = normalizeRemotePath(record.worktreePath)
    if (!worktreePath.startsWith('/')) {
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        'The recorded worktree path is not absolute; the worktree was left in place.',
      )
    }
    let listed: any
    try {
      listed = await api.listRemoteProjects()
    } catch (error) {
      const text = error instanceof Error && error.message.length > 0 ? error.message : ''
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        text || 'The remote workspace mirrors could not be listed; the worktree was left in place.',
      )
    }
    const projects = (Array.isArray(listed) ? listed : []).filter(
      (project: any) => typeof project?.dir === 'string' && project.dir.length > 0,
    )
    const recordedMachine = normalizedMachineId(record.machineId)
    if (recordedMachine.length === 0) {
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        'The cleanup record identifies no remote machine; matching by worktree path alone could target another host, so the worktree was left in place.',
      )
    }
    const matches = projects.filter((project: any) => {
      if (normalizeRemotePath(String(project.remotePath ?? '')) !== worktreePath) return false
      const projectMachine = normalizedMachineId(project.machineId)
      return projectMachine.length > 0 && projectMachine === recordedMachine
    })
    if (matches.length === 0) {
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        'No remote workspace mirror matches the recorded worktree path; the worktree was left in place.',
      )
    }
    if (matches.length > 1) {
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        'More than one remote workspace mirror matches the recorded worktree path; the worktree was left in place.',
      )
    }
    const project = matches[0]
    const alias = String(project.alias ?? '')
    if (!isUsableAlias(alias)) {
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        'The remote workspace mirror records no usable SSH alias; the worktree was left in place.',
      )
    }
    const remotePath = normalizeRemotePath(String(project.remotePath ?? ''))
    if (!remotePath.startsWith('/')) {
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        'The remote workspace mirror records no absolute remote path; the worktree was left in place.',
      )
    }
    return {
      machineId: normalizedMachineId(project.machineId),
      alias,
      host: String(project.host ?? ''),
      port: Number(project.port) || 22,
      username: String(project.username ?? ''),
      remotePath,
      localMirror: String(project.dir),
    }
  }

  /** The execution snapshot of a record; legacy records without one are dsh-remote. */
  private executionOf(record: CleanupRecord): ExecutionRef | null {
    if (record.execution !== undefined) return normalizeExecutionRef(record.execution)
    if (record.provider === 'ssh') return null
    return { provider: 'dsh-remote' }
  }

  private createRunnerFor(ref: ExecutionRef, target: RemoteTarget): RemoteRunner {
    const normalized = normalizeExecutionRef(ref)
    if (normalized === null) {
      throw new HandoffFailure('EXECUTION_REF_INVALID', INVALID_EXECUTION_MESSAGE)
    }
    if (normalized.provider === 'dsh-remote' && this.runnerOverride) return this.runnerOverride(target)
    return createExecutionRunner(normalized, { ctx: this.ctx, dshRemoteTarget: target })
  }

  /** Map any non-domain failure of a restore remote call to an explicit retained refusal. */
  private restoreFailure(error: unknown): HandoffFailure {
    if (error instanceof HandoffFailure) return error
    const text = error instanceof Error && error.message.length > 0 ? error.message : ''
    return new HandoffFailure(
      'REMOTE_COMMAND_FAILED',
      text || 'The remote host could not be reached; the worktree was not restored.',
    )
  }

  /**
   * Re-establish or verify the remote workspace mirror of the recorded machine. A mirror that now
   * resolves to another machine, remote path or local directory is refused, never adopted.
   */
  private async ensureRestoreMirror(target: RemoteTarget): Promise<void> {
    const api = dshRemoteApi(this.ctx)
    if (typeof api?.ensureRemoteWorkspace !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host cannot re-establish a remote workspace mirror; the worktree was not restored.',
      )
    }
    let ensured: any
    try {
      ensured = await api.ensureRemoteWorkspace({
        remotePath: target.remotePath,
        machineId: target.machineId,
        register: false,
      })
    } catch (error) {
      const text = error instanceof Error && error.message.length > 0 ? error.message : ''
      throw new HandoffFailure(
        'WORKTREE_MIRROR_UNAVAILABLE',
        text || 'The remote workspace mirror could not be re-established; the worktree was not restored.',
      )
    }
    if (ensured === null || typeof ensured !== 'object') {
      throw new HandoffFailure(
        'WORKTREE_MIRROR_UNAVAILABLE',
        'The remote workspace mirror could not be re-established; the worktree was not restored.',
      )
    }
    const ensuredMachineId = normalizedMachineId(ensured.machineId)
    const targetMachineId = normalizedMachineId(target.machineId)
    if (ensuredMachineId.length === 0 || targetMachineId.length === 0 || ensuredMachineId !== targetMachineId) {
      throw new HandoffFailure(
        'WORKTREE_MIRROR_MISMATCH',
        'The remote workspace mirror now resolves to another machine; the worktree was not restored.',
      )
    }
    const remotePath = typeof ensured.remotePath === 'string' ? normalizeRemotePath(ensured.remotePath) : ''
    const targetRemotePath = normalizeRemotePath(target.remotePath)
    if (remotePath.length === 0 || targetRemotePath.length === 0 || remotePath !== targetRemotePath) {
      throw new HandoffFailure(
        'WORKTREE_MIRROR_MISMATCH',
        'The remote workspace mirror now resolves to another remote path; the worktree was not restored.',
      )
    }
    const localMirror = typeof ensured.localMirror === 'string' ? normalizeRemotePath(ensured.localMirror) : ''
    if (localMirror.length === 0 || localMirror !== normalizeRemotePath(target.localMirror)) {
      throw new HandoffFailure(
        'WORKTREE_MIRROR_MISMATCH',
        "The remote workspace mirror no longer resolves to the Session's recorded mirror directory; the worktree was not restored.",
      )
    }
  }

  /**
   * One restore transaction for a removed record: validate the recorded execution and machine,
   * verify every ownership record and the immutable Session cwd, prepare the tree without force,
   * re-establish the mirror, then remove the tombstone. Nothing is persisted as retained until all
   * of it succeeded; any failure leaves the removed record untouched and reports its code.
   */
  private async restoreAttempt(sessionId: string): Promise<void> {
    const record = this.records.get(sessionId)
    if (!record || record.status !== 'removed') {
      throw new HandoffFailure(
        'WORKTREE_NOT_REMOVED',
        'Only a removed worktree can be restored; the cleanup record was left unchanged.',
      )
    }
    if (record.execution === undefined || (record.provider !== undefined && record.provider !== 'dsh-remote')) {
      throw new HandoffFailure(
        'WORKTREE_EXECUTION_UNSUPPORTED',
        'The cleanup record has no supported execution snapshot; the worktree was not restored.',
      )
    }
    const ref = normalizeExecutionRef(record.execution)
    if (ref === null || ref.provider !== 'dsh-remote') {
      throw new HandoffFailure(
        'WORKTREE_EXECUTION_UNSUPPORTED',
        'The recorded execution provider is not supported for restoring a remote worktree; the worktree was not restored.',
      )
    }
    if (typeof record.machineId !== 'string' || record.machineId.trim().length === 0) {
      throw new HandoffFailure(
        'WORKTREE_MACHINE_UNRECORDED',
        'The cleanup record identifies no remote machine; the worktree was not restored.',
      )
    }
    if (
      !normalizeRemotePath(record.repository).startsWith('/') ||
      !normalizeRemotePath(record.worktreePath).startsWith('/') ||
      record.branch.length === 0 ||
      record.sourceSessionId.length === 0
    ) {
      throw new HandoffFailure(
        'WORKTREE_OWNERSHIP_UNVERIFIED',
        'The cleanup record does not identify a verified repository, worktree path and branch; the worktree was not restored.',
      )
    }
    let target: RemoteTarget
    try {
      target = await this.resolveRecordTarget(record)
    } catch (error) {
      if (error instanceof HandoffFailure) throw error
      const mapped = mapMirrorFailure(error)
      throw new HandoffFailure(mapped.code, mapped.message)
    }
    const api = dshRemoteApi(this.ctx)
    if (typeof api?.ensureRemoteWorkspace !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host cannot re-establish a remote workspace mirror; the worktree was not restored.',
      )
    }
    const mirror = normalizeRemotePath(target.localMirror)
    if (mirror.length === 0) {
      throw new HandoffFailure(
        'WORKTREE_MIRROR_UNAVAILABLE',
        'The recorded remote workspace mirror has no local directory; the worktree was not restored.',
      )
    }
    const before = await this.archivedSessionInfo(sessionId, this.lifetime)
    if (!before.found || before.cwd === null) {
      throw new HandoffFailure(
        'WORKTREE_SESSION_CWD_UNVERIFIED',
        'The Session working directory could not be verified; the worktree was not restored.',
      )
    }
    if (normalizeRemotePath(before.cwd) !== mirror) {
      throw new HandoffFailure(
        'WORKTREE_SESSION_CWD_MISMATCH',
        "The Session working directory is not its recorded remote workspace mirror; the worktree was not restored. Do not continue in the wrong directory.",
      )
    }
    const signal = this.lifetime
    let runner: RemoteRunner | null = null
    try {
      try {
        runner = this.createRunnerFor(ref, target)
      } catch (error) {
        if (error instanceof HandoffFailure) throw error
        throw new HandoffFailure(
          'EXECUTION_RUNNER_FAILED',
          'The execution runner could not be created; the worktree was not restored.',
        )
      }
      if (this.closed) {
        throw new HandoffFailure(
          'WORKTREE_RESTORE_FAILED',
          'The cleanup coordinator is closed; the worktree was not restored.',
        )
      }
      let plan: RestoreInspection
      let prepared: RestoreOutcome
      try {
        plan = await inspectRemoteRestore(
          runner,
          {
            sourceSessionId: record.sourceSessionId,
            repository: record.repository,
            worktreePath: record.worktreePath,
            branch: record.branch,
          },
          signal,
        )
        if (
          plan.target.sourceSessionId !== record.sourceSessionId ||
          normalizeRemotePath(plan.target.repository) !== normalizeRemotePath(record.repository) ||
          normalizeRemotePath(plan.target.worktreePath) !== normalizeRemotePath(record.worktreePath) ||
          plan.target.branch !== record.branch
        ) {
          throw new HandoffFailure(
            'WORKTREE_OWNERSHIP_UNVERIFIED',
            'The remote ownership records do not match the cleanup record; the worktree was not restored.',
          )
        }
        if (plan.removedPayload === null) {
          // A previous restore removed the tombstone but never persisted the record: adopt only an
          // exact clean own tree of this Session and fail closed for anything else.
          prepared = await verifyRemoteWorktreeRestore(runner, plan, signal)
        } else {
          prepared = await prepareRemoteWorktreeRestore(runner, plan, signal)
        }
      } catch (error) {
        throw this.restoreFailure(error)
      }
      if (prepared.status === 'retained') {
        const reason: CleanupReason = prepared.reason ?? {
          code: 'WORKTREE_RESTORE_UNCONFIRMED',
          message: 'The remote restore reported no reason; the worktree was not restored.',
        }
        throw new HandoffFailure(reason.code, reason.message)
      }
      if (prepared.status !== 'prepared') {
        throw new HandoffFailure(
          'WORKTREE_RESTORE_UNCONFIRMED',
          'The remote restore reported an unexpected outcome; the worktree was not restored.',
        )
      }
      try {
        await this.ensureRestoreMirror(target)
      } catch (error) {
        throw this.restoreFailure(error)
      }
      const after = await this.archivedSessionInfo(sessionId, this.lifetime)
      if (!after.found || after.cwd === null) {
        throw new HandoffFailure(
          'WORKTREE_SESSION_CWD_UNVERIFIED',
          'The Session working directory could not be verified after the mirror was restored; the worktree was not committed.',
        )
      }
      if (normalizeRemotePath(after.cwd) !== mirror) {
        throw new HandoffFailure(
          'WORKTREE_SESSION_CWD_MISMATCH',
          "The Session working directory changed and is not its recorded remote workspace mirror; the worktree was not committed. Do not continue in the wrong directory.",
        )
      }
      if (plan.removedPayload !== null) {
        let committed: RestoreOutcome
        try {
          committed = await commitRemoteWorktreeRestore(runner, plan, signal)
        } catch (error) {
          throw this.restoreFailure(error)
        }
        if (committed.status !== 'restored') {
          const reason: CleanupReason = committed.reason ?? {
            code: 'WORKTREE_RESTORE_UNCONFIRMED',
            message: 'The remote restore reported no reason; the worktree was not restored.',
          }
          throw new HandoffFailure(reason.code, reason.message)
        }
      }
      await this.finalize(sessionId, 'retained', restoredReason(), {
        phase: 'active',
        archivedAt: null,
        remoteState: 'present',
        localState: 'present',
        localMirror: record.localMirror ?? target.localMirror,
        lastCheckedAt: this.now(),
      })
    } finally {
      if (runner) {
        try {
          await runner.close()
        } catch {
          /* closing a failed remote runner never changes the restore outcome */
        }
      }
    }
  }

  private async probeSsh(alias: string, signal: AbortSignal, target: RemoteTarget): Promise<boolean> {
    const runner = createSshRunner(alias, { ctx: this.ctx, dshRemoteTarget: target })
    try {
      await probeSshHost(runner, { signal })
      return true
    } finally {
      try {
        await runner.close()
      } catch {
        /* closing a probe runner never changes the provider selection */
      }
    }
  }

  private async keepGuard(sessionId: string, respectKeep: boolean): Promise<boolean> {
    if (!respectKeep) return false
    const current = this.records.get(sessionId)
    if (current?.keep !== true) return false
    await this.finalize(sessionId, 'retained', keptReason())
    return true
  }

  /**
   * Resolve the provider snapshot for a newly archived Session. An existing handoff snapshot wins;
   * otherwise the target workspace settings resolve the provider once, and failures block.
   */
  private async resolveArchiveExecution(
    sessionId: string,
    target: RemoteTarget,
    preResolved?: ResolvedSettings,
  ): Promise<{ ref?: ExecutionRef; reason?: CleanupReason }> {
    let snapshot: ExecutionRef | undefined
    try {
      snapshot = this.handoff?.get(sessionId)?.execution
    } catch {
      return { reason: { code: 'EXECUTION_UNRESOLVED', message: EXECUTION_UNAVAILABLE_MESSAGE } }
    }
    if (snapshot !== undefined) {
      const normalized = normalizeExecutionRef(snapshot)
      if (normalized === null) {
        return { reason: { code: 'EXECUTION_REF_INVALID', message: INVALID_EXECUTION_MESSAGE } }
      }
      return { ref: normalized }
    }
    if (!this.settings) return { ref: { provider: 'dsh-remote' } }
    try {
      const resolved =
        preResolved !== undefined
          ? preResolved
          : await this.settings.resolve(workspaceIdOfSession(this.ctx, sessionId))
      const selected = await resolveExecution({
        sourceBoundDshRemote: true,
        settings: resolved.settings,
        configScope: resolved.scope,
        probe: (alias, signal) => this.probeSsh(alias, signal ?? this.lifetime, target),
        signal: this.lifetime,
      })
      const normalized = normalizeExecutionRef(selected.ref)
      if (normalized === null) {
        return { reason: { code: 'EXECUTION_REF_INVALID', message: INVALID_EXECUTION_MESSAGE } }
      }
      return { ref: normalized }
    } catch (error) {
      if (error instanceof HandoffFailure) {
        return {
          reason: {
            code: error.code,
            message: error.message.length > 0 ? error.message : EXECUTION_UNAVAILABLE_MESSAGE,
          },
        }
      }
      return { reason: { code: 'EXECUTION_UNRESOLVED', message: EXECUTION_UNAVAILABLE_MESSAGE } }
    }
  }

  private async runRemoteCheck(
    sessionId: string,
    attempt: Attempt,
    target: RemoteTarget,
    archivingId: string | undefined,
    freshArchive: boolean,
    respectKeep: boolean,
  ): Promise<void> {
    const record = this.records.get(sessionId)
    if (!record || record.status !== 'pending') return
    if (await this.keepGuard(sessionId, respectKeep)) return
    const ref = this.executionOf(record)
    if (ref === null) {
      await this.finalize(sessionId, 'blocked', {
        code: 'EXECUTION_REF_INVALID',
        message: INVALID_EXECUTION_MESSAGE,
      })
      return
    }
    const signal = this.lifetime
    let runner: RemoteRunner | null = null
    try {
      try {
        runner = this.createRunnerFor(ref, target)
      } catch (error) {
        if (error instanceof HandoffFailure) {
          await this.finalize(sessionId, 'blocked', {
            code: error.code,
            message: error.message.length > 0 ? error.message : EXECUTION_UNAVAILABLE_MESSAGE,
          })
        } else {
          await this.finalize(sessionId, 'blocked', {
            code: 'EXECUTION_RUNNER_FAILED',
            message: 'The execution runner could not be created; the worktree was left in place.',
          })
        }
        return
      }
      if (attempt.cancelled) {
        await this.finalize(sessionId, 'retained', cancelledReason())
        return
      }
      let discovered: CleanupTarget | null
      try {
        discovered = await discoverWorktreeOwnership(runner, target.remotePath, signal)
      } catch (error) {
        await this.finishRemoteError(sessionId, attempt, error, 'discover')
        return
      }
      if (attempt.cancelled) {
        await this.finalize(sessionId, 'retained', cancelledReason())
        return
      }
      if (discovered === null) {
        if (freshArchive) {
          // A brand-new archive whose mirror is not a plugin worktree layout is ignored.
          await this.forget(sessionId)
          return
        }
        // An existing pending record is never silently forgotten: keep it and say why.
        await this.finalize(sessionId, 'retained', {
          code: 'WORKTREE_OWNERSHIP_UNVERIFIED',
          message:
            'The recorded worktree path is not in this plugin worktree layout, so ownership could not be verified; the worktree was left in place.',
        })
        return
      }
      if (await this.keepGuard(sessionId, respectKeep)) return
      const current = this.records.get(sessionId)
      if (!current || current.status !== 'pending') return
      const bound: CleanupRecord = {
        ...current,
        repository: discovered.repository,
        worktreePath: discovered.worktreePath,
        branch: discovered.branch,
        sourceSessionId: discovered.sourceSessionId,
        machineId: current.machineId ?? target.machineId,
        updatedAt: this.now(),
      }
      this.records.set(sessionId, bound)
      if (this.unavailable) {
        this.records.set(
          sessionId,
          this.blockedRecord(sessionId, bound, 'CLEANUP_STATE_UNAVAILABLE', this.unavailableMessage || UNAVAILABLE_MESSAGE),
        )
        return
      }
      try {
        await this.save()
      } catch {
        this.onPreRemoteSaveFailure(sessionId)
        return
      }
      if (attempt.cancelled) {
        await this.finalize(sessionId, 'retained', cancelledReason())
        return
      }
      let occupied: CleanupReason | null
      try {
        occupied = await this.worktreeInUse(target, archivingId, signal)
      } catch (error) {
        if (error instanceof HandoffFailure && error.code === 'CAPABILITY_MISSING') {
          await this.finalize(sessionId, 'blocked', { code: 'CAPABILITY_MISSING', message: error.message })
        } else {
          await this.finalize(sessionId, 'retained', inUseReason('The worktree occupancy could not be verified; the worktree was left in place.'))
        }
        return
      }
      if (attempt.cancelled) {
        await this.finalize(sessionId, 'retained', cancelledReason())
        return
      }
      if (occupied !== null) {
        await this.finalize(sessionId, 'retained', occupied)
        return
      }
      if (await this.keepGuard(sessionId, respectKeep)) return
      if (this.unavailable) {
        const recorded = this.records.get(sessionId) ?? bound
        this.records.set(
          sessionId,
          this.blockedRecord(sessionId, recorded, 'CLEANUP_STATE_UNAVAILABLE', this.unavailableMessage || UNAVAILABLE_MESSAGE),
        )
        return
      }
      // The occupancy snapshot and the remote removal run in different systems. A Session can
      // still start using the worktree, or be restored, between the snapshot and this removal; the
      // remote removal never uses force, was unarchiving cancelled above when it arrived in time,
      // and the remote host re-verifies the plugin ownership records and lock before deleting.
      let outcome: CleanupOutcome
      try {
        outcome = await removeRemoteWorktree(runner, discovered, signal)
      } catch (error) {
        await this.finishRemoteError(sessionId, attempt, error, 'remove')
        return
      }
      if (outcome.status === 'removed' || outcome.status === 'already_removed') {
        await this.finalize(sessionId, 'removed', null)
        return
      }
      if (attempt.cancelled) {
        await this.finalize(sessionId, 'retained', cancelledReason())
        return
      }
      const reason: CleanupReason =
        outcome.reason ?? {
          code: 'WORKTREE_UNCONFIRMED',
          message: 'The remote cleanup reported no reason; the worktree is treated as retained.',
        }
      await this.finalize(sessionId, 'retained', reason)
    } finally {
      if (runner) {
        try {
          await runner.close()
        } catch {
          /* closing a failed remote runner never changes the cleanup outcome */
        }
      }
    }
  }

  private async finishRemoteError(
    sessionId: string,
    attempt: Attempt,
    error: unknown,
    phase: 'discover' | 'remove',
  ): Promise<void> {
    let status: CleanupStatus = 'retained'
    let code = 'WORKTREE_UNCONFIRMED'
    let message = 'The worktree cleanup check failed; the worktree was left in place.'
    if (error instanceof HandoffFailure) {
      code = error.code
      message = error.message.length > 0 ? error.message : message
      if (code === 'CAPABILITY_MISSING') {
        status = 'blocked'
      } else if (code === 'REMOTE_COMMAND_FAILED') {
        status = 'pending'
        if (error.message.length === 0) message = OFFLINE_MESSAGE
      } else {
        status = 'retained'
      }
    } else {
      const text = error instanceof Error && error.message.length > 0 ? error.message : ''
      if (phase === 'discover' || phase === 'remove') {
        status = 'pending'
        code = 'REMOTE_COMMAND_FAILED'
        message = text || OFFLINE_MESSAGE
      }
    }
    if (attempt.cancelled) {
      await this.finalize(sessionId, 'retained', cancelledReason())
      return
    }
    await this.finalize(sessionId, status, { code, message })
  }

  private async finalize(
    sessionId: string,
    status: CleanupStatus,
    reason: CleanupReason | null,
    options?: {
      phase?: CleanupPhase
      archivedAt?: number | null
      remoteState?: CleanupTargetState
      localState?: CleanupTargetState
      localMirror?: string | null
      lastCheckedAt?: number
    },
  ): Promise<void> {
    const current = this.records.get(sessionId)
    if (!current) return
    const keep = status === 'removed' && current.keep === true ? false : current.keep
    const timestamp = this.now()
    const hasMirror = typeof current.localMirror === 'string' && current.localMirror.length > 0
    const phase =
      options?.phase ?? (status === 'removed' ? 'removed' : current.phase)
    const remoteState =
      options?.remoteState ?? (status === 'removed' ? 'removed' : current.remoteState)
    const localState =
      options?.localState ??
      current.localState ??
      (status === 'removed' || options !== undefined ? (hasMirror ? 'present' : 'unknown') : undefined)
    let record: CleanupRecord = {
      ...current,
      status,
      reason: reason === null ? null : { code: reason.code, message: reason.message },
      updatedAt: timestamp,
      ...(keep === undefined ? {} : { keep }),
      ...(phase === undefined ? {} : { phase }),
      ...(remoteState === undefined ? {} : { remoteState }),
      ...(localState === undefined ? {} : { localState }),
      ...(options?.localMirror !== undefined ? { localMirror: options.localMirror } : {}),
      lastCheckedAt: options?.lastCheckedAt ?? timestamp,
    }
    if (options?.archivedAt === null) {
      const { archivedAt: _archivedAt, ...withoutArchivedAt } = record
      record = withoutArchivedAt
    } else if (options?.archivedAt !== undefined) {
      record = { ...record, archivedAt: options.archivedAt }
    }
    this.records.set(sessionId, record)
    if (this.unavailable) {
      if (status === 'removed') this.notifyLocalMirrorQuotaEnforcer(sessionId)
      return
    }
    try {
      await this.save()
    } catch {
      this.markUnavailable(UNAVAILABLE_MESSAGE)
      if (record.reason === null) {
        record = {
          ...record,
          reason: { code: 'CLEANUP_STATE_UNAVAILABLE', message: UNAVAILABLE_MESSAGE },
        }
        this.records.set(sessionId, record)
      }
    }
    if (status === 'removed') this.notifyLocalMirrorQuotaEnforcer(sessionId)
  }

  private async forget(sessionId: string): Promise<void> {
    this.records.delete(sessionId)
    if (this.unavailable) return
    try {
      await this.save()
    } catch {
      this.markUnavailable(UNAVAILABLE_MESSAGE)
    }
  }

  private onPreRemoteSaveFailure(sessionId: string): void {
    const current = this.records.get(sessionId)
    if (current) {
      this.records.set(sessionId, {
        ...current,
        status: 'blocked',
        reason: { code: 'CLEANUP_STATE_UNAVAILABLE', message: this.unavailableMessage || UNAVAILABLE_MESSAGE },
        updatedAt: this.now(),
      })
    }
    this.markUnavailable(this.unavailableMessage || UNAVAILABLE_MESSAGE)
  }

  private blockedRecord(sessionId: string, base: CleanupRecord, code: string, message: string): CleanupRecord {
    return {
      ...base,
      version: STATE_VERSION,
      sessionId,
      status: 'blocked',
      reason: { code, message },
      updatedAt: this.now(),
    }
  }

  private async createBlocked(
    sessionId: string,
    base: CleanupRecord | null,
    code: string,
    message: string,
  ): Promise<void> {
    const current = base ?? this.records.get(sessionId) ?? this.emptyRecord(sessionId, '', null)
    const record = this.blockedRecord(sessionId, current, code, message)
    this.records.set(sessionId, record)
    if (this.unavailable) return
    try {
      await this.save()
    } catch {
      this.markUnavailable(this.unavailableMessage || UNAVAILABLE_MESSAGE)
    }
  }

  private emptyRecord(sessionId: string, worktreePath: string, machineId: string | null): CleanupRecord {
    return {
      version: STATE_VERSION,
      sessionId,
      repository: '',
      worktreePath,
      branch: '',
      sourceSessionId: '',
      machineId,
      status: 'pending',
      reason: null,
      attempts: 0,
      updatedAt: this.now(),
    }
  }

  private pendingRecord(
    sessionId: string,
    base: CleanupRecord | undefined,
    target: RemoteTarget | undefined,
    execution?: ExecutionRef,
  ): CleanupRecord {
    const current = base ?? this.emptyRecord(sessionId, '', null)
    const ref = execution ?? this.executionOf(current) ?? { provider: 'dsh-remote' as const }
    const nextMirror =
      target && typeof target.localMirror === 'string' && target.localMirror.length > 0
        ? target.localMirror
        : current.localMirror ?? null
    const hasMirror = typeof nextMirror === 'string' && nextMirror.length > 0
    const nextLocalState: CleanupTargetState =
      current.localState === 'removed'
        ? 'removed'
        : hasMirror
          ? 'present'
          : current.localState ?? 'unknown'
    return {
      ...current,
      version: STATE_VERSION,
      sessionId,
      worktreePath: target ? target.remotePath : current.worktreePath,
      machineId: target ? target.machineId ?? current.machineId : current.machineId,
      status: 'pending',
      reason: null,
      attempts: current.attempts + 1,
      updatedAt: this.now(),
      execution: cloneExecution(ref),
      provider: ref.provider,
      localMirror: nextMirror,
      localState: nextLocalState,
      remoteState: current.remoteState === 'removed' ? 'removed' : 'present',
      createdAt: current.createdAt ?? this.now(),
    }
  }

  private async saveUpdated(sessionId: string, record: CleanupRecord): Promise<void> {
    this.records.set(sessionId, record)
    if (this.unavailable) return
    try {
      await this.save()
    } catch {
      this.markUnavailable(this.unavailableMessage || UNAVAILABLE_MESSAGE)
    }
  }

  private archivedRecord(base: CleanupRecord, now: number): CleanupRecord {
    const archivedAt =
      base.phase === 'archived' && typeof base.archivedAt === 'number' ? base.archivedAt : now
    const localMirror = base.localMirror ?? null
    const hasMirror = typeof localMirror === 'string' && localMirror.length > 0
    const sourceWorkspaceId = base.sourceWorkspaceId ?? workspaceIdOfSession(this.ctx, base.sessionId)
    return normalizeBlankTargetStates({
      ...base,
      phase: 'archived',
      archivedAt,
      sourceWorkspaceId,
      localMirror,
      remoteState: base.remoteState ?? 'present',
      localState: base.localState ?? (hasMirror ? 'present' : 'unknown'),
      createdAt: base.createdAt ?? now,
    })
  }

  private async archiveSettingsBlock(
    sessionId: string,
    record: CleanupRecord | undefined,
  ): Promise<{
    block: { kind: 'blocked' | 'retained'; reason: CleanupReason } | null
    resolved?: ResolvedSettings
  }> {
    if (this.unavailable) {
      return {
        block: {
          kind: 'blocked',
          reason: {
            code: 'CLEANUP_STATE_UNAVAILABLE',
            message: this.unavailableMessage || UNAVAILABLE_MESSAGE,
          },
        },
      }
    }
    if (!this.settings) return { block: null }
    try {
      if (this.settings.available === false) {
        const text = this.settings.unavailableReason
        return {
          block: {
            kind: 'blocked',
            reason: {
              code: 'SETTINGS_UNAVAILABLE',
              message: typeof text === 'string' && text.length > 0 ? text : SETTINGS_UNAVAILABLE_MESSAGE,
            },
          },
        }
      }
    } catch {
      return {
        block: {
          kind: 'blocked',
          reason: { code: 'SETTINGS_UNAVAILABLE', message: SETTINGS_UNAVAILABLE_MESSAGE },
        },
      }
    }
    const workspaceId =
      record?.sourceWorkspaceId ?? workspaceIdOfSession(this.ctx, sessionId)
    try {
      const resolved = await this.settings.resolve(workspaceId)
      if (resolved?.settings?.archiveCleanup === false) {
        return { block: { kind: 'retained', reason: archiveCleanupDisabledReason() }, resolved }
      }
      return { block: null, resolved }
    } catch (error) {
      if (error instanceof HandoffFailure) {
        return {
          block: {
            kind: 'blocked',
            reason: {
              code: error.code,
              message: error.message.length > 0 ? error.message : SETTINGS_UNAVAILABLE_MESSAGE,
            },
          },
        }
      }
      return {
        block: {
          kind: 'blocked',
          reason: { code: 'SETTINGS_UNAVAILABLE', message: SETTINGS_UNAVAILABLE_MESSAGE },
        },
      }
    }
  }

  private notifyQuotaEnforcer(sessionId: string): void {
    const enforcer = this.quotaEnforcer
    if (!enforcer) return
    const record = this.records.get(sessionId)
    const explicit =
      typeof record?.sourceWorkspaceId === 'string' && record.sourceWorkspaceId.trim().length > 0
        ? record.sourceWorkspaceId.trim()
        : null
    const workspaceId = explicit ?? workspaceIdOfSession(this.ctx, sessionId)
    try {
      const outcome = enforcer(workspaceId)
      if (outcome && typeof (outcome as any).then === 'function') {
        void Promise.resolve(outcome).catch(() => undefined)
      }
    } catch {
      /* quota enforcement is best effort and never blocks the cleanup flow */
    }
  }

  /**
   * Trigger local mirror quota enforcement for the global scope and the recorded source
   * workspace scope (or every recorded workspace scope when no Session is named). Scopes are
   * de-duplicated and an in-flight notification for the same scope is not repeated. Errors are
   * swallowed: enforcement is best effort and never blocks the cleanup flow.
   */
  private notifyLocalMirrorQuotaEnforcer(sessionId?: string): void {
    const enforcer = this.localMirrorQuotaEnforcer
    if (!enforcer) return
    const scopes = new Set<string | null>()
    scopes.add(null)
    if (sessionId !== undefined) {
      const record = this.records.get(sessionId)
      const explicit =
        typeof record?.sourceWorkspaceId === 'string' && record.sourceWorkspaceId.trim().length > 0
          ? record.sourceWorkspaceId.trim()
          : null
      if (explicit !== null) scopes.add(explicit)
    } else {
      for (const record of this.records.values()) {
        const explicit =
          typeof record?.sourceWorkspaceId === 'string' && record.sourceWorkspaceId.trim().length > 0
            ? record.sourceWorkspaceId.trim()
            : null
        if (explicit !== null) scopes.add(explicit)
      }
    }
    for (const scope of scopes) {
      const key = scope === null ? '\u0000global' : `w:${scope}`
      if (this.localMirrorQuotaNotifications.has(key)) continue
      let outcome: unknown
      try {
        outcome = enforcer(scope)
      } catch {
        continue
      }
      if (outcome && typeof (outcome as any).then === 'function') {
        const tracked = Promise.resolve(outcome)
          .then(() => undefined, () => undefined)
          .finally(() => {
            if (this.localMirrorQuotaNotifications.get(key) === tracked) {
              this.localMirrorQuotaNotifications.delete(key)
            }
          })
        this.localMirrorQuotaNotifications.set(key, tracked)
      }
    }
  }

  private archivedSessionIds(): Set<string> | null {
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    let source: any
    try {
      source = registry?.archivedSessionIds
    } catch {
      return null
    }
    if (!source || typeof source[Symbol.iterator] !== 'function') return null
    try {
      const ids = new Set<string>()
      for (const id of source) {
        if (typeof id === 'string' && id.length > 0) ids.add(id)
      }
      return ids
    } catch {
      return null
    }
  }

  private async resolveLocalMirrorSettings(
    sessionId: string,
    record: CleanupRecord,
    auto: boolean = false,
  ): Promise<CleanupReason | null> {
    if (!this.settings) {
      if (auto) return localMirrorQuotaDisabledReason()
      return {
        code: 'LOCAL_MIRROR_CLEANUP_DISABLED',
        message: 'Local mirror cleanup is not enabled in the available settings; the mirror was left in place.',
      }
    }
    try {
      if (this.settings.available === false) {
        const text = this.settings.unavailableReason
        return {
          code: 'SETTINGS_UNAVAILABLE',
          message: typeof text === 'string' && text.length > 0 ? text : SETTINGS_UNAVAILABLE_MESSAGE,
        }
      }
    } catch {
      return { code: 'SETTINGS_UNAVAILABLE', message: SETTINGS_UNAVAILABLE_MESSAGE }
    }
    const workspaceId =
      auto && typeof record.sourceWorkspaceId === 'string' && record.sourceWorkspaceId.trim().length > 0
        ? record.sourceWorkspaceId.trim()
        : record.sourceWorkspaceId ?? workspaceIdOfSession(this.ctx, sessionId)
    try {
      const resolved = await this.settings.resolve(auto ? (typeof record.sourceWorkspaceId === 'string' && record.sourceWorkspaceId.trim().length > 0 ? record.sourceWorkspaceId.trim() : null) : workspaceId)
      if (!auto) {
        if (resolved?.settings?.localMirrorCleanup !== true) return localMirrorDisabledReason()
        return null
      }
      const localQuotaGiB = resolved?.settings?.localMirrorQuotaGiB
      if (typeof localQuotaGiB !== 'number' || !Number.isInteger(localQuotaGiB) || localQuotaGiB <= 0) {
        return localMirrorQuotaDisabledReason()
      }
      return null
    } catch (error) {
      if (error instanceof HandoffFailure) {
        return {
          code: error.code,
          message: error.message.length > 0 ? error.message : SETTINGS_UNAVAILABLE_MESSAGE,
        }
      }
      return { code: 'SETTINGS_UNAVAILABLE', message: SETTINGS_UNAVAILABLE_MESSAGE }
    }
  }

  private async recordLocalMirrorFailure(
    sessionId: string,
    record: CleanupRecord,
    reason: CleanupReason,
  ): Promise<CleanupRecord> {
    const latest = this.records.get(sessionId) ?? record
    if (latest.localState === 'removed') return cloneRecord(latest)
    const now = this.now()
    const updated: CleanupRecord = {
      ...latest,
      reason: { code: reason.code, message: reason.message },
      lastCheckedAt: now,
      updatedAt: now,
    }
    this.records.set(sessionId, updated)
    if (!this.unavailable) {
      try {
        await this.save()
      } catch {
        this.markUnavailable(this.unavailableMessage || UNAVAILABLE_MESSAGE)
      }
    }
    return cloneRecord(this.records.get(sessionId) ?? updated)
  }

  private async verifyUniqueLocalMirror(record: CleanupRecord, localMirror: string): Promise<string> {
    const api = dshRemoteApi(this.ctx)
    if (typeof api?.listRemoteProjects !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no dshRemote service.')
    }
    let listed: any
    try {
      listed = await api.listRemoteProjects()
    } catch (error) {
      const text = error instanceof Error && error.message.length > 0 ? error.message : ''
      throw new HandoffFailure(
        'CLEANUP_MIRROR_UNAVAILABLE',
        text || LOCAL_MIRROR_UNMATCHED_MESSAGE,
      )
    }
    if (!Array.isArray(listed)) {
      throw new HandoffFailure('CLEANUP_MIRROR_UNAVAILABLE', LOCAL_MIRROR_UNMATCHED_MESSAGE)
    }
    const wantedMirror = normalizePath(localMirror)
    const wantedWorktree = normalizeRemotePath(record.worktreePath)
    const recordedMachine = normalizedMachineId(record.machineId)
    const matches = listed.filter((project: any) => {
      if (typeof project?.dir !== 'string' || project.dir.length === 0) return false
      if (normalizePath(project.dir).toLowerCase() !== wantedMirror.toLowerCase()) return false
      if (
        typeof project.remotePath === 'string' &&
        project.remotePath.length > 0 &&
        wantedWorktree.length > 0 &&
        normalizeRemotePath(project.remotePath) !== wantedWorktree
      ) {
        return false
      }
      const projectMachine = normalizedMachineId(project.machineId)
      if (recordedMachine.length > 0 && projectMachine !== recordedMachine) return false
      return true
    })
    if (matches.length !== 1) {
      throw new HandoffFailure('CLEANUP_MIRROR_UNAVAILABLE', LOCAL_MIRROR_UNMATCHED_MESSAGE)
    }
    return normalizePath(String(matches[0].dir))
  }

  private async registeredWorkspaceUsesMirror(mirror: string): Promise<boolean> {
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (typeof registry?.list !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host exposes no workspace registry to verify the local mirror is not registered.',
      )
    }
    let workspaces: any
    try {
      workspaces = await registry.list()
    } catch {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The workspace registry could not be read; the local mirror was left in place.',
      )
    }
    if (!Array.isArray(workspaces)) {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The workspace registry returned an unreadable list; the local mirror was left in place.',
      )
    }
    const root = normalizePath(mirror)
    const environments = registry?.environments
    for (const workspace of workspaces) {
      if (!workspace || typeof workspace !== 'object') {
        throw new HandoffFailure(
          'CAPABILITY_MISSING',
          'A registered workspace could not be read; the local mirror was left in place.',
        )
      }
      const candidates: string[] = []
      for (const key of ['path', 'dir', 'cwd', 'root', 'mainDirectory', 'defaultDirectory']) {
        const value = (workspace as any)[key]
        if (typeof value === 'string' && value.length > 0) candidates.push(value)
      }
      if (typeof workspace.defaultEnvironmentId === 'string' && typeof environments?.mainDirectory === 'function') {
        try {
          const directory = await environments.mainDirectory(workspace.defaultEnvironmentId)
          if (typeof directory === 'string' && directory.length > 0) candidates.push(directory)
        } catch {
          throw new HandoffFailure(
            'CAPABILITY_MISSING',
            'A registered workspace directory could not be read; the local mirror was left in place.',
          )
        }
      }
      for (const candidate of candidates) {
        if (normalizePath(candidate).toLowerCase() === root.toLowerCase()) return true
      }
    }
    return false
  }

  /** Returns true when another Session, terminal or subagent references the mirror, a message when unverifiable, else false. */
  private async otherReferencesUseMirror(sessionId: string, mirror: string): Promise<boolean | string> {
    const query = serviceOf(this.ctx, 'sessionQuery')
    if (typeof query?.listSessions !== 'function') {
      return 'The Host exposes no Session list to verify the local mirror is unreferenced; the mirror was left in place.'
    }
    let listed: any
    try {
      listed = await query.listSessions(this.lifetime)
    } catch {
      return 'The Session list could not be read to verify the local mirror is unreferenced; the mirror was left in place.'
    }
    if (!Array.isArray(listed)) {
      return 'The Session list returned unreadable entries; the local mirror was left in place.'
    }
    const root = normalizePath(mirror)
    for (const entry of listed) {
      const header = entry?.header
      if (!header || typeof header.id !== 'string' || header.id.length === 0) {
        return 'A Session header could not be read to verify the local mirror is unreferenced; the mirror was left in place.'
      }
      if (header.id === sessionId) continue
      const occurrence = await this.occupancyCwd(header, this.lifetime)
      if (!occurrence.known) {
        return 'The working directory of a Session could not be verified; the local mirror was left in place.'
      }
      if (occurrence.cwd === null) continue
      if (occurrence.cwd.length === 0) {
        return 'A Session records an empty working directory; the local mirror was left in place.'
      }
      if (withinPath(occurrence.cwd, root)) {
        return 'Another Session still references the local mirror; the mirror was left in place.'
      }
    }
    for (const serviceName of ['terminals', 'terminalSessions', 'terminal']) {
      const service = serviceOf(this.ctx, serviceName)
      if (!service) continue
      const list = typeof service.list === 'function' ? service.list : typeof service.listSessions === 'function' ? service.listSessions : null
      if (list === null) continue
      try {
        const terminals = await list.call(service)
        if (!Array.isArray(terminals)) {
          return 'The terminal list could not be read to verify the local mirror is unreferenced; the mirror was left in place.'
        }
        for (const terminal of terminals) {
          const cwd =
            typeof terminal?.cwd === 'string'
              ? terminal.cwd
              : typeof terminal?.workingDirectory === 'string'
                ? terminal.workingDirectory
                : typeof terminal?.header?.cwd === 'string'
                  ? terminal.header.cwd
                  : null
          if (cwd === null) {
            return 'A terminal working directory could not be read; the local mirror was left in place.'
          }
          if (cwd.length > 0 && withinPath(cwd, root)) {
            return 'A terminal still references the local mirror; the mirror was left in place.'
          }
        }
      } catch {
        return 'The terminal list could not be read to verify the local mirror is unreferenced; the mirror was left in place.'
      }
    }
    return false
  }

  private syntheticRecord(sessionId: string, status: CleanupStatus, reason: CleanupReason): CleanupRecord {
    return {
      version: STATE_VERSION,
      sessionId,
      repository: '',
      worktreePath: '',
      branch: '',
      sourceSessionId: '',
      machineId: null,
      status,
      reason: { code: reason.code, message: reason.message },
      attempts: 0,
      updatedAt: this.now(),
    }
  }

  private async save(): Promise<void> {
    if (this.unavailable) {
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', this.unavailableMessage || UNAVAILABLE_MESSAGE)
    }
    if (!this.stateDir || !this.stateFile || !this.fsp || !this.nodePath) {
      throw new HandoffFailure('CLEANUP_STATE_UNAVAILABLE', 'The cleanup state location is unavailable.')
    }
    const dir = this.stateDir
    const file = this.stateFile
    const envelope = {
      version: STATE_VERSION,
      records: Array.from(this.records.values()).map(cloneRecord),
    }
    const data = JSON.stringify(envelope, null, 2) + '\n'
    const run = this.writeChain.then(async () => {
      await this.fsp.mkdir(dir, { recursive: true })
      const temp = file + '.' + String(this.now()) + '-' + Math.random().toString(16).slice(2) + '.tmp'
      try {
        await this.fsp.writeFile(temp, data, { encoding: 'utf8' })
        const retryDelays = [5, 10, 20, 40]
        for (let attempt = 0; ; attempt += 1) {
          try {
            await this.fsp.rename(temp, file)
            break
          } catch (error: any) {
            const code = error?.code
            if (
              attempt >= retryDelays.length ||
              (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY')
            ) {
              throw error
            }
            await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]))
          }
        }
      } catch (error) {
        try {
          await this.fsp.unlink(temp)
        } catch {
          /* the temporary file may not exist */
        }
        throw error
      }
    })
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    await run
  }

  private markUnavailable(message: string): void {
    this.unavailable = true
    this.unavailableMessage = message
  }

  private async archivedSessionInfo(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ found: boolean; cwd: string | null }> {
    return readSessionWorkingDirectory(this.ctx, sessionId, signal)
  }

  private async occupancyCwd(header: any, signal: AbortSignal): Promise<{ known: boolean; cwd: string | null }> {
    const sessions = serviceOf(this.ctx, 'sessions')
    let live: any
    if (typeof sessions?.get === 'function') {
      try {
        live = sessions.get(header.id)
      } catch {
        return { known: false, cwd: null }
      }
    }
    if (live !== undefined && live !== null) {
      const workingDirectory = serviceOf(this.ctx, 'workingDirectory')
      if (typeof workingDirectory?.get !== 'function') return { known: false, cwd: null }
      try {
        const value = workingDirectory.get(live)
        if (typeof value === 'string') return { known: true, cwd: value }
        if (value === null) return { known: true, cwd: null }
        return { known: false, cwd: null }
      } catch {
        return { known: false, cwd: null }
      }
    }
    const projections = serviceOf(this.ctx, 'sessionProjections')
    if (typeof projections?.getProjectionsFromCache === 'function') {
      try {
        const cached = projections.getProjectionsFromCache(header, ['workingDirectory', 'worktree'])
        const values = cached?.values
        if (values && Object.prototype.hasOwnProperty.call(values, 'workingDirectory')) {
          const value = values.workingDirectory
          if (typeof value === 'string') return { known: true, cwd: value }
          if (value === null) return { known: true, cwd: null }
        }
      } catch {
        return { known: false, cwd: null }
      }
    }
    const query = serviceOf(this.ctx, 'sessionQuery')
    if (typeof query?.observeSession === 'function') {
      let observation: any
      try {
        observation = await query.observeSession(header.id, { signal })
        const values = observation?.projections?.values
        if (values && Object.prototype.hasOwnProperty.call(values, 'workingDirectory')) {
          const value = values.workingDirectory
          if (typeof value === 'string') return { known: true, cwd: value }
          if (value === null) return { known: true, cwd: null }
        }
      } catch {
        return { known: false, cwd: null }
      } finally {
        disposeObservation(observation)
      }
    }
    return { known: false, cwd: null }
  }

  private ancestorArchived(header: any, headers: Map<string, any>, archived: Set<string>): boolean {
    const visited = new Set<string>()
    let current = header
    while (
      current &&
      current.origin === 'subagent' &&
      typeof current.parentSession === 'string' &&
      current.parentSession.length > 0
    ) {
      const parentId = current.parentSession
      if (archived.has(parentId)) return true
      if (visited.has(parentId)) return false
      visited.add(parentId)
      const parent = headers.get(parentId)
      if (!parent) return false
      current = parent
    }
    return false
  }

  /** Whether a Session is live right now; an unknown state counts as live so it is never skipped. */
  private sessionActive(sessionId: string): boolean {
    const sessions = serviceOf(this.ctx, 'sessions')
    if (typeof sessions?.get !== 'function') return true
    try {
      const live = sessions.get(sessionId)
      return live !== undefined && live !== null
    } catch {
      return true
    }
  }

  private async worktreeInUse(
    target: RemoteTarget,
    archivingId: string | undefined,
    signal: AbortSignal,
  ): Promise<CleanupReason | null> {
    const query = serviceOf(this.ctx, 'sessionQuery')
    if (typeof query?.listSessions !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no sessionQuery service to verify worktree occupancy.')
    }
    // Snapshot the Session list before reading the archived ids: a Session restored while the
    // list is read must not be skipped by a stale archived snapshot. A Session that is live is
    // never skipped because an ancestor is archived; only an inactive child left behind by an
    // archived parent is skipped. A Session can still be restored or start using the worktree
    // after both snapshots; see the residual race documented in runRemoteCheck.
    let listed: any
    try {
      listed = await query.listSessions(signal)
    } catch {
      return inUseReason('The Session list could not be read to verify occupancy; the worktree was left in place.')
    }
    if (!Array.isArray(listed)) {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host Session list is unavailable to verify worktree occupancy.')
    }
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    let archivedSource: any
    try {
      archivedSource = registry?.archivedSessionIds
    } catch {
      archivedSource = undefined
    }
    if (
      archivedSource === undefined ||
      archivedSource === null ||
      typeof archivedSource[Symbol.iterator] !== 'function'
    ) {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no archived Session list to verify worktree occupancy.')
    }
    const archived = new Set<string>()
    try {
      for (const id of archivedSource) {
        if (typeof id === 'string' && id.length > 0) archived.add(id)
      }
    } catch {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The archived Session list could not be read; the worktree was left in place.')
    }
    const headers = new Map<string, any>()
    for (const entry of listed) {
      const header = entry?.header
      if (!header || typeof header.id !== 'string' || header.id.length === 0) {
        return inUseReason('A Session header could not be read to verify occupancy; the worktree was left in place.')
      }
      headers.set(header.id, header)
    }
    const localRoot = typeof target.localMirror === 'string' ? normalizePath(target.localMirror) : ''
    const remoteRoot = normalizePath(target.remotePath)
    if (localRoot.length === 0) {
      return inUseReason('The worktree mirror path is unknown; the worktree was left in place.')
    }
    for (const header of headers.values()) {
      const id = header.id
      if (archivingId === id || archived.has(id)) continue
      if (!this.sessionActive(id) && this.ancestorArchived(header, headers, archived)) continue
      const occurrence = await this.occupancyCwd(header, signal)
      if (!occurrence.known) {
        return inUseReason('The working directory of a Session could not be verified; the worktree was left in place.')
      }
      if (occurrence.cwd === null) continue
      if (occurrence.cwd.length === 0) {
        return inUseReason('A Session records an empty working directory; the worktree was left in place.')
      }
      if (withinPath(occurrence.cwd, localRoot) || (remoteRoot.length > 0 && withinPath(occurrence.cwd, remoteRoot))) {
        return inUseReason(IN_USE_MESSAGE)
      }
    }
    return null
  }
}
