// Checks the trace events of a call to a hosted MCP server (issue #275). Each one names
// the site whose agent makes the call as its origin, as the runner's other events do, so
// the ⚙ Developer breadcrumb reads "site ▸ MCP host" instead of "undefined ▸ MCP host".
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the MCP server are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn in which an agent calls a tool on a hosted MCP server, and reads
 * the turn's trace.
 *
 * The server is on a host of its own and is written as the { url, tools } descriptor that
 * references/network_design.md documents.
 */
class McpOriginTest {
  static MCP_URL = "https://tools.test/mcp";
  static MCP_ORIGIN = "https://tools.test";
  static MCP_TOOL = {url: McpOriginTest.MCP_URL, tools: ["tide_times"]};
  // The tool name the runtime gives the server's tool (runner.js, safeName).
  static TOOL_NAME = "mcp_tide_times";
  // The caller's model, which a partner also runs on when the visitor picked none.
  static MODEL = {llm_config: {model_name: "caller-model"}};

  /**
   * Answer one JSON-RPC request as a hosted MCP server does. The answer to tools/call is
   * a stream with a progress notification before the result.
   *
   * :param init: The fetch options of the request.
   * :return: The response.
   */
  static answer(init) {
    const request = JSON.parse(init.body);
    if (request.id === undefined) {
      return new Response(null, {status: 202});
    }
    const results = {
      "initialize": {protocolVersion: "2025-06-18", capabilities: {tools: {}}, serverInfo: {name: "tides", version: "1.0.0"}},
      "tools/list": {tools: [{name: "tide_times", description: "Tide times for a day.",
        inputSchema: {type: "object", properties: {request: {type: "string"}}}}]},
      "tools/call": {content: [{type: "text", text: "High tide on Saturday is at 10:40."}]},
    };
    const reply = {jsonrpc: "2.0", id: request.id, result: results[request.method]};
    if (request.method !== "tools/call") {
      return new Response(JSON.stringify(reply), {status: 200, headers: {"Content-Type": "application/json"}});
    }
    const progress = {jsonrpc: "2.0", method: "notifications/progress",
      params: {progressToken: 1, progress: 1, total: 2, message: "Reading the tide table"}};
    return new Response(`data: ${JSON.stringify(progress)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
      {status: 200, headers: {"Content-Type": "text/event-stream"}});
  }

  /**
   * Let a site's manifest name the MCP server's origin in allowed_peers.
   *
   * :param sites: The fake sites.
   * :param site: The site's origin.
   */
  static allowServer(sites, site) {
    sites.files.get(`${site}/agent-manifest.json`).allowed_peers.push(McpOriginTest.MCP_ORIGIN);
  }

  /**
   * Run one visitor turn, with the MCP server answering beside the fake sites.
   *
   * :param sites: The fake sites.
   * :return: The turn's result and the engine's trace events.
   */
  static async runTurn(sites) {
    sites.install();
    const sitesFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => (String(input) === McpOriginTest.MCP_URL
      ? McpOriginTest.answer(init)
      : sitesFetch(input, init));
    try {
      // With no consent hook, the engine allows the calls, as in a headless page.
      const engine = new Engine({originUrl: FakeSites.CALLER, byokKey: FakeSites.KEY});
      const result = await engine.runTurn(FakeSites.REQUEST);
      return {result, events: engine.trace.events};
    } finally {
      sites.restore();
    }
  }

  /**
   * The breadcrumb line each MCP call's start event gives (ui.js), by JSON-RPC method.
   *
   * :param events: The trace events.
   * :return: One "method: origin ▸ peer" line per call.
   */
  static breadcrumbs(events) {
    const lines = [];
    for (const ev of events) {
      if (ev.kind === "mcp_call" && ev.phase === "start") {
        lines.push(`${ev.method}: ${ev.origin} ▸ ${ev.peerOrigin}`);
      }
    }
    return lines;
  }

  /**
   * The caller's own agent calls the server. Every MCP event names the caller's host, the
   * progress note too.
   */
  static async testCallerAgentCall() {
    const caller = FakeSites.network(McpOriginTest.MODEL, [
      FakeSites.agent("caller_front", [McpOriginTest.MCP_TOOL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [McpOriginTest.TOOL_NAME],
    });
    McpOriginTest.allowServer(sites, FakeSites.CALLER);
    const {result, events} = await McpOriginTest.runTurn(sites);
    assert.equal(result.text, "caller_front answer");
    assert.deepEqual(McpOriginTest.breadcrumbs(events), [
      "initialize: caller.test ▸ tools.test",
      "notifications/initialized: caller.test ▸ tools.test",
      "tools/list: caller.test ▸ tools.test",
      "tools/call: caller.test ▸ tools.test",
    ]);
    const progress = events.filter((ev) => ev.kind === "tool_progress");
    assert.equal(progress.length, 1, "The server's progress notification left no note.");
    assert.equal(progress[0].origin, "caller.test");
    assert.deepEqual(sites.unexpected, []);
  }

  /**
   * A partner network's agent calls the server. Its MCP events name the partner's host,
   * whose agent made the call, not the page's.
   */
  static async testPartnerAgentCall() {
    const caller = FakeSites.network(McpOriginTest.MODEL, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [McpOriginTest.MCP_TOOL], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [FakeSites.PARTNER_TOOL],
      partner_front: [McpOriginTest.TOOL_NAME],
    });
    McpOriginTest.allowServer(sites, FakeSites.PARTNER);
    const {result, events} = await McpOriginTest.runTurn(sites);
    assert.equal(result.text, "caller_front answer");
    assert.equal(sites.calls("partner_front"), 2, "The partner's agent did not call the server and answer.");
    assert.deepEqual(McpOriginTest.breadcrumbs(events), [
      "initialize: partner.test ▸ tools.test",
      "notifications/initialized: partner.test ▸ tools.test",
      "tools/list: partner.test ▸ tools.test",
      "tools/call: partner.test ▸ tools.test",
    ]);
    assert.deepEqual(sites.unexpected, []);
  }

  /**
   * The caller's agent and then a partner's agent call the server, through the one client
   * the engine keeps for its URL. Each call names the network whose agent makes it. The
   * client starts its session once, for the caller, which reaches the server first.
   */
  static async testSharedServer() {
    const caller = FakeSites.network(McpOriginTest.MODEL, [
      FakeSites.agent("caller_front", [McpOriginTest.MCP_TOOL, FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [McpOriginTest.MCP_TOOL], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [McpOriginTest.TOOL_NAME, FakeSites.PARTNER_TOOL],
      partner_front: [McpOriginTest.TOOL_NAME],
    });
    McpOriginTest.allowServer(sites, FakeSites.CALLER);
    McpOriginTest.allowServer(sites, FakeSites.PARTNER);
    const {result, events} = await McpOriginTest.runTurn(sites);
    assert.equal(result.text, "caller_front answer");
    assert.deepEqual(McpOriginTest.breadcrumbs(events), [
      "initialize: caller.test ▸ tools.test",
      "notifications/initialized: caller.test ▸ tools.test",
      "tools/list: caller.test ▸ tools.test",
      "tools/call: caller.test ▸ tools.test",
      "tools/list: partner.test ▸ tools.test",
      "tools/call: partner.test ▸ tools.test",
    ]);
    const progress = events.filter((ev) => ev.kind === "tool_progress").map((ev) => ev.origin);
    assert.deepEqual(progress, ["caller.test", "partner.test"]);
    assert.deepEqual(sites.unexpected, []);
  }
}

test("an MCP call by the caller's agent names the caller as its origin", McpOriginTest.testCallerAgentCall);
test("an MCP call by a partner's agent names the partner as its origin", McpOriginTest.testPartnerAgentCall);
test("calls through one shared MCP client each name their own network", McpOriginTest.testSharedServer);
