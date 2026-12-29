import assert from "node:assert/strict"
import test from "node:test"
import { OK_MARKER } from "../dist/remote.js"
import {
  SSH_COMMAND_TIMEOUT_MS,
  SSH_GRACE_MS,
  SSH_OUTPUT_LIMIT_BYTES,
  SSH_PROBE_COMMAND,
  SSH_PROBE_MARKERS,
  SSH_PROBE_TIMEOUT_MS,
  SshRunner,
  buildSshArgv,
  buildSshInspectArgv,
  createSshRunner,
  probeSshHost,
} from "../dist/ssh.js"

const ALIAS = "demo-host"

function makeSubprocess(overrides = {}) {
  const calls = { resolved: [], specs: [] }
  const handles = []
  const service = {
    async resolveExecutable(command, env, signal) {
      calls.resolved.push({ command, env, signal })
      if (overrides.resolveError) throw overrides.resolveError
      return overrides.executable === undefined ? "/usr/bin/ssh" : overrides.executable
    },
    spawn(spec) {
      calls.specs.push(spec)
      if (overrides.spawnError) throw overrides.spawnError
      const response = overrides.respond?.(spec)
      let resolveDone
      let rejectDone
      const done = new Promise((resolve, reject) => {
        resolveDone = resolve
        rejectDone = reject
      })
      let terminateCalls = 0
      const handle = {
        done,
        terminate() {
          terminateCalls += 1
          overrides.onTerminate?.({ resolveDone, rejectDone, handle })
        },
        waitForExit() {
          return Promise.resolve(true)
        },
        collected: {
          stdout: {
            readFrom: (offset) =>
              response !== undefined
                ? { text: (response.stdout ?? "").slice(offset), nextOffset: (response.stdout ?? "").length, lossy: false }
                : overrides.stdout?.(offset) ?? { text: "", nextOffset: 0, lossy: false },
          },
          stderr: {
            readFrom: (offset) =>
              response !== undefined
                ? { text: (response.stderr ?? "").slice(offset), nextOffset: (response.stderr ?? "").length, lossy: false }
                : overrides.stderr?.(offset) ?? { text: "", nextOffset: 0, lossy: false },
          },
        },
        get terminateCalls() {
          return terminateCalls
        },
      }
      handles.push(handle)
      overrides.onSpawn?.({ spec, handle, resolveDone, rejectDone })
      if (response !== undefined) {
        queueMicrotask(() => resolveDone({ exitCode: response.exitCode ?? 0, signal: response.signal ?? null }))
      }
      return handle
    },
  }
  Object.assign(service, overrides.service ?? {})
  return { service, calls, handles }
}

function finish({ exitCode = 0, signal = null, stdout = "", stderr = "" } = {}) {
  return {
    stdout: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }),
    stderr: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }),
    onSpawn: ({ resolveDone }) => queueMicrotask(() => resolveDone({ exitCode, signal })),
  }
}

async function runWith(fakeOverrides = {}, runnerOptions = {}, runOptions = {}) {
  const fake = makeSubprocess(fakeOverrides)
  const runner = new SshRunner(ALIAS, { subprocess: fake.service, ...runnerOptions })
  let result = null
  let error = null
  try {
    result = await runner.run(runOptions.command ?? "echo ok", runOptions.signal ?? new AbortController().signal)
  } catch (caught) {
    error = caught
  }
  return { result, error, fake, runner }
}

function gateOnSpawn() {
  let resolveGate
  const gate = new Promise((resolve) => {
    resolveGate = resolve
  })
  return { gate, resolveGate }
}

test("runner resolves ssh and spawns one explicit argv without a shell", async () => {
  const signalOutput = `done\n${OK_MARKER}`
  const { result, error, fake } = await runWith(
    finish({ exitCode: 0, stdout: signalOutput, stderr: "warning" }),
    {},
    { command: "echo ok && printf '__RWT_OK__'" },
  )
  assert.equal(error, null)
  assert.deepEqual(result, { ok: true, stdout: signalOutput, stderr: "warning" })
  assert.deepEqual(fake.calls.resolved.map((entry) => entry.command), ["ssh"])
  assert.equal(fake.calls.resolved[0].env, undefined)
  const spec = fake.calls.specs[0]
  assert.deepEqual(spec.argv, [
    "/usr/bin/ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "--",
    ALIAS,
    "echo ok && printf '__RWT_OK__'",
  ])
  assert.equal(spec.cwd, process.cwd())
  assert.equal(spec.stdio.stdin, "ignore")
  assert.deepEqual(spec.stdio.stdout, { maxBytes: SSH_OUTPUT_LIMIT_BYTES })
  assert.deepEqual(spec.stdio.stderr, { maxBytes: SSH_OUTPUT_LIMIT_BYTES })
  assert.equal(spec.graceMs, SSH_GRACE_MS)
  assert.equal(spec.signal instanceof AbortSignal, true)
  assert.equal(SSH_COMMAND_TIMEOUT_MS, 120000)
  assert.equal(SSH_PROBE_TIMEOUT_MS, 15000)
  assert.equal(SSH_GRACE_MS, 5000)
  assert.equal(SSH_OUTPUT_LIMIT_BYTES, 4000)
})

test("runner accepts the subprocess service from ctx.subprocess or explicit options", async () => {
  const first = makeSubprocess(finish({ stdout: OK_MARKER }))
  const fromProperty = new SshRunner(ALIAS, { ctx: { subprocess: first.service } })
  const result = await fromProperty.run("echo ok")
  assert.equal(result.ok, true)
  const second = makeSubprocess(finish({ stdout: OK_MARKER }))
  const fromGet = new SshRunner(ALIAS, {
    ctx: {
      get(name) {
        return name === "subprocess" ? second.service : undefined
      },
    },
  })
  const secondResult = await fromGet.run("echo ok")
  assert.equal(secondResult.ok, true)
})

test("runner honors explicit cwd, timeout, output limit, and grace options", async () => {
  const { result, error, fake } = await runWith(finish({ stdout: OK_MARKER }), {
    cwd: "/work/demo",
    timeoutMs: 500,
    outputLimitBytes: 12,
    graceMs: 25,
  })
  assert.equal(error, null)
  assert.equal(result.ok, true)
  const spec = fake.calls.specs[0]
  assert.equal(spec.cwd, "/work/demo")
  assert.deepEqual(spec.stdio.stdout, { maxBytes: 12 })
  assert.equal(spec.graceMs, 25)
})

test("runner rejects invalid options before any process starts", () => {
  for (const options of [
    { timeoutMs: 0 },
    { timeoutMs: -1 },
    { timeoutMs: Number.NaN },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { timeoutMs: 2147483648 },
    { outputLimitBytes: 0 },
    { outputLimitBytes: 1.5 },
    { outputLimitBytes: Number.NaN },
    { graceMs: 0 },
    { graceMs: 2147483648 },
  ]) {
    assert.throws(
      () => new SshRunner(ALIAS, options),
      (error) => error.code === "SSH_OPTIONS_INVALID",
    )
  }
})

test("alias validation accepts only a plain SSH config alias", () => {
  for (const alias of ["demo-host", "_a", "A.b_c-1", "a".repeat(128)]) {
    const runner = createSshRunner(alias)
    assert.equal(runner.alias, alias)
  }
  for (const alias of ["", "-demo", "demo host", "user@host", "host/path", "host:22", "*", "a".repeat(129), "a\nb", null, 7]) {
    assert.throws(
      () => createSshRunner(alias),
      (error) => error.code === "SSH_ALIAS_INVALID",
      String(alias),
    )
  }
  assert.throws(() => buildSshArgv("/usr/bin/ssh", "-bad", "true"), (error) => error.code === "SSH_ALIAS_INVALID")
  assert.throws(() => buildSshArgv("", ALIAS, "true"), (error) => error.code === "SSH_EXECUTABLE_NOT_FOUND")
  assert.throws(() => buildSshArgv("  ", ALIAS, "true"), (error) => error.code === "SSH_EXECUTABLE_NOT_FOUND")
  const argv = buildSshArgv("/usr/bin/ssh", ALIAS, "true")
  assert.equal(Object.isFrozen(argv), true)
  assert.deepEqual(argv, [
    "/usr/bin/ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "--",
    ALIAS,
    "true",
  ])
})

test("runner rejects empty, whitespace, and NUL remote commands before spawning", async () => {
  for (const command of ["", "   ", "echo\\u0000bad"]) {
    const { error, fake } = await runWith(finish(), {}, { command: command.replace("\\u0000", "\0") })
    assert.equal(error?.code, "SSH_COMMAND_INVALID")
    assert.equal(fake.calls.resolved.length, 0)
    assert.equal(fake.calls.specs.length, 0)
  }
})

test("success requires exit code 0 and the OK marker; remote command failures stay result-based", async () => {
  const missingMarker = await runWith(finish({ exitCode: 0, stdout: "done" }))
  assert.equal(missingMarker.error, null)
  assert.equal(missingMarker.result.ok, false)
  const nonzero = await runWith(finish({ exitCode: 1, stdout: OK_MARKER, stderr: "remote failure" }))
  assert.equal(nonzero.error, null)
  assert.deepEqual(nonzero.result, { ok: false, stdout: OK_MARKER, stderr: "remote failure" })
  const success = await runWith(finish({ exitCode: 0, stdout: OK_MARKER, stderr: "" }))
  assert.deepEqual(success.result, { ok: true, stdout: OK_MARKER, stderr: "" })
})

test("ssh transport exit 255 is classified fail-closed", async () => {
  const cases = [
    ["Host key verification failed.", "SSH_HOST_KEY_REJECTED"],
    ["REMOTE HOST IDENTIFICATION HAS CHANGED", "SSH_HOST_KEY_REJECTED"],
    ["Permission denied (publickey).", "SSH_AUTH_FAILED"],
    ["Authentication failed.", "SSH_AUTH_FAILED"],
    ["Connection timed out", "SSH_CONNECT_TIMEOUT"],
    ["some transport error", "SSH_CONNECT_FAILED"],
  ]
  for (const [stderr, code] of cases) {
    const { result, error } = await runWith(finish({ exitCode: 255, stderr }))
    assert.equal(result, null)
    assert.equal(error?.code, code, stderr)
    assert.notEqual(error.message, "")
  }
  const fromStdout = await runWith(finish({ exitCode: 255, stdout: "Permission denied (publickey)." }))
  assert.equal(fromStdout.error?.code, "SSH_AUTH_FAILED")
})

test("an ssh process ended by a signal or without an exit code fails as a connection failure", async () => {
  const signaled = await runWith(finish({ exitCode: null, signal: "SIGKILL" }))
  assert.equal(signaled.error?.code, "SSH_CONNECT_FAILED")
  const noExit = await runWith(finish({ exitCode: null, signal: null }))
  assert.equal(noExit.error?.code, "SSH_CONNECT_FAILED")
})

test("a command timeout terminates the process and fails with SSH_COMMAND_TIMEOUT", async () => {
  const { gate, resolveGate } = gateOnSpawn()
  const fake = makeSubprocess({
    onSpawn: ({ handle }) => resolveGate(handle),
    onTerminate: ({ resolveDone }) => resolveDone({ exitCode: null, signal: "SIGTERM" }),
  })
  const runner = new SshRunner(ALIAS, { subprocess: fake.service, timeoutMs: 25 })
  const running = runner.run("sleep 60")
  await gate
  await assert.rejects(running, (error) => error.code === "SSH_COMMAND_TIMEOUT")
  assert.equal(fake.handles[0].terminateCalls >= 1, true)
})

test("abort signal cancels a running command and terminates the process", async () => {
  const { gate, resolveGate } = gateOnSpawn()
  const controller = new AbortController()
  const fake = makeSubprocess({ onSpawn: ({ handle }) => resolveGate(handle) })
  const runner = new SshRunner(ALIAS, { subprocess: fake.service })
  const running = runner.run("sleep 60", controller.signal)
  await gate
  controller.abort()
  await assert.rejects(running, (error) => error.code === "SSH_CANCELLED")
  assert.equal(fake.handles[0].terminateCalls >= 1, true)
})

test("a pre-aborted signal fails before executable lookup or spawn", async () => {
  const controller = new AbortController()
  controller.abort()
  const { error, fake } = await runWith(finish(), {}, { signal: controller.signal })
  assert.equal(error?.code, "SSH_CANCELLED")
  assert.equal(fake.calls.resolved.length, 0)
  assert.equal(fake.calls.specs.length, 0)
})

test("close cancels running commands, terminates processes, and refuses new runs", async () => {
  const { gate, resolveGate } = gateOnSpawn()
  const fake = makeSubprocess({
    onSpawn: ({ handle }) => resolveGate(handle),
    onTerminate: ({ resolveDone }) => resolveDone({ exitCode: null, signal: "SIGTERM" }),
  })
  const runner = new SshRunner(ALIAS, { subprocess: fake.service })
  const running = runner.run("sleep 60")
  await gate
  const closing = runner.close()
  await assert.rejects(running, (error) => error.code === "SSH_CANCELLED")
  await closing
  assert.equal(fake.handles[0].terminateCalls >= 1, true)
  await assert.rejects(runner.run("true"), (error) => error.code === "SSH_CANCELLED")
  assert.equal(fake.calls.specs.length, 1)
})

test("output over the cap fails closed instead of truncating", async () => {
  const lossy = await runWith({
    stdout: () => ({ text: "tail", nextOffset: 4, lossy: true }),
    onSpawn: ({ resolveDone }) => queueMicrotask(() => resolveDone({ exitCode: 0, signal: null })),
  })
  assert.equal(lossy.error?.code, "SSH_OUTPUT_LIMIT")
  const tooManyBytes = await runWith(finish({ stdout: "x".repeat(9) }), { outputLimitBytes: 8 })
  assert.equal(tooManyBytes.error?.code, "SSH_OUTPUT_LIMIT")
  const multibyte = await runWith(finish({ stdout: "ééé" }), { outputLimitBytes: 4 })
  assert.equal(multibyte.error?.code, "SSH_OUTPUT_LIMIT")
  const exact = await runWith(finish({ stdout: OK_MARKER }), { outputLimitBytes: OK_MARKER.length })
  assert.equal(exact.error, null)
  assert.equal(exact.result.ok, true)
  const oneByteOver = await runWith(finish({ stdout: `${OK_MARKER}x` }), { outputLimitBytes: OK_MARKER.length })
  assert.equal(oneByteOver.error?.code, "SSH_OUTPUT_LIMIT")
  const stderrOver = await runWith(finish({ stdout: OK_MARKER, stderr: "e".repeat(OK_MARKER.length + 1) }), {
    outputLimitBytes: OK_MARKER.length,
  })
  assert.equal(stderrOver.error?.code, "SSH_OUTPUT_LIMIT")
})

test("missing subprocess service or malformed provider contract fails closed", async () => {
  const missing = new SshRunner(ALIAS, { ctx: { get: () => undefined } })
  await assert.rejects(missing.run("true"), (error) => error.code === "CAPABILITY_MISSING")
  const noSpawn = new SshRunner(ALIAS, {
    ctx: { get: () => ({ resolveExecutable: async () => "/usr/bin/ssh" }) },
  })
  await assert.rejects(noSpawn.run("true"), (error) => error.code === "CAPABILITY_MISSING")
  const noHandle = new SshRunner(ALIAS, {
    subprocess: { resolveExecutable: async () => "/usr/bin/ssh", spawn: () => ({}) },
  })
  await assert.rejects(noHandle.run("true"), (error) => error.code === "CAPABILITY_MISSING")
  const noReader = new SshRunner(ALIAS, {
    subprocess: {
      resolveExecutable: async () => "/usr/bin/ssh",
      spawn: () => ({
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        waitForExit: async () => true,
      }),
    },
  })
  await assert.rejects(noReader.run("true"), (error) => error.code === "CAPABILITY_MISSING")
})

test("executable lookup and spawn failures map to fail-closed error codes", async () => {
  const notFound = await runWith({
    resolveError: Object.assign(new Error("missing"), { code: "SUBPROCESS_EXECUTABLE_NOT_FOUND" }),
  })
  assert.equal(notFound.error?.code, "SSH_EXECUTABLE_NOT_FOUND")
  assert.equal(notFound.fake.calls.specs.length, 0)
  const lookupFailure = await runWith({ resolveError: new Error("lookup broke") })
  assert.equal(lookupFailure.error?.code, "SSH_EXECUTABLE_NOT_FOUND")
  const blank = await runWith({ executable: "" })
  assert.equal(blank.error?.code, "SSH_EXECUTABLE_NOT_FOUND")
  const spawnMissing = await runWith({ spawnError: Object.assign(new Error("missing"), { code: "ENOENT" }) })
  assert.equal(spawnMissing.error?.code, "SSH_EXECUTABLE_NOT_FOUND")
  const spawnFailure = await runWith({ spawnError: new Error("spawn broke") })
  assert.equal(spawnFailure.error?.code, "SSH_CONNECT_FAILED")
  const doneMissing = await runWith({
    onSpawn: ({ rejectDone }) => queueMicrotask(() => rejectDone(Object.assign(new Error("missing"), { code: "ENOENT" }))),
  })
  assert.equal(doneMissing.error?.code, "SSH_EXECUTABLE_NOT_FOUND")
  const doneFailure = await runWith({
    onSpawn: ({ rejectDone }) => queueMicrotask(() => rejectDone(new Error("provider failed"))),
  })
  assert.equal(doneFailure.error?.code, "SSH_CONNECT_FAILED")
})

test("hanging executable lookup obeys timeout and cancellation without spawning", async () => {
  let spawned = false
  const service = {
    resolveExecutable: () => new Promise(() => {}),
    spawn: () => {
      spawned = true
      return {}
    },
  }
  const timed = new SshRunner(ALIAS, { subprocess: service, timeoutMs: 20 })
  await assert.rejects(timed.run("true"), (error) => error.code === "SSH_COMMAND_TIMEOUT")
  assert.equal(spawned, false)
  const controller = new AbortController()
  const cancelled = new SshRunner(ALIAS, { subprocess: service })
  const running = cancelled.run("true", controller.signal)
  controller.abort()
  await assert.rejects(running, (error) => error.code === "SSH_CANCELLED")
  assert.equal(spawned, false)
})

function probeRunner(output, options = {}) {
  let seen = null
  return {
    runner: {
      async run(command, signal) {
        seen = { command, signal }
        if (options.throwError) throw options.throwError
        return options.result === undefined ? { ok: true, stdout: output, stderr: "" } : options.result
      },
    },
    seen: () => seen,
  }
}

function probeOutput({ platform = "Linux", git = "1", flock = "1" } = {}) {
  return [
    `${SSH_PROBE_MARKERS.platform}${platform}`,
    `${SSH_PROBE_MARKERS.git}${git}`,
    `${SSH_PROBE_MARKERS.flock}${flock}`,
    OK_MARKER,
  ].join("\n")
}

test("probe reports Linux with git and flock and sends one marker command", async () => {
  const signal = new AbortController().signal
  const { runner, seen } = probeRunner(probeOutput())
  const result = await probeSshHost(runner, { signal })
  assert.deepEqual(result, { platform: "Linux", git: true, flock: true })
  assert.equal(Object.isFrozen(result), true)
  assert.equal(seen().command, SSH_PROBE_COMMAND)
  assert.equal(seen().signal, signal)
  assert.equal(SSH_PROBE_COMMAND.includes("uname -s"), true)
  assert.equal(SSH_PROBE_COMMAND.includes("command -v git"), true)
  assert.equal(SSH_PROBE_COMMAND.includes("command -v flock"), true)
  assert.equal(SSH_PROBE_COMMAND.includes(OK_MARKER), true)
})

test("probe failures fail closed with specific codes and no fallback", async () => {
  const cases = [
    [probeOutput({ platform: "Darwin" }), {}, "SSH_UNSUPPORTED_PLATFORM"],
    [probeOutput({ platform: "unknown" }), {}, "SSH_UNSUPPORTED_PLATFORM"],
    [probeOutput({ git: "0" }), {}, "SSH_GIT_UNAVAILABLE"],
    [probeOutput({ flock: "0" }), {}, "SSH_FLOCK_UNAVAILABLE"],
    [probeOutput({ git: "maybe" }), {}, "SSH_COMMAND_FAILED"],
    [probeOutput({ flock: "maybe" }), {}, "SSH_COMMAND_FAILED"],
    ["", {}, "SSH_COMMAND_FAILED"],
    [OK_MARKER, {}, "SSH_COMMAND_FAILED"],
    [probeOutput(), { result: { ok: false, stdout: "", stderr: "probe broke" } }, "SSH_COMMAND_FAILED"],
    [probeOutput(), { result: null }, "SSH_COMMAND_FAILED"],
  ]
  for (const [output, options, code] of cases) {
    const { runner } = probeRunner(output, options)
    await assert.rejects(probeSshHost(runner), (error) => {
      assert.equal(error.code, code)
      assert.notEqual(error.message, "")
      return true
    })
  }
})

test("probe checks cancellation before running and requires a runner", async () => {
  const controller = new AbortController()
  controller.abort()
  let called = false
  const runner = {
    async run() {
      called = true
      return { ok: true, stdout: probeOutput(), stderr: "" }
    },
  }
  await assert.rejects(probeSshHost(runner, { signal: controller.signal }), (error) => error.code === "SSH_CANCELLED")
  assert.equal(called, false)
  await assert.rejects(probeSshHost(null), (error) => error.code === "CAPABILITY_MISSING")
})

test("probe works through a real SshRunner and subprocess fake", async () => {
  const output = probeOutput()
  const fake = makeSubprocess(finish({ stdout: output }))
  const runner = new SshRunner(ALIAS, { subprocess: fake.service, timeoutMs: SSH_PROBE_TIMEOUT_MS })
  const result = await probeSshHost(runner)
  assert.deepEqual(result, { platform: "Linux", git: true, flock: true })
  assert.equal(fake.calls.specs[0].argv.at(-1), SSH_PROBE_COMMAND)
  const failing = makeSubprocess(finish({ exitCode: 1, stderr: "probe failed" }))
  const failingRunner = new SshRunner(ALIAS, { subprocess: failing.service, timeoutMs: SSH_PROBE_TIMEOUT_MS })
  await assert.rejects(probeSshHost(failingRunner), (error) => error.code === "SSH_COMMAND_FAILED")
})

const TARGET = {
  machineId: "m1",
  alias: ALIAS,
  host: "192.0.2.1",
  port: 22,
  username: "demo",
  remotePath: "/work/demo",
  localMirror: "/mirror/demo",
}

function sshConfigText(overrides = {}) {
  const fields = {
    hostname: "192.0.2.1",
    port: "22",
    user: "demo",
    proxycommand: "none",
    proxyjump: "none",
    ...overrides,
  }
  return [
    ...Object.entries(fields).map(([key, value]) => `${key} ${value}`),
    "identityfile /dev/null",
    "userknownhostsfile /dev/null",
    "stricthostkeychecking yes",
  ].join("\n")
}

async function runVerified(respond, runnerOptions = {}, command = "git status") {
  const fake = makeSubprocess({ respond })
  const runner = new SshRunner(ALIAS, {
    subprocess: fake.service,
    dshRemoteTarget: TARGET,
    ...runnerOptions,
  })
  let result = null
  let error = null
  try {
    result = await runner.run(command, new AbortController().signal)
  } catch (caught) {
    error = caught
  }
  return { result, error, fake, runner }
}

test("a matching ssh endpoint is resolved once before the first remote command", async () => {
  const fake = makeSubprocess({
    respond: (spec) =>
      spec.argv.includes("-G")
        ? { exitCode: 0, stdout: sshConfigText() }
        : { exitCode: 0, stdout: `done\n${OK_MARKER}` },
  })
  const runner = new SshRunner(ALIAS, { subprocess: fake.service, dshRemoteTarget: TARGET })
  const result = await runner.run("git status --porcelain", new AbortController().signal)
  assert.deepEqual(result, { ok: true, stdout: `done\n${OK_MARKER}`, stderr: "" })
  assert.equal(fake.calls.specs.length, 2)
  assert.deepEqual(fake.calls.specs[0].argv, buildSshInspectArgv("/usr/bin/ssh", ALIAS))
  assert.equal(fake.calls.specs[0].argv[1], "-G")
  assert.deepEqual(fake.calls.specs[1].argv, buildSshArgv("/usr/bin/ssh", ALIAS, "git status --porcelain"))
})

test("an ssh endpoint mismatch fails closed without running a remote command", async () => {
  const cases = [
    ["host", { hostname: "192.0.2.2" }],
    ["port", { port: "2222" }],
    ["user", { user: "other" }],
    ["proxy command", { proxycommand: "ssh jump.example.org -W %h:%p" }],
    ["jump host", { proxyjump: "jump.example.org" }],
  ]
  for (const [name, overrides] of cases) {
    const { error, fake } = await runVerified((spec) =>
      spec.argv.includes("-G")
        ? { exitCode: 0, stdout: sshConfigText(overrides) }
        : { exitCode: 0, stdout: OK_MARKER },
    )
    assert.equal(error?.code, "SSH_ENDPOINT_MISMATCH", name)
    assert.notEqual(error?.message, "", name)
    assert.equal(fake.calls.specs.length, 1, name)
    assert.equal(fake.calls.specs[0].argv[1], "-G", name)
    assert.equal(fake.calls.specs[0].argv.at(-1), ALIAS, name)
  }
})

test("an unreadable or incomplete ssh alias resolution fails closed without a remote command", async () => {
  const cases = [
    ["exit code", { exitCode: 1, stdout: sshConfigText(), stderr: "no such alias" }],
    ["empty output", { exitCode: 0, stdout: "" }],
    ["missing hostname", { exitCode: 0, stdout: sshConfigText({ hostname: "" }) }],
    ["missing port", { exitCode: 0, stdout: sshConfigText({ port: "" }) }],
    ["missing user", { exitCode: 0, stdout: sshConfigText({ user: "" }) }],
    ["non-numeric port", { exitCode: 0, stdout: sshConfigText({ port: "abc" }) }],
    ["port zero", { exitCode: 0, stdout: sshConfigText({ port: "0" }) }],
    ["port out of range", { exitCode: 0, stdout: sshConfigText({ port: "70000" }) }],
  ]
  for (const [name, response] of cases) {
    const { error, fake } = await runVerified((spec) =>
      spec.argv.includes("-G") ? response : { exitCode: 0, stdout: OK_MARKER },
    )
    assert.equal(error?.code, "SSH_ENDPOINT_UNRESOLVED", name)
    assert.notEqual(error?.message, "", name)
    assert.equal(fake.calls.specs.length, 1, name)
    assert.equal(fake.calls.specs[0].argv[1], "-G", name)
  }
})

test("an incomplete source target rejects the runner before spawning ssh", async () => {
  const targets = [
    { ...TARGET, host: "" },
    { ...TARGET, port: 0 },
    { ...TARGET, port: 70000 },
    { ...TARGET, port: Number.NaN },
    { ...TARGET, username: "  " },
  ]
  for (const target of targets) {
    const fake = makeSubprocess(finish({ stdout: OK_MARKER }))
    assert.throws(
      () => new SshRunner(ALIAS, { subprocess: fake.service, dshRemoteTarget: target }),
      (error) => error.code === "SSH_ENDPOINT_UNVERIFIED",
    )
    assert.equal(fake.calls.specs.length, 0)
  }
})

test("concurrent runs share one endpoint verification and failures are not cached", async () => {
  const shared = makeSubprocess({
    respond: (spec) =>
      spec.argv.includes("-G")
        ? { exitCode: 0, stdout: sshConfigText() }
        : { exitCode: 0, stdout: OK_MARKER },
  })
  const runner = new SshRunner(ALIAS, { subprocess: shared.service, dshRemoteTarget: TARGET })
  const [first, second] = await Promise.all([runner.run("echo one"), runner.run("echo two")])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(shared.calls.specs.length, 3)
  assert.equal(shared.calls.specs.filter((spec) => spec.argv[1] === "-G").length, 1)
  let inspections = 0
  const flaky = makeSubprocess({
    respond: (spec) => {
      if (spec.argv.includes("-G")) {
        inspections += 1
        return inspections === 1
          ? { exitCode: 1, stderr: "temporary lookup failure" }
          : { exitCode: 0, stdout: sshConfigText() }
      }
      return { exitCode: 0, stdout: OK_MARKER }
    },
  })
  const retrying = new SshRunner(ALIAS, { subprocess: flaky.service, dshRemoteTarget: TARGET })
  await assert.rejects(retrying.run("git status"), (error) => error.code === "SSH_ENDPOINT_UNRESOLVED")
  assert.equal(flaky.calls.specs.length, 1)
  const retried = await retrying.run("git status")
  assert.equal(retried.ok, true)
  assert.equal(flaky.calls.specs.length, 3)
  assert.equal(flaky.calls.specs[1].argv[1], "-G")
  assert.equal(flaky.calls.specs[2].argv.at(-1), "git status")
})
