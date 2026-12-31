// Checks that the skill's runtime rejects a tool reference that is not a name, a URL or
// an MCP descriptor, as the conformance check does (network.references) and as spec §3.1
// asks for malformed networks.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { AgentNetwork, validateNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";

/**
 * Builds a network whose helper lists one tool reference, and validates it.
 */
class ToolRefsTest {
  /**
   * Validate a network whose helper lists the given reference.
   *
   * :param ref: The helper's one tool reference.
   * :return: The validation errors.
   */
  static errorsFor(ref) {
    const network = new AgentNetwork({tools: [
      {name: "front", instructions: "FRONT", tools: ["helper"], function: {description: "front"}},
      {name: "helper", instructions: "HELPER", tools: [ref], function: {description: "helper"}},
      {name: "lookup", class: "lookup.Lookup", function: {description: "lookup"}},
    ]}, "demo");
    return validateNetwork(network).errors;
  }

  /**
   * A number, a boolean or null is an error that shows the value, and null does not throw.
   */
  static testNonNameIsAnError() {
    for (const [ref, shown] of [[42, "42"], [true, "true"], [null, "null"]]) {
      assert.deepEqual(ToolRefsTest.errorsFor(ref), [
        `helper lists a tool that is not a name, a URL or an MCP descriptor: ${shown}.`,
      ]);
    }
  }

  /**
   * A name, an MCP URL and an MCP descriptor pass.
   */
  static testNamesUrlsAndDescriptorsPass() {
    for (const ref of ["lookup", "https://tools.example/mcp", {url: "https://tools.example/mcp"}]) {
      assert.deepEqual(ToolRefsTest.errorsFor(ref), [], JSON.stringify(ref));
    }
  }
}

test("a tool reference that is a number, a boolean or null is an error", ToolRefsTest.testNonNameIsAnError);
test("names, MCP URLs and MCP descriptors pass", ToolRefsTest.testNamesUrlsAndDescriptorsPass);
