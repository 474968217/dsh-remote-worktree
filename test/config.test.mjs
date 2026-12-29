import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_WORKTREE_SETTINGS,
  EXECUTION_MODES,
  SETTINGS_DIR,
  SETTINGS_FILE,
  SETTINGS_VERSION,
  SettingsStore,
  SSH_ALIAS_PATTERN,
  isValidSshAlias,
  mergeWorktreeSettings,
  parseSettingsFile,
  parseSettingsPatch,
  workspaceIdOfSession,
} from "../dist/config.js"

const ALIAS = "demo-host"
const WORKSPACE = "ws-1"

function makeTemp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-config-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function settingsPath(profile) {
  return path.join(profile, SETTINGS_DIR, SETTINGS_FILE)
}

function makeContext(profile, workspaces) {
  const services = {
    profileContext: profile === null ? undefined : { dir: profile },
    workspaceRegistry:
      workspaces === undefined
        ? undefined
        : {
            resolveBySession(sessionId) {
              if (workspaces instanceof Error) throw workspaces
              if (typeof workspaces === "function") return workspaces(sessionId)
              return workspaces[sessionId]
            },
          },
  }
  return {
    get(name) {
      return services[name]
    },
  }
}

function writeRaw(profile, text) {
  const file = settingsPath(profile)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, "utf8")
  return file
}

function writeJson(profile, value) {
  return writeRaw(profile, JSON.stringify(value, null, 2) + "\n")
}

function settingsFile(body) {
  return { version: SETTINGS_VERSION, global: {}, workspaces: {}, ...body }
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

test("missing settings file resolves defaults and reports default scope", async (t) => {
  const profile = makeTemp(t)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  assert.equal(store.available, true)
  const resolved = await store.resolve(WORKSPACE)
  assert.deepEqual(resolved.settings, {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
  })
  assert.equal(resolved.scope, "default")
  assert.deepEqual(await store.read(), {
    version: 1,
    global: { executionMode: "auto", sshAlias: "", submodules: false, baseBranch: "" },
    workspaces: {},
  })
  assert.equal(fs.existsSync(settingsPath(profile)), false)
})

test("global layer applies to every workspace and reports global scope", async (t) => {
  const profile = makeTemp(t)
  writeJson(
    profile,
    settingsFile({
      global: { executionMode: "ssh", sshAlias: ALIAS, submodules: true, baseBranch: "main" },
    }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const withoutWorkspace = await store.resolve()
  assert.deepEqual(withoutWorkspace.settings, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
  })
  assert.equal(withoutWorkspace.scope, "global")
  const other = await store.resolve("ws-other")
  assert.equal(other.scope, "global")
  assert.deepEqual(other.settings, withoutWorkspace.settings)
})

test("workspace layer overrides only its fields and leaves other workspaces alone", async (t) => {
  const profile = makeTemp(t)
  writeJson(
    profile,
    settingsFile({
      global: { executionMode: "ssh", sshAlias: "global-host", submodules: false, baseBranch: "main" },
      workspaces: {
        [WORKSPACE]: { sshAlias: "workspace-host", baseBranch: "release/1.2", submodules: true },
        "ws-other": { executionMode: "dsh-remote" },
      },
    }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const first = await store.resolve(WORKSPACE)
  assert.equal(first.scope, "workspace")
  assert.deepEqual(first.settings, {
    executionMode: "ssh",
    sshAlias: "workspace-host",
    submodules: true,
    baseBranch: "release/1.2",
  })
  const second = await store.resolve("ws-other")
  assert.equal(second.scope, "workspace")
  assert.deepEqual(second.settings, {
    executionMode: "dsh-remote",
    sshAlias: "global-host",
    submodules: false,
    baseBranch: "main",
  })
  const third = await store.resolve("ws-third")
  assert.equal(third.scope, "global")
  assert.equal(third.settings.sshAlias, "global-host")
})

test("partial global and empty workspace layers fall back to defaults and global scope", async (t) => {
  const profile = makeTemp(t)
  writeJson(
    profile,
    settingsFile({
      global: { submodules: true },
      workspaces: { [WORKSPACE]: {} },
    }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const resolved = await store.resolve(WORKSPACE)
  assert.deepEqual(resolved.settings, {
    executionMode: "auto",
    sshAlias: "",
    submodules: true,
    baseBranch: "",
  })
  assert.equal(resolved.scope, "global")
})

test("damaged, unknown-field, or unsupported-version files fail closed without overwriting", async (t) => {
  const cases = [
    { name: "invalid JSON", raw: "{not json\n" },
    { name: "non-object root", raw: "[]\n" },
    { name: "null root", raw: "null\n" },
    { name: "missing version", raw: JSON.stringify({ global: {} }) },
    { name: "wrong version", raw: JSON.stringify({ version: 2, global: {}, workspaces: {} }) },
    { name: "unknown top-level field", raw: JSON.stringify({ version: 1, extra: true }) },
    {
      name: "unknown settings field",
      raw: JSON.stringify({ version: 1, global: { host: "example.org" } }),
    },
    {
      name: "credential-shaped field",
      raw: JSON.stringify({ version: 1, global: { executionMode: "ssh", sshAlias: ALIAS, password: "x" } }),
    },
    {
      name: "invalid executionMode",
      raw: JSON.stringify({ version: 1, global: { executionMode: "git" } }),
    },
    {
      name: "ssh alias with user@host",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "user@host" } }),
    },
    {
      name: "ssh alias with whitespace",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "demo host" } }),
    },
    {
      name: "ssh alias with leading dash",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "-oProxyCommand=x" } }),
    },
    {
      name: "ssh alias too long",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "a".repeat(129) } }),
    },
    {
      name: "submodules not boolean",
      raw: JSON.stringify({ version: 1, global: { submodules: "yes" } }),
    },
    {
      name: "baseBranch with double dot",
      raw: JSON.stringify({ version: 1, global: { baseBranch: "main..next" } }),
    },
    {
      name: "baseBranch with leading dash",
      raw: JSON.stringify({ version: 1, global: { baseBranch: "-main" } }),
    },
    {
      name: "baseBranch with space",
      raw: JSON.stringify({ version: 1, global: { baseBranch: "main next" } }),
    },
    {
      name: "unsafe workspace key",
      raw: '{"version":1,"workspaces":{"__proto__":{"sshAlias":"demo-host"}}}',
    },
    {
      name: "workspace key with whitespace",
      raw: JSON.stringify({ version: 1, workspaces: { "ws 1": { sshAlias: ALIAS } } }),
    },
    {
      name: "workspace unknown field",
      raw: JSON.stringify({ version: 1, workspaces: { [WORKSPACE]: { host: "example.org" } } }),
    },
    {
      name: "global wrong type",
      raw: JSON.stringify({ version: 1, global: [] }),
    },
    {
      name: "workspaces wrong type",
      raw: JSON.stringify({ version: 1, workspaces: [] }),
    },
  ]
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const profile = makeTemp(st)
      const file = writeRaw(profile, entry.raw)
      const before = fs.readFileSync(file, "utf8")
      const store = new SettingsStore({ ctx: makeContext(profile) })
      await store.ready
      assert.equal(store.available, false)
      assert.notEqual(store.unavailableReason, "")
      await rejectsWith(store.read(), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.resolve(WORKSPACE), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.updateGlobal({ submodules: true }), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.updateWorkspace(WORKSPACE, { submodules: true }), "SETTINGS_UNAVAILABLE")
      assert.equal(fs.readFileSync(file, "utf8"), before)
      assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), [SETTINGS_FILE])
    })
  }
})

test("invalid patches and workspace ids are rejected without touching file or memory", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(
    profile,
    settingsFile({
      global: { executionMode: "ssh", sshAlias: ALIAS, submodules: false, baseBranch: "main" },
    }),
  )
  const before = fs.readFileSync(file, "utf8")
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const patches = [
    { host: "example.org" },
    { user: "demo" },
    { port: 22 },
    { password: "x" },
    { identityFile: "/work/demo/key" },
    { executionMode: "git" },
    { executionMode: null },
    { sshAlias: "user@host" },
    { sshAlias: "demo host" },
    { sshAlias: "-option" },
    { sshAlias: "host/path" },
    { sshAlias: "host:22" },
    { sshAlias: "a".repeat(129) },
    { sshAlias: 7 },
    { submodules: "yes" },
    { baseBranch: "main..next" },
    { baseBranch: "-main" },
    { baseBranch: "main next" },
    { baseBranch: "main/" },
    { baseBranch: "main.lock" },
    { baseBranch: null },
    null,
    [],
    "ssh",
  ]
  for (const patch of patches) {
    await rejectsWith(store.updateGlobal(patch), "SETTINGS_INVALID")
    assert.equal(fs.readFileSync(file, "utf8"), before)
  }
  const ids = ["", " ", "ws 1", "__proto__", "constructor", "prototype", "a/b", "a".repeat(257), null, undefined]
  for (const id of ids) {
    await rejectsWith(store.updateWorkspace(id, { submodules: true }), "SETTINGS_INVALID")
    assert.equal(fs.readFileSync(file, "utf8"), before)
  }
  for (const id of ["ws 1", "__proto__", "a/b"]) {
    await rejectsWith(store.resolve(id), "SETTINGS_INVALID")
  }
  assert.equal(fs.readFileSync(file, "utf8"), before)
  const resolved = await store.resolve("")
  assert.equal(resolved.scope, "global")
  assert.deepEqual(resolved.settings, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: false,
    baseBranch: "main",
  })
})

test("updates create directories, write LF JSON atomically, merge layers, and keep key order", async (t) => {
  const root = makeTemp(t)
  const profile = path.join(root, "new", "profile")
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  assert.equal(fs.existsSync(profile), false)
  const created = await store.updateGlobal({ executionMode: "ssh", sshAlias: ALIAS })
  assert.deepEqual(created, {
    version: 1,
    global: { executionMode: "ssh", sshAlias: ALIAS, submodules: false, baseBranch: "" },
    workspaces: {},
  })
  const file = settingsPath(profile)
  const raw = fs.readFileSync(file, "utf8")
  assert.equal(raw.endsWith("\n"), true)
  assert.equal(raw.includes("\r"), false)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])
  const parsed = JSON.parse(raw)
  assert.deepEqual(Object.keys(parsed.global), ["executionMode", "sshAlias", "submodules", "baseBranch"])
  const afterGlobal = await store.resolve(WORKSPACE)
  assert.equal(afterGlobal.scope, "global")

  await store.updateGlobal({ submodules: true, baseBranch: "main" })
  await store.updateWorkspace(WORKSPACE, { sshAlias: "workspace-host", submodules: false })
  await store.updateWorkspace("ws-2", { executionMode: "dsh-remote" })
  await store.updateWorkspace(WORKSPACE, { baseBranch: "release/1.2" })
  await store.updateWorkspace(WORKSPACE, {})
  await store.updateWorkspace("ws-3", {})
  const data = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(Object.keys(data.workspaces), ["ws-1", "ws-2"])
  assert.deepEqual(data.workspaces[WORKSPACE], {
    sshAlias: "workspace-host",
    submodules: false,
    baseBranch: "release/1.2",
  })
  assert.deepEqual(data.workspaces["ws-2"], { executionMode: "dsh-remote" })
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])

  const first = await store.resolve(WORKSPACE)
  assert.equal(first.scope, "workspace")
  assert.deepEqual(first.settings, {
    executionMode: "ssh",
    sshAlias: "workspace-host",
    submodules: false,
    baseBranch: "release/1.2",
  })
  const second = await store.resolve("ws-2")
  assert.deepEqual(second.settings, {
    executionMode: "dsh-remote",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
  })
  const third = await store.resolve("ws-third")
  assert.equal(third.scope, "global")
})

test("concurrent updates are serialized without losing either layer", async (t) => {
  const profile = makeTemp(t)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  await Promise.all([
    store.updateGlobal({ executionMode: "ssh", sshAlias: ALIAS }),
    store.updateWorkspace(WORKSPACE, { submodules: true }),
    store.updateGlobal({ baseBranch: "main" }),
  ])
  const data = (await store.read())
  assert.deepEqual(data.global, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: false,
    baseBranch: "main",
  })
  assert.deepEqual(data.workspaces, { [WORKSPACE]: { submodules: true } })
  const resolved = await store.resolve(WORKSPACE)
  assert.deepEqual(resolved.settings, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
  })
})

test("write failure keeps the previous file and in-memory snapshot", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(
    profile,
    settingsFile({ global: { executionMode: "ssh", sshAlias: ALIAS } }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const before = await store.resolve(WORKSPACE)
  fs.rmSync(file)
  fs.mkdirSync(file)
  await rejectsWith(store.updateGlobal({ submodules: true }), "SETTINGS_WRITE_FAILED")
  assert.equal(fs.statSync(file).isDirectory(), true)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])
  const afterFailure = await store.resolve(WORKSPACE)
  assert.deepEqual(afterFailure.settings, before.settings)
  assert.equal(afterFailure.scope, "global")
  fs.rmdirSync(file)
  fs.writeFileSync(file, JSON.stringify({ version: 1, global: { executionMode: "ssh", sshAlias: ALIAS }, workspaces: {} }), "utf8")
  await store.updateGlobal({ submodules: true })
  const recovered = await store.resolve(WORKSPACE)
  assert.equal(recovered.settings.submodules, true)
  assert.equal(recovered.settings.sshAlias, ALIAS)
})

test("missing profile context or file access fails closed for reads and writes", async () => {
  const contexts = [
    {},
    { get: undefined },
    makeContext(null),
    makeContext(""),
    makeContext("   "),
  ]
  for (const ctx of contexts) {
    const store = new SettingsStore({ ctx })
    await store.ready
    assert.equal(store.available, false)
    await rejectsWith(store.read(), "SETTINGS_UNAVAILABLE")
    await rejectsWith(store.resolve(), "SETTINGS_UNAVAILABLE")
    await rejectsWith(store.updateGlobal({ submodules: true }), "SETTINGS_UNAVAILABLE")
    await rejectsWith(store.updateWorkspace(WORKSPACE, { submodules: true }), "SETTINGS_UNAVAILABLE")
  }
})

test("workspaceIdOfSession resolves only a known stable workspace id", async () => {
  const ctx = makeContext("/work/demo/profile", {
    "session-alpha": { id: "ws-1" },
    "session-bad-id": { id: "ws 1" },
    "session-proto": { id: "__proto__" },
    "session-missing": {},
  })
  assert.equal(workspaceIdOfSession(ctx, "session-alpha"), "ws-1")
  assert.equal(workspaceIdOfSession(ctx, "session-bad-id"), null)
  assert.equal(workspaceIdOfSession(ctx, "session-proto"), null)
  assert.equal(workspaceIdOfSession(ctx, "session-missing"), null)
  assert.equal(workspaceIdOfSession(ctx, "session-unknown"), null)
  assert.equal(workspaceIdOfSession(ctx, ""), null)
  assert.equal(workspaceIdOfSession(ctx, undefined), null)
  assert.equal(workspaceIdOfSession({}, "session-alpha"), null)
  const throwing = makeContext("/work/demo/profile", new Error("registry unavailable"))
  assert.equal(workspaceIdOfSession(throwing, "session-alpha"), null)
  const noResolver = { get: (name) => (name === "workspaceRegistry" ? {} : undefined) }
  assert.equal(workspaceIdOfSession(noResolver, "session-alpha"), null)
})

test("exported validators and constants enforce the settings contract", () => {
  assert.equal(SETTINGS_VERSION, 1)
  assert.deepEqual(EXECUTION_MODES, ["auto", "dsh-remote", "ssh"])
  assert.equal(Object.isFrozen(DEFAULT_WORKTREE_SETTINGS), true)
  assert.deepEqual(DEFAULT_WORKTREE_SETTINGS, {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
  })
  assert.equal(SSH_ALIAS_PATTERN instanceof RegExp, true)
  for (const alias of ["demo-host", "_a", "A.b_c-1", "a".repeat(128)]) {
    assert.equal(isValidSshAlias(alias), true, alias)
  }
  for (const alias of ["", "-demo", "demo host", "user@host", "host/path", "host:22", "*", "a".repeat(129), "demo\n"]) {
    assert.equal(isValidSshAlias(alias), false, JSON.stringify(alias))
  }
  assert.deepEqual(parseSettingsPatch({ executionMode: "ssh", sshAlias: ALIAS, submodules: true, baseBranch: "release/1.2" }), {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "release/1.2",
  })
  assert.deepEqual(parseSettingsPatch({}), {})
  assert.deepEqual(parseSettingsPatch({ sshAlias: "" }), { sshAlias: "" })
  assert.deepEqual(parseSettingsPatch({ baseBranch: "" }), { baseBranch: "" })
  for (const value of [null, [], "x", { host: "example.org" }, { executionMode: "bad" }]) {
    assert.equal(parseSettingsPatch(value), null)
  }
  assert.equal(parseSettingsFile({ version: 1, global: {}, workspaces: {}, extra: true }), null)
  assert.equal(parseSettingsFile({ version: 2, global: {}, workspaces: {} }), null)
  assert.deepEqual(parseSettingsFile({ version: 1 }), {
    version: 1,
    global: { executionMode: "auto", sshAlias: "", submodules: false, baseBranch: "" },
    workspaces: {},
  })
  assert.deepEqual(mergeWorktreeSettings(), {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
  })
  assert.deepEqual(
    mergeWorktreeSettings(
      { executionMode: "ssh", sshAlias: "global-host", submodules: true, baseBranch: "main" },
      { sshAlias: "workspace-host", submodules: false },
    ),
    { executionMode: "ssh", sshAlias: "workspace-host", submodules: false, baseBranch: "main" },
  )
  assert.throws(() => mergeWorktreeSettings({ host: "example.org" }), (error) => error.code === "SETTINGS_INVALID")
  assert.throws(() => mergeWorktreeSettings({}, { sshAlias: "bad alias" }), (error) => error.code === "SETTINGS_INVALID")
  for (const branch of ["main", "release/1.2", "feature/x-y_z"]) {
    assert.deepEqual(parseSettingsPatch({ baseBranch: branch }), { baseBranch: branch })
  }
  for (const branch of ["-x", "/x", ".x", "x/", "x.", "x.lock", "a..b", "a//b", "a@{b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a b", "@", "a/.x", "a/"]) {
    assert.equal(parseSettingsPatch({ baseBranch: branch }), null, branch)
  }
})
