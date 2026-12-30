/**
 * The handoff gate. A message the user sends to an armed source Session is held before the source
 * runs it, and is transferred to a target Session in a remote worktree. The source never runs a
 * message this gate took: every exit withdraws the message from the source inbox, so a failure can
 * only be retried or discarded.
 */
import type {
  AgentLike,
  ExecutionRef,
  HandoffAttemptRecord,
  HandoffError,
  HandoffPhase,
  HandoffProgress,
  HandoffState,
  PromptPart,
  ProviderKind,
  SettingsScope,
  UserMessageLike,
  WorktreeStage,
  WorktreeStageRecord,
  WorktreeStageState,
  WorktreeSettings,
} from './types.js'
import { SettingsStore } from './config.js'
import { readSessionWorkingDirectory, type CleanupCoordinator } from './cleanup.js'
import { createExecutionRunner, resolveExecution } from './execution.js'
import { createSshRunner, probeSshHost } from './ssh.js'
import {
  HandoffFailure,
  WORKTREE_NAME_PATTERN,
  createRemoteRunner,
  dshRemoteApi,
  ensureRemoteWorktree,
  normalizeRemotePath,
  resolveSourceTarget,
  shortSessionId,
  type RemoteRunner,
  type RemoteTarget,
} from './remote.js'

type HoldAction = 'retry' | 'cancel' | 'abort'

const WORKTREE_STAGES: readonly WorktreeStage[] = ['prepare', 'checkout', 'submodules', 'bind']
const ATTEMPT_HISTORY_LIMIT = 10

/**
 * The phases in which the gate still owns the next-turn messages of a Session: an armed handoff, a
 * message being held, and every failure that left a message unresolved. A message that arrives in
 * one of them is taken by the gate as well, so no failure lets a later message run in the source.
 */
const CAPTURING: ReadonlySet<HandoffPhase> = new Set<HandoffPhase>([
  'armed',
  'holding',
  'failed',
  'blocked',
  'aborted',
])

interface Captured {
  readonly id: string
  readonly parts: readonly PromptPart[] | null
}

interface MutableRecord {
  sessionId: string
  phase: HandoffPhase
  name: string | null
  shortId: string
  worktreePath: string | null
  branch: string | null
  targetSessionId: string | null
  requestId: string
  error: HandoffError | null
  attempts: number
  captured: Captured[]
  pendingInbox: string[]
  sourceAgent: AgentLike | null
  sourceCwd: string | null
  updatedAt: number
  hold: { resolve: (action: HoldAction) => void } | null
  tasking: boolean
  archiveError: HandoffError | null
  sourceWorkspaceId: string | null
  targetPrompted: number
  registeredTarget: string | null
  sourceRepository: string | null
  remotePath: string | null
  localMirror: string | null
  provider: ProviderKind | null
  execution: ExecutionRef | null
  configScope: SettingsScope | null
  executionSettings: WorktreeSettings | null
  baseBranch: string | null
  baseCommit: string | null
  progress: HandoffProgress | null
  attemptHistory: HandoffAttemptRecord[]
  attemptSeq: number
  attemptOpen: boolean
}

export interface CoordinatorOptions {
  readonly ctx: any
  readonly lifetime: AbortSignal
  readonly createRunner?: (target: RemoteTarget) => RemoteRunner
  readonly now?: () => number
  readonly settings?: SettingsStore
  readonly cleanup?: CleanupCoordinator
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toHandoffError(error: unknown): HandoffError {
  if (error instanceof HandoffFailure) return { code: error.code, message: error.message }
  return { code: 'HANDOFF_FAILED', message: describe(error) }
}

function cloneHandoffError(error: HandoffError | null): HandoffError | null {
  return error ? { code: error.code, message: error.message } : null
}

function cloneProgress(progress: HandoffProgress): HandoffProgress {
  return {
    ...progress,
    stages: progress.stages.map((entry) => ({ ...entry })),
    error: cloneHandoffError(progress.error),
  }
}

/** The transferable text of one message, or null when any part would be lost in the transfer. */
export function textPartsOf(content: readonly unknown[] | undefined): readonly PromptPart[] | null {
  if (!Array.isArray(content) || content.length === 0) return null
  const parts: PromptPart[] = []
  for (const part of content) {
    const value = part as { type?: unknown; text?: unknown }
    if (value?.type !== 'text' || typeof value.text !== 'string') return null
    parts.push({ type: 'text', text: value.text })
  }
  return parts
}

export function idleState(sessionId: string, error: HandoffError | null, now: number): HandoffState {
  return {
    sessionId,
    phase: 'idle',
    name: null,
    shortId: null,
    worktreePath: null,
    branch: null,
    targetSessionId: null,
    requestId: null,
    error,
    archiveError: null,
    attempts: 0,
    capturedMessages: 0,
    progress: null,
    attemptHistory: [],
    updatedAt: now,
  }
}

function combineSignals(
  first: AbortSignal,
  second: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  if (first.aborted || second.aborted) {
    controller.abort()
  } else {
    first.addEventListener('abort', abort, { once: true })
    second.addEventListener('abort', abort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose: () => {
      first.removeEventListener('abort', abort)
      second.removeEventListener('abort', abort)
    },
  }
}

export class HandoffCoordinator {
  private readonly ctx: any
  private readonly lifetime: AbortSignal
  private readonly createRunner: ((target: RemoteTarget) => RemoteRunner) | undefined
  private readonly now: () => number
  private readonly settings: SettingsStore
  private readonly cleanup: CleanupCoordinator | undefined
  private readonly records = new Map<string, MutableRecord>()
  private lastRefusal: string | null = null

  constructor(options: CoordinatorOptions) {
    this.ctx = options.ctx
    this.lifetime = options.lifetime
    this.createRunner = options.createRunner
    this.now = options.now ?? (() => Date.now())
    this.settings = options.settings ?? new SettingsStore({ ctx: options.ctx })
    this.cleanup = options.cleanup
  }

  /**
   * Take the message into the gate. Called from the synchronous `agent/inbox/inserted` dispatch,
   * so the maintenance claim still wins against the wake the insertion itself requested.
   */
  capture(agent: AgentLike, message: UserMessageLike): void {
    const sessionId = agent?.session?.id
    const messageId = message?.id
    if (!sessionId || !messageId) return
    const record = this.records.get(sessionId)
    if (!record || !CAPTURING.has(record.phase)) return
    const queued = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn : []
    if (!queued.some((candidate) => candidate?.id === messageId)) return
    if (record.captured.some((captured) => captured.id === messageId)) return
    record.captured.push({ id: messageId, parts: textPartsOf(message.content) })
    record.pendingInbox.push(messageId)
    record.sourceAgent = agent
    record.sourceCwd = agent.session.header?.cwd ?? record.sourceCwd
    record.updatedAt = this.now()
    // A hold that is already running or waiting takes the new message with it; only a fresh
    // capture claims the maintenance phase.
    if (record.tasking || record.hold) return
    this.startHold(agent, record)
  }

  private emptyStages(): WorktreeStageRecord[] {
    return WORKTREE_STAGES.map((stage) => ({ stage, state: 'pending', startedAt: null, endedAt: null }))
  }

  private beginAttempt(record: MutableRecord): void {
    const now = this.now()
    record.attemptSeq += 1
    record.attemptOpen = true
    record.progress = {
      attempt: record.attemptSeq,
      stages: this.emptyStages(),
      current: null,
      failedStage: null,
      submodules: record.executionSettings?.submodules === true,
      branch: record.branch,
      worktreePath: record.worktreePath,
      baseBranch: record.baseBranch,
      baseCommit: record.baseCommit,
      error: null,
      startedAt: now,
      updatedAt: now,
    }
    record.updatedAt = now
  }

  private refreshProgress(record: MutableRecord): void {
    const progress = record.progress
    if (!progress) return
    const now = this.now()
    record.progress = {
      ...progress,
      submodules: record.executionSettings ? record.executionSettings.submodules : progress.submodules,
      branch: record.branch,
      worktreePath: record.worktreePath,
      baseBranch: record.baseBranch,
      baseCommit: record.baseCommit,
      updatedAt: now,
    }
    record.updatedAt = now
  }

  private setStage(
    record: MutableRecord,
    stage: WorktreeStage,
    state: WorktreeStageState,
    reason?: string,
  ): void {
    const progress = record.progress
    if (!progress) return
    const now = this.now()
    const stages = progress.stages.map((entry): WorktreeStageRecord => {
      if (entry.stage !== stage) return entry
      if (state === 'pending') return { stage, state, startedAt: null, endedAt: null }
      if (state === 'running') {
        return { stage, state, startedAt: now, endedAt: null, ...(reason ? { reason } : {}) }
      }
      if (state === 'skipped') {
        return { stage, state, startedAt: null, endedAt: null, ...(reason ? { reason } : {}) }
      }
      return {
        stage,
        state,
        startedAt: entry.startedAt,
        endedAt: now,
        ...(reason ? { reason } : entry.reason ? { reason: entry.reason } : {}),
      }
    })
    record.progress = {
      ...progress,
      stages,
      current: stages.find((entry) => entry.state === 'running')?.stage ?? null,
      updatedAt: now,
    }
    record.updatedAt = now
  }

  private markStageFailed(record: MutableRecord, stage: WorktreeStage, error: HandoffError): void {
    const progress = record.progress
    if (!progress) return
    const now = this.now()
    let stages = progress.stages.slice()
    const replace = (target: WorktreeStage, next: WorktreeStageRecord): void => {
      stages = stages.map((entry) => (entry.stage === target ? next : entry))
    }
    if (stage === 'prepare') {
      const checkout = stages.find((entry) => entry.stage === 'checkout')
      if (checkout?.state === 'running') {
        replace('checkout', { stage: 'checkout', state: 'pending', startedAt: null, endedAt: null })
      }
    }
    if (stage === 'submodules') {
      const checkout = stages.find((entry) => entry.stage === 'checkout')
      if (checkout?.state === 'running') {
        replace('checkout', { ...checkout, state: 'done', endedAt: now })
      }
    }
    const targetEntry = stages.find((entry) => entry.stage === stage)
    if (targetEntry) {
      replace(stage, {
        stage,
        state: 'failed',
        startedAt: targetEntry.startedAt,
        endedAt: now,
        ...(targetEntry.reason ? { reason: targetEntry.reason } : {}),
      })
    }
    record.progress = {
      ...progress,
      stages,
      current: stages.find((entry) => entry.state === 'running')?.stage ?? null,
      failedStage: stage,
      error,
      updatedAt: now,
    }
    record.updatedAt = now
  }

  private failureStageFor(record: MutableRecord, error: HandoffError): WorktreeStage | null {
    const progress = record.progress
    if (!progress) return null
    if (progress.failedStage) return progress.failedStage
    // A stage can already be failed from a real remote result (for example the submodule script
    // result) without ever being reported as running, so keep that explicit failure.
    const failed = progress.stages.find((entry) => entry.state === 'failed')?.stage
    if (failed) return failed
    const current = progress.current
    if (current === null) return null
    if (current !== 'checkout') return current
    if (error.code === 'WORKTREE_SUBMODULE_FAILED') return 'submodules'
    if (
      error.code === 'WORKTREE_LOCK_UNAVAILABLE' ||
      error.code === 'WORKTREE_LOCKED' ||
      error.code === 'WORKTREE_RECORDS_CHANGED' ||
      error.code === 'WORKTREE_SCAN_UNAVAILABLE' ||
      error.code === 'WORKTREE_RECORD_UNREADABLE' ||
      error.code === 'WORKTREE_RECORD_CONFLICT' ||
      error.code === 'WORKTREE_PATH_OCCUPIED' ||
      error.code === 'WORKTREE_BRANCH_UNVERIFIED' ||
      error.code === 'WORKTREE_OWNERSHIP_UNVERIFIED' ||
      error.code === 'WORKTREE_BASE_CHANGED' ||
      error.code === 'WORKTREE_BASE_UNKNOWN'
    ) {
      return 'prepare'
    }
    return 'checkout'
  }

  private settleAttempt(
    record: MutableRecord,
    outcome: HandoffAttemptRecord['outcome'],
    error: HandoffError | null = null,
  ): void {
    if (!record.attemptOpen || !record.progress) return
    record.attemptOpen = false
    const now = this.now()
    const effectiveError = outcome === 'delivered' ? null : error ?? record.error
    if (outcome !== 'delivered' && effectiveError) {
      const stage = this.failureStageFor(record, effectiveError)
      if (stage) this.markStageFailed(record, stage, effectiveError)
    }
    const progress = record.progress
    const settings = record.executionSettings
    const finalError = effectiveError ? { code: effectiveError.code, message: effectiveError.message } : null
    record.progress = {
      ...progress,
      submodules: settings ? settings.submodules : progress.submodules,
      branch: record.branch,
      worktreePath: record.worktreePath,
      baseBranch: record.baseBranch,
      baseCommit: record.baseCommit,
      error: finalError,
      current: null,
      updatedAt: now,
    }
    record.attemptHistory = [
      ...record.attemptHistory,
      {
        attempt: record.progress.attempt,
        startedAt: record.progress.startedAt,
        endedAt: now,
        outcome,
        failedStage: record.progress.failedStage,
        error: finalError ? { code: finalError.code, message: finalError.message } : null,
      },
    ].slice(-ATTEMPT_HISTORY_LIMIT)
    record.updatedAt = now
  }

  /**
   * Claim the source maintenance phase and run one delivery cycle under it. Both a fresh capture
   * and a retry must come through here: without the claim the source can run a message while the
   * gate is delivering it to a target. A claim that cannot be taken fails closed as `blocked`.
   */
  private startHold(agent: AgentLike | null, record: MutableRecord): boolean {
    record.phase = 'holding'
    record.error = null
    record.tasking = true
    this.beginAttempt(record)
    let task: Promise<unknown>
    try {
      if (!agent || typeof agent.runMaintenance !== 'function') {
        throw new Error('The source Session agent exposes no maintenance hold.')
      }
      task = agent.runMaintenance((signal) => this.hold(agent, record, signal))
    } catch (error) {
      record.tasking = false
      this.withdraw(record, 'blocked', { code: 'HOLD_UNAVAILABLE', message: describe(error) })
      this.settleAttempt(record, 'blocked')
      return false
    }
    void task.then(
      () => this.archiveSource(record),
      (error) => {
        this.withdraw(record, 'aborted', { code: 'HOLD_FAILED', message: describe(error) })
        this.settleAttempt(record, 'aborted')
      },
    )
    return true
  }

  private async hold(agent: AgentLike, record: MutableRecord, signal: AbortSignal): Promise<void> {
    const scope = combineSignals(signal, this.lifetime)
    try {
      for (;;) {
        try {
          await this.deliver(record, scope.signal)
          this.setPhase(record, 'delivered', null)
          this.settleAttempt(record, 'delivered')
          return
        } catch (error) {
          if (scope.signal.aborted) {
            this.withdraw(record, 'aborted', { code: 'ABORTED', message: describe(error) })
            this.settleAttempt(record, 'aborted')
            return
          }
          this.setPhase(record, 'failed', toHandoffError(error))
          this.settleAttempt(record, 'failed', record.error)
        }
        const action = await this.waitForAction(record, scope.signal)
        if (action === 'retry') {
          record.attempts += 1
          this.setPhase(record, 'holding', null)
          this.beginAttempt(record)
          continue
        }
        this.withdraw(record, action === 'cancel' ? 'cancelled' : 'aborted', {
          code: action === 'cancel' ? 'CANCELLED' : 'ABORTED',
          message:
            action === 'cancel'
              ? 'The held message was withdrawn by the user.'
              : 'The hold ended before the message reached a target Session.',
        })
        this.settleAttempt(record, action === 'cancel' ? 'cancelled' : 'aborted')
        return
      }
    } finally {
      record.hold = null
      record.tasking = false
      scope.dispose()
    }
  }

  private waitForAction(record: MutableRecord, signal: AbortSignal): Promise<HoldAction> {
    return new Promise<HoldAction>((resolve) => {
      const onAbort = (): void => settle('abort')
      const settle = (action: HoldAction): void => {
        record.hold = null
        signal.removeEventListener('abort', onAbort)
        resolve(action)
      }
      record.hold = { resolve: settle }
      if (signal.aborted) {
        settle('abort')
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async deliver(record: MutableRecord, signal: AbortSignal): Promise<void> {
    this.setStage(record, 'prepare', 'running')
    if (record.captured.length === 0) {
      throw new HandoffFailure('NOTHING_CAPTURED', 'No message is held for this Session.')
    }
    for (const captured of record.captured) {
      if (!captured.parts) {
        throw new HandoffFailure(
          'CONTENT_UNSUPPORTED',
          'The held message carries content this handoff cannot transfer without loss.',
        )
      }
    }
    if (!record.sourceCwd) {
      throw new HandoffFailure('SOURCE_CWD_UNKNOWN', 'The source Session reports no working directory.')
    }
    const ctx = this.ctx
    const target = await resolveSourceTarget(ctx, record.sourceCwd)
    const machineId = typeof target.machineId === 'string' ? target.machineId.trim() : ''
    if (machineId.length === 0) {
      throw new HandoffFailure(
        'SOURCE_NOT_BOUND',
        'The source remote workspace records no machine id; the handoff cannot bind a mirror to an unknown machine.',
      )
    }
    const registry = ctx?.get?.('workspaceRegistry')
    if (typeof registry?.get !== 'function' || typeof registry?.resolveBySession !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host exposes no workspaceRegistry service that can account a Session.',
      )
    }
    if (!record.sourceWorkspaceId) {
      record.sourceWorkspaceId = this.sourceWorkspaceId(registry, record.sessionId)
    }
    record.remotePath = target.remotePath
    if (!record.sourceRepository) record.sourceRepository = target.remotePath
    if (!record.execution) {
      const resolved = await this.settings.resolve(record.sourceWorkspaceId)
      const selected = await resolveExecution({
        sourceBoundDshRemote: true,
        settings: resolved.settings,
        configScope: resolved.scope,
        probe: async (sshAlias, probeSignal) => {
          const probeRunner = createSshRunner(sshAlias, { ctx: this.ctx, dshRemoteTarget: target })
          try {
            await probeSshHost(probeRunner, { signal: probeSignal })
            return true
          } finally {
            await probeRunner.close()
          }
        },
        signal,
      })
      record.execution = selected.ref
      record.provider = selected.ref.provider
      record.configScope = selected.configScope
      record.executionSettings = selected.settings
      record.baseBranch = selected.settings.baseBranch.length > 0 ? selected.settings.baseBranch : null
    }
    this.refreshProgress(record)
    const executionRef = record.execution
    const executionSettings = record.executionSettings
    if (!executionRef || !executionSettings) {
      throw new HandoffFailure('EXECUTION_CONFIG_INVALID', 'No execution provider snapshot is stored for the handoff.')
    }
    if (!record.worktreePath) {
      const runner = this.createRunner
        ? this.createRunner(target)
        : createExecutionRunner(executionRef, { ctx: this.ctx, dshRemoteTarget: target })
      try {
        const worktree = await ensureRemoteWorktree(runner, target.remotePath, record.sessionId, signal, {
          baseBranch: executionSettings.baseBranch,
          submodules: executionSettings.submodules,
          execution: executionRef,
          reportBaseline: true,
          onStage: (stage, state, reason) => {
            try {
              this.setStage(record, stage, state, reason)
            } catch {
              // Reporting progress must never change the worktree creation outcome.
            }
          },
        })
        record.worktreePath = worktree.worktreePath
        record.branch = worktree.branch
        record.sourceRepository = worktree.repository
        record.baseBranch = worktree.baseBranch
        record.baseCommit = worktree.baseCommit
        this.refreshProgress(record)
        this.setStage(record, 'bind', 'running')
      } finally {
        await runner.close()
      }
    } else {
      this.setStage(record, 'prepare', 'done')
      this.setStage(record, 'checkout', 'skipped', 'already-created')
      this.setStage(record, 'submodules', 'skipped', executionSettings.submodules ? 'already-created' : 'disabled')
      this.refreshProgress(record)
      this.setStage(record, 'bind', 'running')
    }
    const controller = ctx?.get?.('sessionController')
    if (typeof controller?.create !== 'function' || typeof controller?.prompt !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no sessionController service.')
    }
    if (!record.targetSessionId) {
      const remote = dshRemoteApi(ctx)
      if (typeof remote?.ensureRemoteWorkspace !== 'function') {
        throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no dshRemote service.')
      }
      const mirror = await remote.ensureRemoteWorkspace({
        remotePath: record.worktreePath,
        machineId,
        register: false,
      })
      const localMirror = typeof mirror?.localMirror === 'string' ? mirror.localMirror : ''
      if (localMirror.length === 0) {
        throw new HandoffFailure(
          'MIRROR_UNAVAILABLE',
          'dsh-remote returned no local mirror directory for the remote worktree.',
        )
      }
      const reportedMachineId =
        typeof mirror?.machineId === 'string'
          ? mirror.machineId.trim()
          : mirror?.machineId == null
            ? ''
            : String(mirror.machineId)
      if (reportedMachineId.length > 0 && reportedMachineId !== machineId) {
        throw new HandoffFailure(
          'MIRROR_UNAVAILABLE',
          `dsh-remote bound the local mirror to machine "${reportedMachineId}" instead of "${machineId}".`,
        )
      }
      record.localMirror = localMirror
      const created = await controller.create({ cwd: localMirror })
      if (!created?.sessionId) {
        throw new HandoffFailure('TARGET_NOT_CREATED', 'The Host created no target Session for the worktree mirror.')
      }
      record.targetSessionId = String(created.sessionId)
      try {
        const workspace = registry.get(record.sourceWorkspaceId)
        if (typeof workspace?.attachSession !== 'function') {
          throw new HandoffFailure('CAPABILITY_MISSING', 'The source workspace cannot account a Session.')
        }
        await workspace.attachSession(record.targetSessionId)
      } catch (error) {
        await this.discardTarget(record, error)
      }
    }
    // Every attempt re-reads the owner before anything is delivered: a target that lost its
    // membership is never prompted, and a retry never attaches it a second time.
    let owner: any
    try {
      owner = registry.resolveBySession(record.targetSessionId)
    } catch (error) {
      throw new HandoffFailure(
        'TARGET_WORKSPACE_UNREADABLE',
        `The workspace of the target Session could not be read: ${describe(error)}`,
      )
    }
    if (!owner || String(owner.id) !== record.sourceWorkspaceId) {
      await this.discardTarget(
        record,
        new HandoffFailure(
          'TARGET_WORKSPACE_MISMATCH',
          'The target Session is not accounted by the workspace of the source Session.',
        ),
      )
    }
    // Every attempt re-verifies the mirror binding before any prompt: the target Session must
    // still run in the recorded local mirror, and dsh-remote must still map that mirror to the
    // recorded remote worktree on the source machine. A missing or changed binding blocks delivery
    // without prompting or archiving the target.
    await this.verifyTargetBinding(record, machineId)
    await this.registerTargetWorktree(record, machineId)
    await this.inheritPermission(record)
    // The list grows while a prompt is in flight, so every captured message is transferred.
    // A retry resumes after the messages the target already accepted, never prompting them again;
    // a prompt whose response was lost was not counted, so it retries with the same request id.
    let prompted = record.targetPrompted
    while (prompted < record.captured.length) {
      const parts = record.captured[prompted].parts
      if (!parts) {
        throw new HandoffFailure(
          'CONTENT_UNSUPPORTED',
          'The held message carries content this handoff cannot transfer without loss.',
        )
      }
      // The Host's prompt(request, signal) reads the caller's cancellation signal first.
      await controller.prompt(
        {
          requestId: `${record.requestId}-${prompted}`,
          sessionId: record.targetSessionId,
          mode: 'queue',
          content: parts,
        },
        signal,
      )
      prompted += 1
      record.targetPrompted += 1
    }
    this.withdrawFromSource(record)
    this.setStage(record, 'bind', 'done')
  }

  private async verifyTargetBinding(record: MutableRecord, machineId: string): Promise<void> {
    const targetSessionId = record.targetSessionId
    const localMirror = record.localMirror
    const worktreePath = record.worktreePath
    if (
      typeof targetSessionId !== 'string' ||
      targetSessionId.length === 0 ||
      typeof localMirror !== 'string' ||
      localMirror.trim().length === 0 ||
      typeof worktreePath !== 'string' ||
      worktreePath.trim().length === 0
    ) {
      throw new HandoffFailure(
        'TARGET_BINDING_UNVERIFIED',
        'The target Session, local mirror, and remote worktree are not all recorded; the handoff cannot verify the binding.',
      )
    }
    const sessions = this.ctx?.get?.('sessions')
    if (typeof sessions?.get !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host exposes no sessions service that can read the target Session.',
      )
    }
    let session: any
    try {
      session = await sessions.get(targetSessionId)
    } catch (error) {
      throw new HandoffFailure(
        'TARGET_SESSION_UNREADABLE',
        `The target Session could not be read before delivery: ${describe(error)}`,
      )
    }
    if (!session) {
      throw new HandoffFailure(
        'TARGET_SESSION_UNREADABLE',
        `The Host exposes no Session "${targetSessionId}" to verify the target mirror.`,
      )
    }
    const targetCwd = session?.header?.cwd
    if (typeof targetCwd !== 'string' || targetCwd.trim().length === 0) {
      throw new HandoffFailure(
        'TARGET_CWD_MISMATCH',
        `The target Session no longer runs in the recorded local mirror "${localMirror}".`,
      )
    }
    const fs = this.ctx?.get?.('fs')
    if (typeof fs?.resolve !== 'function' || typeof fs?.processPath !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host exposes no fs service that can canonicalize the target mirror.',
      )
    }
    // Both spellings are resolved through the Host filesystem service so a canonical Session header
    // still matches the raw mirror spelling dsh-remote reported. Any failure to resolve blocks.
    let localCanonical: string
    let targetCanonical: string
    try {
      localCanonical = await this.canonicalDirectory(fs, localMirror)
      targetCanonical = await this.canonicalDirectory(fs, targetCwd)
    } catch (error) {
      throw new HandoffFailure(
        'TARGET_CWD_MISMATCH',
        `The target Session working directory could not be compared with the recorded local mirror "${localMirror}": ${describe(error)}`,
      )
    }
    if (targetCanonical !== localCanonical) {
      throw new HandoffFailure(
        'TARGET_CWD_MISMATCH',
        `The target Session no longer runs in the recorded local mirror "${localMirror}".`,
      )
    }
    const remote = dshRemoteApi(this.ctx)
    if (typeof remote?.listRemoteProjects !== 'function') {
      throw new HandoffFailure(
        'CAPABILITY_MISSING',
        'The Host exposes no dshRemote service that can list remote mirrors.',
      )
    }
    let projects: any
    try {
      projects = await remote.listRemoteProjects()
    } catch (error) {
      throw new HandoffFailure(
        'MIRROR_UNAVAILABLE',
        `The local mirror binding could not be read before delivery: ${describe(error)}`,
      )
    }
    if (!Array.isArray(projects)) {
      throw new HandoffFailure(
        'MIRROR_UNAVAILABLE',
        'dsh-remote returned no project list to verify the local mirror binding.',
      )
    }
    const expectedRemote = normalizeRemotePath(worktreePath)
    const matches: any[] = []
    for (const project of projects) {
      if (!project || typeof project !== 'object') continue
      if (typeof project.dir !== 'string') continue
      if (normalizeRemotePath(String(project.remotePath ?? '')) !== expectedRemote) continue
      const projectMachine = project.machineId == null ? '' : String(project.machineId).trim()
      if (projectMachine !== machineId) continue
      let projectCanonical: string
      try {
        projectCanonical = await this.canonicalDirectory(fs, project.dir)
      } catch (error) {
        throw new HandoffFailure(
          'MIRROR_UNAVAILABLE',
          `A dsh-remote project directory could not be compared with the recorded local mirror "${localMirror}": ${describe(error)}`,
        )
      }
      if (projectCanonical !== localCanonical || projectCanonical !== targetCanonical) continue
      matches.push(project)
    }
    if (matches.length !== 1) {
      throw new HandoffFailure(
        'MIRROR_UNAVAILABLE',
        `dsh-remote reports ${matches.length} local mirror bindings for "${localMirror}" to "${worktreePath}" on machine "${machineId}" instead of exactly one.`,
      )
    }
  }

  /**
   * Register the handed-off worktree with the cleanup coordinator before the first prompt, so
   * cleaning up or archiving the target is accounted for as soon as it carries handed-off work.
   * Registration is idempotent per target Session; a failure blocks delivery without prompting
   * and the handoff can be retried.
   */
  private async registerTargetWorktree(record: MutableRecord, machineId: string): Promise<void> {
    if (this.cleanup === undefined) return
    const targetSessionId = record.targetSessionId
    const worktreePath = record.worktreePath
    if (targetSessionId === null || worktreePath === null) {
      throw new HandoffFailure(
        'WORKTREE_REGISTER_FAILED',
        'The target worktree is not recorded, so it cannot be registered for cleanup.',
      )
    }
    if (record.registeredTarget === targetSessionId) return
    try {
      await this.cleanup.registerWorktree({
        sessionId: targetSessionId,
        sourceSessionId: record.sessionId,
        repository: record.sourceRepository ?? '',
        worktreePath,
        branch: record.branch ?? '',
        machineId,
        ...(record.provider !== null ? { provider: record.provider } : {}),
        ...(record.execution !== null ? { execution: record.execution } : {}),
        ...(record.sourceWorkspaceId !== null ? { sourceWorkspaceId: record.sourceWorkspaceId } : {}),
        ...(record.localMirror !== null ? { localMirror: record.localMirror } : {}),
      })
    } catch (error) {
      const message = error instanceof HandoffFailure ? error.message : describe(error)
      throw new HandoffFailure(
        'WORKTREE_REGISTER_FAILED',
        message || 'The target worktree could not be registered for cleanup.',
      )
    }
    record.registeredTarget = targetSessionId
  }

  /**
   * Canonicalize a directory through the public `fs` service. A missing target or unusable
   * path throws so callers fail closed instead of comparing raw spellings.
   */
  private async canonicalDirectory(fs: any, path: string): Promise<string> {
    const target = await fs.resolve(path)
    if (target === null || target === undefined) {
      throw new Error('fs.resolve returned no directory target.')
    }
    const canonical = fs.processPath(target)
    if (typeof canonical !== 'string' || canonical.length === 0) {
      throw new Error('fs.processPath returned no directory path.')
    }
    return canonical
  }

  private sessionOf(sessionId: string): any {
    const session = this.ctx?.get?.('sessions')?.get?.(sessionId)
    if (!session) throw new HandoffFailure('SESSION_UNAVAILABLE', `The Host exposes no Session "${sessionId}".`)
    return session
  }

  /**
   * The workspace that accounts the source Session. The handoff keeps the target Session in that
   * workspace, so a Session no workspace accounts cannot hand off at all: there is nothing to
   * attach a target to, and the plugin never registers a workspace of its own.
   */
  private sourceWorkspaceId(registry: any, sessionId: string): string {
    let workspace: any
    try {
      workspace = registry.resolveBySession(sessionId)
    } catch (error) {
      throw new HandoffFailure(
        'SOURCE_WORKSPACE_UNREADABLE',
        `The workspace of the source Session could not be read: ${describe(error)}`,
      )
    }
    const id = workspace?.id
    if (typeof id !== 'string' || id.length === 0) {
      throw new HandoffFailure(
        'SOURCE_WORKSPACE_UNKNOWN',
        'No workspace accounts the source Session, so the handoff cannot keep it.',
      )
    }
    return id
  }

  /**
   * Give up an undelivered target Session and throw the failure that stopped the handoff. A target
   * nothing was ever prompted to is archived, so no orphan Session stays in the list; when that
   * archive works the record forgets the target, so a retry prepares a fresh one. A target that
   * already received a message, or that could not be archived, stays recorded: the next attempt
   * re-reads its owner and blocks again instead of delivering into an unaccounted Session.
   */
  private async discardTarget(record: MutableRecord, cause: unknown): Promise<never> {
    const failure =
      cause instanceof HandoffFailure ? cause : new HandoffFailure('TARGET_ATTACH_FAILED', describe(cause))
    const targetId = record.targetSessionId
    if (!targetId || record.targetPrompted > 0) throw failure
    const registry = this.ctx?.get?.('workspaceRegistry')
    let cleanup: string | null = null
    if (typeof registry?.archiveSession !== 'function') {
      cleanup = 'the Host exposes no workspaceRegistry.archiveSession'
    } else {
      try {
        await registry.archiveSession(targetId, { stopActivity: true })
      } catch (error) {
        cleanup = describe(error)
      }
    }
    if (cleanup === null) record.targetSessionId = null
    if (cleanup === null) record.registeredTarget = null
    throw new HandoffFailure(
      failure.code,
      cleanup === null
        ? `${failure.message} The undelivered target Session was archived.`
        : `${failure.message} The undelivered target Session could not be archived: ${cleanup}`,
    )
  }

  private async inheritPermission(record: MutableRecord): Promise<void> {
    const presets = this.ctx?.get?.('permissionPresets')
    if (typeof presets?.current !== 'function' || typeof presets?.setPreset !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no permissionPresets service.')
    }
    const source = record.sourceAgent?.session
    if (!source) throw new HandoffFailure('SOURCE_UNAVAILABLE', 'The source Session is no longer available.')
    const targetId = record.targetSessionId
    if (!targetId) throw new HandoffFailure('TARGET_NOT_CREATED', 'The handoff has no target Session.')
    const preset = presets.current(source)
    if (typeof preset !== 'string' || preset.length === 0) {
      throw new HandoffFailure('PERMISSION_UNKNOWN', 'The source Session reports no permission preset.')
    }
    if (preset === 'custom') {
      throw new HandoffFailure(
        'PERMISSION_NOT_INHERITABLE',
        'The source Session uses a custom permission set that cannot be inherited.',
      )
    }
    await presets.setPreset({ sessionId: targetId, preset })
    const readback = presets.current(this.sessionOf(targetId))
    if (readback !== preset) {
      throw new HandoffFailure(
        'PERMISSION_READBACK_MISMATCH',
        `The target Session reports permission "${String(readback)}" instead of "${preset}".`,
      )
    }
  }

  private withdrawFromSource(record: MutableRecord): void {
    const remaining = this.removeFromSource(record)
    record.pendingInbox = remaining
    if (remaining.length > 0) {
      throw new HandoffFailure(
        'SOURCE_WITHDRAW_FAILED',
        `${remaining.length} transferred message(s) stayed in the source inbox.`,
      )
    }
  }

  private removeFromSource(record: MutableRecord): string[] {
    const agent = record.sourceAgent
    const remaining: string[] = []
    if (!agent) return remaining
    const queued = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn : []
    for (const id of record.pendingInbox) {
      if (!queued.some((candidate) => candidate?.id === id)) continue
      let removed = false
      try {
        removed = agent.inbox.remove(id) === true
      } catch {
        removed = false
      }
      if (!removed && queued.some((candidate) => candidate?.id === id)) remaining.push(id)
    }
    return remaining
  }

  /**
   * Archive the blank source Session of a delivered handoff, so the session list keeps the target
   * only. The delivery is already durable when this runs: a refusal or a failure here becomes a
   * warning on the record and never turns the handoff into a failure, and it never prompts the
   * target again.
   */
  private async archiveSource(record: MutableRecord): Promise<void> {
    if (record.phase !== 'delivered') return
    let warning: HandoffError | null = null
    try {
      const refusal = this.blankness(record.sessionId)
      if (refusal) {
        warning = refusal
      } else {
        const registry = this.ctx?.get?.('workspaceRegistry')
        if (typeof registry?.archiveSession !== 'function') {
          warning = {
            code: 'ARCHIVE_UNAVAILABLE',
            message: 'The Host exposes no workspaceRegistry service to archive the source Session.',
          }
        } else {
          await registry.archiveSession(record.sessionId, { stopActivity: true })
        }
      }
    } catch (error) {
      warning = { code: 'ARCHIVE_FAILED', message: describe(error) }
    }
    record.archiveError = warning
    record.updatedAt = this.now()
  }

  /**
   * Why the source Session must stay in the session list, or null when it is provably blank. Only
   * a Session nothing ever ran in may be archived: a started turn, a queued message, and a
   * boundary that cannot be read all keep the Session listed.
   */
  private blankness(sessionId: string): HandoffError | null {
    const sessions = this.ctx?.get?.('sessions')
    const agents = this.ctx?.get?.('agents')
    if (typeof sessions?.get !== 'function' || typeof agents?.turnBoundaryOf !== 'function') {
      return {
        code: 'ARCHIVE_UNVERIFIED',
        message: 'The Host exposes no Session or turn boundary service to prove the source Session is blank.',
      }
    }
    let session: any
    let agent: any
    try {
      session = sessions.get(sessionId)
      agent = typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    } catch (error) {
      return {
        code: 'ARCHIVE_UNVERIFIED',
        message: `The source Session could not be read: ${describe(error)}`,
      }
    }
    // A blank new Session has no live record yet, so nothing has run in it.
    if (session) {
      let boundary: any
      try {
        boundary = agents.turnBoundaryOf(session)
      } catch (error) {
        return {
          code: 'ARCHIVE_UNVERIFIED',
          message: `The turn boundary of the source Session could not be read: ${describe(error)}`,
        }
      }
      const started =
        (typeof boundary?.lastTurn === 'number' && boundary.lastTurn > 0) ||
        (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined) ||
        (boundary?.lastStepStartSeq !== null && boundary?.lastStepStartSeq !== undefined) ||
        (boundary?.lastStepBoundary !== null && boundary?.lastStepBoundary !== undefined)
      if (started) {
        return {
          code: 'SOURCE_NOT_BLANK',
          message: 'The source Session has started, so it stays in the session list.',
        }
      }
    }
    if (!agent) return null
    const nextTurn = agent.inbox?.nextTurn
    if (!Array.isArray(nextTurn)) {
      return {
        code: 'ARCHIVE_UNVERIFIED',
        message: 'The source agent exposes no next-turn inbox to check for a queued message.',
      }
    }
    const nextStep = agent.inbox?.nextStep
    if (nextStep !== undefined && !Array.isArray(nextStep)) {
      return {
        code: 'ARCHIVE_UNVERIFIED',
        message: 'The source agent exposes a next-step inbox that cannot be read.',
      }
    }
    if (nextTurn.length > 0 || (Array.isArray(nextStep) && nextStep.length > 0)) {
      return {
        code: 'SOURCE_NOT_BLANK',
        message: 'A message is queued in the source Session, so it stays in the session list.',
      }
    }
    return null
  }

  private withdraw(record: MutableRecord, phase: HandoffPhase, error: HandoffError): void {
    const remaining = this.removeFromSource(record)
    record.pendingInbox = remaining
    record.hold = null
    record.phase = phase
    record.error =
      remaining.length > 0
        ? {
            code: 'SOURCE_WITHDRAW_FAILED',
            message: `${remaining.length} held message(s) stayed in the source inbox.`,
          }
        : error
    record.updatedAt = this.now()
    if (phase === 'cancelled') record.captured = []
  }

  private setPhase(record: MutableRecord, phase: HandoffPhase, error: HandoffError | null): void {
    record.phase = phase
    record.error = error
    record.updatedAt = this.now()
    if (phase === 'delivered' || phase === 'cancelled') {
      record.captured = []
      record.pendingInbox = []
    }
  }

  private snapshot(record: MutableRecord): HandoffState {
    return {
      sessionId: record.sessionId,
      phase: record.phase,
      name: record.name,
      shortId: record.shortId,
      worktreePath: record.worktreePath,
      branch: record.branch,
      targetSessionId: record.targetSessionId,
      requestId: record.requestId,
      error: record.error,
      archiveError: record.archiveError,
      attempts: record.attempts,
      capturedMessages: record.captured.length,
      updatedAt: record.updatedAt,
      progress: record.progress ? cloneProgress(record.progress) : null,
      attemptHistory: record.attemptHistory.map((attempt) => ({
        ...attempt,
        error: cloneHandoffError(attempt.error),
      })),
      ...(record.provider ? { provider: record.provider } : {}),
      ...(record.execution ? { execution: record.execution } : {}),
      ...(record.configScope ? { configScope: record.configScope } : {}),
      remotePath: record.remotePath,
      localMirror: record.localMirror,
      sourceRepository: record.sourceRepository,
      baseBranch: record.baseBranch,
      baseCommit: record.baseCommit,
    }
  }

  private reject(sessionId: string, code: string, message: string): HandoffState {
    this.lastRefusal = code
    const record = this.records.get(sessionId)
    const base = record ? this.snapshot(record) : idleState(sessionId, null, 0)
    return { ...base, error: { code, message }, updatedAt: this.now() }
  }

  /** A Session without a record reports `updatedAt` 0, so a poll never changes its snapshot. */
  state(sessionId: string): HandoffState {
    const record = this.records.get(sessionId)
    return record ? this.snapshot(record) : idleState(sessionId, null, 0)
  }

  /**
   * Look up a handoff snapshot by source Session id or by the target Session it delivered to.
   * Cleanup uses this to reuse the frozen execution snapshot instead of resolving settings again.
   */
  get(sessionId: string): HandoffState | undefined {
    const direct = this.records.get(sessionId)
    if (direct) return this.snapshot(direct)
    for (const record of this.records.values()) {
      if (record.targetSessionId === sessionId) return this.snapshot(record)
    }
    return undefined
  }

  /**
   * Whether the Session's working directory lies inside a known dsh-remote workspace mirror.
   * Read-only: resolves the working directory without exposing it and never opens SSH, creates
   * a worktree, or changes state. An unreadable Session or missing capability answers false.
   */
  async remoteBound(sessionId: string): Promise<boolean> {
    const identity = String(sessionId ?? '').trim()
    if (identity.length === 0) return false
    try {
      const info = await readSessionWorkingDirectory(this.ctx, identity, this.lifetime)
      if (!info.found || info.cwd === null || info.cwd.length === 0) return false
      await resolveSourceTarget(this.ctx, info.cwd)
      return true
    } catch {
      return false
    }
  }

  /**
   * Run one action and say whether it was refused. An accepted action that resolves a waiting hold
   * answers with the state the hold had at that moment; the hold settles the phase right after.
   */
  act(sessionId: string, action: string, name = ''): { state: HandoffState; refused: boolean } {
    this.lastRefusal = null
    const state =
      action === 'arm'
        ? this.arm(sessionId, name)
        : action === 'disarm'
          ? this.disarm(sessionId)
          : action === 'retry'
            ? this.retry(sessionId)
            : action === 'cancel'
              ? this.cancel(sessionId)
              : this.state(sessionId)
    return { state, refused: this.lastRefusal !== null }
  }

  /**
   * Why this Session cannot be armed, or null when it can. A Session that already started a turn,
   * or that already holds a next-turn message, cannot hand one off: the gate takes a message only
   * before it runs and before another one is queued ahead of it. An unreadable turn boundary is a
   * refusal, never a guess; a Session with no live record is a blank new Session, not a refusal.
   */
  private readiness(sessionId: string): HandoffError | null {
    const sessions = this.ctx?.get?.('sessions')
    const agents = this.ctx?.get?.('agents')
    if (typeof sessions?.get !== 'function' || typeof agents?.turnBoundaryOf !== 'function') {
      return {
        code: 'CAPABILITY_MISSING',
        message: 'The Host exposes no Session or turn boundary service to prove this Session has not started.',
      }
    }
    // `sessions.get` returns a live Session only, and a blank new Session has no live record yet:
    // that is the Session this option exists for, so no record is no refusal. Only a record that
    // proves a turn can refuse.
    let session: any
    let agent: any
    try {
      session = sessions.get(sessionId)
      agent = typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    } catch (error) {
      return {
        code: 'CAPABILITY_MISSING',
        message: `The Session or its agent could not be read: ${describe(error)}`,
      }
    }
    let boundary: any = null
    if (session) {
      try {
        boundary = agents.turnBoundaryOf(session)
      } catch (error) {
        return {
          code: 'CAPABILITY_MISSING',
          message: `The turn boundary of this Session could not be read: ${describe(error)}`,
        }
      }
    }
    const started =
      (typeof boundary?.lastTurn === 'number' && boundary.lastTurn > 0) ||
      (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined) ||
      (boundary?.lastStepStartSeq !== null && boundary?.lastStepStartSeq !== undefined) ||
      (boundary?.lastStepBoundary !== null && boundary?.lastStepBoundary !== undefined)
    if (started) {
      return {
        code: 'SESSION_STARTED',
        message: 'The Session has started, so its worktree can no longer be requested.',
      }
    }
    if (!agent) return null
    const nextTurn = agent.inbox?.nextTurn
    if (!Array.isArray(nextTurn)) {
      return {
        code: 'CAPABILITY_MISSING',
        message: 'The Session agent exposes no next-turn inbox to check for a queued message.',
      }
    }
    const nextStep = agent.inbox?.nextStep
    if (nextStep !== undefined && !Array.isArray(nextStep)) {
      return {
        code: 'CAPABILITY_MISSING',
        message: 'The Session agent exposes a next-step inbox that cannot be read.',
      }
    }
    if (nextTurn.length > 0 || (Array.isArray(nextStep) && nextStep.length > 0)) {
      return {
        code: 'MESSAGE_QUEUED',
        message: 'A message is already queued for this Session, so it cannot be handed off.',
      }
    }
    return null
  }

  /**
   * Prepare the handoff of one Session. The worktree identity comes from the Session id, so the
   * optional name is a label only: it never selects a tree and never overwrites one. A Session that
   * already started, or that already holds a next-turn message, is refused.
   */
  arm(sessionId: string, name: string): HandoffState {
    const clean = String(name ?? '').trim()
    if (clean.length > 0 && !WORKTREE_NAME_PATTERN.test(clean)) {
      return this.reject(
        sessionId,
        'INVALID_NAME',
        'A worktree name must start with a letter or digit and may contain letters, digits, dots, dashes and underscores.',
      )
    }
    const refusal = this.readiness(sessionId)
    if (refusal) return this.reject(sessionId, refusal.code, refusal.message)
    const shortId = shortSessionId(sessionId)
    const existing = this.records.get(sessionId)
    if (existing) {
      if (existing.hold || existing.tasking) {
        return this.reject(sessionId, 'BUSY', 'A message of this Session is held; retry or cancel it first.')
      }
      if (existing.captured.length > 0) {
        return this.reject(
          sessionId,
          'CAPTURE_PENDING',
          'A captured message of this Session is unresolved; cancel it first.',
        )
      }
      if (existing.phase === 'armed') {
        existing.name = clean.length > 0 ? clean : shortId
        existing.updatedAt = this.now()
        return this.snapshot(existing)
      }
    }
    const now = this.now()
    const record: MutableRecord = {
      sessionId,
      phase: 'armed',
      name: clean.length > 0 ? clean : shortId,
      shortId,
      worktreePath: null,
      branch: null,
      targetSessionId: null,
      requestId: `rwt-${sessionId}-${now}`,
      error: null,
      archiveError: null,
      sourceWorkspaceId: null,
      targetPrompted: 0,
      registeredTarget: null,
      sourceRepository: null,
      remotePath: null,
      localMirror: null,
      provider: null,
      execution: null,
      configScope: null,
      executionSettings: null,
      baseBranch: null,
      baseCommit: null,
      progress: null,
      attemptHistory: [],
      attemptSeq: 0,
      attemptOpen: false,
      attempts: 0,
      captured: [],
      pendingInbox: [],
      sourceAgent: null,
      sourceCwd: null,
      updatedAt: now,
      hold: null,
      tasking: false,
    }
    this.records.set(sessionId, record)
    return this.snapshot(record)
  }

  disarm(sessionId: string): HandoffState {
    const record = this.records.get(sessionId)
    if (!record) return idleState(sessionId, null, 0)
    if (record.hold || record.tasking) {
      return this.reject(sessionId, 'BUSY', 'A message of this Session is held; retry or cancel it first.')
    }
    if (record.phase !== 'armed') {
      return this.reject(sessionId, 'NOT_ARMED', 'Only an armed handoff can be disarmed.')
    }
    this.records.delete(sessionId)
    return idleState(sessionId, null, 0)
  }

  retry(sessionId: string): HandoffState {
    const record = this.records.get(sessionId)
    if (!record) return this.reject(sessionId, 'NOTHING_TO_RETRY', 'No handoff is prepared for this Session.')
    if (record.hold) {
      record.hold.resolve('retry')
      return this.snapshot(record)
    }
    if (record.tasking) {
      return this.reject(sessionId, 'BUSY', 'A handoff is running for this Session.')
    }
    if (record.captured.length === 0) {
      return this.reject(sessionId, 'NOTHING_TO_RETRY', 'No captured message is waiting for a retry.')
    }
    if (record.pendingInbox.length > 0) {
      return this.reject(
        sessionId,
        'SOURCE_WITHDRAW_FAILED',
        'A captured message is still queued in the source Session.',
      )
    }
    // A retry that no hold is waiting on must claim the source maintenance phase again before it
    // delivers, so the source cannot run a message the retry also transfers.
    if (this.startHold(record.sourceAgent, record)) record.attempts += 1
    return this.snapshot(record)
  }


  cancel(sessionId: string): HandoffState {
    const record = this.records.get(sessionId)
    if (!record) return this.reject(sessionId, 'NOTHING_TO_CANCEL', 'No handoff is prepared for this Session.')
    if (record.hold) {
      record.hold.resolve('cancel')
      return this.snapshot(record)
    }
    if (record.tasking) {
      return this.reject(sessionId, 'BUSY', 'A handoff is running for this Session.')
    }
    const error = {
      code: 'CANCELLED',
      message: 'The captured message was discarded by the user.',
    }
    // A message that is still queued in the source inbox must leave it, or the source would run it.
    if (record.pendingInbox.length > 0) this.withdraw(record, 'cancelled', error)
    else this.setPhase(record, 'cancelled', error)
    return this.snapshot(record)
  }
}
