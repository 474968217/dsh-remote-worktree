import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { after, test } from "node:test"
import vm from "node:vm"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const entry = path.join(here, "..", "dist", "client.js")

let registered = null
globalThis.__ModuleLoader__ = {
  load(module) {
    registered = module
  },
}
try {
  vm.runInThisContext(fs.readFileSync(entry, "utf8"), { filename: entry })
} finally {
  delete globalThis.__ModuleLoader__
}
const client = globalThis.__dshRemoteWorktreeClient

const ROUTE = "/dsh-remote-worktree/handoff"

// A toggle that fails before its cleanup leaves its poll running; the file clears every timer it
// started so one failed assertion cannot keep the process alive.
const timers = new Set()
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (...args) => {
  const timer = realSetInterval(...args)
  timers.add(timer)
  return timer
}
after(() => {
  for (const timer of timers) clearInterval(timer)
  timers.clear()
})

async function settle(times = 10) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function withGlobals(overrides, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(globalThis, key) ? globalThis[key] : undefined)
    globalThis[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
}

async function withClipboard(clipboard, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true })
  try {
    return await fn()
  } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved)
    else delete globalThis.navigator
  }
}

function buttonLabels(tree) {
  return findAll(tree, "button").map((button) => button.children[0])
}

function buttonNamed(tree, text) {
  return findAll(tree, "button").find((button) => button.children[0] === text)
}

function fakeFetch(answer) {
  const calls = []
  return {
    calls,
    impl: async (url, options) => {
      calls.push({ url, options })
      return answer
    },
  }
}

function makeHost(handler, listHandler) {
  const calls = []
  const lists = []
  const host = {
    calls,
    lists,
    call: async (action, sessionId, name) => {
      calls.push({ action, sessionId, name })
      return handler(action, sessionId, name)
    },
  }
  if (listHandler) {
    host.listCleanup = async () => {
      lists.push(1)
      return listHandler()
    }
  }
  return host
}

function makeCleanup(status, reason = null, extra = {}) {
  return {
    version: 1,
    sessionId: "s1",
    repository: "/work/demo",
    worktreePath: "/work/.dsh-worktrees/demo/0123456789ab",
    branch: "dsh/0123456789ab",
    sourceSessionId: "s1",
    machineId: "m1",
    status,
    reason,
    attempts: 1,
    updatedAt: 1,
    ...extra,
  }
}

function makeSettingsFile(overrides = {}) {
  return {
    version: 1,
    revision: overrides.revision ?? 3,
    global: {
      executionMode: "auto",
      sshAlias: "",
      submodules: false,
      baseBranch: "",
      archiveCleanup: true,
      quotaGiB: 0,
      localMirrorCleanup: false,
      localMirrorQuotaGiB: 0,
      ...(overrides.global ?? {}),
    },
    workspaces: overrides.workspaces ?? {},
  }
}

function makeSpace(extra = {}) {
  return {
    workspaceId: null,
    measuredAt: Date.UTC(2026, 0, 2, 3, 4, 0),
    quotaGiB: 0,
    quotaBytes: 0,
    quotaEnabled: false,
    localQuotaGiB: 0,
    localQuotaBytes: 0,
    localQuotaEnabled: false,
    overLocalQuota: false,
    localEnforcement: null,
    settingsScope: "global",
    records: [],
    groups: [],
    usedBytes: 0,
    usedLocalBytes: 0,
    remoteComplete: true,
    localComplete: true,
    complete: true,
    overQuota: false,
    counts: { total: 0, active: 0, archived: 0, pending: 0, retained: 0, blocked: 0, removed: 0, eligible: 0 },
    ...extra,
  }
}

function makePageHost(overrides = {}) {
  const events = { actions: [], lists: 0, reads: [], saves: [], spaces: [], quota: [] }
  const defaults = overrides.defaults ?? makeSettingsFile().global
  const host = {
    events,
    records: overrides.records ?? [],
    file: overrides.file ?? makeSettingsFile(),
    space: overrides.space ?? makeSpace(),
    workspaces: overrides.workspaces ?? [{ id: "w1", name: "Demo" }],
    defaults,
    resolved: overrides.resolved ?? {},
    call: async (action, sessionId, name) => {
      events.actions.push([action, sessionId, name])
      if (overrides.onCall) return overrides.onCall(action, sessionId, host)
      return { ok: true, state: { phase: "idle" } }
    },
    listCleanup: async () => {
      events.lists += 1
      if (overrides.onList) return overrides.onList(host)
      return { ok: true, records: host.records }
    },
    readSpace: async (workspaceId) => {
      events.spaces.push(workspaceId ?? null)
      if (overrides.onSpace) return overrides.onSpace(workspaceId, host)
      return { ok: true, snapshot: host.space }
    },
    readSettings: async (workspaceId) => {
      events.reads.push(workspaceId ?? null)
      if (overrides.onReadSettings) return overrides.onReadSettings(workspaceId, host)
      const payload = { ok: true, file: host.file, workspaces: host.workspaces, defaults: host.defaults }
      if (workspaceId) payload.resolved = { settings: host.resolved[workspaceId] ?? host.file.global, scope: "global" }
      return payload
    },
    saveSettings: async (body) => {
      events.saves.push(body)
      if (overrides.onSave) return overrides.onSave(body, host)
      return {
        ok: true,
        file: host.file,
        workspaces: host.workspaces,
        defaults: host.defaults,
        resolved: { settings: host.file.global, scope: body.scope === "workspace" ? "workspace" : "global" },
      }
    },
    enforceQuota: async (workspaceId) => {
      events.quota.push(workspaceId ?? null)
      if (overrides.onEnforceQuota) return overrides.onEnforceQuota(workspaceId, host)
      return { ok: true, result: {} }
    },
  }
  return host
}

function codedError(code, message = "failure") {
  const error = new Error(message)
  error.code = code
  return error
}

function fieldNode(tree, name) {
  return findAll(tree, "div").find((node) => node.props["data-remote-worktree-field"] === name)
}

function fieldInput(tree, name) {
  const field = fieldNode(tree, name)
  assert.ok(field, "the settings form has field " + name)
  return findAll(field, "input")[0] ?? findAll(field, "select")[0]
}

function pageRows(tree) {
  return findAll(tree, "div").filter((node) => node.props["data-remote-worktree-row"])
}

function rowNode(tree, sessionId) {
  return pageRows(tree).find((node) => node.props["data-remote-worktree-session"] === sessionId)
}

function rowActions(row) {
  return findAll(row, "button").map((button) => [button.props["data-remote-worktree-action"], button.children[0]])
}

function pageButton(tree, action) {
  return findAll(tree, "button").find((button) => button.props["data-remote-worktree-action"] === action)
}

function tabButton(tree, id) {
  return findAll(tree, "button").find((button) => button.props["data-remote-worktree-tab"] === id)
}

async function mountPage(host, props = {}) {
  const React = makeReact()
  const Page = client.createSettingsPage(React, host)
  const first = render(React, Page, props)
  const disposers = first.effects.map((effect) => effect())
  await settle()
  return {
    React,
    Page,
    props,
    first: first.tree,
    render: () => render(React, Page, props).tree,
    dispose: () => {
      for (const dispose of disposers) dispose?.()
    },
  }
}

function makeReact() {
  const hooks = []
  const effects = []
  let index = 0
  const same = (left, right) =>
    Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => v === right[i])
  return {
    effects,
    begin() {
      index = 0
      effects.length = 0
    },
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() }
    },
    useMemo(factory, deps) {
      const slot = index++
      const hook = hooks[slot]
      if (hook && same(hook.deps, deps)) return hook.value
      const value = factory()
      hooks[slot] = { deps, value }
      return value
    },
    useState(initial) {
      const slot = index++
      const hook = hooks[slot] ?? (hooks[slot] = { value: initial })
      return [
        hook.value,
        (next) => {
          hook.value = typeof next === "function" ? next(hook.value) : next
        },
      ]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const slot = index++
      hooks[slot] = { subscribe, getSnapshot }
      return getSnapshot()
    },
    useEffect(fn) {
      effects.push(fn)
    },
  }
}

function render(React, component, props) {
  React.begin()
  const tree = component(props)
  return { tree, effects: [...React.effects] }
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function findAll(tree, type) {
  const found = []
  walk(tree, (node) => {
    if (node.type === type) found.push(node)
  })
  return found
}

function labelOf(tree) {
  const label = findAll(tree, "span").find((span) => span.props.key === "label")
  return label ? label.children[0] : undefined
}

function cleanupRows(tree) {
  return findAll(tree, "div").filter((node) => node.props["data-remote-worktree-cleanup-row"])
}

function treeText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (!node || typeof node !== "object") return ""
  return (node.children ?? []).map(treeText).join(" ")
}

test("the client entry registers its New Session option and its Session header entry", () => {
  assert.equal(registered.id, "dsh-remote-worktree")
  const React = makeReact()
  const module = registered.factory(() => React)
  assert.deepEqual(module.inject, ["slots", "conversation", "locale"])
  const owners = []
  const slots = []
  const ctx = {
    conversation: { blocks: makeBlocks() },
    slots: {
      inject(owner, register) {
        owners.push(owner)
        return register()
      },
      register(spec, component) {
        slots.push({ spec, component })
        return () => undefined
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(owners, [
    "conversation.hero.options",
    "conversation.input.dock",
    "conversation.session.header.actions",
    "settings.section",
  ])
  assert.deepEqual(
    slots.map((slot) => [slot.spec.name, slot.spec.id]),
    [
      ["conversation.hero.options", "remote-worktree.option"],
      ["conversation.input.dock", "remote-worktree.progress"],
      ["conversation.session.header.actions", "remote-worktree.status"],
      ["settings.section", "remote-worktree"],
    ],
  )
  assert.deepEqual(slots.map((slot) => slot.spec.order), [undefined, 5, 45, 60])
  assert.equal(typeof slots[3].spec.label, "function")
  for (const slot of slots) assert.equal(typeof slot.component, "function")
})

test("callHost reads state with GET and posts actions to the route the carrier serves", async () => {
  const answer = { ok: true, state: { phase: "idle" } }
  const desktop = fakeFetch({ status: 200, json: async () => answer })
  const fromDesktop = await withGlobals(
    { location: { protocol: "dsh-app:" }, fetch: desktop.impl },
    () => client.callHost("state", "s1"),
  )
  assert.equal(desktop.calls[0].url, "/api" + ROUTE + "?sessionId=s1")
  assert.equal(desktop.calls[0].options.method, "GET")
  assert.equal(desktop.calls[0].options.body, undefined)
  assert.deepEqual(fromDesktop, answer)
  await withGlobals({ location: { protocol: "dsh-app:" }, fetch: desktop.impl }, () =>
    client.callHost("arm", "s1", "x"),
  )
  assert.equal(desktop.calls[1].url, "/api" + ROUTE)
  assert.equal(desktop.calls[1].options.method, "POST")
  assert.deepEqual(JSON.parse(desktop.calls[1].options.body), { action: "arm", sessionId: "s1", name: "x" })

  const prefixed = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ document: { baseURI: "http://127.0.0.1:5106/harness/" }, fetch: prefixed.impl }, () =>
    client.callHost("arm", "s1", "x"),
  )
  assert.equal(prefixed.calls[0].url, "/harness/dsh-remote-worktree/handoff")
  assert.deepEqual(JSON.parse(prefixed.calls[0].options.body), { action: "arm", sessionId: "s1", name: "x" })

  const plain = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ fetch: plain.impl }, () => client.callHost("state", "s1"))
  assert.equal(plain.calls[0].url, ROUTE + "?sessionId=s1")
  assert.equal(plain.calls[0].options.method, "GET")

  const file = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ document: { baseURI: "file:///tmp/index.html" }, fetch: file.impl }, () =>
    client.callHost("state", "s1"),
  )
  assert.equal(file.calls[0].url, ROUTE + "?sessionId=s1")
  assert.equal(file.calls[0].options.method, "GET")

  const encoded = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ fetch: encoded.impl }, () => client.callHost("state", "s 1/2"))
  assert.equal(encoded.calls[0].url, ROUTE + "?sessionId=s%201%2F2")
})

test("callHost refuses an answer that is no handoff answer", async () => {
  const broken = fakeFetch({ status: 500, json: async () => ({}) })
  await assert.rejects(
    () => withGlobals({ fetch: broken.impl }, () => client.callHost("state", "s1")),
    /The Host answered HTTP 500 without a handoff answer\./,
  )
  const unreadable = fakeFetch({
    status: 502,
    json: async () => {
      throw new Error("not json")
    },
  })
  await assert.rejects(
    () => withGlobals({ fetch: unreadable.impl }, () => client.callHost("state", "s1")),
    /The Host answered HTTP 502 without a handoff answer\./,
  )
})

test("the controller keeps one snapshot object while nothing changes", async () => {
  const host = makeHost(() => ({ ok: true, state: { phase: "armed", name: "x" } }))
  const controller = client.createHandoffController(host, "s1")
  const first = controller.get()
  assert.equal(controller.get(), first)
  let notified = 0
  const unsubscribe = controller.subscribe(() => {
    notified += 1
  })
  await controller.run("state")
  const second = controller.get()
  assert.notEqual(second, first)
  assert.equal(second.state.phase, "armed")
  assert.equal(notified, 1)
  await controller.run("state")
  assert.equal(controller.get(), second)
  assert.equal(notified, 1)
  unsubscribe()
  await controller.run("state")
  assert.equal(notified, 1)
})

test("the controller runs one action at a time", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  const host = makeHost(() => held.then(() => ({ ok: true, state: { phase: "armed" } })))
  const controller = client.createHandoffController(host, "s1")
  const first = controller.run("arm", "x")
  const second = controller.run("arm", "y")
  assert.equal(first, second)
  assert.equal(host.calls.length, 1)
  const poll = controller.run("state")
  assert.equal(poll, first)
  open()
  await first
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].name, "x")
})

test("an action requested during a poll runs after it", async () => {
  const host = makeHost(async (action) => ({
    ok: true,
    state: { phase: action === "arm" ? "armed" : "idle" },
  }))
  const controller = client.createHandoffController(host, "s1")
  const poll = controller.run("state")
  const action = controller.run("arm", "x")
  assert.notEqual(action, poll)
  await Promise.all([poll, action])
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "arm"],
  )
  assert.equal(controller.get().state.phase, "armed")
})

test("a refusal and a transport failure both reach the snapshot", async () => {
  const refused = client.createHandoffController(makeHost(() => ({ ok: false, error: "nope" })), "s1")
  await refused.run("arm", "x")
  assert.equal(refused.get().error, "nope")
  assert.equal(refused.get().busy, false)

  const broken = client.createHandoffController(
    {
      call: async () => {
        throw new Error("network down")
      },
    },
    "s1",
  )
  const answer = await broken.run("state")
  assert.deepEqual(answer, { ok: false, error: "network down" })
  assert.equal(broken.get().error, "network down")
})

test("a transport failure is cleared by the next successful state poll", async () => {
  let mode = "ok"
  const state = { phase: "armed", name: "x" }
  const host = makeHost(() => {
    if (mode === "throw") throw new Error("network down")
    return { ok: true, state, cleanup: null }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  mode = "throw"
  await controller.run("state")
  const failed = controller.get()
  assert.equal(failed.error, "network down")
  assert.equal(failed.state.phase, "armed")
  mode = "ok"
  await controller.run("state")
  const recovered = controller.get()
  assert.equal(recovered.error, null)
  assert.equal(recovered.state.phase, "armed")
  assert.notEqual(recovered, failed)
  // The recovered snapshot is stable again while the poll returns the same state.
  await controller.run("state")
  assert.equal(controller.get(), recovered)
})

test("a transport failure of an action is cleared by the next successful state poll", async () => {
  let mode = "ok"
  const state = { phase: "armed", name: "x" }
  const host = makeHost(() => {
    if (mode === "throw") throw new Error("network down")
    return { ok: true, state, cleanup: null }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  mode = "throw"
  await controller.run("arm", "x")
  assert.equal(controller.get().error, "network down")
  assert.equal(controller.get().busy, false)
  mode = "ok"
  await controller.run("state")
  assert.equal(controller.get().error, null)
  assert.equal(controller.get().state.phase, "armed")
})

test("an explicit refusal stays readable across repeated identical state polls", async () => {
  let mode = "ok"
  const state = { phase: "failed", error: { code: "X", message: "m" } }
  const cleanup = makeCleanup("retained", { code: "K", message: "kept" })
  const host = makeHost(() => (mode === "refuse" ? { ok: false, error: "refused" } : { ok: true, state, cleanup }))
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  mode = "refuse"
  await controller.run("state")
  assert.equal(controller.get().error, "refused")
  mode = "ok"
  const refused = controller.get()
  await controller.run("state")
  await controller.run("state")
  assert.equal(controller.get(), refused)
  assert.equal(controller.get().error, "refused")
  assert.equal(controller.get().state.phase, "failed")
})

test("a failed action keeps its refusal through later state polls", async () => {
  let cleanup = makeCleanup("pending")
  const host = makeHost((action) => {
    if (action === "cleanup") {
      cleanup = makeCleanup("retained", { code: "WORKTREE_DIRTY", message: "dirty worktree" })
      return { ok: false, error: "dirty worktree", state: { phase: "idle" }, cleanup }
    }
    return { ok: true, state: { phase: "idle" }, cleanup }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  await controller.run("cleanup")
  assert.equal(controller.get().error, "dirty worktree")
  const refused = controller.get()
  await controller.run("state")
  await controller.run("state")
  assert.equal(controller.get(), refused)
  assert.equal(controller.get().error, "dirty worktree")
  assert.equal(controller.get().cleanup.status, "retained")
})

test("the New Session option arms the handoff when it is checked", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => ({
    ok: true,
    remoteBound: true,
    state: { phase: action === "arm" ? "armed" : "idle", name: null },
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  assert.equal(first.tree, null)
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-option"], "idle")
  const box = findAll(second.tree, "input")[0]
  assert.equal(box.props.type, "checkbox")
  assert.equal(box.props.checked, false)
  assert.equal(box.props.disabled, false)
  assert.equal(labelOf(second.tree), "New worktree")
  box.props.onChange({ target: { checked: true } })
  await settle()
  // The option sends no name: the tree is named by the Session identity.
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId, call.name]),
    [
      ["state", "s1", undefined],
      ["arm", "s1", undefined],
    ],
  )
  const third = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(third.tree, "input")[0].props.checked, true)
  assert.deepEqual(findAll(third.tree, "button"), [])
  for (const cleanup of cleanups) cleanup?.()
})

test("the New Session option disarms the handoff when it is unchecked", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => ({
    ok: true,
    remoteBound: true,
    state: { phase: action === "arm" ? "armed" : "idle" },
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  assert.equal(first.tree, null)
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  await settle()
  const armed = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(armed.tree, "input")[0].props.checked, true)
  findAll(armed.tree, "input")[0].props.onChange({ target: { checked: false } })
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "arm", "disarm"],
  )
  const disarmed = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(disarmed.tree, "input")[0].props.checked, false)
  for (const cleanup of cleanups) cleanup?.()
})

test("a discarded handoff can be armed again from the option", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => ({
    ok: true,
    remoteBound: true,
    state: { phase: action === "arm" ? "armed" : "cancelled" },
  }))
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const discarded = render(React, Option, { sessionId: "s1" })
  assert.equal(discarded.tree.props["data-remote-worktree-option"], "cancelled")
  const phase = findAll(discarded.tree, "span").find((span) => span.props.key === "phase")
  assert.equal(phase.children[0], "Discarded")
  assert.deepEqual(findAll(discarded.tree, "button"), [])
  const box = findAll(discarded.tree, "input")[0]
  assert.equal(box.props.checked, false)
  assert.equal(box.props.disabled, false)
  box.props.onChange({ target: { checked: true } })
  // The fresh arm blocks the composer before it travels and releases it when the arm settles.
  assert.deepEqual(blocks.calls, [["s1", { reason: "Preparing the remote worktree for this Session." }]])
  await settle()
  assert.deepEqual(blocks.calls[1], ["s1", undefined])
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId]),
    [
      ["state", "s1"],
      ["arm", "s1"],
    ],
  )
  const rearmed = render(React, Option, { sessionId: "s1" })
  assert.equal(rearmed.tree.props["data-remote-worktree-option"], "armed")
  assert.equal(findAll(rearmed.tree, "input")[0].props.checked, true)
  assert.equal(findAll(rearmed.tree, "input")[0].props.disabled, false)
  for (const cleanup of cleanups) cleanup?.()
})

test("the option leaves settling a held message to the input dock", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "failed", error: { code: "X", message: "m" } },
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-option"], "failed")
  // A handoff that already started can only be settled, never disarmed.
  assert.equal(findAll(second.tree, "input")[0].props.disabled, true)
  // The settling actions and the failure are on the input dock card, not duplicated here.
  assert.deepEqual(findAll(second.tree, "button"), [])
  assert.equal(
    findAll(second.tree, "span").find((span) => span.props.title === "m"),
    undefined,
  )
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the option shows no action while a transfer runs", async () => {
  const React = makeReact()
  const Option = client.createOption(
    React,
    makeHost(async () => ({ ok: true, state: { phase: "holding" } })),
    makeBlocks(),
  )
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-option"], "holding")
  assert.equal(findAll(second.tree, "input")[0].props.disabled, true)
  assert.deepEqual(findAll(second.tree, "button"), [])
  const phase = findAll(second.tree, "span").find((span) => span.props.key === "phase")
  assert.equal(phase.children[0], "Transferring")
  for (const cleanup of cleanups) cleanup?.()
})

test("the option reports a refusal", async () => {
  const React = makeReact()
  const host = makeHost(async (action) =>
    action === "state"
      ? { ok: true, state: { phase: "idle" }, remoteBound: true }
      : { ok: false, error: "refused" },
  )
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const ready = render(React, Option, { sessionId: "s1" })
  findAll(ready.tree, "input")[0].props.onChange({ target: { checked: true } })
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  const error = findAll(second.tree, "span").find((span) => span.props.title === "refused")
  assert.ok(error, "the refusal is shown")
  assert.equal(error.children[0], "refused")
  assert.equal(findAll(second.tree, "input")[0].props.checked, false)
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "arm"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the option renders nothing without a Session", () => {
  const React = makeReact()
  const Option = client.createOption(React, makeHost(async () => ({ ok: true, state: {} })))
  const first = render(React, Option, {})
  assert.equal(first.tree, null)
  assert.deepEqual(
    first.effects.map((effect) => effect()),
    [undefined],
  )
})

test("the Session header shows nothing without a handoff", async () => {
  const React = makeReact()
  const Status = client.createStatus(React, makeHost(async () => ({ ok: true, state: { phase: "idle" } })))
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header leaves a held handoff and its actions to the input dock", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "failed", error: { code: "X", message: "m" } },
  }))
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree, null)
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header hides a refusal that has no cleanup content", async () => {
  const React = makeReact()
  const Status = client.createStatus(React, makeHost(async () => ({ ok: false, error: "refused" })))
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header shows the complete refusal beside cleanup content instead of clipping it", async () => {
  const React = makeReact()
  const message = "The submodules could not be initialized.\n" + "hypolymodels: missing LFS object. ".repeat(20)
  const host = makeHost(async (action) => {
    if (action === "cleanup") throw new Error(message)
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: "dirty worktree" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const offered = render(React, Status, { sessionId: "s1" }).tree
  buttonNamed(offered, "Retry cleanup").props.onClick()
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  const error = findAll(second.tree, "span").find((span) => span.props.title === message)
  assert.ok(error, "the refusal is shown")
  assert.equal(error.children[0], message)
  assert.equal(error.props.style.whiteSpace, "pre-wrap")
  assert.equal(error.props.style.overflowWrap, "anywhere")
  assert.equal(error.props.style.overflowY, "auto")
  assert.equal(second.tree.props.style.flexWrap, "wrap")
  for (const cleanup of cleanups) cleanup?.()
})

test("the input dock card renders the Host's four preparation stages while holding", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: {
      phase: "holding",
      progress: {
        attempt: 1,
        stages: [
          { stage: "prepare", state: "done", startedAt: 1, endedAt: 2 },
          { stage: "checkout", state: "running", startedAt: 2, endedAt: null },
          { stage: "submodules", state: "pending", startedAt: null, endedAt: null },
          { stage: "bind", state: "pending", startedAt: null, endedAt: null },
        ],
        current: "checkout",
        failedStage: null,
        error: null,
      },
      attemptHistory: [],
    },
  }))
  const Dock = client.createProgress(React, host)
  const first = render(React, Dock, { sessionId: "s1" })
  assert.equal(first.tree, null)
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const tree = render(React, Dock, { sessionId: "s1" }).tree
  assert.equal(tree.props["data-remote-worktree-progress"], "holding")
  const card = findAll(tree, "section")[0]
  assert.equal(card.props["aria-label"], "Preparing the remote worktree")
  assert.equal(card.props["aria-busy"], true)
  const steps = findAll(tree, "li").filter((li) => li.props["data-remote-worktree-step"])
  assert.deepEqual(
    steps.map((li) => [li.props["data-remote-worktree-step"], li.props["data-state"]]),
    [
      ["prepare", "done"],
      ["checkout", "running"],
      ["submodules", "pending"],
      ["bind", "pending"],
    ],
  )
  assert.equal(steps[1].props["data-remote-worktree-current"], "true")
  assert.equal(steps[1].props["aria-current"], "step")
  assert.equal(steps[0].props["data-remote-worktree-current"], undefined)
  assert.deepEqual(buttonLabels(tree), [])
  for (const text of [
    "Preparing the remote worktree",
    "Prepare remote worktree",
    "Fetch / check out files",
    "Initialize submodules",
    "Bind Session",
    "Done",
    "In progress",
    "Waiting",
  ]) {
    assert.ok(treeText(tree).includes(text), "the card shows " + text)
  }
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the input dock card renders skipped stages in a neutered state with their reason", async () => {
  const cases = [
    ["disabled", "Submodules disabled"],
    ["already-created", "Already created"],
  ]
  for (const [reason, label] of cases) {
    const React = makeReact()
    const host = makeHost(async () => ({
      ok: true,
      state: {
        phase: "holding",
        progress: {
          attempt: 1,
          stages: [
            { stage: "prepare", state: "done", startedAt: 1, endedAt: 2 },
            { stage: "checkout", state: "running", startedAt: 2, endedAt: null },
            { stage: "submodules", state: "skipped", reason, startedAt: null, endedAt: null },
            { stage: "bind", state: "pending", startedAt: null, endedAt: null },
          ],
          current: "checkout",
        },
      },
    }))
    const Dock = client.createProgress(React, host)
    const first = render(React, Dock, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const tree = render(React, Dock, { sessionId: "s1" }).tree
    const skipped = findAll(tree, "li").find((li) => li.props["data-remote-worktree-step"] === "submodules")
    assert.equal(skipped.props["data-state"], "skipped")
    assert.equal(skipped.props["data-remote-worktree-step-reason"], reason)
    assert.equal(skipped.props.style.fontStyle, "italic")
    assert.equal(skipped.props.style.opacity, 0.55)
    const done = findAll(tree, "li").find((li) => li.props["data-remote-worktree-step"] === "prepare")
    assert.equal(done.props.style.fontStyle, undefined)
    assert.ok(treeText(skipped).includes(label), "the skipped stage explains " + label)
    assert.equal(treeText(skipped).includes("Skipped"), false)
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the failed input dock card shows the complete error, attempt history, and settling actions", async () => {
  const React = makeReact()
  const message = "The submodules could not be initialized.\n" + "hypolymodels: missing LFS object. ".repeat(20)
  const long = "remote checkout timed out after 120s: " + "retry detail ".repeat(30)
  const host = makeHost(async () => ({
    ok: true,
    state: {
      phase: "failed",
      progress: {
        attempt: 2,
        stages: [
          { stage: "prepare", state: "done", startedAt: 1, endedAt: 2 },
          { stage: "checkout", state: "failed", startedAt: 2, endedAt: 3 },
          { stage: "submodules", state: "pending", startedAt: null, endedAt: null },
          { stage: "bind", state: "pending", startedAt: null, endedAt: null },
        ],
        current: "checkout",
        failedStage: "checkout",
        error: { code: "CHECKOUT_FAILED", message },
      },
      attemptHistory: [
        {
          attempt: 1,
          startedAt: 1,
          endedAt: 2,
          outcome: "failed",
          failedStage: "prepare",
          error: { code: "LOCK_FAILED", message: "the lock was held" },
        },
        { attempt: 2, startedAt: 3, endedAt: 4, outcome: "failed", failedStage: "checkout", error: long },
      ],
    },
  }))
  const Dock = client.createProgress(React, host)
  const first = render(React, Dock, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const tree = render(React, Dock, { sessionId: "s1" }).tree
  assert.equal(tree.props["data-remote-worktree-progress"], "failed")
  const card = findAll(tree, "section")[0]
  assert.equal(card.props["aria-label"], "Could not prepare the remote worktree")
  assert.equal(card.props["aria-busy"], false)
  const failedStage = findAll(tree, "li").find((li) => li.props["data-remote-worktree-step"] === "checkout")
  assert.equal(failedStage.props["data-state"], "failed")
  const reason = findAll(tree, "span").find((span) => span.props.key === "reason")
  assert.ok(reason, "the preparation failure is shown")
  assert.equal(reason.children[0], message)
  assert.equal(reason.props.style.whiteSpace, "pre-wrap")
  assert.equal(reason.props.style.overflowWrap, "anywhere")
  assert.equal(reason.props.style.overflowY, "auto")
  const rows = findAll(tree, "li").filter((li) => li.props["data-remote-worktree-history-attempt"])
  assert.deepEqual(
    rows.map((li) => [li.props["data-remote-worktree-history-attempt"], li.props["data-remote-worktree-history-outcome"]]),
    [
      ["1", "failed"],
      ["2", "failed"],
    ],
  )
  assert.equal(rows[1].props["data-remote-worktree-history-current"], "true")
  assert.equal(rows[0].props["data-remote-worktree-history-current"], undefined)
  assert.ok(treeText(rows[0]).includes("#1"))
  assert.ok(treeText(rows[0]).includes("Prepare remote worktree"))
  assert.ok(treeText(rows[0]).includes("the lock was held"))
  assert.ok(treeText(rows[1]).includes("Fetch / check out files"))
  const summary = findAll(rows[1], "span").find((span) =>
    Object.prototype.hasOwnProperty.call(span.props, "data-remote-worktree-history-error"),
  )
  assert.ok(summary.children[0].endsWith("…"))
  assert.ok(summary.children[0].length <= 160)
  assert.equal(summary.props.title, long)
  assert.deepEqual(buttonLabels(tree), ["Retry", "Discard"])
  findAll(tree, "button")[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "retry"],
  )
  const afterRetry = render(React, Dock, { sessionId: "s1" }).tree
  findAll(afterRetry, "button")[1].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "retry", "cancel"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the blocked and aborted cards show their error and settling actions while other phases render nothing", async () => {
  for (const phase of ["blocked", "aborted"]) {
    const React = makeReact()
    const host = makeHost(async () => ({
      ok: true,
      state: {
        phase,
        progress: {
          attempt: 3,
          stages: [
            { stage: "prepare", state: "failed", startedAt: 1, endedAt: 2 },
            { stage: "checkout", state: "pending", startedAt: null, endedAt: null },
            { stage: "submodules", state: "pending", startedAt: null, endedAt: null },
            { stage: "bind", state: "pending", startedAt: null, endedAt: null },
          ],
          current: "prepare",
          failedStage: "prepare",
          error: "the base branch refused the lock",
        },
        attemptHistory: [],
      },
    }))
    const Dock = client.createProgress(React, host)
    const first = render(React, Dock, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const tree = render(React, Dock, { sessionId: "s1" }).tree
    assert.equal(tree.props["data-remote-worktree-progress"], phase)
    const card = findAll(tree, "section")[0]
    assert.equal(
      card.props["aria-label"],
      phase === "blocked" ? "Remote worktree preparation blocked" : "Remote worktree preparation aborted",
    )
    assert.equal(card.props["aria-busy"], false)
    const reason = findAll(tree, "span").find((span) => span.props.key === "reason")
    assert.equal(reason.children[0], "the base branch refused the lock")
    assert.deepEqual(buttonLabels(tree), ["Retry", "Discard"])
    for (const cleanup of cleanups) cleanup?.()
  }
  const hidden = [
    ["idle", { attempt: 1, stages: [{ stage: "prepare", state: "done", startedAt: 1, endedAt: 2 }] }],
    ["armed", { attempt: 1, stages: [{ stage: "prepare", state: "pending", startedAt: null, endedAt: null }] }],
    ["delivered", { attempt: 1, stages: [{ stage: "prepare", state: "done", startedAt: 1, endedAt: 2 }] }],
    ["cancelled", { attempt: 1, stages: [{ stage: "prepare", state: "pending", startedAt: null, endedAt: null }] }],
  ]
  for (const [phase, progress] of hidden) {
    const React = makeReact()
    const host = makeHost(async () => ({ ok: true, state: { phase, progress } }))
    const Dock = client.createProgress(React, host)
    const first = render(React, Dock, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    assert.equal(render(React, Dock, { sessionId: "s1" }).tree, null, phase + " renders no card")
    for (const cleanup of cleanups) cleanup?.()
  }
  for (const phase of ["holding", "failed", "blocked", "aborted"]) {
    const React = makeReact()
    const host = makeHost(async () => ({ ok: true, state: { phase } }))
    const Dock = client.createProgress(React, host)
    const first = render(React, Dock, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    assert.equal(
      render(React, Dock, { sessionId: "s1" }).tree,
      null,
      phase + " without a progress snapshot renders no card",
    )
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the input dock owns settling actions and errors so the option and header do not repeat them", async () => {
  const state = {
    phase: "failed",
    error: { code: "HOLD_FAILED", message: "hold failed" },
    progress: {
      attempt: 1,
      stages: [
        { stage: "prepare", state: "failed", startedAt: 1, endedAt: 2 },
        { stage: "checkout", state: "pending", startedAt: null, endedAt: null },
        { stage: "submodules", state: "pending", startedAt: null, endedAt: null },
        { stage: "bind", state: "pending", startedAt: null, endedAt: null },
      ],
      current: "prepare",
      failedStage: "prepare",
      error: { code: "HOLD_FAILED", message: "hold failed" },
    },
  }
  const host = makeHost(async () => ({ ok: true, state }))
  const React = makeReact()
  const Option = client.createOption(React, host, makeBlocks())
  const Status = client.createStatus(React, host)
  const Dock = client.createProgress(React, host)
  for (const [name, Component] of [["option", Option], ["header", Status]]) {
    const first = render(React, Component, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const tree = render(React, Component, { sessionId: "s1" }).tree
    if (name === "option") {
      assert.equal(tree.props["data-remote-worktree-option"], "failed")
      assert.equal(findAll(tree, "input")[0].props.disabled, true)
      assert.deepEqual(findAll(tree, "button"), [])
      assert.equal(
        findAll(tree, "span").find((span) => span.props.key === "error" || span.props.key === "reason"),
        undefined,
      )
    } else {
      assert.equal(tree, null)
    }
    for (const cleanup of cleanups) cleanup?.()
  }
  const dockFirst = render(React, Dock, { sessionId: "s1" })
  const dockCleanups = dockFirst.effects.map((effect) => effect())
  await settle()
  const dockTree = render(React, Dock, { sessionId: "s1" }).tree
  assert.deepEqual(buttonLabels(dockTree), ["Retry", "Discard"])
  findAll(dockTree, "button")[0].props.onClick()
  await settle()
  assert.ok(host.calls.some((call) => call.action === "retry"))
  for (const cleanup of dockCleanups) cleanup?.()
})

function makeBlocks() {
  const calls = []
  return {
    calls,
    set(sessionId, block) {
      calls.push([sessionId, block])
    },
  }
}

test("the option blocks the composer while the arm travels and releases it when it settles", async () => {
  const React = makeReact()
  let open
  const travelling = new Promise((resolve) => {
    open = resolve
  })
  const host = makeHost(async (action) => {
    if (action === "arm") await travelling
    return { ok: true, remoteBound: true, state: { phase: action === "arm" ? "armed" : "idle" } }
  })
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  // The composer is blocked before the arm reaches the Host, so the first message cannot overtake it.
  assert.deepEqual(blocks.calls, [["s1", { reason: "Preparing the remote worktree for this Session." }]])
  assert.equal(findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.checked, true)
  open()
  await settle()
  assert.deepEqual(blocks.calls[1], ["s1", undefined])
  for (const cleanup of cleanups) cleanup?.()
})

test("the option releases the composer when the arm fails", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "state") return { ok: true, state: { phase: "idle" }, remoteBound: true }
    throw new Error("network down")
  })
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  await settle()
  assert.deepEqual(blocks.calls[1], ["s1", undefined])
  const after = render(React, Option, { sessionId: "s1" })
  const box = findAll(after.tree, "input")[0]
  assert.equal(box.props.disabled, false)
  assert.equal(box.props.checked, false)
  const error = findAll(after.tree, "span").find((span) => span.props.title === "network down")
  assert.ok(error, "the failure is shown")
  for (const cleanup of cleanups) cleanup?.()
})

test("the option cannot request a worktree when the composer cannot be blocked", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({ ok: true, state: { phase: "armed" }, remoteBound: true }))
  const Option = client.createOption(React, host, undefined)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  const box = findAll(second.tree, "input")[0]
  assert.equal(box.props.disabled, true)
  const note = findAll(second.tree, "span").find((span) => span.props.key === "note")
  assert.ok(note, "the missing block registry is reported")
  box.props.onChange({ target: { checked: true } })
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("a refusal stays readable while the state keeps polling", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "arm") return { ok: false, error: "refused" }
    return { ok: true, state: { phase: "idle" }, remoteBound: true }
  })
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  let poll = null
  let cleanups = []
  await withGlobals(
    {
      setInterval: (fn) => {
        poll = fn
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const rendered = render(React, Option, { sessionId: "s1" })
      cleanups = rendered.effects.map((effect) => effect())
    },
  )
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  await settle()
  const refused = render(React, Option, { sessionId: "s1" })
  assert.ok(findAll(refused.tree, "span").find((span) => span.props.title === "refused"))
  // A poll that reports the same phase must not wipe the refusal the user still has to read.
  poll()
  await settle()
  const polled = render(React, Option, { sessionId: "s1" })
  assert.ok(findAll(polled.tree, "span").find((span) => span.props.title === "refused"))
  // A new action clears it.
  findAll(polled.tree, "input")[0].props.onChange({ target: { checked: false } })
  await settle()
  const cleared = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(cleared.tree, "span").find((span) => span.props.title === "refused"), undefined)
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header shows an archive warning without offering a retry", async () => {
  const React = makeReact()
  const Status = client.createStatus(
    React,
    makeHost(async () => ({
      ok: true,
      state: {
        phase: "delivered",
        archiveError: { code: "ARCHIVE_FAILED", message: "the workspace refused the archive" },
      },
    })),
  )
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "delivered")
  assert.deepEqual(findAll(second.tree, "button"), [])
  const warning = findAll(second.tree, "span").find((span) => span.props.key === "archive")
  assert.ok(warning, "the archive warning is shown")
  assert.equal(warning.children[0], "the workspace refused the archive")
  for (const cleanup of cleanups) cleanup?.()
})

test("callHost posts cleanup and dismiss with only the Session identity", async () => {
  const answer = { ok: true, state: { phase: "idle" }, cleanup: null }
  const fake = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ fetch: fake.impl }, async () => {
    await client.callHost("cleanup", "s1")
    await client.callHost("dismiss", "s1")
  })
  assert.deepEqual(
    fake.calls.map((call) => call.url),
    [ROUTE, ROUTE],
  )
  assert.deepEqual(
    fake.calls.map((call) => JSON.parse(call.options.body)),
    [
      { action: "cleanup", sessionId: "s1" },
      { action: "dismiss", sessionId: "s1" },
    ],
  )
})

test("the controller carries the cleanup record and keeps the snapshot while it is unchanged", async () => {
  const record = makeCleanup("pending", { code: "CLEANUP_PENDING", message: "The remote host is unreachable." })
  const host = makeHost(async () => ({ ok: true, state: { phase: "idle" }, cleanup: record }))
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  const first = controller.get()
  assert.deepEqual(first.cleanup, record)
  await controller.run("state")
  assert.equal(controller.get(), first)
})

test("cleanup pending, retained, and blocked each offer retry cleanup, dismiss, and permanent keep", async () => {
  const cases = [
    ["pending", "Cleanup pending"],
    ["retained", "Worktree kept"],
    ["blocked", "Cleanup blocked"],
  ]
  for (const [status, label] of cases) {
    const React = makeReact()
    const host = makeHost(async () => ({
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup(status, { code: "STILL_THERE", message: "worktree still present" }),
    }))
    const Status = client.createStatus(React, host)
    const first = render(React, Status, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const second = render(React, Status, { sessionId: "s1" })
    assert.equal(second.tree.props["data-remote-worktree"], "idle")
    assert.equal(second.tree.props["data-remote-worktree-cleanup"], status)
    const statusSpan = findAll(second.tree, "span").find((span) => span.props.key === "cleanup-status")
    assert.equal(statusSpan.children[0], label)
    assert.deepEqual(
      findAll(second.tree, "button").map((button) => button.children[0]),
      ["Retry cleanup", "Dismiss", "Keep permanently"],
    )
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the Session header shows a cleanup reason without a handoff", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "idle" },
    cleanup: makeCleanup("retained", {
      code: "WORKTREE_DIRTY",
      message: "The worktree has uncommitted changes; it was left in place.",
    }),
  }))
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "idle")
  assert.equal(second.tree.props["data-remote-worktree-cleanup"], "retained")
  const reason = findAll(second.tree, "span").find((span) => span.props.key === "cleanup-reason")
  assert.equal(reason.children[0], "The worktree has uncommitted changes; it was left in place.")
  assert.ok(reason.props.title, "the cleanup reason keeps its full text")
  assert.deepEqual(
    findAll(second.tree, "button").map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("Retry cleanup sends the cleanup action and a cleared result leaves only the restore action", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "cleanup") return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
    return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("pending") }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  findAll(second.tree, "button")[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId, call.name]),
    [
      ["state", "s1", undefined],
      ["cleanup", "s1", undefined],
    ],
  )
  const third = render(React, Status, { sessionId: "s1" })
  assert.equal(third.tree.props["data-remote-worktree-cleanup"], "removed")
  const statusSpan = findAll(third.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(statusSpan.children[0], "Worktree cleared")
  assert.deepEqual(
    findAll(third.tree, "button").map((button) => button.children[0]),
    ["Restore worktree"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("a removed cleanup offers only the explicit restore action", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({ ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }))
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-cleanup"], "removed")
  assert.deepEqual(
    findAll(second.tree, "button").map((button) => button.children[0]),
    ["Restore worktree"],
  )
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("Restore worktree sends the restore action and a retained result offers cleanup again", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "restore") {
      return {
        ok: true,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", {
          code: "WORKTREE_RESTORED",
          message: "The remote worktree was restored from its recorded ownership records and is retained; run cleanup again to remove it later.",
        }),
      }
    }
    return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Restore worktree"],
  )
  buttons[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId, call.name]),
    [
      ["state", "s1", undefined],
      ["restore", "s1", undefined],
    ],
  )
  const third = render(React, Status, { sessionId: "s1" })
  assert.equal(third.tree.props["data-remote-worktree-cleanup"], "retained")
  assert.deepEqual(
    findAll(third.tree, "button").map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("Dismiss clears the cleanup notice without requesting a cleanup", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "dismiss") return { ok: true, state: { phase: "idle" }, cleanup: null }
    if (action === "cleanup") return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "KEPT", message: "kept" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  buttons[1].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "dismiss"],
  )
  assert.equal(host.calls.some((call) => call.action === "cleanup"), false)
  assert.equal(render(React, Status, { sessionId: "s1" }).tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("cleanup status coexists with a held handoff without mixing actions", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "cleanup") {
      return {
        ok: true,
        state: { phase: "failed", error: { code: "X", message: "hold failed" } },
        cleanup: makeCleanup("removed"),
      }
    }
    return {
      ok: true,
      state: { phase: "failed", error: { code: "X", message: "hold failed" } },
      cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: "dirty worktree" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "failed")
  assert.equal(second.tree.props["data-remote-worktree-cleanup"], "retained")
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  buttons[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cleanup"],
  )
  const third = render(React, Status, { sessionId: "s1" })
  assert.equal(third.tree.props["data-remote-worktree"], "failed")
  assert.equal(third.tree.props["data-remote-worktree-cleanup"], "removed")
  assert.deepEqual(
    findAll(third.tree, "button").map((button) => button.children[0]),
    ["Restore worktree"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("cleanup actions run one at a time", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  const host = makeHost(async (action) => {
    if (action === "cleanup") {
      await held
      return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
    }
    if (action === "dismiss") return { ok: true, state: { phase: "idle" }, cleanup: null }
    return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("pending") }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  const cleanup = controller.run("cleanup")
  const again = controller.run("cleanup")
  const dismiss = controller.run("dismiss")
  const poll = controller.run("state")
  assert.equal(again, cleanup)
  assert.equal(dismiss, cleanup)
  assert.equal(poll, cleanup)
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cleanup"],
  )
  open()
  await cleanup
  assert.equal(controller.get().cleanup.status, "removed")
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cleanup"],
  )
})

test("a cleanup refusal stays readable while the state keeps polling", async () => {
  const React = makeReact()
  const refused = "The worktree has uncommitted changes; it was left in place."
  const host = makeHost(async (action) => {
    if (action === "cleanup") {
      return {
        ok: false,
        error: refused,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: refused }),
      }
    }
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: refused }),
    }
  })
  const Status = client.createStatus(React, host)
  let poll = null
  let cleanups = []
  await withGlobals(
    {
      setInterval: (fn) => {
        poll = fn
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const rendered = render(React, Status, { sessionId: "s1" })
      cleanups = rendered.effects.map((effect) => effect())
    },
  )
  await settle()
  const offered = render(React, Status, { sessionId: "s1" })
  findAll(offered.tree, "button")[0].props.onClick()
  await settle()
  const failed = render(React, Status, { sessionId: "s1" })
  assert.ok(findAll(failed.tree, "span").find((span) => span.props.title === refused))
  poll()
  await settle()
  const polled = render(React, Status, { sessionId: "s1" })
  assert.ok(findAll(polled.tree, "span").find((span) => span.props.title === refused))
  assert.equal(polled.tree.props["data-remote-worktree-cleanup"], "retained")
  for (const cleanup of cleanups) cleanup?.()
})

test("a worktree can be kept permanently and released for cleanup again", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "keep") {
      return {
        ok: true,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", { code: "USER_KEEP", message: "kept by the user" }, { keep: true }),
      }
    }
    if (action === "unkeep") {
      return {
        ok: true,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }, { keep: false }),
      }
    }
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.deepEqual(buttonLabels(second.tree), ["Retry cleanup", "Dismiss", "Keep permanently"])
  buttonNamed(second.tree, "Keep permanently").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "keep"],
  )
  const kept = render(React, Status, { sessionId: "s1" })
  assert.equal(kept.tree.props["data-remote-worktree-cleanup"], "retained")
  const keptStatus = findAll(kept.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(keptStatus.children[0], "Worktree kept permanently")
  assert.equal(keptStatus.props["data-cleanup-keep"], "true")
  const reason = findAll(kept.tree, "span").find((span) => span.props.key === "cleanup-reason")
  assert.equal(reason.children[0], "kept by the user")
  // A kept worktree offers no cleanup retry or keep prompt, only the release and the dismissal.
  assert.deepEqual(buttonLabels(kept.tree), ["Allow cleanup", "Dismiss"])
  buttonNamed(kept.tree, "Allow cleanup").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "keep", "unkeep"],
  )
  const released = render(React, Status, { sessionId: "s1" })
  const releasedStatus = findAll(released.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(releasedStatus.children[0], "Worktree kept")
  assert.equal(releasedStatus.props["data-cleanup-keep"], undefined)
  assert.deepEqual(buttonLabels(released.tree), ["Retry cleanup", "Dismiss", "Keep permanently"])
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header opens the target Session only through the public uiWorkspace service", async () => {
  const state = {
    phase: "delivered",
    targetSessionId: "s2",
    remotePath: "/work/demo-tree",
    worktreePath: "/work/demo-old",
    localMirror: "/mirror/demo",
  }
  const opened = []
  const workspace = {
    openSession(sessionId) {
      opened.push(sessionId)
    },
  }
  const React = makeReact()
  const host = makeHost(async () => ({ ok: true, state }))
  const Status = client.createStatus(React, host, () => workspace)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.deepEqual(buttonLabels(second.tree), ["Open", "Copy path", "Copy local mirror"])
  buttonNamed(second.tree, "Open").props.onClick()
  assert.deepEqual(opened, ["s2"])
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()

  const unavailable = [
    { state, resolve: undefined },
    { state, resolve: () => ({}) },
    {
      state,
      resolve: () => {
        throw new Error("uiWorkspace is absent")
      },
    },
    { state: { phase: "delivered", remotePath: "/work/demo-tree", localMirror: "/mirror/demo" }, resolve: () => workspace },
  ]
  for (const entry of unavailable) {
    const ReactCase = makeReact()
    const hostCase = makeHost(async () => ({ ok: true, state: entry.state }))
    const StatusCase = client.createStatus(ReactCase, hostCase, entry.resolve)
    const firstCase = render(ReactCase, StatusCase, { sessionId: "s1" })
    const caseCleanups = firstCase.effects.map((effect) => effect())
    await settle()
    const treeCase = render(ReactCase, StatusCase, { sessionId: "s1" }).tree
    assert.equal(buttonNamed(treeCase, "Open"), undefined)
    assert.deepEqual(buttonLabels(treeCase), ["Copy path", "Copy local mirror"])
    for (const cleanup of caseCleanups) cleanup?.()
  }
  assert.deepEqual(opened, ["s2"])

  const failing = makeReact()
  const throwing = {
    openSession() {
      throw new Error("the Session is gone")
    },
  }
  const failingHost = makeHost(async () => ({ ok: true, state }))
  const FailingStatus = client.createStatus(failing, failingHost, () => throwing)
  const firstFailing = render(failing, FailingStatus, { sessionId: "s1" })
  const failingCleanups = firstFailing.effects.map((effect) => effect())
  await settle()
  const offered = render(failing, FailingStatus, { sessionId: "s1" }).tree
  buttonNamed(offered, "Open").props.onClick()
  const failed = render(failing, FailingStatus, { sessionId: "s1" }).tree
  const note = findAll(failed, "span").find((span) => span.props["data-remote-worktree-note"] === "open.failed")
  assert.ok(note, "the open failure is shown as a local note")
  assert.equal(note.children[0], "Could not open the target Session.")
  assert.equal(failed.props["data-remote-worktree"], "delivered")
  assert.deepEqual(
    failingHost.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of failingCleanups) cleanup?.()
})

test("the header copies the remote path and the local mirror", async () => {
  const writes = []
  const clipboard = {
    writeText: async (value) => {
      writes.push(value)
    },
  }
  await withClipboard(clipboard, async () => {
    const React = makeReact()
    const state = {
      phase: "delivered",
      remotePath: "/work/demo-tree",
      worktreePath: "/work/demo-old",
      localMirror: "/mirror/demo",
    }
    const host = makeHost(async () => ({ ok: true, state }))
    const Status = client.createStatus(React, host)
    const first = render(React, Status, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const second = render(React, Status, { sessionId: "s1" })
    assert.deepEqual(buttonLabels(second.tree), ["Copy path", "Copy local mirror"])
    buttonNamed(second.tree, "Copy path").props.onClick()
    await settle()
    assert.deepEqual(writes, ["/work/demo-tree"])
    const copied = render(React, Status, { sessionId: "s1" }).tree
    const note = findAll(copied, "span").find((span) => span.props["data-remote-worktree-note"] === "copy.copied")
    assert.equal(note.children[0], "Copied")
    buttonNamed(copied, "Copy local mirror").props.onClick()
    await settle()
    assert.deepEqual(writes, ["/work/demo-tree", "/mirror/demo"])
    for (const cleanup of cleanups) cleanup?.()
  })

  await withClipboard(
    {
      writeText: async (value) => {
        writes.push(value)
      },
    },
    async () => {
      const React = makeReact()
      const host = makeHost(async () => ({
        ok: true,
        state: { phase: "delivered", remotePath: null, worktreePath: "/work/demo-old", localMirror: null },
      }))
      const Status = client.createStatus(React, host)
      const first = render(React, Status, { sessionId: "s1" })
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      const tree = render(React, Status, { sessionId: "s1" }).tree
      assert.deepEqual(buttonLabels(tree), ["Copy path"])
      buttonNamed(tree, "Copy path").props.onClick()
      await settle()
      assert.equal(writes.at(-1), "/work/demo-old")
      for (const cleanup of cleanups) cleanup?.()
    },
  )
})

test("a clipboard failure shows a temporary note and leaves the state snapshot alone", async () => {
  let poll = null
  const rejecting = {
    writeText: async () => {
      throw new Error("clipboard denied")
    },
  }
  await withClipboard(rejecting, async () => {
    await withGlobals(
      {
        setInterval: (fn) => {
          poll = fn
          return 0
        },
        clearInterval: () => undefined,
      },
      async () => {
        const React = makeReact()
        const host = makeHost(async () => ({
          ok: true,
          state: { phase: "delivered", remotePath: "/work/demo-tree" },
        }))
        const Status = client.createStatus(React, host)
        const first = render(React, Status, { sessionId: "s1" })
        const cleanups = first.effects.map((effect) => effect())
        await settle()
        const offered = render(React, Status, { sessionId: "s1" }).tree
        buttonNamed(offered, "Copy path").props.onClick()
        await settle()
        assert.deepEqual(
          host.calls.map((call) => call.action),
          ["state"],
        )
        const failed = render(React, Status, { sessionId: "s1" }).tree
        const note = findAll(failed, "span").find((span) => span.props["data-remote-worktree-note"] === "copy.failed")
        assert.ok(note, "the copy failure is shown")
        assert.equal(note.children[0], "Could not copy to the clipboard.")
        assert.equal(failed.props["data-remote-worktree"], "delivered")
        // The poll of the snapshot keeps working and still reads the same delivered state.
        poll()
        await settle()
        assert.deepEqual(
          host.calls.map((call) => call.action),
          ["state", "state"],
        )
        const afterPoll = render(React, Status, { sessionId: "s1" }).tree
        assert.equal(afterPoll.props["data-remote-worktree"], "delivered")

        // The note is local and temporary: its effect clears it after a few seconds.
        const offeredAgain = render(React, Status, { sessionId: "s1" })
        assert.equal(typeof offeredAgain.effects[1], "function")
        let timerFn = null
        let timerDelay = null
        const cleared = []
        await withGlobals(
          {
            setTimeout: (fn, ms) => {
              timerFn = fn
              timerDelay = ms
              return 77
            },
            clearTimeout: (id) => {
              cleared.push(id)
            },
          },
          () => {
            const timerCleanup = offeredAgain.effects[1]()
            assert.equal(typeof timerCleanup, "function")
            timerCleanup()
          },
        )
        assert.equal(timerDelay, 3000)
        assert.equal(typeof timerFn, "function")
        assert.deepEqual(cleared, [77])
        timerFn()
        const expired = render(React, Status, { sessionId: "s1" }).tree
        assert.equal(
          findAll(expired, "span").find((span) => span.props["data-remote-worktree-note"]),
          undefined,
        )
        for (const cleanup of cleanups) cleanup?.()
      },
    )
  })

  for (const clipboard of [undefined, {}]) {
    await withClipboard(clipboard, async () => {
      const React = makeReact()
      const host = makeHost(async () => ({
        ok: true,
        state: { phase: "delivered", remotePath: "/work/demo-tree" },
      }))
      const Status = client.createStatus(React, host)
      const first = render(React, Status, { sessionId: "s1" })
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      const tree = render(React, Status, { sessionId: "s1" }).tree
      buttonNamed(tree, "Copy path").props.onClick()
      await settle()
      const failed = render(React, Status, { sessionId: "s1" }).tree
      const note = findAll(failed, "span").find((span) => span.props["data-remote-worktree-note"] === "copy.failed")
      assert.ok(note, "a missing clipboard degrades to the same note")
      assert.equal(failed.props["data-remote-worktree"], "delivered")
      for (const cleanup of cleanups) cleanup?.()
    })
  }
})

test("the Client registers its dictionaries through Locale and renders its translator", async () => {
  const React = makeReact()
  const module = registered.factory(() => React)
  const registrations = []
  const effectLabels = []
  let dictionary = null
  const locale = {
    register(namespace, dict) {
      registrations.push([namespace, dict])
      dictionary = dict
      return () => undefined
    },
    bind() {
      return (key) => dictionary.zh[key] ?? key
    },
  }
  const workspace = { openSession() {} }
  const slots = []
  const ctx = {
    conversation: { blocks: makeBlocks() },
    locale,
    get(name) {
      if (name === "locale") return locale
      if (name === "uiWorkspace") return workspace
      return undefined
    },
    effect(fn, label) {
      effectLabels.push(label)
      return fn()
    },
    slots: {
      inject(owner, register) {
        return register()
      },
      register(spec, component) {
        slots.push({ spec, component })
        return () => undefined
      },
    },
  }
  module.apply(ctx)
  assert.equal(registrations.length, 1)
  const [namespace, registeredDict] = registrations[0]
  assert.equal(namespace, "remote-worktree")
  assert.deepEqual(Object.keys(registeredDict.en).sort(), Object.keys(registeredDict.zh).sort())
  for (const key of [
    "action.keep",
    "action.unkeep",
    "action.open",
    "action.copyPath",
    "action.copyMirror",
    "progress.title.holding",
    "progress.title.failed",
    "progress.title.blocked",
    "progress.title.aborted",
    "progress.stage.prepare",
    "progress.stage.checkout",
    "progress.stage.submodules",
    "progress.stage.bind",
    "progress.skip.disabled",
    "progress.skip.already-created",
    "progress.state.pending",
    "progress.state.running",
    "progress.state.done",
    "progress.state.failed",
    "progress.state.skipped",
    "progress.history",
    "progress.outcome.delivered",
    "progress.outcome.failed",
    "progress.outcome.blocked",
    "progress.outcome.cancelled",
    "progress.outcome.aborted",
    "action.retryCleanup",
    "action.restore",
    "action.dismiss",
    "action.cleanLocal",
    "cleanup.panelTitle",
    "cleanup.listFailed",
    "cleanup.actionFailed",
    "settings.title",
    "settings.close",
    "tabs.worktrees",
    "tabs.settings",
    "page.loading",
    "page.refresh",
    "page.workspaceFilter",
    "page.allWorkspaces",
    "page.cleanupFailed",
    "page.spaceFailed",
    "page.actionFailed",
    "page.noWorktrees",
    "page.summary.pending",
    "page.summary.retained",
    "page.summary.blocked",
    "page.summary.remoteSize",
    "page.summary.localSize",
    "page.summary.measuredAt",
    "page.summary.incomplete",
    "page.summary.unknown",
    "page.quota",
    "page.quotaOver",
    "page.enforceQuota",
    "page.quotaEnforced",
    "page.quotaDisabled",
    "page.quotaWithin",
    "page.quotaIncomplete",
    "page.quotaNoCandidates",
    "page.quotaSettingsChanged",
    "page.quotaCancelled",
    "page.quotaCleanupFailed",
    "page.localQuota",
    "page.localQuotaOver",
    "page.localQuotaUsed",
    "page.localQuotaNotEnabledHint",
    "page.localEnforcement",
    "page.localEnforcementRemoved",
    "page.localEnforcementRetained",
    "page.localEnforcementStopped",
    "page.localEnforcementReason.done",
    "page.localEnforcementReason.disabled",
    "page.localEnforcementReason.within",
    "page.localEnforcementReason.incomplete",
    "page.localEnforcementReason.noCandidates",
    "page.localEnforcementReason.settingsChanged",
    "page.localEnforcementReason.cancelled",
    "page.localEnforcementReason.failed",
    "row.sourceWorkspace",
    "row.sourceWorkspaceUnknown",
    "row.repository",
    "row.branch",
    "row.phase",
    "row.remote",
    "row.local",
    "row.keep",
    "row.keepSet",
    "row.keepUnset",
    "row.reason",
    "row.localReclaimed",
    "phase.worktree.active",
    "phase.worktree.archived",
    "phase.worktree.restoring",
    "phase.worktree.removed",
    "state.present",
    "state.removed",
    "state.unknown",
    "state.not-applicable",
    "settings.scope",
    "settings.global",
    "settings.workspace",
    "settings.pickWorkspace",
    "settings.loadFailed",
    "settings.unavailable",
    "settings.corrupt",
    "settings.conflict",
    "settings.saveFailed",
    "settings.invalid",
    "settings.invalidNumber",
    "settings.saved",
    "settings.save",
    "settings.saveOverride",
    "settings.inherit",
    "settings.inherited",
    "settings.overridden",
    "settings.noWorkspace",
    "settings.noChanges",
    "settings.revision",
    "settings.field.archiveCleanup",
    "settings.field.quotaGiB",
    "settings.field.localMirrorCleanup",
    "settings.field.localMirrorQuotaGiB",
    "settings.field.baseBranch",
    "settings.field.submodules",
    "settings.field.executionMode",
    "settings.field.sshAlias",
    "settings.mode.auto",
    "settings.mode.dsh-remote",
    "settings.mode.ssh",
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(registeredDict.en, key), "the dictionary has " + key)
    assert.ok(Object.prototype.hasOwnProperty.call(registeredDict.zh, key), "the dictionary has zh " + key)
  }
  assert.deepEqual(effectLabels, ["remote-worktree:locale"])
  assert.deepEqual(
    slots.map((slot) => [slot.spec.name, slot.spec.locale]),
    [
      ["conversation.hero.options", "remote-worktree"],
      ["conversation.input.dock", "remote-worktree"],
      ["conversation.session.header.actions", "remote-worktree"],
      ["settings.section", "remote-worktree"],
    ],
  )
  assert.equal(typeof slots[3].spec.label, "function")
  assert.equal(slots[3].spec.label(), "远程工作树")

  const Option = slots[0].component
  const translateZh = (key) => registeredDict.zh[key] ?? key
  const translateMissing = (key) => key
  const optionAnswer = {
    status: 200,
    json: async () => ({ ok: true, state: { phase: "idle" }, remoteBound: true }),
  }
  await withGlobals(
    {
      fetch: async () => optionAnswer,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
    async () => {
      const optionFirst = render(React, Option, { sessionId: "s1", t: translateZh })
      assert.equal(optionFirst.tree, null)
      const optionCleanups = optionFirst.effects.map((effect) => effect())
      await settle()
      assert.equal(labelOf(render(React, Option, { sessionId: "s1", t: translateZh }).tree), "新建工作树")
      assert.equal(labelOf(render(React, Option, { sessionId: "s1", t: translateMissing }).tree), "New worktree")
      for (const cleanup of optionCleanups) cleanup?.()
    },
  )

  const host = makeHost(async () => ({
    ok: true,
    state: {
      phase: "failed",
      targetSessionId: "s2",
      remotePath: "/work/demo-tree",
      worktreePath: "/work/demo-old",
      localMirror: "/mirror/demo",
    },
    cleanup: makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }, { keep: true }),
  }))
  const statusReact = makeReact()
  const Status = client.createStatus(statusReact, host, () => workspace)
  const first = render(statusReact, Status, { sessionId: "s1", t: translateZh })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(statusReact, Status, { sessionId: "s1", t: translateZh })
  const status = findAll(second.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(status.children[0], "工作树已永久保留")
  assert.equal(status.props["data-cleanup-keep"], "true")
  assert.deepEqual(buttonLabels(second.tree), [
    "允许清理",
    "忽略",
    "打开",
    "复制路径",
    "复制本地镜像",
  ])
  for (const cleanup of cleanups) cleanup?.()

  const holdingHost = makeHost(async () => ({
    ok: true,
    state: {
      phase: "holding",
      progress: {
        attempt: 1,
        stages: [
          { stage: "prepare", state: "done", startedAt: 1, endedAt: 2 },
          { stage: "checkout", state: "running", startedAt: 2, endedAt: null },
          { stage: "submodules", state: "skipped", reason: "disabled", startedAt: null, endedAt: null },
          { stage: "bind", state: "pending", startedAt: null, endedAt: null },
        ],
        current: "checkout",
      },
    },
  }))
  const dockReact = makeReact()
  const Dock = client.createProgress(dockReact, holdingHost)
  const dockFirst = render(dockReact, Dock, { sessionId: "s1", t: translateZh })
  const dockCleanups = dockFirst.effects.map((effect) => effect())
  await settle()
  const dockTree = render(dockReact, Dock, { sessionId: "s1", t: translateZh }).tree
  assert.equal(findAll(dockTree, "section")[0].props["aria-label"], "正在准备远端工作树")
  const dockText = treeText(dockTree)
  for (const text of [
    "正在准备远端工作树",
    "准备远端工作树",
    "获取/检出文件",
    "初始化子模块",
    "绑定会话",
    "完成",
    "进行中",
    "等待",
    "子模块未启用",
  ]) {
    assert.ok(dockText.includes(text), "the dock card shows " + text)
  }
  for (const cleanup of dockCleanups) cleanup?.()

  const failedHost = makeHost(async () => ({
    ok: true,
    state: {
      phase: "failed",
      progress: {
        attempt: 2,
        stages: [
          { stage: "prepare", state: "failed", startedAt: 1, endedAt: 2 },
          { stage: "checkout", state: "pending", startedAt: null, endedAt: null },
          { stage: "submodules", state: "skipped", reason: "already-created", startedAt: null, endedAt: null },
          { stage: "bind", state: "pending", startedAt: null, endedAt: null },
        ],
        current: "prepare",
        failedStage: "prepare",
        error: { code: "X", message: "准备失败原因" },
      },
      attemptHistory: [
        { attempt: 1, startedAt: 1, endedAt: 2, outcome: "failed", failedStage: "prepare", error: "第一次失败" },
      ],
    },
  }))
  const failedReact = makeReact()
  const FailedDock = client.createProgress(failedReact, failedHost)
  const failedFirst = render(failedReact, FailedDock, { sessionId: "s1", t: translateZh })
  const failedCleanups = failedFirst.effects.map((effect) => effect())
  await settle()
  const failedTree = render(failedReact, FailedDock, { sessionId: "s1", t: translateZh }).tree
  assert.equal(findAll(failedTree, "section")[0].props["aria-label"], "远端工作树准备失败")
  assert.equal(
    findAll(failedTree, "span").find((span) => span.props.key === "reason").children[0],
    "准备失败原因",
  )
  assert.deepEqual(buttonLabels(failedTree), ["重试", "丢弃"])
  const zhHistory = findAll(failedTree, "li").filter((li) => li.props["data-remote-worktree-history-attempt"])
  assert.equal(zhHistory.length, 1)
  assert.ok(treeText(zhHistory[0]).includes("#1"))
  assert.ok(treeText(zhHistory[0]).includes("失败"))
  assert.ok(treeText(zhHistory[0]).includes("第一次失败"))
  assert.ok(treeText(failedTree).includes("尝试历史"))
  for (const cleanup of failedCleanups) cleanup?.()
})

test("the applied Client omits Open when its context exposes no uiWorkspace service", async () => {
  const React = makeReact()
  const module = registered.factory(() => React)
  const slots = []
  const ctx = {
    conversation: { blocks: makeBlocks() },
    get(name) {
      if (name === "uiWorkspace") throw new Error("the service is not available")
      return undefined
    },
    slots: {
      inject(owner, register) {
        return register()
      },
      register(spec, component) {
        slots.push({ spec, component })
        return () => undefined
      },
    },
  }
  module.apply(ctx)
  assert.equal(slots[1].spec.locale, undefined)
  assert.equal(slots[2].spec.locale, undefined)
  assert.equal(slots[3].spec.locale, undefined)
  assert.equal(slots[3].spec.label(), "Remote worktree")
  const iterations = []
  const answer = {
    status: 200,
    json: async () => ({
      ok: true,
      state: { phase: "delivered", targetSessionId: "s2", remotePath: "/work/demo-tree" },
    }),
  }
  const fetchImpl = async () => {
    iterations.push(1)
    return answer
  }
  let tree
  let cleanups = []
  await withGlobals(
    {
      fetch: fetchImpl,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
    async () => {
      const first = render(React, slots[2].component, { sessionId: "s1" })
      cleanups = first.effects.map((effect) => effect())
      await settle()
      tree = render(React, slots[2].component, { sessionId: "s1" }).tree
    },
  )
  assert.equal(tree.props["data-remote-worktree"], "delivered")
  assert.deepEqual(buttonLabels(tree), ["Copy path"])
  assert.equal(iterations.length, 1)
  for (const cleanup of cleanups) cleanup?.()
})

test("callCleanupList reads the cleanup route and refuses a malformed answer", async () => {
  const records = [makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" })]
  const answer = { ok: true, records }
  const desktop = fakeFetch({ status: 200, json: async () => answer })
  const fromDesktop = await withGlobals(
    { location: { protocol: "dsh-app:" }, fetch: desktop.impl },
    () => client.callCleanupList(),
  )
  assert.equal(desktop.calls[0].url, "/api/dsh-remote-worktree/cleanup")
  assert.equal(desktop.calls[0].options.method, "GET")
  assert.deepEqual(fromDesktop, answer)

  const prefixed = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ document: { baseURI: "http://127.0.0.1:5106/harness/" }, fetch: prefixed.impl }, () =>
    client.callCleanupList(),
  )
  assert.equal(prefixed.calls[0].url, "/harness/dsh-remote-worktree/cleanup")

  const malformed = fakeFetch({ status: 500, json: async () => ({}) })
  await assert.rejects(
    () => withGlobals({ fetch: malformed.impl }, () => client.callCleanupList()),
    /The Host answered HTTP 500 without a cleanup list\./,
  )
})

test("the New Session option stays hidden while the Session is not bound to a remote mirror", async () => {
  for (const remoteBound of [false, undefined]) {
    const React = makeReact()
    const host = makeHost(async () => ({
      ok: true,
      state: { phase: "idle" },
      ...(remoteBound === undefined ? {} : { remoteBound }),
    }))
    const Option = client.createOption(React, host, makeBlocks())
    const first = render(React, Option, { sessionId: "s1" })
    assert.equal(first.tree, null)
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    assert.equal(render(React, Option, { sessionId: "s1" }).tree, null)
    assert.equal(host.calls.length, 1)
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the New Session option appears once remoteBound turns true and keeps polling every 2s", async () => {
  let bound = false
  let poll = null
  let delay = null
  const host = makeHost(async () => ({ ok: true, state: { phase: "idle" }, remoteBound: bound }))
  const React = makeReact()
  const Option = client.createOption(React, host, makeBlocks())
  await withGlobals(
    {
      setInterval: (fn, ms) => {
        poll = fn
        delay = ms
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const first = render(React, Option, { sessionId: "s1" })
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      assert.equal(delay, 2000)
      assert.equal(typeof poll, "function")
      assert.equal(render(React, Option, { sessionId: "s1" }).tree, null)
      bound = true
      poll()
      await settle()
      const shown = render(React, Option, { sessionId: "s1" })
      assert.ok(shown.tree, "the option appears once the Session is remote-bound")
      assert.equal(shown.tree.props["data-remote-worktree-option"], "idle")
      assert.equal(labelOf(shown.tree), "New worktree")
      bound = false
      poll()
      await settle()
      assert.equal(render(React, Option, { sessionId: "s1" }).tree, null)
      for (const cleanup of cleanups) cleanup?.()
    },
  )
})

test("an armed handoff keeps its option even when the Session is not reported remote-bound", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "armed" },
    remoteBound: false,
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const shown = render(React, Option, { sessionId: "s1" })
  assert.equal(shown.tree.props["data-remote-worktree-option"], "armed")
  assert.equal(findAll(shown.tree, "input")[0].props.checked, true)
  for (const cleanup of cleanups) cleanup?.()
})

test("callSettings reads and posts the settings route and keeps Host error codes", async () => {
  const file = makeSettingsFile()
  const defaults = makeSettingsFile().global
  const workspaces = [{ id: "w1", name: "Demo" }]
  const answer = { status: 200, json: async () => ({ ok: true, file, workspaces, defaults }) }
  const desktop = fakeFetch(answer)
  const fromDesktop = await withGlobals({ location: { protocol: "dsh-app:" }, fetch: desktop.impl }, () =>
    client.callSettings("w1"),
  )
  assert.equal(desktop.calls[0].url, "/api/dsh-remote-worktree/settings?workspaceId=w1")
  assert.equal(desktop.calls[0].options.method, "GET")
  assert.equal(fromDesktop.ok, true)
  await withGlobals({ location: { protocol: "dsh-app:" }, fetch: desktop.impl }, () =>
    client.callSettings(null, { scope: "global", patch: { sshAlias: "prod" }, expectedRevision: 3 }),
  )
  assert.equal(desktop.calls[1].url, "/api/dsh-remote-worktree/settings")
  assert.equal(desktop.calls[1].options.method, "POST")
  assert.equal(desktop.calls[1].options.headers["Content-Type"], "application/json")
  assert.deepEqual(JSON.parse(desktop.calls[1].options.body), {
    scope: "global",
    patch: { sshAlias: "prod" },
    expectedRevision: 3,
  })

  const prefixed = fakeFetch(answer)
  await withGlobals({ document: { baseURI: "http://127.0.0.1:5106/harness/" }, fetch: prefixed.impl }, () =>
    client.callSettings("w 1"),
  )
  assert.equal(prefixed.calls[0].url, "/harness/dsh-remote-worktree/settings?workspaceId=w%201")

  const conflictFetch = fakeFetch({
    status: 409,
    json: async () => ({ ok: false, code: "SETTINGS_CONFLICT", error: "conflict" }),
  })
  await assert.rejects(
    () =>
      withGlobals({ fetch: conflictFetch.impl }, () =>
        client.callSettings(null, { scope: "global", patch: {}, expectedRevision: 1 }),
      ),
    (error) => error.code === "SETTINGS_CONFLICT" && error.status === 409 && error.answer.code === "SETTINGS_CONFLICT",
  )

  const unavailableFetch = fakeFetch({
    status: 503,
    json: async () => ({ ok: false, code: "SETTINGS_UNAVAILABLE", error: "unavailable" }),
  })
  await assert.rejects(
    () => withGlobals({ fetch: unavailableFetch.impl }, () => client.callSettings(null)),
    (error) => error.code === "SETTINGS_UNAVAILABLE" && error.status === 503,
  )

  const corruptFetch = fakeFetch({
    status: 200,
    json: async () => ({ ok: true, file: { version: 2 }, workspaces: [], defaults }),
  })
  await assert.rejects(
    () => withGlobals({ fetch: corruptFetch.impl }, () => client.callSettings(null)),
    (error) => error.code === "SETTINGS_CORRUPT",
  )

  const garbledFetch = fakeFetch({ status: 200, json: async () => "nope" })
  await assert.rejects(
    () => withGlobals({ fetch: garbledFetch.impl }, () => client.callSettings(null)),
    (error) => error.code === "SETTINGS_BAD_ANSWER",
  )

  const refusedFetch = fakeFetch({
    status: 400,
    json: async () => ({ ok: false, code: "SETTINGS_INVALID", error: "bad quota" }),
  })
  await assert.rejects(
    () => withGlobals({ fetch: refusedFetch.impl }, () => client.callSettings(null)),
    (error) => error.code === "SETTINGS_INVALID" && error.status === 400,
  )
})

test("callSpace reads the snapshot route and rejects damaged snapshots", async () => {
  const snapshot = makeSpace({ usedBytes: 4096 })
  const okFetch = fakeFetch({ status: 200, json: async () => ({ ok: true, snapshot }) })
  const answer = await withGlobals({ fetch: okFetch.impl }, () => client.callSpace("w1"))
  assert.equal(okFetch.calls[0].url, "/dsh-remote-worktree/space?workspaceId=w1")
  assert.equal(okFetch.calls[0].options.method, "GET")
  assert.equal(answer.snapshot.usedBytes, 4096)
  await withGlobals({ fetch: okFetch.impl }, () => client.callSpace(null))
  assert.equal(okFetch.calls[1].url, "/dsh-remote-worktree/space")

  const badFetch = fakeFetch({ status: 200, json: async () => ({ ok: true, snapshot: { records: [] } }) })
  await assert.rejects(
    () => withGlobals({ fetch: badFetch.impl }, () => client.callSpace(null)),
    (error) => error.code === "SPACE_BAD_ANSWER",
  )
  const refusedFetch = fakeFetch({
    status: 500,
    json: async () => ({ ok: false, code: "SPACE_SNAPSHOT_FAILED", error: "no snapshot" }),
  })
  await assert.rejects(
    () => withGlobals({ fetch: refusedFetch.impl }, () => client.callSpace(null)),
    (error) => error.code === "SPACE_SNAPSHOT_FAILED" && error.status === 500,
  )
  const garbled = fakeFetch({ status: 200, json: async () => null })
  await assert.rejects(
    () => withGlobals({ fetch: garbled.impl }, () => client.callSpace(null)),
    (error) => error.code === "SPACE_BAD_ANSWER",
  )
})

test("callEnforceQuota posts the quota action and validates its answer", async () => {
  const okFetch = fakeFetch({
    status: 200,
    json: async () => ({ ok: true, result: { workspaceId: null, removed: ["s1"], retained: [], stoppedReason: null } }),
  })
  const answer = await withGlobals({ fetch: okFetch.impl }, () => client.callEnforceQuota(null))
  assert.equal(okFetch.calls[0].url, ROUTE)
  assert.equal(okFetch.calls[0].options.method, "POST")
  assert.deepEqual(JSON.parse(okFetch.calls[0].options.body), { action: "enforce-quota", workspaceId: null })
  assert.deepEqual(answer.result.removed, ["s1"])
  await withGlobals({ fetch: okFetch.impl }, () => client.callEnforceQuota("w1"))
  assert.deepEqual(JSON.parse(okFetch.calls[1].options.body), { action: "enforce-quota", workspaceId: "w1" })

  const missing = fakeFetch({ status: 200, json: async () => ({ ok: true }) })
  await assert.rejects(
    () => withGlobals({ fetch: missing.impl }, () => client.callEnforceQuota(null)),
    (error) => error.code === "SPACE_ENFORCE_FAILED",
  )
  const refused = fakeFetch({
    status: 400,
    json: async () => ({ ok: false, code: "SETTINGS_INVALID", error: "bad workspace" }),
  })
  await assert.rejects(
    () => withGlobals({ fetch: refused.impl }, () => client.callEnforceQuota("bad")),
    (error) => error.code === "SETTINGS_INVALID" && error.status === 400,
  )
})

test("the Worktrees tab shows the summary, filters rows by source workspace, and enforces quota", async () => {
  const recordA = makeCleanup("archived", { code: "DIRTY", message: "worktree has changes" }, {
    sessionId: "sA",
    sourceSessionId: "sA",
    sourceWorkspaceId: "w1",
    phase: "archived",
    remoteState: "present",
    localState: "present",
  })
  const recordB = makeCleanup("removed", null, {
    sessionId: "sB",
    sourceSessionId: "sB",
    sourceWorkspaceId: "w2",
    phase: "removed",
    remoteState: "removed",
    localState: "present",
  })
  const host = makePageHost({
    records: [recordA, recordB],
    workspaces: [{ id: "w1", name: "Demo" }, { id: "w2", name: "Second" }],
    space: makeSpace({
      measuredAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      quotaGiB: 5,
      quotaEnabled: true,
      usedBytes: 1536,
      usedLocalBytes: 2048,
      localComplete: false,
      overQuota: true,
      counts: { total: 2, active: 0, archived: 1, pending: 1, retained: 0, blocked: 0, removed: 1, eligible: 1 },
    }),
    onEnforceQuota: async (workspaceId, h) => {
      h.space = { ...h.space, overQuota: false, counts: { ...h.space.counts, pending: 0 } }
      return { ok: true, result: { workspaceId, removed: ["sA"], retained: [], stoppedReason: null } }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    assert.equal(findAll(tree, "span").find((span) => span.props.key === "title").children[0], "Remote worktree")
    assert.deepEqual(buttonLabels(tree), [
      "Refresh",
      "Worktrees",
      "Settings",
      "Enforce quota",
      "Retry cleanup",
      "Keep permanently",
      "Dismiss",
      "Restore worktree",
      "Dismiss",
    ])
    const summary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.ok(summary)
    const summaryText = treeText(summary)
    assert.match(summaryText, /Pending: 1/)
    assert.match(summaryText, /Retained: 0/)
    assert.match(summaryText, /Blocked: 0/)
    assert.match(summaryText, /Remote measured: 1\.50 KiB/)
    assert.match(summaryText, /Local measured: 2\.00 KiB \(incomplete\)/)
    assert.match(summaryText, /Measured at: 2026-01-02 03:04 UTC/)
    assert.match(summaryText, /Quota: 5 GiB \(over quota\)/)
    const filter = findAll(tree, "select").find((select) => select.props["data-remote-worktree-filter"] === "true")
    assert.deepEqual(
      filter.children.map((option) => [option.props.value, option.children[0]]),
      [["", "All workspaces"], ["w1", "Demo"], ["w2", "Second"]],
    )
    assert.equal(filter.props.value, "")
    assert.equal(pageRows(tree).length, 2)
    const rowA = rowNode(tree, "sA")
    assert.equal(rowA.props["data-remote-worktree-row"], "archived")
    const rowAText = treeText(rowA)
    assert.match(rowAText, /Source workspace: Demo/)
    assert.match(rowAText, /Repository: \/work\/demo/)
    assert.match(rowAText, /Branch: dsh\/0123456789ab/)
    assert.match(rowAText, /Phase: Archived/)
    assert.match(rowAText, /Remote: Present/)
    assert.match(rowAText, /Local: Present/)
    assert.match(rowAText, /Permanent keep: no/)
    assert.match(rowAText, /Reason: worktree has changes/)
    const rowB = rowNode(tree, "sB")
    assert.match(treeText(rowB), /Source workspace: Second/)
    assert.match(treeText(rowB), /Remote: Removed/)
    assert.match(treeText(rowB), /Local: Present/)
    assert.deepEqual(rowActions(rowA), [
      ["cleanup", "Retry cleanup"],
      ["keep", "Keep permanently"],
      ["dismiss", "Dismiss"],
    ])
    assert.deepEqual(rowActions(rowB), [
      ["restore", "Restore worktree"],
      ["dismiss", "Dismiss"],
    ])

    filter.props.onChange({ target: { value: "w2" } })
    await settle()
    tree = page.render()
    assert.equal(host.events.spaces.at(-1), "w2")
    assert.equal(host.events.reads.at(-1), "w2")
    assert.equal(host.events.lists, 2)
    assert.deepEqual(pageRows(tree).map((row) => row.props["data-remote-worktree-session"]), ["sB"])
    assert.match(treeText(rowNode(tree, "sB")), /Source workspace: Second/)

    pageButton(tree, "refresh").props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.lists, 3)
    assert.equal(host.events.spaces.at(-1), "w2")
    const quotaButton = pageButton(tree, "enforce-quota")
    assert.equal(quotaButton.props.disabled, false)
    quotaButton.props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.quota.at(-1), "w2")
    assert.equal(host.events.lists, 4)
    const notice = findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"] === "page.quotaEnforced")
    assert.ok(notice)
    assert.equal(notice.children[0], "Quota cleanup finished.")
    const updatedSummary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.match(treeText(updatedSummary), /Pending: 0/)
    assert.doesNotMatch(treeText(updatedSummary), /over quota/)
  } finally {
    page.dispose()
  }
})

test("worktree rows show their source workspace so equal-machine equal-repository records stay distinguishable", async () => {
  const shared = {
    repository: "/work/demo",
    worktreePath: "/work/.dsh-worktrees/demo/0123456789ab",
    branch: "dsh/0123456789ab",
    machineId: "m1",
    phase: "archived",
    remoteState: "present",
    localState: "present",
  }
  const host = makePageHost({
    records: [
      makeCleanup("archived", null, { ...shared, sessionId: "s-alpha", sourceSessionId: "s-alpha", sourceWorkspaceId: "w-alpha" }),
      makeCleanup("archived", null, { ...shared, sessionId: "s-beta", sourceSessionId: "s-beta", sourceWorkspaceId: "w-beta" }),
      makeCleanup("archived", null, { ...shared, sessionId: "s-unmapped", sourceSessionId: "s-unmapped", sourceWorkspaceId: "w-missing" }),
      makeCleanup("archived", null, { ...shared, sessionId: "s-unknown", sourceSessionId: "s-unknown" }),
    ],
    workspaces: [{ id: "w-alpha", name: "Alpha" }, { id: "w-beta", name: "Beta" }],
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    const alpha = rowNode(tree, "s-alpha")
    const beta = rowNode(tree, "s-beta")
    assert.ok(alpha && beta)
    assert.match(treeText(alpha), /Source workspace: Alpha/)
    assert.match(treeText(beta), /Source workspace: Beta/)
    assert.notEqual(treeText(alpha), treeText(beta))
    const alphaTag = findAll(alpha, "span").find((span) => span.props.key === "workspace")
    assert.equal(alphaTag.props["data-remote-worktree-row-workspace"], "w-alpha")
    assert.match(treeText(rowNode(tree, "s-unmapped")), /Source workspace: w-missing/)
    assert.match(treeText(rowNode(tree, "s-unknown")), /Source workspace: Unknown source workspace/)

    const filter = findAll(tree, "select").find((node) => node.props["data-remote-worktree-filter"] === "true")
    filter.props.onChange({ target: { value: "w-beta" } })
    await settle()
    tree = page.render()
    assert.deepEqual(pageRows(tree).map((row) => row.props["data-remote-worktree-session"]), ["s-beta"])
    assert.match(treeText(rowNode(tree, "s-beta")), /Source workspace: Beta/)
  } finally {
    page.dispose()
  }
})

test("worktree rows enable only the actions of their phase and flags", async () => {
  const host = makePageHost({
    file: makeSettingsFile({ global: { localMirrorCleanup: true }, workspaces: { "w-off": { localMirrorCleanup: false } } }),
    records: [
      makeCleanup("active", null, { sessionId: "s-active", sourceSessionId: "s-active", sourceWorkspaceId: "w-on", phase: "active", remoteState: "present", localState: "present" }),
      makeCleanup("retained", { code: "DIRTY", message: "worktree has changes" }, { sessionId: "s-arch-keep", sourceSessionId: "s-arch-keep", sourceWorkspaceId: "w-on", phase: "archived", remoteState: "present", localState: "present", keep: true }),
      makeCleanup("pending", null, { sessionId: "s-arch", sourceSessionId: "s-arch", sourceWorkspaceId: "w-on", phase: "archived", remoteState: "present", localState: "present" }),
      makeCleanup("removed", null, { sessionId: "s-removed", sourceSessionId: "s-removed", sourceWorkspaceId: "w-on", phase: "removed", remoteState: "removed", localState: "present" }),
      makeCleanup("removed", null, { sessionId: "s-removed-keep", sourceSessionId: "s-removed-keep", sourceWorkspaceId: "w-on", phase: "removed", remoteState: "removed", localState: "present", keep: true }),
      makeCleanup("removed", null, { sessionId: "s-reclaimed", sourceSessionId: "s-reclaimed", sourceWorkspaceId: "w-on", phase: "removed", remoteState: "removed", localState: "not-applicable" }),
      makeCleanup("removed", null, { sessionId: "s-off", sourceSessionId: "s-off", sourceWorkspaceId: "w-off", phase: "removed", remoteState: "removed", localState: "present" }),
      makeCleanup("archived", null, { sessionId: "s-unknown", sourceSessionId: "s-unknown", sourceWorkspaceId: "w-unknown" }),
    ],
  })
  const page = await mountPage(host)
  try {
    const tree = page.render()
    assert.equal(pageRows(tree).length, 8)
    const activeRow = rowNode(tree, "s-active")
    assert.equal(activeRow.props["data-remote-worktree-row"], "active")
    assert.match(treeText(activeRow), /Phase: Active/)
    assert.deepEqual(rowActions(activeRow), [])

    const archivedKeep = rowNode(tree, "s-arch-keep")
    assert.equal(archivedKeep.props["data-remote-worktree-row"], "archived")
    assert.match(treeText(archivedKeep), /Permanent keep: yes \(excluded from cleanup\)/)
    assert.match(treeText(archivedKeep), /Reason: worktree has changes/)
    assert.deepEqual(rowActions(archivedKeep), [["unkeep", "Allow cleanup"], ["dismiss", "Dismiss"]])

    assert.deepEqual(rowActions(rowNode(tree, "s-arch")), [
      ["cleanup", "Retry cleanup"],
      ["keep", "Keep permanently"],
      ["dismiss", "Dismiss"],
    ])

    const removed = rowNode(tree, "s-removed")
    assert.equal(removed.props["data-remote-worktree-row"], "removed")
    assert.match(treeText(removed), /Remote: Removed/)
    assert.match(treeText(removed), /Local: Present/)
    assert.match(treeText(removed), /Permanent keep: no/)
    assert.deepEqual(rowActions(removed), [
      ["restore", "Restore worktree"],
      ["cleanup-local", "Clean local mirror"],
      ["dismiss", "Dismiss"],
    ])

    const removedKeep = rowNode(tree, "s-removed-keep")
    assert.match(treeText(removedKeep), /Permanent keep: yes \(excluded from cleanup\)/)
    assert.deepEqual(rowActions(removedKeep), [["restore", "Restore worktree"], ["dismiss", "Dismiss"]])

    const reclaimed = rowNode(tree, "s-reclaimed")
    assert.match(treeText(reclaimed), /Local: Not applicable/)
    assert.match(treeText(reclaimed), /Local cleanup complete/)
    assert.deepEqual(rowActions(reclaimed), [["restore", "Restore worktree"], ["dismiss", "Dismiss"]])
    assert.equal(findAll(reclaimed, "span").filter((span) => span.props["data-remote-worktree-local-reclaimed"] === "true").length, 1)
    assert.equal(findAll(removed, "span").filter((span) => span.props["data-remote-worktree-local-reclaimed"] === "true").length, 0)

    const off = rowNode(tree, "s-off")
    assert.deepEqual(rowActions(off), [["restore", "Restore worktree"], ["dismiss", "Dismiss"]])

    const unknown = rowNode(tree, "s-unknown")
    assert.equal(unknown.props["data-remote-worktree-row"], "archived")
    assert.match(treeText(unknown), /Remote: Unknown/)
    assert.match(treeText(unknown), /Local: Unknown/)
    assert.deepEqual(rowActions(unknown), [
      ["cleanup", "Retry cleanup"],
      ["keep", "Keep permanently"],
      ["dismiss", "Dismiss"],
    ])
  } finally {
    page.dispose()
  }
})

test("worktree actions run one at a time, post the action, and refresh after it settles", async () => {
  let releaseCall = null
  const host = makePageHost({
    records: [makeCleanup("pending", null, { sessionId: "s1", sourceSessionId: "s1", sourceWorkspaceId: "w1", phase: "archived", localState: "present" })],
    onCall: () =>
      new Promise((resolve) => {
        releaseCall = () => resolve({ ok: true, state: { phase: "idle" } })
      }),
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    const row = rowNode(tree, "s1")
    const buttons = findAll(row, "button")
    assert.deepEqual(buttons.map((button) => button.props["data-remote-worktree-action"]), ["cleanup", "keep", "dismiss"])
    buttons[0].props.onClick()
    buttons[1].props.onClick()
    await settle(2)
    assert.deepEqual(host.events.actions, [["cleanup", "s1", undefined]])
    assert.equal(host.events.lists, 1)
    tree = page.render()
    assert.equal(pageButton(tree, "refresh").props.disabled, true)
    assert.ok(findAll(rowNode(tree, "s1"), "button").every((button) => button.props.disabled === true))
    releaseCall()
    await settle()
    tree = page.render()
    assert.equal(host.events.lists, 2)
    assert.equal(host.events.spaces.length, 2)
    assert.equal(host.events.reads.length, 2)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"]), undefined)
    assert.equal(pageButton(tree, "refresh").props.disabled, false)
    host.events.actions.length = 0
    const keep = findAll(rowNode(tree, "s1"), "button").find((button) => button.props["data-remote-worktree-action"] === "keep")
    keep.props.onClick()
    await settle(2)
    assert.deepEqual(host.events.actions, [["keep", "s1", undefined]])
    releaseCall()
    await settle()
    assert.equal(host.events.lists, 3)
  } finally {
    page.dispose()
  }
})

test("failed worktree actions show a generic error and still refresh", async () => {
  let mode = 0
  const host = makePageHost({
    records: [makeCleanup("pending", null, { sessionId: "s1", sourceSessionId: "s1", sourceWorkspaceId: "w1" })],
    onCall: async () => {
      if (mode === 0) throw new Error("SECRET upstream detail")
      return { ok: false, error: "SECRET refusal detail" }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    const clickCleanup = () =>
      findAll(rowNode(tree, "s1"), "button").find((button) => button.props["data-remote-worktree-action"] === "cleanup").props.onClick()
    clickCleanup()
    await settle()
    tree = page.render()
    let error = findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"] === "page.actionFailed")
    assert.ok(error)
    assert.equal(error.children[0], "The worktree request failed.")
    assert.doesNotMatch(treeText(tree), /SECRET/)
    assert.equal(host.events.lists, 2)
    mode = 1
    clickCleanup()
    await settle()
    tree = page.render()
    error = findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"] === "page.actionFailed")
    assert.ok(error)
    assert.equal(error.children[0], "The worktree request failed.")
    assert.doesNotMatch(treeText(tree), /SECRET/)
    assert.equal(host.events.actions.length, 2)
    assert.equal(host.events.lists, 3)
  } finally {
    page.dispose()
  }
})

test("the quota action is disabled without a quota and reports failures cleanly", async () => {
  const disabledPage = await mountPage(makePageHost())
  try {
    const tree = disabledPage.render()
    assert.equal(pageButton(tree, "enforce-quota").props.disabled, true)
  } finally {
    disabledPage.dispose()
  }

  let fail = false
  const host = makePageHost({
    space: makeSpace({ quotaEnabled: true, quotaGiB: 1 }),
    onEnforceQuota: async () => {
      if (fail) throw new Error("quota secret")
      return { ok: true, result: {} }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    assert.equal(pageButton(tree, "enforce-quota").props.disabled, false)
    fail = true
    pageButton(tree, "enforce-quota").props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.quota.at(-1), null)
    const error = findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"] === "page.actionFailed")
    assert.ok(error)
    assert.equal(error.children[0], "The worktree request failed.")
    assert.doesNotMatch(treeText(tree), /quota secret/)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"]), undefined)
    assert.equal(host.events.lists, 2)
  } finally {
    page.dispose()
  }
})

test("the Worktrees tab shows clear errors when the list or summary cannot be read", async () => {
  const host = makePageHost({
    onList: async () => { throw new Error("list down") },
    onSpace: async () => { throw new Error("space down") },
  })
  const page = await mountPage(host)
  try {
    const tree = page.render()
    const cleanupError = findAll(tree, "span").find((node) => node.props["data-remote-worktree-cleanup-error"] === "page.cleanupFailed")
    assert.ok(cleanupError)
    assert.equal(cleanupError.children[0], "Could not refresh the worktree list.")
    const spaceError = findAll(tree, "span").find((node) => node.props["data-remote-worktree-space-error"] === "page.spaceFailed")
    assert.ok(spaceError)
    assert.equal(spaceError.children[0], "Could not refresh the worktree summary.")
    assert.equal(findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"]), undefined)
    assert.equal(pageRows(tree).length, 0)
    assert.equal(pageButton(tree, "refresh").props.disabled, false)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-loading"]), undefined)
  } finally {
    page.dispose()
  }
})

test("the page shows a loading state while the first read is in flight and an empty state afterwards", async () => {
  let releaseList = null
  const host = makePageHost({ records: [makeCleanup("pending", null, { sessionId: "s1", sourceSessionId: "s1" })] })
  host.listCleanup = () => new Promise((resolve) => { releaseList = () => resolve({ ok: true, records: host.records }) })
  const React = makeReact()
  const Page = client.createSettingsPage(React, host)
  const initial = render(React, Page, {})
  const disposers = initial.effects.map((effect) => effect())
  try {
    await settle(2)
    let tree = render(React, Page, {}).tree
    const loading = findAll(tree, "span").find((node) => node.props["data-remote-worktree-loading"] === "true")
    assert.ok(loading)
    assert.equal(loading.children[0], "Loading worktree list…")
    assert.equal(pageButton(tree, "refresh").props.disabled, true)
    assert.equal(pageRows(tree).length, 0)
    releaseList()
    await settle()
    tree = render(React, Page, {}).tree
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-loading"]), undefined)
    assert.equal(pageRows(tree).length, 1)
    assert.equal(pageButton(tree, "refresh").props.disabled, false)
  } finally {
    for (const dispose of disposers) dispose?.()
  }

  const emptyPage = await mountPage(makePageHost())
  try {
    const tree = emptyPage.render()
    const empty = findAll(tree, "span").find((node) => node.props["data-remote-worktree-empty"] === "true")
    assert.ok(empty)
    assert.equal(empty.children[0], "No worktrees are recorded yet.")
    const emptyHint = findAll(tree, "span").find((node) => node.props["data-remote-worktree-empty-hint"] === "true")
    assert.ok(emptyHint)
    assert.equal(emptyHint.children[0], "Records appear after a Session creates or archives a remote worktree.")
    assert.equal(pageRows(tree).length, 0)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-filter-empty"] === "true"), undefined)
  } finally {
    emptyPage.dispose()
  }
})

test("the page shows a filter empty state when records exist but the filter matches none", async () => {
  const host = makePageHost({
    workspaces: [{ id: "w1", name: "Demo" }, { id: "w2", name: "Second" }],
    records: [makeCleanup("pending", null, { sessionId: "s1", sourceSessionId: "s1", sourceWorkspaceId: "w1" })],
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    assert.equal(pageRows(tree).length, 1)
    const filter = findAll(tree, "select").find((node) => node.props["data-remote-worktree-filter"] === "true")
    filter.props.onChange({ target: { value: "w2" } })
    await settle()
    tree = page.render()
    assert.equal(pageRows(tree).length, 0)
    const filterEmpty = findAll(tree, "span").find((node) => node.props["data-remote-worktree-filter-empty"] === "true")
    assert.ok(filterEmpty)
    assert.equal(filterEmpty.children[0], "No records match the current filter.")
    const filterEmptyHint = findAll(tree, "span").find((node) => node.props["data-remote-worktree-filter-empty-hint"] === "true")
    assert.ok(filterEmptyHint)
    assert.equal(filterEmptyHint.children[0], "Switch the source workspace filter to see other records.")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-empty"] === "true"), undefined)
  } finally {
    page.dispose()
  }
})

test("the page controller keeps one snapshot while nothing changes and runs one refresh at a time", async () => {
  let lists = 0
  let releaseList = null
  const host = makePageHost({ records: [makeCleanup("pending", null, { sessionId: "s1", sourceSessionId: "s1" })] })
  host.listCleanup = () => {
    lists += 1
    return new Promise((resolve) => {
      releaseList = () => resolve({ ok: true, records: host.records })
    })
  }
  const controller = client.createPageController(host)
  assert.equal(controller.get().loaded, false)
  const first = controller.refresh("w1")
  const second = controller.refresh("w2")
  assert.equal(first, second)
  await settle(2)
  assert.equal(controller.get().busy, "load")
  assert.equal(lists, 1)
  const before = controller.get()
  assert.equal(controller.get(), before)
  releaseList()
  await settle()
  const loaded = controller.get()
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.busy, null)
  assert.equal(loaded.workspaceFilter, "w1")
  assert.equal(loaded.settingsError, null)
  assert.equal(loaded.cleanup.length, 1)
  assert.equal(host.events.spaces.at(-1), "w1")
  assert.equal(host.events.reads.at(-1), "w1")
  assert.equal(controller.get(), loaded)
})

test("the Settings tab edits global settings and saves with the expected revision", async () => {
  const host = makePageHost({
    onSave: async (body, h) => {
      h.file = makeSettingsFile({
        revision: h.file.revision + 1,
        global: { ...h.file.global, ...(body.patch ?? {}) },
        workspaces: h.file.workspaces,
      })
      return {
        ok: true,
        file: h.file,
        workspaces: h.workspaces,
        defaults: h.defaults,
        resolved: { settings: h.file.global, scope: "global" },
      }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    const scope = findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-scope"] === "true")
    assert.ok(scope)
    assert.equal(scope.props.value, "global")
    const saveButton = () => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    assert.equal(saveButton().children[0], "Save settings")
    assert.equal(saveButton().props.disabled, true)
    const revisionSpan = findAll(tree, "span").find((node) => node.props["data-remote-worktree-revision"] !== undefined)
    assert.equal(revisionSpan.props["data-remote-worktree-revision"], "3")
    assert.match(treeText(revisionSpan), /Revision: 3/)
    assert.equal(fieldInput(tree, "sshAlias").props.type, "text")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "")
    assert.equal(fieldInput(tree, "baseBranch").props.value, "")
    assert.equal(fieldInput(tree, "quotaGiB").props.type, "number")
    assert.equal(fieldInput(tree, "quotaGiB").props.value, "0")
    assert.equal(fieldInput(tree, "archiveCleanup").props.checked, true)
    assert.equal(fieldInput(tree, "submodules").props.checked, false)
    assert.equal(fieldInput(tree, "localMirrorCleanup").props.checked, false)
    assert.equal(fieldInput(tree, "executionMode").props.value, "auto")
    assert.deepEqual(
      fieldInput(tree, "executionMode").children.map((option) => [option.props.value, option.children[0]]),
      [["auto", "Auto"], ["dsh-remote", "dsh-remote"], ["ssh", "SSH"]],
    )
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"]), undefined)
    assert.equal(fieldNode(tree, "sshAlias").children[0].children[0], "SSH alias")

    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(saveButton().props.disabled, false)
    saveButton().props.onClick()
    await settle()
    tree = page.render()
    assert.deepEqual(host.events.saves, [{ scope: "global", patch: { sshAlias: "prod" }, expectedRevision: 3 }])
    const notice = findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"] === "settings.saved")
    assert.ok(notice)
    assert.equal(notice.children[0], "Worktree settings saved.")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(saveButton().props.disabled, true)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-revision"]).props["data-remote-worktree-revision"], "4")
    assert.equal(host.events.reads.length, 1)
    assert.equal(host.events.spaces.length, 2)

    fieldInput(tree, "quotaGiB").props.onChange({ target: { value: "-1" } })
    tree = page.render()
    saveButton().props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.saves.length, 1)
    const formError = findAll(tree, "span").find((node) => node.props["data-remote-worktree-form-error"] === "settings.invalidNumber")
    assert.ok(formError)
    assert.equal(formError.children[0], "Quota must be a non-negative whole number of GiB.")
    assert.equal(fieldInput(tree, "quotaGiB").props.value, "-1")

    fieldInput(tree, "quotaGiB").props.onChange({ target: { value: "12" } })
    tree = page.render()
    fieldInput(tree, "executionMode").props.onChange({ target: { value: "ssh" } })
    tree = page.render()
    fieldInput(tree, "archiveCleanup").props.onChange({ target: { checked: false } })
    tree = page.render()
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-form-error"]), undefined)
    saveButton().props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.saves.length, 2)
    assert.deepEqual(host.events.saves[1], {
      scope: "global",
      patch: { quotaGiB: 12, executionMode: "ssh", archiveCleanup: false },
      expectedRevision: 4,
    })
    assert.equal(fieldInput(tree, "quotaGiB").props.value, "12")
    assert.equal(fieldInput(tree, "executionMode").props.value, "ssh")
    assert.equal(fieldInput(tree, "archiveCleanup").props.checked, false)
    assert.equal(saveButton().props.disabled, true)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-revision"]).props["data-remote-worktree-revision"], "5")
  } finally {
    page.dispose()
  }
})

test("workspace settings show inherited and overridden fields, save overrides, and inherit them back", async () => {
  const host = makePageHost({
    file: makeSettingsFile({
      global: { sshAlias: "prod", baseBranch: "main" },
      workspaces: { w1: { sshAlias: "lab", localMirrorCleanup: true } },
    }),
    workspaces: [{ id: "w1", name: "Demo" }, { id: "w2", name: "Second" }],
    resolved: {
      w1: { executionMode: "ssh", sshAlias: "lab", submodules: false, baseBranch: "main", archiveCleanup: true, quotaGiB: 0, localMirrorCleanup: true, localMirrorQuotaGiB: 0 },
      w2: { executionMode: "auto", sshAlias: "prod", submodules: false, baseBranch: "main", archiveCleanup: true, quotaGiB: 0, localMirrorCleanup: false, localMirrorQuotaGiB: 0 },
    },
    onSave: async (body, h) => {
      const layers = { ...h.file.workspaces }
      if (Array.isArray(body.clear)) {
        const layer = { ...(layers[body.workspaceId] ?? {}) }
        for (const key of body.clear) delete layer[key]
        layers[body.workspaceId] = layer
        if (body.workspaceId === "w1" && body.clear.includes("sshAlias")) h.resolved.w1 = { ...h.resolved.w1, sshAlias: "prod" }
      } else {
        layers[body.workspaceId] = { ...(layers[body.workspaceId] ?? {}), ...body.patch }
        if (body.workspaceId === "w1") h.resolved.w1 = { ...h.resolved.w1, ...body.patch }
      }
      h.file = makeSettingsFile({ revision: h.file.revision + 1, global: h.file.global, workspaces: layers })
      return {
        ok: true,
        file: h.file,
        workspaces: h.workspaces,
        defaults: h.defaults,
        resolved: { settings: h.resolved[body.workspaceId] ?? h.file.global, scope: "workspace" },
      }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    const scopeSelect = () => findAll(page.render(), "select").find((select) => select.props["data-remote-worktree-settings-scope"] === "true")
    scopeSelect().props.onChange({ target: { value: "workspace" } })
    await settle()
    tree = page.render()
    assert.equal(host.events.reads.at(-1), "w1")
    const workspaceSelect = findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-workspace"] === "true")
    assert.deepEqual(
      workspaceSelect.children.map((option) => [option.props.value, option.children[0]]),
      [["w1", "Demo"], ["w2", "Second"]],
    )
    assert.equal(workspaceSelect.props.value, "w1")
    const stateOf = (name) =>
      findAll(fieldNode(page.render(), name), "span").find((span) => span.props["data-remote-worktree-field-state"] !== undefined)
    assert.equal(stateOf("sshAlias").props["data-remote-worktree-field-state"], "overridden")
    assert.equal(treeText(stateOf("sshAlias")), "Overridden")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "lab")
    assert.equal(stateOf("baseBranch").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(fieldInput(tree, "baseBranch").props.value, "main")
    assert.equal(stateOf("localMirrorCleanup").props["data-remote-worktree-field-state"], "overridden")
    assert.equal(fieldInput(tree, "localMirrorCleanup").props.checked, true)
    assert.equal(stateOf("executionMode").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(fieldInput(tree, "executionMode").props.value, "ssh")
    const inheritButton = (name) => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-inherit"] === name)
    assert.ok(inheritButton("sshAlias"))
    assert.equal(inheritButton("baseBranch"), undefined)
    const saveButton = () => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    assert.equal(saveButton().children[0], "Save overrides")
    assert.equal(saveButton().props.disabled, true)

    fieldInput(tree, "baseBranch").props.onChange({ target: { value: "release" } })
    tree = page.render()
    saveButton().props.onClick()
    await settle()
    tree = page.render()
    assert.deepEqual(host.events.saves[0], {
      scope: "workspace",
      workspaceId: "w1",
      patch: { baseBranch: "release" },
      expectedRevision: 3,
    })
    assert.equal(stateOf("baseBranch").props["data-remote-worktree-field-state"], "overridden")
    assert.equal(fieldInput(tree, "baseBranch").props.value, "release")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"] === "settings.saved").children[0], "Worktree settings saved.")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-revision"]).props["data-remote-worktree-revision"], "4")

    inheritButton("sshAlias").props.onClick()
    await settle()
    tree = page.render()
    assert.deepEqual(host.events.saves[1], {
      scope: "workspace",
      workspaceId: "w1",
      clear: ["sshAlias"],
      expectedRevision: 4,
    })
    assert.equal(stateOf("sshAlias").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(inheritButton("sshAlias"), undefined)

    const workspaceSelect2 = findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-workspace"] === "true")
    workspaceSelect2.props.onChange({ target: { value: "w2" } })
    await settle()
    tree = page.render()
    assert.equal(host.events.reads.at(-1), "w2")
    assert.equal(stateOf("sshAlias").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(fieldInput(tree, "executionMode").props.value, "auto")
    assert.equal(fieldInput(tree, "localMirrorCleanup").props.checked, false)

    scopeSelect().props.onChange({ target: { value: "global" } })
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(fieldInput(tree, "baseBranch").props.value, "main")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-field-state"]), undefined)
  } finally {
    page.dispose()
  }
})

test("workspace settings block saving when no workspace is available", async () => {
  const host = makePageHost({ workspaces: [] })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-scope"] === "true").props.onChange({ target: { value: "workspace" } })
    tree = page.render()
    assert.equal(findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-workspace"]), undefined)
    const empty = findAll(tree, "span").find((node) => node.props["data-remote-worktree-no-workspace"] === "true")
    assert.ok(empty)
    assert.equal(empty.children[0], "No workspace is available for workspace settings.")
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
    tree = page.render()
    const save = findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    assert.equal(save.props.disabled, true)
    assert.equal(host.events.saves.length, 0)
  } finally {
    page.dispose()
  }
})

test("a settings conflict keeps the draft and reloads the latest settings", async () => {
  let attempts = 0
  const host = makePageHost({
    onSave: async (body, h) => {
      attempts += 1
      if (attempts === 1) {
        h.file = makeSettingsFile({ revision: 4, global: { sshAlias: "fresh", baseBranch: "release" } })
        throw codedError("SETTINGS_CONFLICT", "revision mismatch")
      }
      h.file = makeSettingsFile({ revision: h.file.revision + 1, global: { ...h.file.global, ...(body.patch ?? {}) } })
      return { ok: true, file: h.file, workspaces: h.workspaces, defaults: h.defaults, resolved: { settings: h.file.global, scope: "global" } }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
    tree = page.render()
    findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true").props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.reads.length, 2)
    assert.equal(host.events.reads.at(-1), null)
    const notice = findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"] === "settings.conflict")
    assert.ok(notice)
    assert.equal(notice.props["data-remote-worktree-conflict"], "true")
    assert.equal(notice.children[0], "The settings changed since this page read them. Your draft is kept; the latest settings were loaded.")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"]), undefined)
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-revision"]).props["data-remote-worktree-revision"], "4")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(fieldInput(tree, "baseBranch").props.value, "release")
    const saveButton = () => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    assert.equal(saveButton().props.disabled, false)
    saveButton().props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.saves.length, 2)
    assert.deepEqual(host.events.saves[1], { scope: "global", patch: { sshAlias: "prod" }, expectedRevision: 4 })
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(fieldInput(tree, "baseBranch").props.value, "release")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"] === "settings.saved").children[0], "Worktree settings saved.")
  } finally {
    page.dispose()
  }
})

test("unavailable, damaged, and unreadable settings block editing without overwriting", async () => {
  for (const [code, kind, text] of [
    ["SETTINGS_UNAVAILABLE", "unavailable", "The worktree settings are unavailable; settings cannot be read or changed."],
    ["SETTINGS_CORRUPT", "corrupt", "The worktree settings file is damaged; it is not overwritten. Fix the file before editing settings."],
    [null, "failed", "Could not load the worktree settings."],
  ]) {
    const host = makePageHost({
      onReadSettings: async () => {
        throw code ? codedError(code, "raw host detail") : new Error("raw host detail")
      },
    })
    const page = await mountPage(host)
    try {
      let tree = page.render()
      tabButton(tree, "settings").props.onClick()
      tree = page.render()
      const blocked = findAll(tree, "div").find((node) => node.props["data-remote-worktree-settings-blocked"])
      assert.ok(blocked, "settings blocked for " + String(code))
      assert.equal(blocked.props["data-remote-worktree-settings-blocked"], kind)
      assert.equal(blocked.props.role, "alert")
      assert.equal(blocked.children[0], text)
      assert.equal(findAll(tree, "input").length, 0)
      assert.equal(findAll(tree, "select").length, 0)
      assert.equal(findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"]), undefined)
      assert.equal(host.events.saves.length, 0)
      assert.equal(host.file.revision, 3)
      assert.doesNotMatch(treeText(tree), /raw host detail/)
    } finally {
      page.dispose()
    }
  }
})

test("a settings save reports invalid and failed writes and keeps the draft", async () => {
  let mode = "invalid"
  const host = makePageHost({
    onSave: async () => {
      if (mode === "invalid") throw codedError("SETTINGS_INVALID", "raw invalid")
      throw new Error("raw save detail")
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
    tree = page.render()
    findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true").props.onClick()
    await settle()
    tree = page.render()
    let error = findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"] === "settings.invalid")
    assert.ok(error)
    assert.equal(error.children[0], "The worktree settings contain an unsupported or invalid value.")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.doesNotMatch(treeText(tree), /raw invalid/)
    mode = "failed"
    findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true").props.onClick()
    await settle()
    tree = page.render()
    error = findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"] === "settings.saveFailed")
    assert.ok(error)
    assert.equal(error.children[0], "Could not save the worktree settings.")
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.doesNotMatch(treeText(tree), /raw save detail/)
    assert.equal(host.events.saves.length, 2)
    assert.equal(host.file.revision, 3)
  } finally {
    page.dispose()
  }
})

test("a settings save that hits a blocked or damaged file stops editing", async () => {
  for (const [code, kind] of [
    ["SETTINGS_UNAVAILABLE", "unavailable"],
    ["SETTINGS_CORRUPT", "corrupt"],
  ]) {
    const host = makePageHost({ onSave: async () => { throw codedError(code, "raw") } })
    const page = await mountPage(host)
    try {
      let tree = page.render()
      tabButton(tree, "settings").props.onClick()
      tree = page.render()
      fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
      tree = page.render()
      findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true").props.onClick()
      await settle()
      tree = page.render()
      const blocked = findAll(tree, "div").find((node) => node.props["data-remote-worktree-settings-blocked"])
      assert.ok(blocked)
      assert.equal(blocked.props["data-remote-worktree-settings-blocked"], kind)
      assert.equal(findAll(tree, "input").length, 0)
      assert.equal(findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"]), undefined)
      assert.equal(host.file.revision, 3)
    } finally {
      page.dispose()
    }
  }
})

test("saving settings runs one write at a time and clears the draft on success", async () => {
  let releaseSave = null
  const host = makePageHost({
    onSave: (body, h) => new Promise((resolve) => {
      releaseSave = () => {
        h.file = makeSettingsFile({ revision: 4, global: { ...h.file.global, ...(body.patch ?? {}) } })
        resolve({ ok: true, file: h.file, workspaces: h.workspaces, defaults: h.defaults, resolved: { settings: h.file.global, scope: "global" } })
      }
    }),
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
    tree = page.render()
    const save = findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    save.props.onClick()
    await settle(2)
    tree = page.render()
    assert.equal(host.events.saves.length, 1)
    const busySave = findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    assert.equal(busySave.props.disabled, true)
    assert.equal(fieldInput(tree, "sshAlias").props.disabled, true)
    busySave.props.onClick()
    await settle(2)
    assert.equal(host.events.saves.length, 1)
    releaseSave()
    await settle()
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(fieldInput(tree, "sshAlias").props.disabled, false)
    assert.equal(findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true").props.disabled, true)
    assert.equal(host.events.saves.length, 1)
  } finally {
    page.dispose()
  }
})

test("the settings page renders all new copy in Chinese", async () => {
  const React = makeReact()
  let zh = null
  const locale = {
    register(namespace, dict) { zh = dict.zh },
    bind() { return (key) => zh?.[key] ?? key },
  }
  const module = registered.factory(() => React)
  module.apply({
    conversation: { blocks: makeBlocks() },
    locale,
    get(name) { return name === "locale" ? locale : undefined },
    effect(fn) { return fn() },
    slots: { inject(owner, register) { return register() }, register() { return () => undefined } },
  })
  assert.ok(zh)
  const translateZh = (key) => zh[key] ?? key
  const host = makePageHost({
    records: [makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }, { keep: true })],
    file: makeSettingsFile({ workspaces: { w1: { sshAlias: "staging" } } }),
  })
  const Page = client.createSettingsPage(React, host)
  const first = render(React, Page, { t: translateZh })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  try {
    let tree = render(React, Page, { t: translateZh }).tree
    assert.equal(findAll(tree, "span").find((span) => span.props.key === "title").children[0], "远程工作树")
    assert.equal(findAll(tree, "span").find((span) => span.props["data-remote-worktree-description"] === "true").children[0], "查看远程工作树及其清理状态，并管理控制它们的设置。")
    assert.deepEqual(buttonLabels(tree).filter((label) => ["刷新", "工作树", "设置", "执行配额清理"].includes(label)).slice(0, 4), ["刷新", "工作树", "设置", "执行配额清理"])
    assert.ok(buttonNamed(tree, "执行配额清理"))
    const text = treeText(tree)
    for (const phrase of [
      "来源工作区", "全部工作区", "待处理", "远端已测", "本地已测", "测量时间", "配额",
      "仓库", "分支", "阶段", "远端", "本地", "永久保留", "原因", "已归档", "未知", "未知来源工作区",
    ]) assert.ok(text.includes(phrase), "Chinese worktrees page shows " + phrase)
    assert.ok(text.includes("配额: 未启用"))
    assert.ok(text.includes("在设置中将保留配额设为大于 0 即可启用配额清理。"))
    assert.ok(text.includes("本地镜像配额: 未启用"))
    assert.ok(text.includes("在设置中将本地镜像配额设为大于 0 即可自动清理本地镜像。"))
    assert.equal(pageButton(tree, "enforce-quota").props.title, "在设置中启用配额后可用。")
    assert.equal(buttonNamed(tree, "忽略").props.title, "将此记录的清理提示标记为已忽略；不会删除工作树或文件。")
    assert.ok(buttonNamed(tree, "允许清理"))
    assert.ok(buttonNamed(tree, "忽略"))
    tabButton(tree, "settings").props.onClick()
    tree = render(React, Page, { t: translateZh }).tree
    const settingsText = treeText(tree)
    for (const phrase of [
      "范围", "全局", "工作区", "版本", "归档后清理", "保留配额（GiB）", "清理本地镜像",
      "基础分支", "子模块", "执行方式", "SSH 别名",
    ]) assert.ok(settingsText.includes(phrase), "Chinese settings page shows " + phrase)
    for (const phrase of [
      "应用范围", "所有工作区（全局）", "单个工作区", "清理与空间", "创建方式", "通常保持默认即可。", "用于检测同时修改。",
      "归档后自动清理远端工作树；关闭后归档时不会自动清理，但启用的保留配额仍可能删除已归档的工作树。",
      "保留配额上限，填整数 GiB；0 表示不限制。",
      "默认关闭；启用后仅允许手动清理已移除记录的本地镜像。",
      "本地镜像配额（GiB）",
      "按当前设置作用域统计本地镜像总占用：全局统计全部镜像，工作区覆盖只统计来自该工作区的镜像。填 0 表示关闭。超过阈值时，仅自动清理远端工作树已确认移除、未永久保留且未被其他工作区或会话引用的本地镜像。与手动清理开关相互独立。",
      "新工作树的基础分支；留空则使用当前分支。",
      "同时初始化子模块，可能会比较慢。",
      "自动优先使用 dsh-remote，不可用时才使用 SSH。",
      "只填写 SSH 别名，不会保存 SSH 配置或凭据。",
    ]) assert.ok(settingsText.includes(phrase), "Chinese settings page shows " + phrase)
    assert.ok(buttonNamed(tree, "保存设置"))
    const scopeSelect = findAll(tree, "select").find((node) => node.props["data-remote-worktree-settings-scope"] === "true")
    assert.ok(scopeSelect)
    assert.equal(scopeSelect.props.title, "切换应用范围会清空未保存的修改。")
    scopeSelect.props.onChange({ target: { value: "workspace" } })
    await settle()
    tree = render(React, Page, { t: translateZh }).tree
    const workspaceText = treeText(tree)
    assert.ok(workspaceText.includes("继承自全局设置"))
    assert.ok(workspaceText.includes("已覆盖"))
    assert.ok(buttonNamed(tree, "继承"))
    assert.ok(buttonNamed(tree, "保存覆盖"))
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "prod" } })
    tree = render(React, Page, { t: translateZh }).tree
    assert.ok(buttonNamed(tree, "保存覆盖").props.disabled === false)
    const pendingText = treeText(tree)
    assert.ok(pendingText.includes("待保存"))
    assert.ok(pendingText.includes("已覆盖（待保存）"))
    assert.ok(pendingText.includes("保存后成为本工作区覆盖。"))
  } finally {
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the quota action reports each stop reason and falls back for unknown ones", async () => {
  const cases = [
    ["quota-disabled", "page.quotaDisabled", "Quota cleanup did not run because the quota is disabled."],
    ["within-quota", "page.quotaWithin", "Quota cleanup finished; usage is within the quota."],
    ["incomplete-measurement", "page.quotaIncomplete", "Quota cleanup stopped because the remote measurement is incomplete."],
    ["no-candidates", "page.quotaNoCandidates", "Quota cleanup finished; no eligible worktree could be removed."],
    ["settings-changed", "page.quotaSettingsChanged", "Quota cleanup stopped because the worktree settings changed."],
    ["cancelled", "page.quotaCancelled", "Quota cleanup was cancelled."],
    ["cleanup-failed", "page.quotaCleanupFailed", "Quota cleanup stopped because a cleanup action failed."],
    [null, "page.quotaEnforced", "Quota cleanup finished."],
    ["future-reason", "page.quotaEnforced", "Quota cleanup finished."],
  ]
  let stoppedReason = null
  const host = makePageHost({
    space: makeSpace({ quotaEnabled: true, quotaGiB: 1, overQuota: true }),
    onEnforceQuota: async (workspaceId) => ({
      ok: true,
      result: { workspaceId, removed: [], retained: [], stoppedReason },
    }),
  })
  const page = await mountPage(host)
  try {
    for (const [reason, key, text] of cases) {
      stoppedReason = reason
      let tree = page.render()
      const button = pageButton(tree, "enforce-quota")
      assert.equal(button.props.disabled, false)
      button.props.onClick()
      await settle()
      tree = page.render()
      const notice = findAll(tree, "span").find((node) => node.props["data-remote-worktree-notice"] === key)
      assert.ok(notice, "notice " + key + " for " + String(reason))
      assert.equal(notice.children[0], text)
      assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-error"]), undefined)
      assert.equal(pageButton(tree, "enforce-quota").props.disabled, false)
    }
    assert.equal(host.events.quota.length, cases.length)
  } finally {
    page.dispose()
  }
})

test("quota settings must be whole GiB numbers", async () => {
  const host = makePageHost()
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    const saveButton = () => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    for (const value of ["1.5", "0.25", "-1", "abc"]) {
      fieldInput(tree, "quotaGiB").props.onChange({ target: { value } })
      tree = page.render()
      saveButton().props.onClick()
      await settle()
      tree = page.render()
      assert.equal(host.events.saves.length, 0, "reject " + value)
      const formError = findAll(tree, "span").find((node) => node.props["data-remote-worktree-form-error"] === "settings.invalidNumber")
      assert.ok(formError)
      assert.equal(formError.children[0], "Quota must be a non-negative whole number of GiB.")
      assert.equal(fieldInput(tree, "quotaGiB").props.value, value)
    }
    fieldInput(tree, "quotaGiB").props.onChange({ target: { value: "4" } })
    tree = page.render()
    saveButton().props.onClick()
    await settle()
    assert.equal(host.events.saves.length, 1)
    assert.deepEqual(host.events.saves[0].patch, { quotaGiB: 4 })
  } finally {
    page.dispose()
  }
})

test("resolveSettings keeps one read at a time and discards a stale workspace answer", async () => {
  const host = makePageHost({
    file: makeSettingsFile({ global: { sshAlias: "global" }, workspaces: { w1: { sshAlias: "one" } } }),
    workspaces: [{ id: "w1", name: "Demo" }, { id: "w2", name: "Second" }],
    resolved: {
      w1: { executionMode: "ssh", sshAlias: "one", submodules: false, baseBranch: "", archiveCleanup: true, quotaGiB: 0, localMirrorCleanup: false, localMirrorQuotaGiB: 0 },
      w2: { executionMode: "auto", sshAlias: "two", submodules: false, baseBranch: "", archiveCleanup: true, quotaGiB: 0, localMirrorCleanup: false, localMirrorQuotaGiB: 0 },
    },
  })
  const pending = new Map()
  const originalRead = host.readSettings
  host.readSettings = (workspaceId) => {
    if (workspaceId !== "w1" && workspaceId !== "w2") return originalRead(workspaceId)
    host.events.reads.push(workspaceId)
    return new Promise((resolve) => {
      pending.set(workspaceId, () =>
        resolve({
          ok: true,
          file: host.file,
          workspaces: host.workspaces,
          defaults: host.defaults,
          resolved: { settings: host.resolved[workspaceId], scope: "workspace" },
        }),
      )
    })
  }
  const controller = client.createPageController(host)
  await controller.refresh()
  assert.equal(controller.get().resolvedFor, null)
  const first = controller.resolveSettings("w1")
  await settle(2)
  assert.equal(controller.get().busy, "settings")
  assert.equal(host.events.reads.at(-1), "w1")
  const second = controller.resolveSettings("w2")
  await settle(2)
  assert.equal(host.events.reads.filter((id) => id === "w2").length, 0)
  assert.equal(controller.get().busy, "settings")
  pending.get("w1")()
  await settle(2)
  assert.equal(controller.get().resolvedFor, null)
  assert.equal(host.events.reads.at(-1), "w2")
  assert.equal(controller.get().busy, "settings")
  pending.get("w2")()
  const [firstResult, secondResult] = await Promise.all([first, second])
  await settle()
  assert.deepEqual(firstResult, { ok: false, stale: true })
  assert.deepEqual(secondResult, { ok: true })
  const done = controller.get()
  assert.equal(done.busy, null)
  assert.equal(done.resolvedFor, "w2")
  assert.equal(done.resolved.settings.sshAlias, "two")
  assert.equal(host.events.reads.filter((id) => id === "w2").length, 1)
})

test("switching workspace settings does not show the previous workspace resolution while the next read is pending", async () => {
  const settings = (sshAlias) => ({
    executionMode: "auto",
    sshAlias,
    submodules: false,
    baseBranch: "",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorCleanup: false,
    localMirrorQuotaGiB: 0,
  })
  const host = makePageHost({
    file: makeSettingsFile({ global: { sshAlias: "global-alias" }, workspaces: {} }),
    workspaces: [{ id: "w1", name: "Demo" }, { id: "w2", name: "Second" }],
    resolved: { w1: settings("w1-resolved"), w2: settings("w2-resolved") },
  })
  const pending = new Map()
  const originalRead = host.readSettings
  host.readSettings = (workspaceId) => {
    if (workspaceId !== "w1" && workspaceId !== "w2") return originalRead(workspaceId)
    host.events.reads.push(workspaceId)
    return new Promise((resolve) => {
      pending.set(workspaceId, () =>
        resolve({
          ok: true,
          file: host.file,
          workspaces: host.workspaces,
          defaults: host.defaults,
          resolved: { settings: host.resolved[workspaceId], scope: "workspace" },
        }),
      )
    })
  }
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-scope"] === "true").props.onChange({ target: { value: "workspace" } })
    await settle(2)
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "global-alias")
    pending.get("w1")()
    await settle()
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "w1-resolved")
    const workspaceSelect = findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-workspace"] === "true")
    workspaceSelect.props.onChange({ target: { value: "w2" } })
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "global-alias")
    pending.get("w2")()
    await settle()
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "w2-resolved")
    assert.equal(host.events.reads.filter((id) => id === "w2").length, 1)
  } finally {
    page.dispose()
  }
})

test("worktree rows, quota state, and action labels explain themselves", async () => {
  const host = makePageHost({
    file: makeSettingsFile({ global: { localMirrorCleanup: true } }),
    space: makeSpace({ quotaEnabled: false }),
    records: [
      makeCleanup("retained", { code: "DIRTY", message: "worktree has changes" }, { sessionId: "s-arch", sourceSessionId: "s-arch", sourceWorkspaceId: "w1", phase: "archived", remoteState: "present", localState: "present" }),
      makeCleanup("blocked", { code: "BLOCKED", message: "repo busy" }, { sessionId: "s-blocked", sourceSessionId: "s-blocked", sourceWorkspaceId: "w1", phase: "archived", remoteState: "present", localState: "present" }),
      makeCleanup("removed", null, { sessionId: "s-removed", sourceSessionId: "s-removed", sourceWorkspaceId: "w1", phase: "removed", remoteState: "removed", localState: "present" }),
    ],
  })
  const page = await mountPage(host)
  try {
    const tree = page.render()
    const description = findAll(tree, "span").find((node) => node.props["data-remote-worktree-description"] === "true")
    assert.ok(description)
    assert.equal(description.children[0], "Review remote worktrees, their cleanup state, and the settings that control them.")
    const filterHint = findAll(tree, "span").find((node) => node.props["data-remote-worktree-filter-hint"] === "true")
    assert.equal(filterHint.children[0], "Filters by source workspace")
    const summary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.match(treeText(summary), /Quota: Not enabled/)
    const quotaHint = findAll(summary, "span").find((node) => node.props["data-remote-worktree-quota-disabled-hint"] === "true")
    assert.equal(quotaHint.children[0], "Set a retention quota greater than 0 in Settings to enable quota cleanup.")
    const enforce = pageButton(tree, "enforce-quota")
    assert.equal(enforce.props.disabled, true)
    assert.equal(enforce.props.title, "Enable a quota in Settings to enforce it.")
    const archived = rowNode(tree, "s-arch")
    assert.equal(findAll(archived, "span").find((span) => span.props.key === "phase-hint").children[0], "The Session has ended; this remote worktree is kept until cleaned up.")
    assert.equal(findAll(archived, "span").find((span) => span.props.key === "keep").children[0], "Permanent keep: no")
    assert.equal(findAll(archived, "span").find((span) => span.props.key === "branch").children[0], "Branch: dsh/0123456789ab")
    assert.equal(pageButton(archived, "cleanup").props.title, "Retry cleaning up the remote worktree.")
    assert.equal(pageButton(archived, "dismiss").props.title, "Marks the cleanup notice for this record as dismissed; the worktree and its files are not deleted.")
    const reasonSpan = findAll(archived, "span").find((node) => node.props.key === "reason")
    assert.equal(reasonSpan.props.style.color, undefined)
    const blocked = rowNode(tree, "s-blocked")
    const blockedReason = findAll(blocked, "span").find((node) => node.props.key === "reason")
    assert.ok(blockedReason.props.style.color)
    const removed = rowNode(tree, "s-removed")
    const cleanLocal = pageButton(removed, "cleanup-local")
    assert.equal(cleanLocal.children[0], "Clean local mirror")
    assert.equal(cleanLocal.props.title, "Deletes the local mirror on this machine. Available only for removed worktrees when local mirror cleanup is enabled and the worktree is not kept.")
    assert.equal(findAll(removed, "span").find((span) => span.props.key === "phase-hint").children[0], "The remote worktree is gone; the local mirror may still exist.")
  } finally {
    page.dispose()
  }
})

test("settings fields are grouped with help text and inheritance sources, and drafts show pending state", async () => {
  const file = makeSettingsFile({ global: { sshAlias: "prod" }, workspaces: { w1: { sshAlias: "lab" } } })
  delete file.global.baseBranch
  const host = makePageHost({
    file,
    workspaces: [{ id: "w1", name: "Demo" }],
    onSave: async (body, h) => {
      const layers = { ...h.file.workspaces }
      layers[body.workspaceId] = { ...(layers[body.workspaceId] ?? {}), ...(body.patch ?? {}) }
      h.file = { ...h.file, workspaces: layers, revision: h.file.revision + 1 }
      return { ok: true, file: h.file, workspaces: h.workspaces, defaults: h.defaults, resolved: { settings: h.file.global, scope: "workspace" } }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-description"] === "true").children[0], "Review remote worktrees, their cleanup state, and the settings that control them.")
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    const fields = findAll(tree, "div").filter((node) => node.props["data-remote-worktree-field"]).map((node) => node.props["data-remote-worktree-field"])
    assert.deepEqual(fields, [
      "archiveCleanup",
      "quotaGiB",
      "localMirrorCleanup",
      "localMirrorQuotaGiB",
      "baseBranch",
      "submodules",
      "executionMode",
      "sshAlias",
    ])
    const groupOrder = findAll(tree, "div")
      .filter((node) => node.props["data-remote-worktree-field-group"])
      .map((node) => node.props["data-remote-worktree-field-group"])
    assert.deepEqual(groupOrder, ["cleanup", "creation"])
    const groupOf = (name) => findAll(tree, "div").find((node) => node.props["data-remote-worktree-field-group"] === name)
    assert.ok(treeText(groupOf("cleanup")).includes("Cleanup & space"))
    assert.ok(treeText(groupOf("cleanup")).includes("Controls when remote worktrees are cleaned up and how much space they may use."))
    assert.ok(treeText(groupOf("creation")).includes("Creation"))
    assert.ok(treeText(groupOf("creation")).includes("Usually safe to leave at the defaults."))
    const helps = {
      archiveCleanup: "Automatically cleans up the remote worktree after archiving. Turning this off skips cleanup on archive; an enabled retention quota may still remove archived worktrees.",
      quotaGiB: "Upper limit in whole GiB; 0 means no limit.",
      localMirrorCleanup: "Off by default. When enabled, only allows cleaning the local mirrors of removed records manually.",
      localMirrorQuotaGiB: "Counts total local mirror usage within the current settings scope: global counts every mirror, while a workspace override counts only mirrors from that workspace. 0 turns it off. Above the quota, only local mirrors whose remote worktree is confirmed removed, not kept permanently, and not referenced by another workspace or Session are cleaned. Independent of the manual Clean local mirror switch.",
      baseBranch: "Branch to base new worktrees on; leave empty to use the current branch.",
      submodules: "Also initializes submodules; this can be slow.",
      executionMode: "Auto prefers dsh-remote and falls back to SSH only when it is unavailable.",
      sshAlias: "SSH alias only; no SSH configuration or credentials are stored.",
    }
    for (const [field, help] of Object.entries(helps)) {
      const node = findAll(fieldNode(tree, field), "span").find((span) => span.props["data-remote-worktree-field-help"] === field)
      assert.ok(node, "field " + field + " has help")
      assert.equal(node.children[0], help)
    }
    const scopeLabel = findAll(tree, "span").find((node) => node.props.key === "label" && treeText(node) === "Apply to")
    assert.ok(scopeLabel)
    assert.equal(scopeLabel.props.title, "Switching the scope discards unsaved changes.")
    const scopeSelect = findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-scope"] === "true")
    assert.equal(scopeSelect.props.title, "Switching the scope discards unsaved changes.")
    assert.deepEqual(scopeSelect.children.map((option) => [option.props.value, option.children[0]]), [["global", "All workspaces (global)"], ["workspace", "Single workspace"]])
    const revisions = findAll(tree, "span").filter((node) => node.props["data-remote-worktree-revision"] !== undefined)
    assert.equal(revisions.length, 1, "the settings page exposes exactly one revision hook")
    const ordered = []
    walk(tree, (node) => ordered.push(node))
    const lastFieldIndex = ordered.reduce((last, node, index) => (node.props && node.props["data-remote-worktree-field"] ? index : last), -1)
    assert.ok(lastFieldIndex > 0, "the settings page renders fields")
    const creationGroupIndex = ordered.findIndex((node) => node.props && node.props["data-remote-worktree-field-group"] === "creation")
    const localQuotaFieldIndex = ordered.findIndex((node) => node.props && node.props["data-remote-worktree-field"] === "localMirrorQuotaGiB")
    assert.ok(creationGroupIndex > 0, "the creation group is rendered")
    assert.ok(localQuotaFieldIndex > 0 && localQuotaFieldIndex < creationGroupIndex, "the local mirror quota stays in the cleanup group")
    assert.ok(ordered.indexOf(revisions[0]) > lastFieldIndex, "the revision hook appears after the fields")
    const revision = revisions[0]
    assert.match(treeText(revision), /Revision: 3/)
    const revisionHint = findAll(tree, "span").find((node) => node.props["data-remote-worktree-revision-hint"] === "true")
    assert.equal(revisionHint.children[0], "Used to detect concurrent changes.")
    const saveStatus = () => findAll(page.render(), "span").find((node) => node.props["data-remote-worktree-save-status"] !== undefined)
    const discard = () => findAll(page.render(), "button").find((node) => node.props["data-remote-worktree-discard"] === "true")
    assert.equal(saveStatus().props["data-remote-worktree-save-status"], "clean")
    assert.equal(saveStatus().children[0], "Change a field to enable saving.")
    assert.equal(discard(), undefined)
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "draft" } })
    tree = page.render()
    assert.equal(saveStatus().props["data-remote-worktree-save-status"], "unsaved")
    assert.equal(saveStatus().children[0], "Unsaved changes")
    assert.equal(discard().props.title, "Discard the unsaved changes without contacting the Host.")
    assert.equal(discard().children[0], "Discard changes")
    discard().props.onClick()
    tree = page.render()
    assert.equal(host.events.saves.length, 0)
    assert.equal(fieldInput(tree, "sshAlias").props.value, "prod")
    assert.equal(saveStatus().props["data-remote-worktree-save-status"], "clean")
    assert.equal(discard(), undefined)

    scopeSelect.props.onChange({ target: { value: "workspace" } })
    await settle()
    tree = page.render()
    const stateOf = (name) => findAll(fieldNode(page.render(), name), "span").find((span) => span.props["data-remote-worktree-field-state"] !== undefined)
    assert.equal(treeText(stateOf("sshAlias")), "Overridden")
    assert.equal(treeText(stateOf("baseBranch")), "Inherited from default")
    assert.equal(treeText(stateOf("archiveCleanup")), "Inherited from global settings")
    fieldInput(tree, "sshAlias").props.onChange({ target: { value: "draft-alias" } })
    tree = page.render()
    assert.equal(stateOf("sshAlias").props["data-remote-worktree-field-state"], "overridden")
    assert.equal(stateOf("sshAlias").props["data-remote-worktree-field-draft"], "true")
    assert.equal(treeText(stateOf("sshAlias")), "Overridden (pending save)")
    findAll(tree, "button").find((node) => node.props["data-remote-worktree-discard"] === "true").props.onClick()
    tree = page.render()
    assert.equal(fieldInput(tree, "sshAlias").props.value, "lab")
    assert.equal(host.events.saves.length, 0)
    const inheritButton = findAll(tree, "button").find((node) => node.props["data-remote-worktree-inherit"] === "sshAlias")
    assert.equal(inheritButton.props.title, "Clears the workspace override for this field and returns to inheriting.")
    fieldInput(tree, "baseBranch").props.onChange({ target: { value: "release" } })
    tree = page.render()
    assert.equal(stateOf("baseBranch").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(stateOf("baseBranch").props["data-remote-worktree-field-draft"], "true")
    assert.equal(treeText(stateOf("baseBranch")), "Pending save")
    const pendingHint = findAll(fieldNode(tree, "baseBranch"), "span").find((span) => span.props["data-remote-worktree-field-draft-hint"] === "true")
    assert.equal(pendingHint.children[0], "Saving makes this a workspace override.")
    findAll(tree, "button").find((node) => node.props["data-remote-worktree-save"] === "true").props.onClick()
    await settle()
    tree = page.render()
    assert.deepEqual(host.events.saves[0], { scope: "workspace", workspaceId: "w1", patch: { baseBranch: "release" }, expectedRevision: 3 })
    assert.equal(stateOf("baseBranch").props["data-remote-worktree-field-state"], "overridden")
    assert.equal(treeText(stateOf("baseBranch")), "Overridden")
    assert.equal(stateOf("baseBranch").props["data-remote-worktree-field-draft"], undefined)
    assert.equal(findAll(fieldNode(tree, "baseBranch"), "span").find((span) => span.props["data-remote-worktree-field-draft-hint"] === "true"), undefined)
    assert.equal(saveStatus().props["data-remote-worktree-save-status"], "clean")
    assert.equal(discard(), undefined)
  } finally {
    page.dispose()
  }
})

test("the Settings tab shows its own loading copy while the settings read is in flight", async () => {
  let releaseRead = null
  const host = makePageHost()
  host.readSettings = () => new Promise((resolve) => {
    releaseRead = () => resolve({ ok: true, file: host.file, workspaces: host.workspaces, defaults: host.defaults })
  })
  const React = makeReact()
  const Page = client.createSettingsPage(React, host)
  const initial = render(React, Page, {})
  const disposers = initial.effects.map((effect) => effect())
  try {
    await settle(2)
    let tree = render(React, Page, {}).tree
    tabButton(tree, "settings").props.onClick()
    tree = render(React, Page, {}).tree
    const loading = findAll(tree, "span").find((node) => node.props["data-remote-worktree-loading"] === "true")
    assert.ok(loading)
    assert.equal(loading.children[0], "Loading settings…")
    releaseRead()
    await settle()
    tree = render(React, Page, {}).tree
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-loading"]), undefined)
    assert.ok(fieldNode(tree, "sshAlias"))
  } finally {
    for (const dispose of disposers) dispose?.()
  }
})

test("local mirror quota settings validate whole GiB numbers, show help, and save as a number", async () => {
  const host = makePageHost({
    onSave: async (body, h) => {
      h.file = makeSettingsFile({
        revision: h.file.revision + 1,
        global: { ...h.file.global, ...(body.patch ?? {}) },
        workspaces: h.file.workspaces,
      })
      return { ok: true, file: h.file, workspaces: h.workspaces, defaults: h.defaults, resolved: { settings: h.file.global, scope: "global" } }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    const quotaInput = () => fieldInput(page.render(), "localMirrorQuotaGiB")
    assert.equal(quotaInput().props.type, "number")
    assert.equal(quotaInput().props.min, 0)
    assert.equal(quotaInput().props.value, "0")
    const help = findAll(fieldNode(tree, "localMirrorQuotaGiB"), "span").find((span) => span.props["data-remote-worktree-field-help"] === "localMirrorQuotaGiB")
    assert.ok(help, "the local mirror quota field has help")
    assert.equal(
      help.children[0],
      "Counts total local mirror usage within the current settings scope: global counts every mirror, while a workspace override counts only mirrors from that workspace. 0 turns it off. Above the quota, only local mirrors whose remote worktree is confirmed removed, not kept permanently, and not referenced by another workspace or Session are cleaned. Independent of the manual Clean local mirror switch.",
    )
    const saveButton = () => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-save"] === "true")
    for (const value of ["1.5", "-1", "1048577", "12x", ""]) {
      quotaInput().props.onChange({ target: { value } })
      tree = page.render()
      assert.equal(saveButton().props.disabled, false)
      saveButton().props.onClick()
      await settle()
      tree = page.render()
      assert.equal(host.events.saves.length, 0)
      const formError = findAll(tree, "span").find((node) => node.props["data-remote-worktree-form-error"] === "settings.invalidNumber")
      assert.ok(formError, "invalid quota " + JSON.stringify(value) + " is rejected")
      assert.equal(formError.children[0], "Quota must be a non-negative whole number of GiB.")
      assert.equal(quotaInput().props.value, value)
    }
    quotaInput().props.onChange({ target: { value: "12" } })
    tree = page.render()
    saveButton().props.onClick()
    await settle()
    tree = page.render()
    assert.equal(host.events.saves.length, 1)
    assert.deepEqual(host.events.saves[0], { scope: "global", patch: { localMirrorQuotaGiB: 12 }, expectedRevision: 3 })
    assert.equal(typeof host.events.saves[0].patch.localMirrorQuotaGiB, "number")
    assert.equal(findAll(tree, "span").find((node) => node.props["data-remote-worktree-form-error"]), undefined)
    assert.equal(quotaInput().props.value, "12")
    assert.equal(saveButton().props.disabled, true)
  } finally {
    page.dispose()
  }
})

test("local mirror quota overrides inherit and override the global value", async () => {
  const host = makePageHost({
    file: makeSettingsFile({
      global: { localMirrorQuotaGiB: 5 },
      workspaces: { w1: { localMirrorQuotaGiB: 9 } },
    }),
    workspaces: [{ id: "w1", name: "Demo" }, { id: "w2", name: "Second" }],
    resolved: {
      w1: { executionMode: "auto", sshAlias: "", submodules: false, baseBranch: "", archiveCleanup: true, quotaGiB: 0, localMirrorCleanup: false, localMirrorQuotaGiB: 9 },
      w2: { executionMode: "auto", sshAlias: "", submodules: false, baseBranch: "", archiveCleanup: true, quotaGiB: 0, localMirrorCleanup: false, localMirrorQuotaGiB: 5 },
    },
    onSave: async (body, h) => {
      const layers = { ...h.file.workspaces }
      if (Array.isArray(body.clear)) {
        const layer = { ...(layers[body.workspaceId] ?? {}) }
        for (const key of body.clear) delete layer[key]
        layers[body.workspaceId] = layer
        if (body.workspaceId === "w1" && body.clear.includes("localMirrorQuotaGiB")) h.resolved.w1 = { ...h.resolved.w1, localMirrorQuotaGiB: 5 }
      } else {
        layers[body.workspaceId] = { ...(layers[body.workspaceId] ?? {}), ...body.patch }
        if (body.workspaceId === "w1") h.resolved.w1 = { ...h.resolved.w1, ...body.patch }
      }
      h.file = makeSettingsFile({ revision: h.file.revision + 1, global: h.file.global, workspaces: layers })
      return { ok: true, file: h.file, workspaces: h.workspaces, defaults: h.defaults, resolved: { settings: h.resolved[body.workspaceId] ?? h.file.global, scope: "workspace" } }
    },
  })
  const page = await mountPage(host)
  try {
    let tree = page.render()
    tabButton(tree, "settings").props.onClick()
    tree = page.render()
    findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-scope"] === "true").props.onChange({ target: { value: "workspace" } })
    await settle()
    tree = page.render()
    const stateOf = (name) => findAll(fieldNode(page.render(), name), "span").find((span) => span.props["data-remote-worktree-field-state"] !== undefined)
    const quotaInput = () => fieldInput(page.render(), "localMirrorQuotaGiB")
    assert.equal(stateOf("localMirrorQuotaGiB").props["data-remote-worktree-field-state"], "overridden")
    assert.equal(quotaInput().props.value, "9")
    const inheritButton = (name) => findAll(page.render(), "button").find((button) => button.props["data-remote-worktree-inherit"] === name)
    assert.ok(inheritButton("localMirrorQuotaGiB"))
    quotaInput().props.onChange({ target: { value: "7" } })
    tree = page.render()
    findAll(tree, "button").find((button) => button.props["data-remote-worktree-save"] === "true").props.onClick()
    await settle()
    tree = page.render()
    assert.deepEqual(host.events.saves[0], { scope: "workspace", workspaceId: "w1", patch: { localMirrorQuotaGiB: 7 }, expectedRevision: 3 })
    assert.equal(typeof host.events.saves[0].patch.localMirrorQuotaGiB, "number")
    assert.equal(quotaInput().props.value, "7")
    inheritButton("localMirrorQuotaGiB").props.onClick()
    await settle()
    tree = page.render()
    assert.deepEqual(host.events.saves[1], { scope: "workspace", workspaceId: "w1", clear: ["localMirrorQuotaGiB"], expectedRevision: 4 })
    assert.equal(stateOf("localMirrorQuotaGiB").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(fieldInput(tree, "localMirrorQuotaGiB").props.value, "5")
    const workspaceSelect = findAll(tree, "select").find((select) => select.props["data-remote-worktree-settings-workspace"] === "true")
    workspaceSelect.props.onChange({ target: { value: "w2" } })
    await settle()
    tree = page.render()
    assert.equal(stateOf("localMirrorQuotaGiB").props["data-remote-worktree-field-state"], "inherited")
    assert.equal(fieldInput(tree, "localMirrorQuotaGiB").props.value, "5")
  } finally {
    page.dispose()
  }
})

test("the worktree summary explains the local mirror quota and the last automatic cleanup", async () => {
  const baseButtons = ["Refresh", "Worktrees", "Settings", "Enforce quota"]
  const hostDefault = makePageHost()
  const pageDefault = await mountPage(hostDefault)
  try {
    const tree = pageDefault.render()
    const summary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.match(treeText(summary), /Local mirror quota: Not enabled/)
    const disabled = findAll(summary, "span").find((node) => node.props["data-remote-worktree-local-quota"] === "disabled")
    assert.ok(disabled)
    const hint = findAll(summary, "span").find((node) => node.props["data-remote-worktree-local-quota-disabled-hint"] === "true")
    assert.equal(hint.children[0], "Set a local mirror quota greater than 0 in Settings to clean local mirrors automatically.")
    assert.equal(findAll(summary, "span").find((node) => node.props["data-remote-worktree-local-enforcement"]), undefined)
    assert.deepEqual(buttonLabels(tree), baseButtons)
  } finally {
    pageDefault.dispose()
  }
  const hostEnabled = makePageHost({
    space: makeSpace({
      localQuotaGiB: 4,
      localQuotaBytes: 4 * 1024 * 1024 * 1024,
      localQuotaEnabled: true,
      overLocalQuota: true,
      usedLocalBytes: 5 * 1024 * 1024 * 1024,
      localComplete: false,
      localEnforcement: { at: Date.UTC(2026, 0, 2, 3, 4, 5), removed: ["s1", "s2"], retained: ["s3"], stoppedReason: "incomplete-measurement" },
    }),
  })
  const pageEnabled = await mountPage(hostEnabled)
  try {
    const tree = pageEnabled.render()
    const summary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.ok(findAll(summary, "span").find((node) => node.props["data-remote-worktree-local-quota"] === "over"))
    assert.match(treeText(summary), /Local mirror quota: 4 GiB \(used 5\.00 GiB, over quota, incomplete\)/)
    assert.match(treeText(summary), /Last auto cleanup: removed 2, kept 1, stopped: measurement is incomplete \(2026-01-02 03:04 UTC\)/)
    assert.deepEqual(buttonLabels(tree), baseButtons)
  } finally {
    pageEnabled.dispose()
  }
  const hostWithin = makePageHost({
    space: makeSpace({
      localQuotaGiB: 4,
      localQuotaEnabled: true,
      overLocalQuota: false,
      usedLocalBytes: 2048,
      localComplete: true,
      localEnforcement: { at: Date.UTC(2026, 0, 2, 3, 4, 5), removed: [], retained: [], stoppedReason: "within-quota" },
    }),
  })
  const pageWithin = await mountPage(hostWithin)
  try {
    const tree = pageWithin.render()
    const summary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.ok(findAll(summary, "span").find((node) => node.props["data-remote-worktree-local-quota"] === "within"))
    assert.match(treeText(summary), /Local mirror quota: 4 GiB \(used 2\.00 KiB\)/)
    assert.match(treeText(summary), /Last auto cleanup: removed 0, kept 0, stopped: usage is within the quota \(2026-01-02 03:04 UTC\)/)
  } finally {
    pageWithin.dispose()
  }
})

test("the local mirror quota does not enable the manual clean button while localMirrorCleanup is off", async () => {
  const host = makePageHost({
    file: makeSettingsFile({ global: { localMirrorCleanup: false }, workspaces: {} }),
    space: makeSpace({
      localQuotaGiB: 3,
      localQuotaEnabled: true,
      overLocalQuota: true,
      usedLocalBytes: 4 * 1024 * 1024 * 1024,
      localEnforcement: { at: Date.UTC(2026, 0, 2, 3, 4, 5), removed: ["s1"], retained: [], stoppedReason: "done" },
    }),
    records: [
      makeCleanup("removed", null, { sessionId: "s-removed", sourceSessionId: "s-removed", sourceWorkspaceId: "w1", phase: "removed", remoteState: "removed", localState: "present" }),
    ],
  })
  const page = await mountPage(host)
  try {
    const tree = page.render()
    const summary = findAll(tree, "section").find((node) => node.props["data-remote-worktree-summary"] === "true")
    assert.match(treeText(summary), /Local mirror quota: 3 GiB \(used 4\.00 GiB, over quota\)/)
    assert.match(treeText(summary), /Last auto cleanup: removed 1, kept 0, stopped: finished \(2026-01-02 03:04 UTC\)/)
    const removed = rowNode(tree, "s-removed")
    assert.deepEqual(rowActions(removed), [["restore", "Restore worktree"], ["dismiss", "Dismiss"]])
    assert.equal(pageButton(tree, "cleanup-local"), undefined)
    assert.deepEqual(buttonLabels(tree), ["Refresh", "Worktrees", "Settings", "Enforce quota", "Restore worktree", "Dismiss"])
  } finally {
    page.dispose()
  }
})

test("callSpace accepts optional local mirror quota fields and rejects damaged ones", async () => {
  const baseSnapshot = () => {
    const { localQuotaGiB, localQuotaBytes, localQuotaEnabled, overLocalQuota, localEnforcement, ...legacy } = makeSpace()
    return legacy
  }
  const legacyFetch = fakeFetch({ status: 200, json: async () => ({ ok: true, snapshot: baseSnapshot() }) })
  const legacyAnswer = await withGlobals({ fetch: legacyFetch.impl }, () => client.callSpace(null))
  assert.equal(legacyAnswer.snapshot.quotaGiB, 0)

  const extendedFetch = fakeFetch({
    status: 200,
    json: async () => ({
      ok: true,
      snapshot: makeSpace({
        localQuotaGiB: 4,
        localQuotaBytes: 4 * 1024 * 1024 * 1024,
        localQuotaEnabled: true,
        overLocalQuota: false,
        localEnforcement: { at: Date.UTC(2026, 0, 2, 3, 4, 5), removed: ["s1"], retained: [], stoppedReason: "done" },
      }),
    }),
  })
  const extendedAnswer = await withGlobals({ fetch: extendedFetch.impl }, () => client.callSpace(null))
  assert.equal(extendedAnswer.snapshot.localQuotaEnabled, true)
  assert.equal(extendedAnswer.snapshot.localEnforcement.removed[0], "s1")

  for (const bad of [
    { localQuotaGiB: 1.5 },
    { localQuotaGiB: -1 },
    { localQuotaBytes: -1 },
    { localQuotaEnabled: "yes" },
    { overLocalQuota: 1 },
    { localEnforcement: "nope" },
    { localEnforcement: { at: "soon", removed: [], retained: [] } },
    { localEnforcement: { at: 1, removed: [1], retained: [] } },
    { localEnforcement: { at: 1, removed: [], retained: [null] } },
    { localEnforcement: { at: 1, removed: [], retained: [], stoppedReason: 7 } },
  ]) {
    const damaged = fakeFetch({ status: 200, json: async () => ({ ok: true, snapshot: makeSpace(bad) }) })
    await assert.rejects(
      () => withGlobals({ fetch: damaged.impl }, () => client.callSpace(null)),
      (error) => error.code === "SPACE_BAD_ANSWER",
    )
  }
})
