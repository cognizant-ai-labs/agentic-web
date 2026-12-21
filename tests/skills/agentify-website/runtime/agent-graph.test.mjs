// Checks the boxes the ⚙ Developer agent graph draws for a front agent's tools (issue
// #275). An MCP server written as the { url, tools } descriptor that
// references/network_design.md documents is labeled by its host, as one written as a URL
// is, not "[object Object]".
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The graph is drawn into a plain object that stands in for the page element.
import assert from "node:assert/strict";
import test from "node:test";
import { AgentNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";
import { renderNodes } from "../../../../skills/agentify-website/runtime/ui.js";

/**
 * Draws the graph of a network with one front agent and reads its tool boxes.
 */
class AgentGraphTest {
  static MCP_URL = "https://tools.test/mcp";

  /**
   * Draw the graph of a network whose front agent has these tools.
   *
   * :param tools: The front agent's tools.
   * :return: The icon and label of each tool box, in order.
   */
  static toolBoxes(tools) {
    const network = new AgentNetwork({
      tools: [
        {
          name: "front",
          function: {
            description: "The front agent.",
          },
          instructions: "Answer the request.",
          tools: tools,
        },
      ],
    }, "graph_net");
    const element = {innerHTML: ""};
    renderNodes(element, network, new Set());
    const boxes = [];
    const pattern = /<div class="ns-tbox leaf[^"]*"[^>]*><span class="ns-ticon">([^<]*)<\/span><span>([^<]*)<\/span>/g;
    for (const match of String(element.innerHTML).matchAll(pattern)) {
      boxes.push(`${match[1]} ${match[2]}`);
    }
    return boxes;
  }

  /**
   * An MCP server written as a descriptor is labeled by the host of its url.
   */
  static testDescriptorShowsHost() {
    assert.deepEqual(AgentGraphTest.toolBoxes([{url: AgentGraphTest.MCP_URL, tools: ["tide_times"]}]),
      ["🌐 tools.test"]);
  }

  /**
   * An MCP server written as a URL is still labeled by its host.
   */
  static testUrlShowsHost() {
    assert.deepEqual(AgentGraphTest.toolBoxes([AgentGraphTest.MCP_URL]), ["🌐 tools.test"]);
  }
}

test("an MCP server written as a descriptor is labeled by its host", AgentGraphTest.testDescriptorShowsHost);
test("an MCP server written as a URL is labeled by its host", AgentGraphTest.testUrlShowsHost);
