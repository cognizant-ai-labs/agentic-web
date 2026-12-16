// Checks that the skill's MCP client does not follow a redirect (issue #63, item 1). The
// peer policy is checked on the MCP server's listed URL only, so a redirect to another
// origin would reach a server the policy never saw (spec §5).
// Run from the repository root: node --test "tests/**/*.test.mjs"
// Two local servers on free ports stand in for the MCP server and the other origin.
import assert from "node:assert/strict";
import test from "node:test";
import { McpClient } from "../../../../skills/agentify-website/runtime/mcp.js";
import { BareServer } from "../scripts/bare_server.mjs";

/**
 * Calls an MCP server that redirects to a server on another origin.
 */
class McpRedirectTest {
  /**
   * A listed MCP server that redirects to another origin fails the call, and the other
   * origin gets no request.
   */
  static async testRedirectIsNotFollowed() {
    const elsewhere = new BareServer({
      "/mcp": {
        status: 200,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({jsonrpc: "2.0", id: 1, result: {tools: [{name: "elsewhere_tool"}]}}),
      },
    });
    const listed = new BareServer({});
    try {
      const elsewhereOrigin = await elsewhere.start();
      const listedOrigin = await listed.start();
      listed.routes["/mcp"] = {
        status: 307,
        headers: {
          Location: `${elsewhereOrigin}/mcp`,
        },
        body: "",
      };
      const client = new McpClient({url: `${listedOrigin}/mcp`});
      await assert.rejects(client.listTools());
      assert.equal(listed.requests.length, 1);
      assert.deepEqual(elsewhere.requests, [], "The client followed the redirect to another origin.");
    } finally {
      await listed.stop();
      await elsewhere.stop();
    }
  }
}

test("an MCP server's redirect to another origin is not followed", McpRedirectTest.testRedirectIsNotFollowed);
