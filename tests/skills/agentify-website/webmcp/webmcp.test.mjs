// Tests for the optional WebMCP template (templates/webmcp.js), with a stand-in
// modelContext and a stand-in site-actions.js.
//   node --test tests/skills/agentify-website/webmcp/webmcp.test.mjs
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, cpSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const SKILL = fileURLToPath(new URL("../../../../skills/agentify-website/", import.meta.url));

// A site folder with the template, the runtime and a small actions module.
const site = mkdtempSync(join(tmpdir(), "webmcp-site-"));
cpSync(join(SKILL, "templates", "webmcp.js"), join(site, "webmcp.js"));
mkdirSync(join(site, "runtime"));
cpSync(join(SKILL, "runtime"), join(site, "runtime"), { recursive: true });
writeFileSync(join(site, "site-actions.js"), `
export const calls = [];
export function registerActions(actions) {
  actions.register({ name: "get_menu", description: "Read the menu.", effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => ({ items: ["margherita"] }) });
  actions.register({ name: "add_to_cart", description: "Add a pizza.", effect: "write",
    inputSchema: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", enum: ["margherita"] } } },
    execute: (a) => { calls.push(["add", a]); return { ok: true, cart: [a.id] }; } });
  actions.register({ name: "place_order", description: "Place the order.", effect: "irreversible",
    inputSchema: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", minLength: 1 } } },
    execute: (a) => { calls.push(["order", a]); return { ok: true, order: "A1" }; } });
  actions.register({ name: "partner_read", description: "Bridge only.", effect: "read", availability: "bridge",
    inputSchema: { type: "object" }, execute: () => ({}) });
  actions.register({ name: "clear_cart", description: "Empty the cart.", effect: "irreversible",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => { calls.push(["clear"]); return { ok: true }; } });
  actions.register({ name: "top_only", description: "Top-level only.", effect: "read", availability: "top-level",
    inputSchema: { type: "object" }, execute: () => ({}) });
  actions.register({ name: "save_card", description: "Uses sly_data.", effect: "write", slyData: { reads: ["card"] },
    inputSchema: { type: "object" }, execute: () => ({}) });
  actions.register({ name: "slow_lookup", description: "Waits for the server.", effect: "read", timeoutMs: 100,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: (a, context) => { calls.push(["slow", context]); return slow.promise; } });
  actions.register({ name: "slow_write", description: "Saves on the server.", effect: "write",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: (a, context) => { calls.push(["slow_write", context]); return slow.promise; } });
}
export const slow = { promise: new Promise(() => {}) };
`);
const { SiteWebMCP } = await import(pathToFileURL(join(site, "webmcp.js")).href);
const { calls, slow } = await import(pathToFileURL(join(site, "site-actions.js")).href);

/** A stand-in for the browser's modelContext. */
class FakeModelContext {
  constructor() {
    this.tools = new Map();
  }
  registerTool(tool) {
    this.tools.set(tool.name, tool);
  }
}

/** Replace Node's read-only navigator with a stand-in. */
const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });

/** A stand-in for the spec's window.toolManager, which honours the registration signal. */
class FakeToolManager {
  constructor() {
    this.tools = new Map();
  }
  registerTool(tool, options = {}) {
    if (this.tools.has(tool.name)) {
      return Promise.reject(new DOMException("duplicate name", "InvalidStateError"));
    }
    this.tools.set(tool.name, tool);
    options.signal?.addEventListener("abort", () => this.tools.delete(tool.name));
    return Promise.resolve();
  }
}

let mc;
/** The site's agent-manifest.json, or null when it is missing. */
let manifest;
beforeEach(() => {
  mc = new FakeModelContext();
  setNavigator({ modelContext: mc });
  delete globalThis.toolManager;
  slow.promise = new Promise(() => {});
  manifest = { actions: { agentTools: ["get_menu", "add_to_cart", "place_order", "partner_read", "clear_cart", "top_only", "save_card", "slow_lookup", "slow_write"] } };
  globalThis.fetch = async (url) => {
    assert.equal(String(url), pathToFileURL(join(realpathSync(site), "agent-manifest.json")).href);
    return manifest ? Response.json(manifest) : new Response("", { status: 404 });
  };
  globalThis.location = { origin: "https://pizza.example" };
  calls.length = 0;
});

const text = (r) => r.content[0].text;

test("without modelContext nothing is registered", async () => {
  setNavigator({});
  assert.deepEqual(await SiteWebMCP.register(), []);
});

test("reads and writes are offered; bridge-only and unconfirmable actions are not", async () => {
  assert.deepEqual(await SiteWebMCP.register(), ["get_menu", "add_to_cart", "slow_lookup", "slow_write"]);
  assert.equal(mc.tools.get("get_menu").annotations.readOnlyHint, true);
  assert.equal(mc.tools.get("add_to_cart").annotations.readOnlyHint, undefined);
});

test("a read runs and returns JSON text", async () => {
  await SiteWebMCP.register();
  const r = await mc.tools.get("get_menu").execute({});
  assert.deepEqual(JSON.parse(text(r)), { items: ["margherita"] });
  assert.equal(r.isError, undefined);
});

test("arguments are validated before execute runs", async () => {
  await SiteWebMCP.register();
  const r = await mc.tools.get("add_to_cart").execute({ id: "pineapple" });
  assert.equal(r.isError, true);
  assert.match(text(r), /^Nothing ran/);
  assert.equal(calls.length, 0);
});

test("an irreversible action runs only after the page's own confirmation", async () => {
  const asked = [];
  await SiteWebMCP.register({ confirm: async (items) => (asked.push(items), false) });
  const tool = mc.tools.get("place_order");
  assert.equal(tool.annotations.consequentialHint, true);
  let r = await tool.execute({ name: "Sam" });
  assert.equal(r.isError, true);
  assert.match(text(r), /declined/);
  assert.equal(calls.length, 0);
  assert.equal(asked[0][0].origin, "https://pizza.example");
  await SiteWebMCP.register({ confirm: async () => true });
  r = await mc.tools.get("place_order").execute({ name: "Sam" });
  assert.deepEqual(JSON.parse(text(r)), { ok: true, order: "A1" });
  assert.deepEqual(calls, [["order", { name: "Sam" }]]);
});

test("a site refusal is a tool error, and a confirm that throws runs nothing", async () => {
  await SiteWebMCP.register({ confirm: async () => { throw new Error("The cart changed."); } });
  const r = await mc.tools.get("place_order").execute({ name: "Sam" });
  assert.equal(r.isError, true);
  assert.match(text(r), /The cart changed/);
  assert.equal(calls.length, 0);
});

test("provideContext is used when registerTool is missing", async () => {
  let provided = null;
  setNavigator({ modelContext: { provideContext: (ctx) => (provided = ctx) } });
  assert.deepEqual(await SiteWebMCP.register(), ["get_menu", "add_to_cart", "slow_lookup", "slow_write"]);
  assert.equal(provided.tools.length, 4);
});

test("window.toolManager gets the spec's shape and wins over modelContext", async () => {
  const tm = new FakeToolManager();
  globalThis.toolManager = tm;
  assert.deepEqual(await SiteWebMCP.register({ confirm: async () => true }), ["get_menu", "add_to_cart", "place_order", "clear_cart", "slow_lookup", "slow_write"]);
  assert.equal(mc.tools.size, 0);
  const order = tm.tools.get("place_order");
  assert.equal(order.naturalLanguageProperties.description, "Place the order.");
  assert.deepEqual(order.naturalLanguageProperties.annotations, { consequentialHint: true });
  assert.deepEqual(order.naturalLanguageProperties.outputSchema.required, ["content"]);
  assert.equal(order.inputSchema, undefined);
  const r = await order.execute({ name: "Sam" });
  assert.deepEqual(JSON.parse(text(r)), { ok: true, order: "A1" });
});

test("registering again withdraws the first set instead of clashing", async () => {
  const tm = new FakeToolManager();
  globalThis.toolManager = tm;
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    await SiteWebMCP.register();
    await SiteWebMCP.register({ confirm: async () => true });
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    console.warn = warn;
  }
  assert.deepEqual([...tm.tools.keys()], ["get_menu", "add_to_cart", "place_order", "clear_cart", "slow_lookup", "slow_write"]);
  assert.equal(warnings.length, 0);
});

test("input that is not an object is rejected, not run as {}", async () => {
  const asked = [];
  await SiteWebMCP.register({ confirm: async (items) => (asked.push(items), true) });
  for (const input of ["anything", 42]) {
    const r = await mc.tools.get("clear_cart").execute(input);
    assert.equal(r.isError, true);
    assert.match(text(r), /^Nothing ran/);
  }
  assert.equal(asked.length, 0);
  assert.equal(calls.length, 0);
});

test("top-level and sly_data actions are not offered", async () => {
  await SiteWebMCP.register({ confirm: async () => true });
  assert.equal(mc.tools.has("top_only"), false);
  assert.equal(mc.tools.has("save_card"), false);
  assert.equal(mc.tools.has("partner_read"), false);
});

test("a second call to a running action runs nothing", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  await SiteWebMCP.register({ confirm: async () => (await gate, true) });
  const first = mc.tools.get("place_order").execute({ name: "Sam" });
  const second = await mc.tools.get("place_order").execute({ name: "Kim" });
  assert.equal(second.isError, true);
  assert.match(text(second), /already running/);
  release();
  assert.deepEqual(JSON.parse(text(await first)), { ok: true, order: "A1" });
  assert.deepEqual(calls, [["order", { name: "Sam" }]]);
});

test("execute gets a request id and signal, and a timeout is an unknown outcome", async () => {
  await SiteWebMCP.register();
  const r = await mc.tools.get("slow_lookup").execute({});
  assert.equal(r.isError, true);
  assert.match(text(r), /^Unknown outcome: the action timed out/);
  const [[name, context]] = calls;
  assert.equal(name, "slow");
  assert.match(context.requestId, /^webmcp:/);
  assert.equal(context.signal.aborted, true);
});

test("an action missing from the manifest's agentTools is not offered", async () => {
  manifest.actions.agentTools = ["get_menu", "place_order"];
  assert.deepEqual(await SiteWebMCP.register({ confirm: async () => true }), ["get_menu", "place_order"]);
  assert.deepEqual([...mc.tools.keys()], ["get_menu", "place_order"]);
});

test("without a readable manifest nothing is offered", async () => {
  manifest = null;
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await SiteWebMCP.register({ confirm: async () => true }), []);
  } finally {
    console.warn = warn;
  }
  assert.equal(mc.tools.size, 0);
});

test("two calls to a read run at the same time", async () => {
  let release;
  slow.promise = new Promise((resolve) => (release = resolve));
  await SiteWebMCP.register();
  const both = [mc.tools.get("slow_lookup").execute({}), mc.tools.get("slow_lookup").execute({})];
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 2);
  release({ ok: true });
  for (const r of await Promise.all(both)) {
    assert.deepEqual(JSON.parse(text(r)), { ok: true });
  }
});

test("a second call to a running write runs nothing", async () => {
  let release;
  slow.promise = new Promise((resolve) => (release = resolve));
  await SiteWebMCP.register();
  const first = mc.tools.get("slow_write").execute({});
  const second = await mc.tools.get("slow_write").execute({});
  assert.equal(second.isError, true);
  assert.match(text(second), /already running/);
  release({ ok: true });
  assert.deepEqual(JSON.parse(text(await first)), { ok: true });
  assert.equal(calls.length, 1);
});

test("a call cancelled while the dialog is open runs nothing, even when confirmed", async () => {
  let release;
  let given;
  const gate = new Promise((resolve) => (release = resolve));
  await SiteWebMCP.register({ confirm: async (items, options) => { given = options.signal; await gate; return true; } });
  const agent = new AbortController();
  const call = mc.tools.get("place_order").execute({ name: "Sam" }, { signal: agent.signal });
  agent.abort();
  release();
  const r = await call;
  assert.equal(r.isError, true);
  assert.match(text(r), /^Nothing ran: the call was cancelled/);
  assert.equal(given, agent.signal);
  assert.equal(calls.length, 0);
});

test("a call cancelled before it starts asks and runs nothing", async () => {
  let asked = 0;
  await SiteWebMCP.register({ confirm: async () => (asked++, true) });
  for (const [name, args] of [["place_order", { name: "Sam" }], ["add_to_cart", { id: "margherita" }]]) {
    const r = await mc.tools.get(name).execute(args, { signal: AbortSignal.abort() });
    assert.match(text(r), /^Nothing ran: the call was cancelled/);
  }
  assert.equal(asked, 0);
  assert.equal(calls.length, 0);
});

test("cancelling a running call aborts the action's signal", async () => {
  let release;
  slow.promise = new Promise((resolve) => (release = resolve));
  await SiteWebMCP.register();
  const agent = new AbortController();
  const call = mc.tools.get("slow_write").execute({}, { signal: agent.signal });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const [[, context]] = calls;
  assert.equal(context.signal.aborted, false);
  agent.abort();
  assert.equal(context.signal.aborted, true);
  release({ ok: true });
  await call;
});
