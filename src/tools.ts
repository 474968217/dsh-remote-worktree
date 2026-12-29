/**
 * Read-only agent tools over the current Session's dsh-remote-worktree binding. They never create
 * a worktree or Session and never change a Session's cwd or execution host.
 */
import { HandoffFailure, createRemoteRunner, discoverWorktreeOwnership, resolveSourceTarget } from './remote.js'
import type { CleanupTarget, RemoteRunner, RemoteTarget } from './remote.js'
import type { CleanupRecord, ExecutionRef } from './types.js'

const NO_PARAMETERS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const

const PROVIDER_SCHEMA = { type: 'string', enum: ['dsh-remote', 'ssh'] } as const
const NULLABLE_STRING = { oneOf: [{ type: 'string' }, { type: 'null' }] } as const

const CLEANUP_REASON_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' } },
      required: ['code', 'message'],
      additionalProperties: false,
    },
    { type: 'null' },
  ],
} as const

const EXECUTION_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: { provider: PROVIDER_SCHEMA, sshAlias: { type: 'string' } },
      required: ['provider'],
      additionalProperties: false,
    },
    { type: 'null' },
  ],
} as const

const CLEANUP_RECORD_SCHEMA = {
  type: 'object',
  properties: {
    version: { type: 'integer' },
    sessionId: { type: 'string' },
    repository: { type: 'string' },
    worktreePath: { type: 'string' },
    branch: { type: 'string' },
    sourceSessionId: { type: 'string' },
    machineId: NULLABLE_STRING,
    status: { type: 'string', enum: ['pending', 'retained', 'removed', 'blocked'] },
    reason: CLEANUP_REASON_SCHEMA,
    attempts: { type: 'integer' },
    updatedAt: { type: 'number' },
    execution: EXECUTION_SCHEMA,
    provider: PROVIDER_SCHEMA,
    keep: { type: 'boolean' },
  },
  required: [
    'version',
    'sessionId',
    'repository',
    'worktreePath',
    'branch',
    'sourceSessionId',
    'machineId',
    'status',
    'reason',
    'attempts',
    'updatedAt',
  ],
  additionalProperties: false,
} as const

const NULLABLE_CLEANUP_SCHEMA = {
  oneOf: [CLEANUP_RECORD_SCHEMA, { type: 'null' }],
} as const

const BINDING_SCHEMA = {
  type: 'object',
  properties: {
    provider: PROVIDER_SCHEMA,
    repository: { type: 'string' },
    worktreePath: { type: 'string' },
    branch: { type: 'string' },
    baseBranch: NULLABLE_STRING,
    baseCommit: { type: 'string' },
    keep: { type: 'boolean' },
    cleanup: NULLABLE_CLEANUP_SCHEMA,
  },
  required: ['provider', 'repository', 'worktreePath', 'branch', 'baseBranch', 'baseCommit', 'keep', 'cleanup'],
  additionalProperties: false,
} as const

const EXIT_REPORT_SCHEMA = {
  type: 'object',
  properties: {
    switched: { type: 'boolean', const: false },
    code: { type: 'string', enum: ['REMOTE_WORKTREE_EXIT_UNSUPPORTED'] },
    sourceSessionId: { type: 'string' },
    provider: PROVIDER_SCHEMA,
    repository: { type: 'string' },
    worktreePath: { type: 'string' },
    branch: { type: 'string' },
    baseBranch: NULLABLE_STRING,
    baseCommit: { type: 'string' },
  },
  required: [
    'switched',
    'code',
    'sourceSessionId',
    'provider',
    'repository',
    'worktreePath',
    'branch',
    'baseBranch',
    'baseCommit',
  ],
  additionalProperties: false,
} as const

export interface WorktreeToolOptions {
  readonly ctx: any
  readonly cleanup: {
    readonly ready: Promise<void>
    get(sessionId: string): CleanupRecord | undefined
  }
  /** Overrides the remote runner factory (tests or a Host with a custom transport). */
  readonly createRunner?: (target: RemoteTarget) => RemoteRunner
}

export class WorktreeToolError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'WorktreeToolError'
    this.code = code
  }
}

function toolFailure(code: string, message: string): WorktreeToolError {
  return new WorktreeToolError(code, message)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

/** These tools take no arguments; anything else is rejected before any remote check. */
function assertNoArguments(args: unknown): void {
  if (!isPlainRecord(args) || Object.keys(args).length > 0) {
    throw toolFailure('REMOTE_WORKTREE_INVALID_ARGUMENTS', 'This tool accepts no arguments.')
  }
}

interface SessionIdentity {
  readonly sessionId: string
  readonly cwd: string
}

function readSessionIdentity(exec: any): SessionIdentity {
  const session = exec?.agent?.session
  const sessionId = typeof session?.id === 'string' ? session.id.trim() : ''
  const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
  if (sessionId.length === 0 || cwd.length === 0) {
    throw toolFailure(
      'REMOTE_WORKTREE_SESSION_UNRESOLVED',
      'The tool requires an active Session with a workspace working directory.',
    )
  }
  return { sessionId, cwd }
}

function executionSignal(exec: any): AbortSignal {
  const signal = exec?.signal
  if (signal && typeof signal.aborted === 'boolean' && typeof signal.addEventListener === 'function') {
    return signal
  }
  return new AbortController().signal
}

function toolError(error: unknown, fallbackCode: string): WorktreeToolError {
  if (error instanceof WorktreeToolError) return error
  if (error instanceof HandoffFailure) return toolFailure(error.code, error.message)
  const message = error instanceof Error ? error.message : String(error ?? '')
  return toolFailure(fallbackCode, message || 'The worktree binding could not be verified.')
}

interface VerifiedBinding {
  readonly sessionId: string
  readonly target: RemoteTarget
  readonly discovered: CleanupTarget
}

async function verifyBinding(options: WorktreeToolOptions, exec: any): Promise<VerifiedBinding> {
  const { sessionId, cwd } = readSessionIdentity(exec)
  const signal = executionSignal(exec)
  let target: RemoteTarget
  try {
    target = await resolveSourceTarget(options.ctx, cwd)
  } catch (error) {
    throw toolError(error, 'REMOTE_WORKTREE_BINDING_UNVERIFIED')
  }
  let runner: RemoteRunner
  try {
    runner = options.createRunner
      ? options.createRunner(target)
      : createRemoteRunner(target, { ctx: options.ctx })
  } catch (error) {
    throw toolError(error, 'REMOTE_WORKTREE_RUNNER_UNAVAILABLE')
  }
  let discovered: CleanupTarget | null
  try {
    discovered = await discoverWorktreeOwnership(runner, target.remotePath, signal)
  } catch (error) {
    throw toolError(error, 'REMOTE_WORKTREE_OWNERSHIP_UNVERIFIED')
  } finally {
    try {
      await runner.close()
    } catch {
      /* a read-only verification never fails on closing its transport */
    }
  }
  if (discovered === null) {
    throw toolFailure(
      'REMOTE_WORKTREE_NOT_BOUND',
      `The Session working directory is inside the dsh-remote mirror "${target.localMirror}" for "${target.remotePath}", but it is not a verified dsh-remote-worktree worktree.`,
    )
  }
  return { sessionId, target, discovered }
}

function providerOf(discovered: CleanupTarget, record: CleanupRecord | null): 'dsh-remote' | 'ssh' {
  const discoveredRef: ExecutionRef | null | undefined = discovered.execution
  const candidates = [discoveredRef?.provider, record?.provider, record?.execution?.provider]
  for (const candidate of candidates) {
    if (candidate === 'dsh-remote' || candidate === 'ssh') return candidate
  }
  return 'dsh-remote'
}

async function bindingOf(options: WorktreeToolOptions, verified: VerifiedBinding): Promise<Record<string, unknown>> {
  await options.cleanup.ready
  const record = options.cleanup.get(verified.sessionId) ?? null
  return {
    provider: providerOf(verified.discovered, record),
    repository: verified.discovered.repository,
    worktreePath: verified.discovered.worktreePath,
    branch: verified.discovered.branch,
    baseBranch: verified.discovered.baseBranch,
    baseCommit: verified.discovered.baseCommit,
    keep: record?.keep === true,
    cleanup: record,
  }
}

function renderBinding(value: unknown, preamble: string): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: `${preamble}\n${JSON.stringify(value, null, 2)}` }]
}

function createTools(options: WorktreeToolOptions): any[] {
  const status = {
    name: 'remote_worktree_status',
    description:
      "Read-only status of the current Session's dsh-remote-worktree binding. Verifies the Session's dsh-remote workspace mirror binding and the plugin worktree ownership record without creating a worktree or Session and without changing cwd, host, or files. Returns provider, repository, worktreePath, branch, baseBranch, baseCommit, keep, and cleanup. Fails closed when binding or ownership cannot be verified.",
    parameters: NO_PARAMETERS,
    output: {
      schema: BINDING_SCHEMA,
      render: (_args: unknown, value: unknown) =>
        renderBinding(value, 'Verified dsh-remote-worktree binding (read-only; nothing was changed).'),
    },
    async execute(args: unknown, exec: any): Promise<unknown> {
      assertNoArguments(args)
      const verified = await verifyBinding(options, exec)
      return bindingOf(options, verified)
    },
  }

  const enter = {
    name: 'remote_enter_worktree',
    description:
      "Confirm that the current Session already runs inside a verified dsh-remote-worktree worktree and return that binding. This tool never creates a worktree or Session, never changes cwd or host, and never bypasses dsh-remote binding restrictions. It succeeds only when the Session's cwd is already inside a verified plugin worktree; otherwise it fails with REMOTE_WORKTREE_ENTER_UNSUPPORTED and explains that a worktree Session must be started in the source workspace with a New Session and the New worktree option selected.",
    parameters: NO_PARAMETERS,
    output: {
      schema: BINDING_SCHEMA,
      render: (_args: unknown, value: unknown) =>
        renderBinding(
          value,
          'Existing verified worktree binding; no worktree or Session was created and cwd and host were not changed.',
        ),
    },
    async execute(args: unknown, exec: any): Promise<unknown> {
      assertNoArguments(args)
      let verified: VerifiedBinding
      try {
        verified = await verifyBinding(options, exec)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error ?? '')
        throw toolFailure(
          'REMOTE_WORKTREE_ENTER_UNSUPPORTED',
          'This tool only recognizes an existing verified dsh-remote-worktree worktree; it cannot create one and does not change cwd or host. In the source workspace, start a New Session with the New worktree option selected instead. ' +
            `(${detail})`,
        )
      }
      return bindingOf(options, verified)
    },
  }

  const exit = {
    name: 'remote_exit_worktree',
    description:
      "Report the source repository information of the current Session's verified dsh-remote-worktree binding. This Host exposes no safe worktree exit: the tool never switches the Session cwd or host and changes no files; it returns switched:false and code REMOTE_WORKTREE_EXIT_UNSUPPORTED together with sourceSessionId and the source repository, worktree path, branch, and baseline. Fails closed when binding ownership cannot be verified.",
    parameters: NO_PARAMETERS,
    output: {
      schema: EXIT_REPORT_SCHEMA,
      render: (_args: unknown, value: unknown) =>
        renderBinding(
          value,
          'Worktree exit is not performed by this tool: cwd and host were not changed. Source repository information only.',
        ),
    },
    async execute(args: unknown, exec: any): Promise<unknown> {
      assertNoArguments(args)
      let verified: VerifiedBinding
      try {
        verified = await verifyBinding(options, exec)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error ?? '')
        throw toolFailure(
          'REMOTE_WORKTREE_EXIT_UNSUPPORTED',
          `Exit requires a verified dsh-remote-worktree worktree and never changes cwd or host. (${detail})`,
        )
      }
      await options.cleanup.ready
      const cleanupRecord = options.cleanup.get(verified.sessionId) ?? null
      return {
        switched: false,
        code: 'REMOTE_WORKTREE_EXIT_UNSUPPORTED',
        sourceSessionId: verified.discovered.sourceSessionId,
        provider: providerOf(verified.discovered, cleanupRecord),
        repository: verified.discovered.repository,
        worktreePath: verified.discovered.worktreePath,
        branch: verified.discovered.branch,
        baseBranch: verified.discovered.baseBranch,
        baseCommit: verified.discovered.baseCommit,
      }
    },
  }

  return [enter, status, exit]
}

/**
 * Register the worker tools on the Host's public tool service. Either all register or none
 * remain; the caller catches a registration failure so the Host's other features keep working.
 */
export function registerWorktreeTools(service: any, options: WorktreeToolOptions): () => void {
  if (typeof service?.register !== 'function') {
    throw new Error('The Host tool service exposes no register function.')
  }
  const disposers: Array<() => void> = []
  try {
    for (const tool of createTools(options)) {
      const dispose = service.register(tool)
      disposers.push(typeof dispose === 'function' ? dispose : () => undefined)
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* rollback is best effort; the registration failure is rethrown */
      }
    }
    throw error
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* a duplicate disposal must not break plugin unload */
      }
    }
  }
}
