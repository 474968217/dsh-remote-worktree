/**
 * Contracts shared by the Host service and the Client entry.
 * Every type here is structural: the plugin resolves the running services at run time and
 * reports a capability failure instead of assuming that one of them exists.
 */

/** One text part of a prompt; the only content a handoff transfers. */
export interface PromptPart {
  readonly type: 'text'
  readonly text: string
}

export interface UserMessageLike {
  readonly id: string
  readonly content: readonly unknown[]
}

export interface InboxLike {
  readonly nextTurn: readonly UserMessageLike[]
  remove(messageId: string): boolean
}

export interface SessionLike {
  readonly id: string
  readonly header?: { readonly cwd?: string }
}

export interface AgentLike {
  readonly session: SessionLike
  readonly inbox: InboxLike
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/**
 * idle: no handoff is prepared for the Session.
 * armed: the next next-turn message of the Session is captured instead of running in the source Session.
 * holding: a captured message is held in the source inbox while the target Session is prepared.
 * delivered: the target Session accepted every captured message and the source inbox lost them.
 * failed: preparation failed; a held message stays held until it is retried or cancelled.
 * blocked: the message could not be held and was withdrawn from the source inbox.
 * cancelled: the user withdrew the held message; it runs nowhere.
 * aborted: the plugin or the source agent stopped; the message was withdrawn from the source inbox.
 */
export type HandoffPhase =
  | 'idle'
  | 'armed'
  | 'holding'
  | 'delivered'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'aborted'

export interface HandoffError {
  readonly code: string
  readonly message: string
}

/** One real boundary of preparing and binding a remote worktree for a handoff. */
export type WorktreeStage = 'prepare' | 'checkout' | 'submodules' | 'bind'

/** The lifecycle of one worktree stage inside a single delivery attempt. */
export type WorktreeStageState = 'pending' | 'running' | 'done' | 'skipped' | 'failed'

/** What happened to one stage; times stay null when the boundary was never observed. */
export interface WorktreeStageRecord {
  readonly stage: WorktreeStage
  readonly state: WorktreeStageState
  readonly startedAt: number | null
  readonly endedAt: number | null
  /** Why the stage was skipped, for example 'disabled' or 'already-created'. */
  readonly reason?: string
}

/** The live progress of the latest delivery attempt, reported from Host call boundaries. */
export interface HandoffProgress {
  /** One-based attempt sequence; independent of the legacy retry counter on the state. */
  readonly attempt: number
  /** The four stages, always in prepare, checkout, submodules, bind order. */
  readonly stages: WorktreeStageRecord[]
  readonly current: WorktreeStage | null
  readonly failedStage: WorktreeStage | null
  /** Whether submodule initialization is enabled for this attempt. */
  readonly submodules: boolean
  readonly branch: string | null
  readonly worktreePath: string | null
  readonly baseBranch: string | null
  readonly baseCommit: string | null
  readonly error: HandoffError | null
  readonly startedAt: number
  readonly updatedAt: number
}

/** One settled delivery attempt, kept newest-last for the retry history. */
export interface HandoffAttemptRecord {
  readonly attempt: number
  readonly startedAt: number
  readonly endedAt: number
  readonly outcome: 'delivered' | 'failed' | 'blocked' | 'cancelled' | 'aborted'
  readonly failedStage: WorktreeStage | null
  readonly error: HandoffError | null
}

export interface HandoffState {
  readonly sessionId: string
  readonly phase: HandoffPhase
  readonly name: string | null
  readonly shortId: string | null
  readonly worktreePath: string | null
  readonly branch: string | null
  readonly targetSessionId: string | null
  readonly requestId: string | null
  readonly error: HandoffError | null
  /** Why a delivered source Session was left in the session list, or null when it was archived. */
  readonly archiveError: HandoffError | null
  readonly attempts: number
  /** Progress of the latest attempt; null before the first attempt. */
  readonly progress: HandoffProgress | null
  /** Settled attempts, oldest to newest, at most ten. */
  readonly attemptHistory: HandoffAttemptRecord[]
  readonly capturedMessages: number
  readonly updatedAt: number
  /** The execution provider chosen for this handoff; absent on records written before P2. */
  readonly provider?: ProviderKind
  /** The immutable provider snapshot; absent on records written before P2. */
  readonly execution?: ExecutionRef
  readonly configScope?: SettingsScope
  /** The remote repository path resolved from the source dsh-remote mirror binding, when known. */
  readonly remotePath?: string | null
  readonly localMirror?: string | null
  readonly sourceRepository?: string | null
  readonly baseBranch?: string | null
  readonly baseCommit?: string | null
}

/**
 * pending: the archived Session's worktree cleanup is due and will be rechecked on reconnect.
 * retained: the worktree was deliberately kept because removal could not be verified or was unsafe.
 * removed: the remote worktree and its plugin branch were removed, or were already gone.
 * blocked: the cleanup could not run because a capability or the cleanup state itself is unavailable.
 */
export type CleanupStatus = 'pending' | 'retained' | 'removed' | 'blocked'

/** Which playback/cleanup phase a record is in; absent on records written before P3. */
export type CleanupPhase = 'active' | 'archived' | 'restoring' | 'removed'

/** The last observed state of one cleanup target: present, removed, unverified, or not applicable. */
export type CleanupTargetState = 'present' | 'removed' | 'unknown' | 'not-applicable'

/** One Session's persisted archive cleanup record; what happened and why it was kept. */
export interface CleanupRecord {
  readonly version: 1
  readonly sessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
  readonly sourceSessionId: string
  readonly machineId: string | null
  readonly status: CleanupStatus
  readonly reason: { readonly code: string; readonly message: string } | null
  readonly attempts: number
  readonly updatedAt: number
  /** The execution provider snapshot this record belongs to; absent on records written before P2. */
  readonly execution?: ExecutionRef
  readonly provider?: ProviderKind
  /** Whether the worktree was deliberately kept by the user. */
  readonly keep?: boolean
  /** The archive/restore lifecycle phase; absent on records written before P3. */
  readonly phase?: CleanupPhase
  /** When the Session was archived, in epoch milliseconds; absent on records written before P3. */
  readonly archivedAt?: number
  /** The workspace the archived Session belonged to, when known. */
  readonly sourceWorkspaceId?: string | null
  /** The local dsh-remote mirror directory paired with the worktree, when known. */
  readonly localMirror?: string | null
  /** Last observed state of the remote worktree; absent on records written before P3. */
  readonly remoteState?: CleanupTargetState
  /** Last observed state of the local mirror; absent on records written before P3. */
  readonly localState?: CleanupTargetState
  /** When the record was first written, in epoch milliseconds. */
  readonly createdAt?: number
  /** When the targets were last rechecked, in epoch milliseconds. */
  readonly lastCheckedAt?: number
  /** Whether the user dismissed the cleanup notice for this record. */
  readonly noticeDismissed?: boolean
}

/** How the worktree's remote Git operations choose a transport. */
export type ExecutionMode = 'auto' | 'dsh-remote' | 'ssh'

/** One execution provider: the source dsh-remote mirror or an independent system ssh process. */
export type ProviderKind = 'dsh-remote' | 'ssh'

/** Where the effective settings came from: defaults, the global layer, or a workspace layer. */
export type SettingsScope = 'default' | 'global' | 'workspace'

/** Plugin-owned worktree settings; only these fields are accepted. */
export interface WorktreeSettings {
  readonly executionMode: ExecutionMode
  /** A user-configured SSH config alias, never a host, user, port, or credential. */
  readonly sshAlias: string
  readonly submodules: boolean
  /** Base branch for a new worktree; empty means the repository's default base. */
  readonly baseBranch: string
  /** Whether archiving a Session cleans up its remote worktree. */
  readonly archiveCleanup: boolean
  /** Remote worktree retention quota in GiB; 0 disables the quota. */
  readonly quotaGiB: number
  /** Local dsh-remote mirror retention quota in GiB; 0 disables automatic cleanup. */
  readonly localMirrorQuotaGiB: number
  /** Whether archiving a Session also cleans up its local dsh-remote mirror. */
  readonly localMirrorCleanup: boolean
}

/** A validated settings patch: any subset of the accepted fields. */
export type PartialWorktreeSettings = Partial<WorktreeSettings>

/** One accepted worktree setting key. */
export type WorktreeSettingKey = keyof WorktreeSettings

/** The complete contents of one profile's settings.json. */
export interface SettingsFile {
  readonly version: 1
  /** Monotonic write revision; a file written before P3 has no revision and reads as 0. */
  readonly revision: number
  readonly global: WorktreeSettings
  readonly workspaces: Readonly<Record<string, PartialWorktreeSettings>>
}

/** The immutable execution provider snapshot recorded with one operation. */
export interface ExecutionRef {
  readonly provider: ProviderKind
  /** Present only for provider 'ssh'; never a host or credential. */
  readonly sshAlias?: string
}

/** One execution selection: the provider snapshot plus the settings it was resolved from. */
export interface ResolvedExecution {
  readonly ref: ExecutionRef
  readonly configScope: SettingsScope
  /**
   * Whether the provider hosts the Agent Session itself. Only dsh-remote does; when false the
   * caller may still use dshRemote for the Session while the independent SSH runner replaces
   * only the remote Git/worktree transport.
   */
  readonly canHostAgentSession: boolean
  readonly settings: WorktreeSettings
}
