import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { apply } from "../dist/index.js"
import {
  ensureRemoteWorktree,
  removeRemoteWorktree,
  shortSessionId,
  worktreeLocation,
} from "../dist/remote.js"
import { createFakeRemote } from "./fake-remote.mjs"

const ROUTE = "/dsh-remote-worktree/handoff"
const SETTINGS_ROUTE = "/dsh-remote-worktree/settings"
const CLEANUP_ROUTE = "/dsh-remote-worktree/cleanup"
const SPACE_ROUTE = "/dsh-remote-worktree/space"

function makeHost(options = {}) {
  const routes = { web: new Map(), fetch: new Map() }
  const connection = {
    fetch: {
      register(spec) {
        routes.fetch.set(spec.path, spec)
        return () => {
          if (routes.fetch.get(spec.path) === spec) routes.fetch.delete(spec.path)
        }
      },
    },
  }
  const services = {
    connection,
    webServer: {
      register(spec) {
        routes.web.set(spec.path, spec)
        return () => {
          if (routes.web.get(spec.path) === spec) routes.web.delete(spec.path)
        }
      },
    },
    sessions: {
      get(id) {
        return { id, header: { cwd: "/mirror/demo/src" } }
      },
    },
    agents: {
      get() {
        return undefined
      },
      turnBoundaryOf() {
        return options.boundary ?? { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 }
      },
    },
  }
  if (options.profileContext) services.profileContext = options.profileContext
  if (options.tools) services.tools = options.tools
  if (options.services) Object.assign(services, options.services)
  const listeners = new Map()
  const disposers = []
  const scope = () =>
    cordisCtx({
    get: (name) => services[name],
    effect: (fn) => {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    inject: (deps, fn) => {
      fn(scope())
    },
    })
  const ctx = cordisCtx({
    get: (name) => services[name],
    effect: (fn) => {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    on: (event, handler) => {
      listeners.set(event, handler)
    },
    inject: (deps, fn) => {
      fn(scope())
    },
  })
  apply(ctx)
  return { routes, listeners, disposers, ctx }
}

function makeRequest(method, url, body) {
  const handlers = new Map()
  return {
    method,
    url,
    headers: { host: "127.0.0.1:5106" },
    socket: {},
    setEncoding() {},
    on(event, handler) {
      handlers.set(event, handler)
      return this
    },
    resume() {},
    start() {
      if (body !== undefined) {
        const chunks = Array.isArray(body) ? body : [body]
        for (const chunk of chunks) handlers.get("data")?.(chunk)
      }
      handlers.get("end")?.()
    },
  }
}

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    writeHead(status, headers) {
      this.statusCode = status
      Object.assign(this.headers, headers)
    },
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(chunk) {
      this.body = String(chunk ?? "")
    },
  }
}

function parseBody(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

const OWNER_ADMISSION = { kind: "allow", peer: { id: "owner" } }

/**
 * Test double for the Host WebServer admission boundary around the registered route. Calling the
 * plugin handler directly would bypass Host admission, so these tests go through a wrapper that
 * models the Host's `auth: 'required'` policy and denies before dispatch. It does not exercise the
 * real Host implementation.
 */
async function admitWebRequest(host, req, res, admission) {
  const pathname = new URL(req.url, "http://localhost").pathname
  const route = host.routes.web.get(pathname)
  if (!route) {
    res.writeHead(404, { "cache-control": "no-store" })
    res.end("not found")
    return
  }
  const policy = typeof route.auth === "function" ? route.auth(req) : (route.auth ?? "required")
  let resolved
  if (policy === "deny") {
    resolved = { kind: "deny", status: 403 }
  } else if (policy === "anonymous") {
    resolved = admission ?? { kind: "allow" }
  } else {
    resolved = admission ?? { kind: "deny", status: 503 }
  }
  if (resolved.kind === "allow" && policy === "required" && resolved.peer === undefined) {
    resolved = { kind: "deny", status: 503 }
  }
  if (resolved.kind === "allow" && resolved.peer?.signal?.aborted) {
    resolved = { kind: "deny", status: 401 }
  }
  if (resolved.kind === "deny") {
    res.writeHead(resolved.status, { "cache-control": "no-store" })
    res.end(
      resolved.status === 401
        ? "unauthorized"
        : resolved.status === 503
          ? "authentication unavailable"
          : "forbidden",
    )
    return
  }
  await route.handler(req, res, resolved.peer)
}

async function call(host, method, url, body, options = {}) {
  const req = makeRequest(method, url, body)
  const res = makeResponse()
  const admission = Object.prototype.hasOwnProperty.call(options, "admission")
    ? options.admission
    : OWNER_ADMISSION
  const pending = admitWebRequest(host, req, res, admission)
  req.start()
  await pending
  return { status: res.statusCode, body: parseBody(res.body), raw: res.body }
}

/**
 * Test double for the Host Connection shared /api Fetch boundary: exact routes admit only an
 * owner peer and answer other peers with 403 before the plugin handler runs. It does not exercise
 * the real Host implementation.
 */
async function fetchThroughHostBoundary(host, request, peer = { principal: { kind: "owner" } }) {
  const pathname = new URL(request.url, "http://localhost").pathname
  const route = host.routes.fetch.get(pathname)
  if (!route || !route.methods.includes(request.method)) {
    return new Response("not found", { status: 404 })
  }
  if (peer?.principal?.kind !== "owner") return new Response("forbidden", { status: 403 })
  return route.fetch(request)
}

function countHandler(route, name) {
  const handler = route[name]
  let calls = 0
  route[name] = (...args) => {
    calls += 1
    return handler(...args)
  }
  return () => calls
}

async function settle(times = 10) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) return null
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function makeAgent(sessionId, cwd) {
  const agent = {
    session: { id: sessionId, header: { cwd } },
    inbox: {
      nextTurn: [],
      remove(id) {
        const index = agent.inbox.nextTurn.findIndex((message) => message.id === id)
        if (index < 0) return false
        agent.inbox.nextTurn.splice(index, 1)
        return true
      },
    },
    maintenance: 0,
    runMaintenance(task) {
      agent.maintenance += 1
      return Promise.resolve(task(new AbortController().signal))
    },
  }
  return agent
}

test("apply registers the gate and both transports", () => {
  const host = makeHost()
  for (const routePath of [ROUTE, SETTINGS_ROUTE]) {
    const web = host.routes.web.get(routePath)
    assert.equal(web.path, routePath)
    assert.equal(web.kind, "exact")
    assert.equal(web.auth, "required")
    const fetchRoute = host.routes.fetch.get("/api" + routePath)
    assert.equal(fetchRoute.path, "/api" + routePath)
    assert.deepEqual(fetchRoute.methods, ["GET", "POST"])
  }
  const cleanupWeb = host.routes.web.get(CLEANUP_ROUTE)
  assert.equal(cleanupWeb.path, CLEANUP_ROUTE)
  assert.equal(cleanupWeb.kind, "exact")
  assert.equal(cleanupWeb.auth, "required")
  const cleanupFetch = host.routes.fetch.get("/api" + CLEANUP_ROUTE)
  assert.equal(cleanupFetch.path, "/api" + CLEANUP_ROUTE)
  assert.deepEqual(cleanupFetch.methods, ["GET"])
  const spaceWeb = host.routes.web.get(SPACE_ROUTE)
  assert.equal(spaceWeb.path, SPACE_ROUTE)
  assert.equal(spaceWeb.kind, "exact")
  assert.equal(spaceWeb.auth, "required")
  const spaceFetch = host.routes.fetch.get("/api" + SPACE_ROUTE)
  assert.equal(spaceFetch.path, "/api" + SPACE_ROUTE)
  assert.deepEqual(spaceFetch.methods, ["GET"])
  assert.equal(typeof host.listeners.get("agent/inbox/inserted"), "function")
  assert.ok(host.disposers.length >= 3)
})

test("the web route answers the state and the actions", async () => {
  const host = makeHost()
  const idle = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(idle.status, 200)
  assert.equal(idle.body.ok, true)
  assert.equal(idle.body.state.phase, "idle")
  assert.equal(idle.body.state.updatedAt, 0)
  const idleAgain = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.deepEqual(idleAgain.body.state, idle.body.state)

  const armed = await call(host, "POST", ROUTE, JSON.stringify({ action: "arm", sessionId: "s1", name: "x" }))
  assert.equal(armed.status, 200)
  assert.equal(armed.body.ok, true)
  assert.equal(armed.body.state.phase, "armed")
  assert.equal(armed.body.state.name, "x")
  assert.equal(armed.body.state.shortId, shortSessionId("s1"))

  const automatic = await call(host, "POST", ROUTE, JSON.stringify({ action: "arm", sessionId: "s2" }))
  assert.equal(automatic.body.ok, true)
  assert.equal(automatic.body.state.name, shortSessionId("s2"))

  const refused = await call(host, "POST", ROUTE, JSON.stringify({ action: "arm", sessionId: "s1", name: "bad name" }))
  assert.equal(refused.status, 200)
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.code, "INVALID_NAME")

  const unknown = await call(host, "POST", ROUTE, JSON.stringify({ action: "explode", sessionId: "s1" }))
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.code, "UNKNOWN_ACTION")

  const released = await call(host, "POST", ROUTE, JSON.stringify({ action: "release", sessionId: "s1" }))
  assert.equal(released.status, 400)
  assert.equal(released.body.code, "UNKNOWN_ACTION")

  const anonymous = await call(host, "POST", ROUTE, JSON.stringify({ action: "state" }))
  assert.equal(anonymous.status, 400)
  assert.equal(anonymous.body.code, "SESSION_REQUIRED")

  const broken = await call(host, "POST", ROUTE, "{")
  assert.equal(broken.status, 400)
  assert.equal(broken.body.code, "BAD_REQUEST")

  const list = await call(host, "POST", ROUTE, "[]")
  assert.equal(list.status, 400)
  assert.equal(list.body.code, "BAD_REQUEST")

  const wrongMethod = await call(host, "PUT", ROUTE)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.code, "METHOD_NOT_ALLOWED")
})

test("GET state reports whether the Session runs inside a remote mirror", async () => {
  const unavailable = await call(makeHost(), "GET", ROUTE + "?sessionId=s1")
  assert.equal(unavailable.status, 200)
  assert.equal(unavailable.body.ok, true)
  assert.equal(unavailable.body.remoteBound, false)

  const remoteHost = makeHost({
    services: {
      dshRemote: {
        async listRemoteProjects() {
          return [
            {
              dir: "/mirror/demo",
              host: "192.0.2.1",
              port: 22,
              username: "demo",
              remotePath: "/work/demo",
              alias: "demo",
              machineId: "m1",
            },
          ]
        },
      },
      sessions: {
        get(id) {
          if (id === "s-local") return { id, header: { cwd: "/work/local" } }
          if (id === "s-unreadable") throw new Error("session store unavailable")
          return { id, header: { cwd: "/mirror/demo/src" } }
        },
      },
    },
  })
  const bound = await call(remoteHost, "GET", ROUTE + "?sessionId=s1")
  assert.equal(bound.status, 200)
  assert.equal(bound.body.ok, true)
  assert.equal(bound.body.remoteBound, true)
  assert.equal(bound.body.state.phase, "idle")
  assert.equal(JSON.stringify(bound.body).includes("/mirror/demo"), false)
  const posted = await call(remoteHost, "POST", ROUTE, JSON.stringify({ action: "state", sessionId: "s1" }))
  assert.equal(posted.body.remoteBound, true)
  const local = await call(remoteHost, "GET", ROUTE + "?sessionId=s-local")
  assert.equal(local.body.remoteBound, false)
  const unreadable = await call(remoteHost, "GET", ROUTE + "?sessionId=s-unreadable")
  assert.equal(unreadable.body.remoteBound, false)
})

test("the Host web admission boundary rejects unauthenticated requests before the plugin handler", async () => {
  const host = makeHost()
  const handlerCalls = countHandler(host.routes.web.get(ROUTE), "handler")

  const unauthorized = await call(host, "GET", ROUTE + "?sessionId=s1", undefined, {
    admission: { kind: "deny", status: 401 },
  })
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.raw, "unauthorized")
  assert.equal(handlerCalls(), 0)

  const forbidden = await call(host, "GET", ROUTE + "?sessionId=s1", undefined, {
    admission: { kind: "deny", status: 403 },
  })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.raw, "forbidden")
  assert.equal(handlerCalls(), 0)

  const unavailable = await call(host, "GET", ROUTE + "?sessionId=s1", undefined, {
    admission: undefined,
  })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.raw, "authentication unavailable")
  assert.equal(handlerCalls(), 0)

  const admitted = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(admitted.status, 200)
  assert.equal(admitted.body.ok, true)
  assert.equal(handlerCalls(), 1)
})

test("the Connection fetch route answers the same contract", async () => {
  const host = makeHost()
  const answered = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + ROUTE, {
      method: "POST",
      body: JSON.stringify({ action: "arm", sessionId: "s1", name: "x" }),
    }),
  )
  assert.equal(answered.status, 200)
  const body = await answered.json()
  assert.equal(body.ok, true)
  assert.equal(body.state.phase, "armed")

  const oversized = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + ROUTE, {
      method: "POST",
      body: JSON.stringify({ action: "state", sessionId: "s1", name: "x".repeat(70000) }),
    }),
  )
  assert.equal(oversized.status, 413)
  assert.equal((await oversized.json()).code, "BODY_TOO_LARGE")
})

test("the Host shared fetch boundary admits only an owner peer into the plugin", async () => {
  const host = makeHost()
  const handlerCalls = countHandler(host.routes.fetch.get("/api" + ROUTE), "fetch")
  const guest = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + ROUTE, {
      method: "POST",
      body: JSON.stringify({ action: "arm", sessionId: "s1", name: "x" }),
    }),
    { principal: { kind: "guest" } },
  )
  assert.equal(guest.status, 403)
  assert.equal(await guest.text(), "forbidden")
  assert.equal(handlerCalls(), 0)

  const stateAfterGuest = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(stateAfterGuest.body.state.phase, "idle")

  const owner = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + ROUTE, {
      method: "POST",
      body: JSON.stringify({ action: "arm", sessionId: "s1", name: "x" }),
    }),
  )
  assert.equal(owner.status, 200)
  const body = await owner.json()
  assert.equal(body.ok, true)
  assert.equal(body.state.phase, "armed")
  assert.equal(handlerCalls(), 1)
})

test("the web route caps the request body by UTF-8 bytes and decodes split chunks", async () => {
  const host = makeHost()
  const oversizedBody = JSON.stringify({ action: "state", sessionId: "s1", name: "é".repeat(40000) })
  assert.ok(oversizedBody.length < 64 * 1024)
  assert.ok(Buffer.byteLength(oversizedBody, "utf8") > 64 * 1024)
  const oversized = await call(host, "POST", ROUTE, oversizedBody)
  assert.equal(oversized.status, 413)
  assert.equal(oversized.body.code, "BODY_TOO_LARGE")

  const validBody = JSON.stringify({ action: "state", sessionId: "sé" })
  const chunks = Array.from(Buffer.from(validBody, "utf8"), (byte) => Buffer.from([byte]))
  const accepted = await call(host, "POST", ROUTE, chunks)
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.ok, true)
  assert.equal(accepted.body.state.sessionId, "sé")

  const nearLimit = JSON.stringify({ action: "state", sessionId: "s1", name: "é".repeat(30000) })
  assert.ok(Buffer.byteLength(nearLimit, "utf8") <= 64 * 1024)
  const under = await call(host, "POST", ROUTE, nearLimit)
  assert.equal(under.status, 200)
  assert.equal(under.body.ok, true)
})

test("the fetch route bounds a fallback body even without a stream reader", async () => {
  const host = makeHost()
  const oversized = {
    method: "POST",
    url: "/api" + ROUTE,
    text: async () => JSON.stringify({ action: "state", sessionId: "s1", name: "é".repeat(40000) }),
  }
  const refused = await fetchThroughHostBoundary(host, oversized)
  assert.equal(refused.status, 413)
  assert.equal((await refused.json()).code, "BODY_TOO_LARGE")

  const valid = {
    method: "POST",
    url: "/api" + ROUTE,
    text: async () => JSON.stringify({ action: "state", sessionId: "sé" }),
  }
  const answered = await fetchThroughHostBoundary(host, valid)
  assert.equal(answered.status, 200)
  const body = await answered.json()
  assert.equal(body.ok, true)
  assert.equal(body.state.sessionId, "sé")

  let yielded = 0
  const streamed = {
    method: "POST",
    url: "/api" + ROUTE,
    body: {
      async *[Symbol.asyncIterator]() {
        const filler = "x".repeat(4096)
        for (let index = 0; index < 64; index += 1) {
          yielded += 1
          yield new TextEncoder().encode(
            JSON.stringify({ action: "state", sessionId: "s1", name: String(index) }) + filler,
          )
        }
      },
    },
  }
  const tooLarge = await fetchThroughHostBoundary(host, streamed)
  assert.equal(tooLarge.status, 413)
  assert.equal((await tooLarge.json()).code, "BODY_TOO_LARGE")
  assert.ok(yielded < 64)
})

test("an inserted message is held and its failure is reported and withdrawn", async () => {
  const host = makeHost()
  await call(host, "POST", ROUTE, JSON.stringify({ action: "arm", sessionId: "s1", name: "x" }))
  const agent = makeAgent("s1", "/mirror/demo/src")
  const message = { id: "m1", content: [{ type: "text", text: "hello" }] }
  agent.inbox.nextTurn.push(message)
  host.listeners.get("agent/inbox/inserted")({ agent, message })
  await settle()
  assert.equal(agent.maintenance, 1)
  const held = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(held.body.ok, true)
  assert.equal(held.body.state.phase, "failed")
  assert.equal(held.body.state.error.code, "CAPABILITY_MISSING")
  assert.equal(agent.inbox.nextTurn.length, 1)

  // The action is answered when it is accepted; the hold settles the phase right after it.
  const cancelled = await call(host, "POST", ROUTE, JSON.stringify({ action: "cancel", sessionId: "s1" }))
  assert.equal(cancelled.body.ok, true)
  await settle()
  const settled = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(settled.body.state.phase, "cancelled")
  assert.deepEqual(agent.inbox.nextTurn, [])
})

test("the route refuses a worktree request for a Session that already started", async () => {
  const host = makeHost({
    boundary: { openTurnStartSeq: 7, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 1 },
  })
  const refused = await call(host, "POST", ROUTE, JSON.stringify({ action: "arm", sessionId: "s1" }))
  assert.equal(refused.status, 200)
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.code, "SESSION_STARTED")
  const state = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(state.body.state.phase, "idle")
})

function makeProfileDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-cleanup-"))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort for a test directory */
    }
  })
  return dir
}

function writeCleanupState(profileDir, records) {
  const dir = path.join(profileDir, "dsh-remote-worktree")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "cleanup.json")
  fs.writeFileSync(file, JSON.stringify({ version: 1, records }, null, 2) + "\n", "utf8")
  return file
}

test("the state read includes the cleanup record and dismiss marks it noticed without deleting it", async (t) => {
  const profileDir = makeProfileDir(t)
  const file = writeCleanupState(profileDir, [
    {
      version: 1,
      sessionId: "s1",
      repository: "/work/demo",
      worktreePath: "/work/.dsh-worktrees/demo/123456789abc",
      branch: "dsh/123456789abc",
      sourceSessionId: "s0",
      machineId: "m1",
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "The worktree has uncommitted changes." },
      attempts: 1,
      updatedAt: 123,
    },
    {
      version: 1,
      sessionId: "s2",
      repository: "/work/demo",
      worktreePath: "/work/.dsh-worktrees/demo/abcdef123456",
      branch: "dsh/abcdef123456",
      sourceSessionId: "s0",
      machineId: "m1",
      status: "removed",
      reason: null,
      attempts: 1,
      updatedAt: 124,
    },
  ])
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const state = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true)
  assert.equal(state.body.state.phase, "idle")
  assert.equal(state.body.cleanup.status, "retained")
  assert.equal(state.body.cleanup.reason.code, "WORKTREE_DIRTY")

  const removed = await call(host, "POST", ROUTE, JSON.stringify({ action: "cleanup", sessionId: "s2" }))
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)
  assert.equal(removed.body.cleanup.status, "removed")

  const dismissed = await call(host, "POST", ROUTE, JSON.stringify({ action: "dismiss", sessionId: "s1" }))
  assert.equal(dismissed.status, 200)
  assert.equal(dismissed.body.ok, true)
  assert.equal(dismissed.body.cleanup.sessionId, "s1")
  assert.equal(dismissed.body.cleanup.noticeDismissed, true)
  const dismissedFile = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(dismissedFile.records.map((record) => record.sessionId).sort(), ["s1", "s2"])
  assert.equal(dismissedFile.records.find((record) => record.sessionId === "s1").noticeDismissed, true)
  const after = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(after.body.cleanup.sessionId, "s1")
  assert.equal(after.body.cleanup.noticeDismissed, true)
  const listed = await call(host, "GET", CLEANUP_ROUTE)
  assert.deepEqual(listed.body.records.map((record) => record.sessionId).sort(), ["s1", "s2"])
})

test("cleanup without a record answers a blocked synthetic record and dismiss answers", async (t) => {
  const profileDir = makeProfileDir(t)
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const missing = await call(host, "POST", ROUTE, JSON.stringify({ action: "cleanup", sessionId: "s1" }))
  assert.equal(missing.status, 200)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, "CLEANUP_NOT_FOUND")
  assert.equal(missing.body.cleanup.status, "blocked")
  assert.equal(missing.body.cleanup.reason.code, "CLEANUP_NOT_FOUND")
  assert.equal(fs.existsSync(path.join(profileDir, "dsh-remote-worktree", "cleanup.json")), false)

  const dismissed = await call(host, "POST", ROUTE, JSON.stringify({ action: "dismiss", sessionId: "s1" }))
  assert.equal(dismissed.status, 200)
  assert.equal(dismissed.body.ok, true)
  assert.equal(dismissed.body.cleanup, null)

  const unavailable = makeHost()
  const idle = await call(unavailable, "GET", ROUTE + "?sessionId=s1")
  assert.equal(idle.status, 200)
  assert.equal(idle.body.ok, true)
  assert.equal(idle.body.cleanup, null)
  const blocked = await call(unavailable, "POST", ROUTE, JSON.stringify({ action: "cleanup", sessionId: "s1" }))
  assert.equal(blocked.status, 200)
  assert.equal(blocked.body.ok, false)
  assert.equal(blocked.body.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(blocked.body.cleanup.status, "blocked")
  const unavailableDismiss = await call(
    unavailable,
    "POST",
    ROUTE,
    JSON.stringify({ action: "dismiss", sessionId: "s1" }),
  )
  assert.equal(unavailableDismiss.status, 200)
  assert.equal(unavailableDismiss.body.ok, false)
  assert.equal(unavailableDismiss.body.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(unavailableDismiss.body.cleanup, null)
})

test("the Connection fetch route answers cleanup dismiss too", async (t) => {
  const profileDir = makeProfileDir(t)
  writeCleanupState(profileDir, [
    {
      version: 1,
      sessionId: "s1",
      repository: "/work/demo",
      worktreePath: "/work/.dsh-worktrees/demo/123456789abc",
      branch: "dsh/123456789abc",
      sourceSessionId: "s0",
      machineId: "m1",
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "The worktree has uncommitted changes." },
      attempts: 1,
      updatedAt: 123,
    },
  ])
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const answered = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + ROUTE, {
      method: "POST",
      body: JSON.stringify({ action: "dismiss", sessionId: "s1" }),
    }),
  )
  assert.equal(answered.status, 200)
  const body = await answered.json()
  assert.equal(body.ok, true)
  assert.equal(body.cleanup.sessionId, "s1")
  assert.equal(body.cleanup.noticeDismissed, true)
})

test("the cleanup list route is read-only, authenticated, sorted and registered on both transports", async (t) => {
  const profileDir = makeProfileDir(t)
  const records = [
    {
      version: 1,
      sessionId: "s-old",
      repository: "/work/demo",
      worktreePath: "/work/.dsh-worktrees/demo/aaaaaaaaaaaa",
      branch: "dsh/aaaaaaaaaaaa",
      sourceSessionId: "s0",
      machineId: "m1",
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "The worktree has uncommitted changes." },
      attempts: 1,
      updatedAt: 100,
    },
    {
      version: 1,
      sessionId: "s-new",
      repository: "/work/demo",
      worktreePath: "/work/.dsh-worktrees/demo/bbbbbbbbbbbb",
      branch: "dsh/bbbbbbbbbbbb",
      sourceSessionId: "s0",
      machineId: "m1",
      status: "removed",
      reason: null,
      attempts: 1,
      updatedAt: 300,
    },
    {
      version: 1,
      sessionId: "s-mid",
      repository: "/work/demo",
      worktreePath: "/work/.dsh-worktrees/demo/cccccccccccc",
      branch: "dsh/cccccccccccc",
      sourceSessionId: "s0",
      machineId: "m1",
      status: "blocked",
      reason: { code: "CLEANUP_NOT_FOUND", message: "No cleanup record exists for the Session." },
      attempts: 0,
      updatedAt: 200,
    },
  ]
  const file = writeCleanupState(profileDir, records)
  const before = fs.readFileSync(file, "utf8")
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const webRoute = host.routes.web.get(CLEANUP_ROUTE)
  const handlerCalls = countHandler(webRoute, "handler")
  const unauthorized = await call(host, "GET", CLEANUP_ROUTE, undefined, {
    admission: { kind: "deny", status: 401 },
  })
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.raw, "unauthorized")
  assert.equal(handlerCalls(), 0)
  const guest = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + CLEANUP_ROUTE),
    { principal: { kind: "guest" } },
  )
  assert.equal(guest.status, 403)
  assert.equal(await guest.text(), "forbidden")

  const written = await call(host, "POST", CLEANUP_ROUTE, JSON.stringify({ action: "dismiss", sessionId: "s-new" }))
  assert.equal(written.status, 405)
  assert.equal(written.body.code, "METHOD_NOT_ALLOWED")
  const fetchWrite = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + CLEANUP_ROUTE, { method: "POST", body: "{}" }),
  )
  assert.equal(fetchWrite.status, 404)

  const listed = await call(host, "GET", CLEANUP_ROUTE)
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body, { ok: true, records: [records[1], records[2], records[0]] })
  const fetched = await fetchThroughHostBoundary(host, new Request("http://host/api" + CLEANUP_ROUTE))
  assert.equal(fetched.status, 200)
  assert.deepEqual(await fetched.json(), listed.body)
  assert.equal(fs.readFileSync(file, "utf8"), before)

  const emptyHost = makeHost({ profileContext: { dir: makeProfileDir(t), name: "test" } })
  const empty = await call(emptyHost, "GET", CLEANUP_ROUTE)
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body, { ok: true, records: [] })
  const unavailableHost = await call(makeHost(), "GET", CLEANUP_ROUTE)
  assert.deepEqual(unavailableHost.body, { ok: true, records: [] })
})

function makeArchivedCleanupRecord(sessionId, workspaceId, updatedAt = 100) {
  return {
    version: 1,
    sessionId,
    repository: "/work/demo",
    worktreePath: `/work/demo/.dsh/worktrees/${sessionId}`,
    branch: `dsh/${sessionId}`,
    sourceSessionId: "s0",
    machineId: "m1",
    status: "retained",
    reason: { code: "WORKTREE_DIRTY", message: "The worktree has uncommitted changes." },
    attempts: 1,
    updatedAt,
    phase: "archived",
    archivedAt: updatedAt - 1,
    remoteState: "present",
    localState: "unknown",
    keep: false,
    sourceWorkspaceId: workspaceId,
  }
}

test("the space route reports scoped snapshots behind both Host admission boundaries", async (t) => {
  const profileDir = makeProfileDir(t)
  writeCleanupState(profileDir, [
    makeArchivedCleanupRecord("s-a", "ws-demo", 100),
    makeArchivedCleanupRecord("s-b", "ws-other", 120),
  ])
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const webRoute = host.routes.web.get(SPACE_ROUTE)
  const handlerCalls = countHandler(webRoute, "handler")
  const unauthorized = await call(host, "GET", SPACE_ROUTE, undefined, {
    admission: { kind: "deny", status: 401 },
  })
  assert.equal(unauthorized.status, 401)
  assert.equal(handlerCalls(), 0)
  const guest = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + SPACE_ROUTE),
    { principal: { kind: "guest" } },
  )
  assert.equal(guest.status, 403)
  assert.equal(await guest.text(), "forbidden")
  const wrongMethod = await call(host, "POST", SPACE_ROUTE, "{}")
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.code, "METHOD_NOT_ALLOWED")
  const fetchWrite = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + SPACE_ROUTE, { method: "POST", body: "{}" }),
  )
  assert.equal(fetchWrite.status, 404)

  const all = await call(host, "GET", SPACE_ROUTE)
  assert.equal(all.status, 200)
  assert.equal(all.body.ok, true)
  assert.equal(all.body.snapshot.workspaceId, null)
  assert.equal(all.body.snapshot.quotaEnabled, false)
  assert.equal(all.body.snapshot.quotaGiB, 0)
  assert.equal(all.body.snapshot.settingsScope, "default")
  assert.equal(all.body.snapshot.localQuotaGiB, 0)
  assert.equal(all.body.snapshot.localQuotaBytes, 0)
  assert.equal(all.body.snapshot.localQuotaEnabled, false)
  assert.equal(all.body.snapshot.overLocalQuota, false)
  assert.deepEqual(all.body.snapshot.records.map((record) => record.sessionId), ["s-a", "s-b"])
  assert.equal(all.body.snapshot.counts.total, 2)

  const filtered = await call(host, "GET", SPACE_ROUTE + "?workspaceId=ws-demo")
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.ok, true)
  assert.equal(filtered.body.snapshot.workspaceId, "ws-demo")
  assert.deepEqual(filtered.body.snapshot.records.map((record) => record.sessionId), ["s-a"])
  assert.equal(filtered.body.snapshot.counts.total, 1)

  const saved = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    patch: { quotaGiB: 7 },
  }))
  assert.equal(saved.status, 200)
  const scoped = await call(host, "GET", SPACE_ROUTE + "?workspaceId=ws-demo")
  assert.equal(scoped.status, 200)
  assert.equal(scoped.body.snapshot.quotaGiB, 7)
  assert.equal(scoped.body.snapshot.quotaEnabled, true)
  assert.equal(scoped.body.snapshot.settingsScope, "workspace")

  const invalid = await call(host, "GET", SPACE_ROUTE + "?workspaceId=bad%2Fid")
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.code, "SETTINGS_INVALID")

  const fetched = await fetchThroughHostBoundary(host, new Request("http://host/api" + SPACE_ROUTE))
  assert.equal(fetched.status, 200)
  assert.equal((await fetched.json()).snapshot.workspaceId, null)

  const noProfile = await call(makeHost(), "GET", SPACE_ROUTE)
  assert.equal(noProfile.status, 503)
  assert.equal(noProfile.body.code, "SETTINGS_UNAVAILABLE")
})

test("the enforce-quota action runs without a session and validates its scope", async (t) => {
  const profileDir = makeProfileDir(t)
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const empty = await call(host, "POST", ROUTE, JSON.stringify({ action: "enforce-quota" }))
  assert.equal(empty.status, 200)
  assert.equal(empty.body.ok, true)
  assert.equal(empty.body.result.workspaceId, null)
  assert.equal(empty.body.result.stoppedReason, "quota-disabled")
  assert.deepEqual(empty.body.result.removed, [])
  assert.deepEqual(empty.body.result.retained, [])
  assert.equal(empty.body.result.snapshot.workspaceId, null)
  assert.equal(empty.body.result.snapshot.quotaEnabled, false)

  const explicitNull = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "enforce-quota", workspaceId: null }),
  )
  assert.equal(explicitNull.status, 200)
  assert.equal(explicitNull.body.result.workspaceId, null)

  const badType = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "enforce-quota", workspaceId: 7 }),
  )
  assert.equal(badType.status, 400)
  assert.equal(badType.body.code, "SETTINGS_INVALID")
  const badId = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "enforce-quota", workspaceId: "bad/id" }),
  )
  assert.equal(badId.status, 400)
  assert.equal(badId.body.code, "SETTINGS_INVALID")

  const saved = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "global",
    patch: { quotaGiB: 1 },
  }))
  assert.equal(saved.status, 200)
  const within = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "enforce-quota", workspaceId: "ws-demo" }),
  )
  assert.equal(within.status, 200)
  assert.equal(within.body.ok, true)
  assert.equal(within.body.result.workspaceId, "ws-demo")
  assert.equal(within.body.result.snapshot.workspaceId, "ws-demo")
  assert.equal(within.body.result.snapshot.quotaGiB, 1)
  assert.equal(within.body.result.snapshot.quotaEnabled, true)
  assert.equal(within.body.result.stoppedReason, "within-quota")

  const noProfile = await call(
    makeHost(),
    "POST",
    ROUTE,
    JSON.stringify({ action: "enforce-quota" }),
  )
  assert.equal(noProfile.status, 503)
  assert.equal(noProfile.body.code, "SETTINGS_UNAVAILABLE")
})

test("the space route reports local mirror quota fields and settings changes trigger enforcement asynchronously", async (t) => {
  const profileDir = makeProfileDir(t)
  const mirror = path.join(profileDir, "mirror-s-local")
  fs.mkdirSync(mirror, { recursive: true })
  fs.writeFileSync(path.join(mirror, "blob.bin"), "synthetic-mirror-bytes")
  writeCleanupState(profileDir, [
    {
      ...makeArchivedCleanupRecord("s-local", "ws-demo", 100),
      status: "removed",
      reason: null,
      phase: "removed",
      remoteState: "removed",
      localState: "present",
      localMirror: mirror,
    },
  ])
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })

  const startup = await waitFor(async () => {
    const answer = await call(host, "GET", SPACE_ROUTE + "?workspaceId=ws-demo")
    return answer.body?.snapshot?.localEnforcement?.stoppedReason === "quota-disabled" ? answer : null
  })
  assert.ok(startup, "startup local enforcement should settle as quota-disabled")
  const initial = startup.body.snapshot
  assert.equal(initial.localQuotaGiB, 0)
  assert.equal(initial.localQuotaBytes, 0)
  assert.equal(initial.localQuotaEnabled, false)
  assert.equal(initial.overLocalQuota, false)
  assert.equal(initial.localComplete, true)
  assert.ok(initial.usedLocalBytes > 0)
  assert.equal(initial.records[0].localBytes, initial.usedLocalBytes)
  assert.equal(typeof initial.localEnforcement.at, "number")
  assert.deepEqual(initial.localEnforcement.removed, [])
  assert.deepEqual(initial.localEnforcement.retained, ["s-local"])

  const saved = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "global",
    patch: { localMirrorQuotaGiB: 1 },
  }))
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.resolved.settings.localMirrorQuotaGiB, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(saved.body.resolved, "localEnforcement"), false)

  const enforced = await waitFor(async () => {
    const answer = await call(host, "GET", SPACE_ROUTE)
    return answer.body?.snapshot?.localEnforcement?.stoppedReason === "within-quota" ? answer : null
  })
  assert.ok(enforced, "saving the local mirror quota should trigger enforcement")
  assert.equal(enforced.body.snapshot.localQuotaGiB, 1)
  assert.equal(enforced.body.snapshot.localQuotaBytes, 1024 * 1024 * 1024)
  assert.equal(enforced.body.snapshot.localQuotaEnabled, true)
  assert.equal(enforced.body.snapshot.overLocalQuota, false)
  assert.deepEqual(enforced.body.snapshot.localEnforcement.removed, [])
  assert.deepEqual(enforced.body.snapshot.localEnforcement.retained, ["s-local"])

  const disabled = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    patch: { localMirrorQuotaGiB: 0 },
  }))
  assert.equal(disabled.status, 200)
  assert.equal(disabled.body.resolved.settings.localMirrorQuotaGiB, 0)
  assert.equal(disabled.body.resolved.scope, "workspace")
  const disabledSnapshot = await waitFor(async () => {
    const answer = await call(host, "GET", SPACE_ROUTE + "?workspaceId=ws-demo")
    return answer.body?.snapshot?.localEnforcement?.stoppedReason === "quota-disabled" &&
      answer.body?.snapshot?.localQuotaGiB === 0
      ? answer
      : null
  })
  assert.ok(disabledSnapshot, "a workspace override of zero should trigger its own pass")

  const cleared = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    clear: ["localMirrorQuotaGiB"],
  }))
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.resolved.settings.localMirrorQuotaGiB, 1)
  assert.equal(cleared.body.resolved.scope, "global")
  const clearedSnapshot = await waitFor(async () => {
    const answer = await call(host, "GET", SPACE_ROUTE + "?workspaceId=ws-demo")
    return answer.body?.snapshot?.localEnforcement?.stoppedReason === "within-quota" &&
      answer.body?.snapshot?.localQuotaGiB === 1
      ? answer
      : null
  })
  assert.ok(clearedSnapshot, "clearing the workspace override should trigger its own pass")

  const badGlobal = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    patch: { localMirrorQuotaGiB: 2.5 },
  }))
  assert.equal(badGlobal.status, 400)
  assert.equal(badGlobal.body.code, "SETTINGS_INVALID")
})

test("the cleanup-local action removes an archived mirror only when every check passes", async (t) => {
  const profileDir = makeProfileDir(t)
  const mirror = "/mirror/local"
  const worktree = "/work/demo/.dsh/worktrees/s-local"
  const file = writeCleanupState(profileDir, [
    restoreRecord({
      sessionId: "s-local",
      worktreePath: worktree,
      branch: "dsh/s-local",
      sourceWorkspaceId: "ws-source",
      localMirror: mirror,
      phase: "removed",
      archivedAt: 1500000000000,
      remoteState: "removed",
      localState: "unknown",
      updatedAt: 1600000000000,
    }),
  ])
  const deleted = []
  const host = makeHost({
    profileContext: { dir: profileDir, name: "test" },
    services: {
      workspaceRegistry: {
        archivedSessionIds: new Set(["s-local"]),
        async list() {
          return []
        },
      },
      dshRemote: {
        async listRemoteProjects() {
          return [{ dir: mirror, remotePath: worktree, machineId: "m1" }]
        },
        async deleteRemoteWorkspace(request) {
          deleted.push(request)
          return {}
        },
      },
      sessionQuery: {
        async listSessions() {
          return []
        },
      },
    },
  })

  const disabled = await call(host, "POST", ROUTE, JSON.stringify({ action: "cleanup-local", sessionId: "s-local" }))
  assert.equal(disabled.status, 200)
  assert.equal(disabled.body.ok, false)
  assert.equal(disabled.body.code, "LOCAL_MIRROR_CLEANUP_DISABLED")
  assert.equal(disabled.body.cleanup.sessionId, "s-local")
  assert.equal(disabled.body.cleanup.localState, "unknown")
  assert.deepEqual(deleted, [])

  const enabled = await call(
    host,
    "POST",
    SETTINGS_ROUTE,
    JSON.stringify({ scope: "global", patch: { localMirrorCleanup: true } }),
  )
  assert.equal(enabled.status, 200)
  assert.equal(enabled.body.ok, true)

  const cleaned = await call(host, "POST", ROUTE, JSON.stringify({ action: "cleanup-local", sessionId: "s-local" }))
  assert.equal(cleaned.status, 200)
  assert.equal(cleaned.body.ok, true)
  assert.equal(cleaned.body.cleanup.sessionId, "s-local")
  assert.equal(cleaned.body.cleanup.localState, "removed")
  assert.equal(cleaned.body.cleanup.reason, null)
  assert.deepEqual(deleted, [{ localMirror: mirror, deleteSessions: false, force: false }])
  const persisted = JSON.parse(fs.readFileSync(file, "utf8")).records.find((record) => record.sessionId === "s-local")
  assert.equal(persisted.localState, "removed")

  const missing = await call(host, "POST", ROUTE, JSON.stringify({ action: "cleanup-local", sessionId: "s-missing" }))
  assert.equal(missing.status, 200)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, "CLEANUP_NOT_FOUND")
  assert.equal(missing.body.cleanup.sessionId, "s-missing")

  const required = await call(host, "POST", ROUTE, JSON.stringify({ action: "cleanup-local" }))
  assert.equal(required.status, 400)
  assert.equal(required.body.code, "SESSION_REQUIRED")

  const unavailable = await call(
    makeHost(),
    "POST",
    ROUTE,
    JSON.stringify({ action: "cleanup-local", sessionId: "s-local" }),
  )
  assert.equal(unavailable.status, 200)
  assert.equal(unavailable.body.ok, false)
  assert.equal(unavailable.body.code, "CLEANUP_STATE_UNAVAILABLE")
})

const RESTORE_REPO = "/work/demo"
const RESTORE_SOURCE = "session-restore-source"
const RESTORE_TARGET = "session-restore-target"
const RESTORE_SHORT = shortSessionId(RESTORE_SOURCE)
const { worktreePath: RESTORE_WORKTREE, branch: RESTORE_BRANCH } = worktreeLocation(RESTORE_REPO, RESTORE_SHORT)
const RESTORE_MIRROR = "/mirror/restore"
const RESTORE_MACHINE = "m1"
const restoreSignal = new AbortController().signal

function restoreRecord(overrides = {}) {
  const record = {
    version: 1,
    sessionId: RESTORE_TARGET,
    repository: RESTORE_REPO,
    worktreePath: RESTORE_WORKTREE,
    branch: RESTORE_BRANCH,
    sourceSessionId: RESTORE_SOURCE,
    machineId: RESTORE_MACHINE,
    status: "removed",
    reason: null,
    attempts: 1,
    updatedAt: 1600000000000,
    execution: { provider: "dsh-remote" },
    provider: "dsh-remote",
    ...overrides,
  }
  for (const key of Object.keys(record)) {
    if (record[key] === undefined) delete record[key]
  }
  return record
}

test("the restore action refuses missing, retained or unavailable remote states without changing records", async (t) => {
  const profileDir = makeProfileDir(t)
  const removed = restoreRecord()
  const file = writeCleanupState(profileDir, [
    removed,
    restoreRecord({
      sessionId: "s-retained",
      status: "retained",
      reason: { code: "WORKTREE_DIRTY", message: "The worktree has uncommitted changes." },
    }),
  ])
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })

  const missingId = await call(host, "POST", ROUTE, JSON.stringify({ action: "restore" }))
  assert.equal(missingId.status, 400)
  assert.equal(missingId.body.code, "SESSION_REQUIRED")
  const unknown = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "restore-worktree", sessionId: RESTORE_TARGET }),
  )
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.code, "UNKNOWN_ACTION")

  const notRemoved = await call(host, "POST", ROUTE, JSON.stringify({ action: "restore", sessionId: "s-retained" }))
  assert.equal(notRemoved.status, 200)
  assert.equal(notRemoved.body.ok, false)
  assert.equal(notRemoved.body.code, "WORKTREE_NOT_REMOVED")
  assert.equal(notRemoved.body.cleanup.status, "retained")
  assert.equal(notRemoved.body.cleanup.reason.code, "WORKTREE_DIRTY")

  const noRemote = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "restore", sessionId: RESTORE_TARGET }),
  )
  assert.equal(noRemote.status, 200)
  assert.equal(noRemote.body.ok, false)
  assert.equal(noRemote.body.code, "CAPABILITY_MISSING")
  assert.equal(noRemote.body.cleanup.status, "removed")
  assert.equal(noRemote.body.cleanup.reason, null)
  assert.equal(noRemote.body.cleanup.updatedAt, removed.updatedAt)
  assert.equal(noRemote.body.state.phase, "idle")

  const noRecord = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "restore", sessionId: "session-none" }),
  )
  assert.equal(noRecord.status, 200)
  assert.equal(noRecord.body.ok, false)
  assert.equal(noRecord.body.code, "CLEANUP_NOT_FOUND")
  assert.equal(noRecord.body.cleanup, null)

  const persisted = JSON.parse(fs.readFileSync(file, "utf8")).records
  const keptRemoved = persisted.find((record) => record.sessionId === RESTORE_TARGET)
  assert.equal(keptRemoved.status, "removed")
  assert.equal(keptRemoved.reason, null)
  assert.equal(keptRemoved.updatedAt, removed.updatedAt)
  assert.equal(persisted.find((record) => record.sessionId === "s-retained").status, "retained")
})

test("the restore action refuses a record from another machine without touching the remote host", async (t) => {
  const profileDir = makeProfileDir(t)
  writeCleanupState(profileDir, [restoreRecord()])
  const remote = createFakeRemote({ repo: RESTORE_REPO })
  const host = makeHost({
    profileContext: { dir: profileDir, name: "test" },
    services: {
      dshRemote: {
        async listRemoteProjects() {
          return [
            {
              dir: RESTORE_MIRROR,
              host: "192.0.2.1",
              port: 22,
              username: "demo",
              remotePath: RESTORE_WORKTREE,
              alias: "demo",
              machineId: "other-machine",
            },
          ]
        },
        async ensureRemoteWorkspace() {
          throw new Error("another host must not be touched")
        },
      },
      sessions: {
        get(id) {
          return { id, header: { cwd: RESTORE_MIRROR } }
        },
      },
    },
  })
  const refused = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "restore", sessionId: RESTORE_TARGET }),
  )
  assert.equal(refused.status, 200)
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.code, "CLEANUP_MIRROR_UNAVAILABLE")
  assert.equal(refused.body.cleanup.status, "removed")
  assert.equal(remote.runs.length, 0)
  const persisted = JSON.parse(
    fs.readFileSync(path.join(profileDir, "dsh-remote-worktree", "cleanup.json"), "utf8"),
  ).records[0]
  assert.equal(persisted.status, "removed")
  assert.equal(persisted.reason, null)
})

test("the restore action recreates a removed worktree through the Host route and retains it", async (t) => {
  const profileDir = makeProfileDir(t)
  const remote = createFakeRemote({ repo: RESTORE_REPO })
  const runner = {
    async run(command) {
      return remote.run(command)
    },
    async close() {},
  }
  const details = await ensureRemoteWorktree(runner, RESTORE_REPO, RESTORE_SOURCE, restoreSignal, {
    reportBaseline: true,
    execution: { provider: "dsh-remote" },
  })
  const baseRecord = JSON.parse(remote.world.records.get(RESTORE_SHORT).base)
  const outcome = await removeRemoteWorktree(
    runner,
    {
      sourceSessionId: RESTORE_SOURCE,
      repository: details.repository,
      worktreePath: details.worktreePath,
      branch: details.branch,
      baseBranch: details.baseBranch,
      baseCommit: details.baseCommit,
      createdAt: baseRecord.createdAt,
      execution: { provider: "dsh-remote" },
    },
    restoreSignal,
  )
  assert.equal(outcome.status, "removed")
  const file = writeCleanupState(profileDir, [restoreRecord()])

  const moduleDir = path.join(profileDir, "node_modules", "dsh-remote")
  fs.mkdirSync(moduleDir, { recursive: true })
  fs.writeFileSync(
    path.join(moduleDir, "package.json"),
    JSON.stringify({ name: "dsh-remote", version: "0.0.0", exports: { "./deck-bridge": "./deck-bridge.mjs" } }),
    "utf8",
  )
  const fakeUrl = new URL("./fake-remote.mjs", import.meta.url).href
  const poolSource = [
    "import { createFakeRemote } from " + JSON.stringify(fakeUrl),
    "export class SystemOpenSshPool {",
    "  constructor() { this.remote = globalThis.__dshHostFakeRemote }",
    "  async exec(command) { return this.remote.run(command) }",
    "  async close() { await this.remote.close?.() }",
    "}",
    "",
  ].join("\n")
  fs.writeFileSync(path.join(moduleDir, "deck-bridge.mjs"), poolSource, "utf8")
  globalThis.__dshHostFakeRemote = remote
  t.after(() => {
    delete globalThis.__dshHostFakeRemote
  })

  const ensureCalls = []
  const host = makeHost({
    profileContext: { dir: profileDir, name: "test" },
    services: {
      dshRemote: {
        async listRemoteProjects() {
          return [
            {
              dir: RESTORE_MIRROR,
              host: "192.0.2.1",
              port: 22,
              username: "demo",
              remotePath: RESTORE_WORKTREE,
              alias: "demo",
              machineId: RESTORE_MACHINE,
            },
          ]
        },
        async ensureRemoteWorkspace(request) {
          ensureCalls.push(request)
          return {
            machineId: RESTORE_MACHINE,
            remotePath: RESTORE_WORKTREE,
            localMirror: RESTORE_MIRROR,
          }
        },
      },
      sessions: {
        get(id) {
          return { id, header: { cwd: RESTORE_MIRROR } }
        },
      },
    },
  })

  const restored = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "restore", sessionId: RESTORE_TARGET }),
  )
  assert.equal(restored.status, 200)
  assert.equal(restored.body.ok, true)
  assert.equal(restored.body.cleanup.status, "retained")
  assert.equal(restored.body.cleanup.reason.code, "WORKTREE_RESTORED")
  assert.equal(restored.body.cleanup.reason.message.includes("run cleanup again"), true)
  assert.equal(
    remote.world.worktrees.some((entry) => entry.path === RESTORE_WORKTREE && entry.branch === RESTORE_BRANCH),
    true,
  )
  assert.equal(remote.world.branches.has(RESTORE_BRANCH), true)
  assert.equal(remote.world.records.get(RESTORE_SHORT).removed, null)
  assert.deepEqual(ensureCalls, [
    { remotePath: RESTORE_WORKTREE, machineId: RESTORE_MACHINE, register: false },
  ])
  assert.equal(
    remote.runs.some((command) => command.includes("__RWT_RESTORE_PREPARE__")),
    true,
  )
  assert.equal(
    remote.runs.some((command) => command.includes("__RWT_RESTORE_COMMIT__")),
    true,
  )
  const persisted = JSON.parse(fs.readFileSync(file, "utf8")).records[0]
  assert.equal(persisted.status, "retained")
  assert.equal(persisted.reason.code, "WORKTREE_RESTORED")

  const again = await call(
    host,
    "POST",
    ROUTE,
    JSON.stringify({ action: "restore", sessionId: RESTORE_TARGET }),
  )
  assert.equal(again.status, 200)
  assert.equal(again.body.ok, false)
  assert.equal(again.body.code, "WORKTREE_NOT_REMOVED")
  assert.equal(again.body.cleanup.status, "retained")
})

const DEFAULT_SETTINGS = {
  executionMode: "auto",
  sshAlias: "",
  submodules: false,
  baseBranch: "",
  archiveCleanup: true,
  quotaGiB: 0,
  localMirrorCleanup: false,
  localMirrorQuotaGiB: 0,
}

test("the settings route reads defaults, validates updates atomically and keeps a damaged file untouched", async (t) => {
  const profileDir = makeProfileDir(t)
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const file = path.join(profileDir, "dsh-remote-worktree", "settings.json")

  const initial = await call(host, "GET", SETTINGS_ROUTE)
  assert.equal(initial.status, 200)
  assert.equal(initial.body.ok, true)
  assert.deepEqual(initial.body.file, { version: 1, revision: 0, global: DEFAULT_SETTINGS, workspaces: {} })
  assert.deepEqual(initial.body.defaults, DEFAULT_SETTINGS)
  assert.deepEqual(initial.body.workspaces, [])
  assert.equal(initial.body.workspacesAvailable, false)
  assert.equal(Object.prototype.hasOwnProperty.call(initial.body, "resolved"), false)
  assert.equal(fs.existsSync(file), false)

  const rejected = [
    ["{", 400, "BAD_REQUEST"],
    ["[]", 400, "BAD_REQUEST"],
    [JSON.stringify({ scope: "global", patch: {}, extra: true }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "profile", patch: {} }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global" }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", workspaceId: "ws-one", patch: {} }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "workspace", patch: {} }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "workspace", workspaceId: "bad/id", patch: {} }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { unknown: true } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { submodules: "yes" } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { baseBranch: "bad branch" } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { localMirrorQuotaGiB: -1 } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { localMirrorQuotaGiB: 1.5 } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { localMirrorQuotaGiB: 1048577 } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { localMirrorQuotaGiB: "5" } }), 400, "SETTINGS_INVALID"],
    [JSON.stringify({ scope: "global", patch: { localMirrorQuotaGiB: null } }), 400, "SETTINGS_INVALID"],
  ]
  for (const [body, status, code] of rejected) {
    const answer = await call(host, "POST", SETTINGS_ROUTE, body)
    assert.equal(answer.status, status, body)
    assert.equal(answer.body.ok, false, body)
    assert.equal(answer.body.code, code, body)
  }
  assert.equal(fs.existsSync(file), false)

  const invalidQuery = await call(host, "GET", SETTINGS_ROUTE + "?workspaceId=bad%2Fid")
  assert.equal(invalidQuery.status, 400)
  assert.equal(invalidQuery.body.code, "SETTINGS_INVALID")

  const globalUpdate = await call(
    host,
    "POST",
    SETTINGS_ROUTE,
    JSON.stringify({
      scope: "global",
      patch: { executionMode: "ssh", sshAlias: "demo-host", submodules: true, baseBranch: "main" },
    }),
  )
  assert.equal(globalUpdate.status, 200)
  assert.equal(globalUpdate.body.ok, true)
  const globalSettings = {
    executionMode: "ssh",
    sshAlias: "demo-host",
    submodules: true,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorCleanup: false,
    localMirrorQuotaGiB: 0,
  }
  assert.deepEqual(globalUpdate.body.file, { version: 1, revision: 1, global: globalSettings, workspaces: {} })
  assert.deepEqual(globalUpdate.body.resolved, { settings: globalSettings, scope: "global" })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), globalUpdate.body.file)

  const before = fs.readFileSync(file, "utf8")
  const badPatch = await call(
    host,
    "POST",
    SETTINGS_ROUTE,
    JSON.stringify({ scope: "global", patch: { executionMode: "ssh", unknown: 1 } }),
  )
  assert.equal(badPatch.status, 400)
  assert.equal(badPatch.body.code, "SETTINGS_INVALID")
  assert.equal(fs.readFileSync(file, "utf8"), before)

  const workspaceUpdate = await call(
    host,
    "POST",
    SETTINGS_ROUTE,
    JSON.stringify({
      scope: "workspace",
      workspaceId: "ws-demo",
      patch: { submodules: false, baseBranch: "release" },
    }),
  )
  assert.equal(workspaceUpdate.status, 200)
  assert.equal(workspaceUpdate.body.ok, true)
  assert.deepEqual(workspaceUpdate.body.file, {
    version: 1,
    revision: 2,
    global: globalSettings,
    workspaces: { "ws-demo": { submodules: false, baseBranch: "release" } },
  })
  assert.deepEqual(workspaceUpdate.body.resolved, {
    settings: {
      executionMode: "ssh",
      sshAlias: "demo-host",
      submodules: false,
      baseBranch: "release",
      archiveCleanup: true,
      quotaGiB: 0,
      localMirrorCleanup: false,
      localMirrorQuotaGiB: 0,
    },
    scope: "workspace",
  })

  const afterWrite = fs.readFileSync(file, "utf8")
  const badWorkspace = await call(
    host,
    "POST",
    SETTINGS_ROUTE,
    JSON.stringify({ scope: "workspace", workspaceId: "bad/id", patch: { submodules: true } }),
  )
  assert.equal(badWorkspace.status, 400)
  assert.equal(badWorkspace.body.code, "SETTINGS_INVALID")
  assert.equal(fs.readFileSync(file, "utf8"), afterWrite)

  const queried = await call(host, "GET", SETTINGS_ROUTE + "?workspaceId=ws-demo")
  assert.equal(queried.status, 200)
  assert.deepEqual(queried.body.resolved, workspaceUpdate.body.resolved)
  const globalOnly = await call(host, "GET", SETTINGS_ROUTE + "?workspaceId=ws-other")
  assert.equal(globalOnly.status, 200)
  assert.deepEqual(globalOnly.body.resolved, { settings: globalSettings, scope: "global" })

  const wrongMethod = await call(host, "PUT", SETTINGS_ROUTE)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.code, "METHOD_NOT_ALLOWED")

  const damagedDir = makeProfileDir(t)
  const damagedFile = path.join(damagedDir, "dsh-remote-worktree", "settings.json")
  fs.mkdirSync(path.dirname(damagedFile), { recursive: true })
  const damagedText = "{not json"
  fs.writeFileSync(damagedFile, damagedText, "utf8")
  const damagedHost = makeHost({ profileContext: { dir: damagedDir, name: "test" } })
  const damagedGet = await call(damagedHost, "GET", SETTINGS_ROUTE)
  assert.equal(damagedGet.status, 503)
  assert.equal(damagedGet.body.code, "SETTINGS_UNAVAILABLE")
  const damagedPost = await call(
    damagedHost,
    "POST",
    SETTINGS_ROUTE,
    JSON.stringify({ scope: "global", patch: { submodules: true } }),
  )
  assert.equal(damagedPost.status, 503)
  assert.equal(damagedPost.body.code, "SETTINGS_UNAVAILABLE")
  assert.equal(fs.readFileSync(damagedFile, "utf8"), damagedText)

  const unknownDir = makeProfileDir(t)
  const unknownFile = path.join(unknownDir, "dsh-remote-worktree", "settings.json")
  fs.mkdirSync(path.dirname(unknownFile), { recursive: true })
  const unknownText = JSON.stringify({ version: 1, global: { executionMode: "ssh" }, unknown: true })
  fs.writeFileSync(unknownFile, unknownText, "utf8")
  const unknownHost = makeHost({ profileContext: { dir: unknownDir, name: "test" } })
  const unknownGet = await call(unknownHost, "GET", SETTINGS_ROUTE)
  assert.equal(unknownGet.status, 503)
  assert.equal(unknownGet.body.code, "SETTINGS_UNAVAILABLE")
  assert.equal(fs.readFileSync(unknownFile, "utf8"), unknownText)

  const unavailable = makeHost()
  const noProfile = await call(unavailable, "GET", SETTINGS_ROUTE)
  assert.equal(noProfile.status, 503)
  assert.equal(noProfile.body.code, "SETTINGS_UNAVAILABLE")
})

test("the settings route lists only verifiable workspaces and degrades safely", async (t) => {
  const profileDir = makeProfileDir(t)
  const listed = makeHost({
    profileContext: { dir: profileDir, name: "test" },
    services: {
      workspaceRegistry: {
        list() {
          return [
            { id: "ws-demo", title: "Demo project" },
            { id: "ws-named", name: "Named fallback" },
            { id: "ws-bare" },
            { title: "missing id" },
            { id: "" },
            null,
          ]
        },
      },
    },
  })
  const available = await call(listed, "GET", SETTINGS_ROUTE)
  assert.equal(available.status, 200)
  assert.equal(available.body.ok, true)
  assert.equal(available.body.workspacesAvailable, true)
  assert.deepEqual(available.body.workspaces, [
    { id: "ws-demo", name: "Demo project" },
    { id: "ws-named", name: "Named fallback" },
    { id: "ws-bare", name: "ws-bare" },
  ])

  const throwing = makeHost({
    profileContext: { dir: makeProfileDir(t), name: "test" },
    services: {
      workspaceRegistry: {
        list() {
          throw new Error("registry unavailable")
        },
      },
    },
  })
  const failed = await call(throwing, "GET", SETTINGS_ROUTE)
  assert.equal(failed.status, 200)
  assert.equal(failed.body.ok, true)
  assert.equal(failed.body.workspacesAvailable, false)
  assert.deepEqual(failed.body.workspaces, [])

  const nonArray = makeHost({
    profileContext: { dir: makeProfileDir(t), name: "test" },
    services: { workspaceRegistry: { list: () => "not a list" } },
  })
  const invalid = await call(nonArray, "GET", SETTINGS_ROUTE)
  assert.equal(invalid.status, 200)
  assert.equal(invalid.body.workspacesAvailable, false)
  assert.deepEqual(invalid.body.workspaces, [])

  const missing = makeHost({ profileContext: { dir: makeProfileDir(t), name: "test" } })
  const absent = await call(missing, "GET", SETTINGS_ROUTE)
  assert.equal(absent.status, 200)
  assert.equal(absent.body.workspacesAvailable, false)
  assert.deepEqual(absent.body.workspaces, [])
})

test("the settings route clears workspace fields and rejects stale revisions with a conflict", async (t) => {
  const profileDir = makeProfileDir(t)
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const file = path.join(profileDir, "dsh-remote-worktree", "settings.json")

  const initial = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "global",
    patch: { executionMode: "ssh", sshAlias: "demo-host", submodules: true, baseBranch: "main" },
    expectedRevision: 0,
  }))
  assert.equal(initial.status, 200)
  assert.equal(initial.body.file.revision, 1)

  const workspace = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    patch: { submodules: false, baseBranch: "release", quotaGiB: 5 },
    expectedRevision: 1,
  }))
  assert.equal(workspace.status, 200)
  assert.equal(workspace.body.file.revision, 2)
  assert.deepEqual(workspace.body.file.workspaces, {
    "ws-demo": { submodules: false, baseBranch: "release", quotaGiB: 5 },
  })

  const cleared = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    clear: ["baseBranch", "quotaGiB"],
    expectedRevision: 2,
  }))
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.file.revision, 3)
  assert.deepEqual(cleared.body.file.workspaces, { "ws-demo": { submodules: false } })
  assert.equal(cleared.body.resolved.settings.baseBranch, "main")
  assert.equal(cleared.body.resolved.settings.quotaGiB, 0)
  assert.equal(cleared.body.resolved.scope, "workspace")

  const beforeConflict = fs.readFileSync(file, "utf8")
  const staleClear = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    clear: ["submodules"],
    expectedRevision: 2,
  }))
  assert.equal(staleClear.status, 409)
  assert.equal(staleClear.body.ok, false)
  assert.equal(staleClear.body.code, "SETTINGS_CONFLICT")
  assert.equal(fs.readFileSync(file, "utf8"), beforeConflict)

  for (const body of [
    { scope: "global", patch: { submodules: false }, expectedRevision: 2 },
    { scope: "workspace", workspaceId: "ws-demo", patch: { quotaGiB: 1 }, expectedRevision: 2 },
  ]) {
    const stale = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify(body))
    assert.equal(stale.status, 409, JSON.stringify(body))
    assert.equal(stale.body.code, "SETTINGS_CONFLICT")
    assert.equal(fs.readFileSync(file, "utf8"), beforeConflict)
  }

  const invalids = [
    [{ scope: "workspace", workspaceId: "ws-demo", clear: [] }, 400],
    [{ scope: "workspace", workspaceId: "ws-demo", clear: "submodules" }, 400],
    [{ scope: "workspace", workspaceId: "ws-demo", clear: ["unknown"] }, 400],
    [{ scope: "workspace", workspaceId: "ws-demo", clear: ["submodules", 1] }, 400],
    [{ scope: "global", clear: ["submodules"] }, 400],
    [{ scope: "workspace", workspaceId: "ws-demo", patch: {}, expectedRevision: "3" }, 400],
    [{ scope: "workspace", workspaceId: "ws-demo", patch: {}, expectedRevision: -1 }, 400],
    [{ scope: "workspace", workspaceId: "ws-demo", patch: { submodules: true }, clear: ["submodules"] }, 400],
  ]
  for (const [body, status] of invalids) {
    const answer = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify(body))
    assert.equal(answer.status, status, JSON.stringify(body))
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.code, "SETTINGS_INVALID")
  }
  assert.equal(fs.readFileSync(file, "utf8"), beforeConflict)

  const combined = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    patch: { quotaGiB: 2, baseBranch: "feature" },
    clear: ["submodules"],
    expectedRevision: 3,
  }))
  assert.equal(combined.status, 200)
  assert.equal(combined.body.file.revision, 4)
  assert.deepEqual(combined.body.file.workspaces["ws-demo"], { baseBranch: "feature", quotaGiB: 2 })
  assert.equal(combined.body.resolved.settings.submodules, true)
  assert.equal(combined.body.resolved.settings.baseBranch, "feature")
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), combined.body.file)

  const allCleared = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-demo",
    clear: ["baseBranch", "quotaGiB"],
    expectedRevision: 4,
  }))
  assert.equal(allCleared.status, 200)
  assert.equal(allCleared.body.file.revision, 5)
  assert.equal(Object.prototype.hasOwnProperty.call(allCleared.body.file.workspaces, "ws-demo"), false)
  assert.equal(allCleared.body.resolved.scope, "global")

  const legacy = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "global",
    patch: { submodules: false },
  }))
  assert.equal(legacy.status, 200)
  assert.equal(legacy.body.ok, true)
  assert.equal(legacy.body.file.revision, 6)
})

test("combined workspace changes persist once under conflicts and write failures", async (t) => {
  const profileDir = makeProfileDir(t)
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const file = path.join(profileDir, "dsh-remote-worktree", "settings.json")
  const seed = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "global",
    patch: { submodules: true, baseBranch: "main" },
    expectedRevision: 0,
  }))
  assert.equal(seed.status, 200)
  assert.equal(seed.body.file.revision, 1)
  const created = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-one",
    patch: { quotaGiB: 5, localMirrorCleanup: true },
    clear: ["baseBranch"],
    expectedRevision: 1,
  }))
  assert.equal(created.status, 200)
  assert.equal(created.body.file.revision, 2)
  assert.deepEqual(created.body.file.workspaces["ws-one"], { quotaGiB: 5, localMirrorCleanup: true })
  assert.equal(created.body.resolved.settings.baseBranch, "main")
  const beforeInvalid = fs.readFileSync(file, "utf8")
  const duplicate = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-one",
    patch: { quotaGiB: 9 },
    clear: ["quotaGiB"],
    expectedRevision: 2,
  }))
  assert.equal(duplicate.status, 400)
  assert.equal(duplicate.body.code, "SETTINGS_INVALID")
  assert.equal(fs.readFileSync(file, "utf8"), beforeInvalid)
  const race = await Promise.all([
    call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
      scope: "workspace",
      workspaceId: "ws-race",
      patch: { archiveCleanup: false },
      clear: ["quotaGiB"],
      expectedRevision: 2,
    })),
    call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
      scope: "workspace",
      workspaceId: "ws-race",
      patch: { archiveCleanup: true },
      clear: ["quotaGiB"],
      expectedRevision: 2,
    })),
  ])
  const winners = race.filter((answer) => answer.status === 200)
  const conflicts = race.filter((answer) => answer.status === 409)
  assert.equal(winners.length, 1)
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].body.code, "SETTINGS_CONFLICT")
  assert.equal(winners[0].body.file.revision, 3)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), winners[0].body.file)
  const beforeFailure = await call(host, "GET", SETTINGS_ROUTE)
  fs.rmSync(file)
  fs.mkdirSync(file)
  const failed = await call(host, "POST", SETTINGS_ROUTE, JSON.stringify({
    scope: "workspace",
    workspaceId: "ws-failed",
    patch: { submodules: true },
    clear: ["baseBranch"],
    expectedRevision: 3,
  }))
  assert.equal(failed.status, 500)
  assert.equal(failed.body.code, "SETTINGS_WRITE_FAILED")
  assert.equal(fs.statSync(file).isDirectory(), true)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["settings.json"])
  const afterFailure = await call(host, "GET", SETTINGS_ROUTE)
  assert.equal(afterFailure.status, 200)
  assert.deepEqual(afterFailure.body.file, beforeFailure.body.file)
  assert.equal(afterFailure.body.file.revision, 3)
})
test("the settings route sits behind both Host admission boundaries", async () => {
  const host = makeHost()
  const handlerCalls = countHandler(host.routes.web.get(SETTINGS_ROUTE), "handler")
  const unauthorized = await call(host, "GET", SETTINGS_ROUTE, undefined, {
    admission: { kind: "deny", status: 401 },
  })
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.raw, "unauthorized")
  assert.equal(handlerCalls(), 0)
  const forbidden = await call(host, "GET", SETTINGS_ROUTE, undefined, {
    admission: { kind: "deny", status: 403 },
  })
  assert.equal(forbidden.status, 403)
  assert.equal(handlerCalls(), 0)
  const unavailable = await call(host, "GET", SETTINGS_ROUTE, undefined, { admission: undefined })
  assert.equal(unavailable.status, 503)
  assert.equal(handlerCalls(), 0)
  const admitted = await call(host, "GET", SETTINGS_ROUTE)
  assert.equal(admitted.status, 503)
  assert.equal(admitted.body.code, "SETTINGS_UNAVAILABLE")
  assert.equal(handlerCalls(), 1)

  const fetchCalls = countHandler(host.routes.fetch.get("/api" + SETTINGS_ROUTE), "fetch")
  const guest = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + SETTINGS_ROUTE, { method: "GET" }),
    { principal: { kind: "guest" } },
  )
  assert.equal(guest.status, 403)
  assert.equal(fetchCalls(), 0)
  const owner = await fetchThroughHostBoundary(
    host,
    new Request("http://host/api" + SETTINGS_ROUTE, { method: "GET" }),
  )
  assert.equal(owner.status, 503)
  assert.equal((await owner.json()).code, "SETTINGS_UNAVAILABLE")
  assert.equal(fetchCalls(), 1)
})

test("the keep and unkeep actions persist the user's choice and report refused cleanup", async (t) => {
  const profileDir = makeProfileDir(t)
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  const file = path.join(profileDir, "dsh-remote-worktree", "cleanup.json")

  const kept = await call(host, "POST", ROUTE, JSON.stringify({ action: "keep", sessionId: "s-keep" }))
  assert.equal(kept.status, 200)
  assert.equal(kept.body.ok, true)
  assert.equal(kept.body.state.sessionId, "s-keep")
  assert.equal(kept.body.cleanup.sessionId, "s-keep")
  assert.equal(kept.body.cleanup.status, "retained")
  assert.equal(kept.body.cleanup.keep, true)
  assert.equal(kept.body.cleanup.reason.code, "CLEANUP_KEPT")
  const keptFile = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(keptFile.records.find((record) => record.sessionId === "s-keep").keep, true)

  const read = await call(host, "GET", ROUTE + "?sessionId=s-keep")
  assert.equal(read.body.cleanup.keep, true)
  assert.equal(read.body.cleanup.status, "retained")

  const keptAgain = await call(host, "POST", ROUTE, JSON.stringify({ action: "keep", sessionId: "s-keep" }))
  assert.equal(keptAgain.body.ok, true)
  assert.equal(keptAgain.body.cleanup.keep, true)

  const uncleaned = await call(host, "POST", ROUTE, JSON.stringify({ action: "unkeep", sessionId: "s-keep" }))
  assert.equal(uncleaned.status, 200)
  assert.equal(uncleaned.body.ok, true)
  assert.equal(uncleaned.body.cleanup.keep, false)
  assert.equal(uncleaned.body.cleanup.sessionId, "s-keep")
  assert.notEqual(uncleaned.body.cleanup.status, "retained")

  const missing = await call(host, "POST", ROUTE, JSON.stringify({ action: "unkeep", sessionId: "s-missing" }))
  assert.equal(missing.status, 200)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, "CLEANUP_NOT_FOUND")
  assert.equal(missing.body.cleanup.status, "blocked")
  assert.equal(missing.body.cleanup.reason.code, "CLEANUP_NOT_FOUND")
  const missingFile = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(missingFile.records.some((record) => record.sessionId === "s-missing"), false)

  const required = await call(host, "POST", ROUTE, JSON.stringify({ action: "keep" }))
  assert.equal(required.status, 400)
  assert.equal(required.body.code, "SESSION_REQUIRED")

  const unavailable = makeHost()
  const keptInMemory = await call(unavailable, "POST", ROUTE, JSON.stringify({ action: "keep", sessionId: "s1" }))
  assert.equal(keptInMemory.status, 200)
  assert.equal(keptInMemory.body.ok, false)
  assert.equal(keptInMemory.body.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(keptInMemory.body.cleanup, null)
  const notCleared = await call(unavailable, "POST", ROUTE, JSON.stringify({ action: "unkeep", sessionId: "s1" }))
  assert.equal(notCleared.status, 200)
  assert.equal(notCleared.body.ok, false)
  assert.equal(notCleared.body.code, "CLEANUP_STATE_UNAVAILABLE")
  assert.equal(notCleared.body.cleanup, null)
})

test("the keep action refuses a removed record without reviving it", async (t) => {
  const profileDir = makeProfileDir(t)
  const file = path.join(profileDir, "dsh-remote-worktree", "cleanup.json")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const record = {
    version: 1,
    sessionId: "s-removed",
    repository: "/work/demo",
    worktreePath: "/work/demo/.dsh/worktrees/s-removed",
    branch: "dsh-remove/s-removed",
    sourceSessionId: "s-source",
    machineId: "m1",
    status: "removed",
    reason: null,
    attempts: 1,
    updatedAt: 1700000000000,
    keep: false,
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, records: [record] }, null, 2) + "\n", "utf8")
  const host = makeHost({ profileContext: { dir: profileDir, name: "test" } })
  for (const action of ["keep", "unkeep"]) {
    const refused = await call(host, "POST", ROUTE, JSON.stringify({ action, sessionId: "s-removed" }))
    assert.equal(refused.status, 200)
    assert.equal(refused.body.ok, false)
    assert.equal(refused.body.code, "CLEANUP_REMOVED")
    assert.equal(refused.body.cleanup.status, "removed")
    assert.equal(refused.body.cleanup.keep, false)
    assert.equal(refused.body.cleanup.updatedAt, 1700000000000)
  }
  const persisted = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(persisted.records[0].status, "removed")
  assert.equal(persisted.records[0].keep, false)
  assert.equal(persisted.records[0].updatedAt, 1700000000000)
})

test("apply registers the read-only worktree tools and a failed registration leaves the Host working", async () => {
  const tools = []
  const disposed = []
  const host = makeHost({
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {
          disposed.push(tool.name)
        }
      },
    },
  })
  assert.deepEqual(tools.map((tool) => tool.name), [
    "remote_enter_worktree",
    "remote_worktree_status",
    "remote_exit_worktree",
  ])
  for (const tool of tools) {
    assert.equal(typeof tool.description, "string")
    assert.ok(tool.description.length > 0)
    assert.deepEqual(tool.parameters, { type: "object", properties: {}, additionalProperties: false })
    assert.equal(tool.output.schema.type, "object")
    assert.equal(typeof tool.output.render, "function")
    assert.equal(typeof tool.execute, "function")
  }
  const status = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(status.status, 200)
  assert.equal(status.body.ok, true)

  for (const dispose of host.disposers) {
    if (typeof dispose === "function") await dispose()
  }
  assert.deepEqual(disposed, [
    "remote_exit_worktree",
    "remote_worktree_status",
    "remote_enter_worktree",
  ])

  const attempts = []
  const rolledBack = []
  const failingHost = makeHost({
    tools: {
      register(tool) {
        attempts.push(tool.name)
        if (tool.name === "remote_worktree_status") throw new Error("tool service failed")
        return () => {
          rolledBack.push(tool.name)
        }
      },
    },
  })
  assert.deepEqual(attempts, ["remote_enter_worktree", "remote_worktree_status"])
  assert.deepEqual(rolledBack, ["remote_enter_worktree"])
  const state = await call(failingHost, "GET", ROUTE + "?sessionId=s1")
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true)
  const settings = await call(failingHost, "GET", SETTINGS_ROUTE)
  assert.equal(settings.status, 503)
  assert.equal(settings.body.code, "SETTINGS_UNAVAILABLE")

  const missingRegister = makeHost({ tools: {} })
  const stillWorks = await call(missingRegister, "GET", ROUTE + "?sessionId=s1")
  assert.equal(stillWorks.status, 200)
  assert.equal(stillWorks.body.ok, true)
})

/**
 * A context that behaves like Cordis: only the declared members are reachable, and every other
 * property read throws the access error a fiber without `inject` gets.
 */
function cordisCtx(members) {
  return new Proxy(members, {
    get(base, prop, receiver) {
      if (typeof prop === "symbol" || prop in base) return Reflect.get(base, prop, receiver)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
}

test("the Host entry reads no service property without inject", () => {
  const host = makeHost()
  assert.throws(() => host.ctx.dshRemote, /without inject/)
  assert.throws(() => host.ctx.sessionController, /without inject/)
  assert.equal(typeof host.ctx.get("connection").fetch.register, "function")
})

test("the Host state JSON exposes four-stage progress and attempt history", async () => {
  const host = makeHost()
  const idle = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(idle.body.state.progress, null)
  assert.deepEqual(idle.body.state.attemptHistory, [])
  const armed = await call(host, "POST", ROUTE, JSON.stringify({ action: "arm", sessionId: "s1", name: "x" }))
  assert.equal(armed.body.state.progress, null)
  assert.deepEqual(armed.body.state.attemptHistory, [])
  const agent = makeAgent("s1", "/mirror/demo/src")
  const message = { id: "m1", content: [{ type: "text", text: "hello" }] }
  agent.inbox.nextTurn.push(message)
  host.listeners.get("agent/inbox/inserted")({ agent, message })
  await settle()
  const held = await call(host, "GET", ROUTE + "?sessionId=s1")
  assert.equal(held.body.ok, true)
  const state = held.body.state
  assert.equal(state.phase, "failed")
  assert.equal(state.error.code, "CAPABILITY_MISSING")
  assert.equal(state.progress.attempt, 1)
  assert.equal(state.progress.failedStage, "prepare")
  assert.equal(state.progress.current, null)
  assert.equal(state.progress.error.code, "CAPABILITY_MISSING")
  assert.deepEqual(
    state.progress.stages.map((entry) => [entry.stage, entry.state]),
    [
      ["prepare", "failed"],
      ["checkout", "pending"],
      ["submodules", "pending"],
      ["bind", "pending"],
    ],
  )
  assert.equal(typeof state.progress.startedAt, "number")
  assert.equal(typeof state.progress.updatedAt, "number")
  assert.ok(state.progress.updatedAt >= state.progress.startedAt)
  assert.equal(state.attemptHistory.length, 1)
  const record = state.attemptHistory[0]
  assert.equal(record.attempt, 1)
  assert.equal(record.outcome, "failed")
  assert.equal(record.failedStage, "prepare")
  assert.equal(record.error.code, "CAPABILITY_MISSING")
  assert.ok(record.endedAt >= record.startedAt)
})
