// Checks that the skill's runtime rejects a network that names two entries the same, as
// spec §3.1 asks ("Reject malformed networks, duplicate or missing agent references, ...
// before any model call") and as the conformance check already does (network.agents).
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { AgentNetwork, validateNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";

/**
 * Builds small networks and checks what validateNetwork says about their names.
 */
class ValidateNetworkTest {
  /**
   * One agent that the front agent can call.
   *
   * :param name: The agent's name.
   * :param instructions: Its instructions, which tell two definitions apart.
   * :return: The agent's definition.
   */
  static agent(name, instructions) {
    return {
      name,
      instructions,
      function: { description: name, parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } },
    };
  }

  /**
   * A network whose front agent calls "helper", with the given entries after it.
   *
   * :param entries: The definitions that follow the front agent.
   * :return: The AgentNetwork.
   */
  static network(entries) {
    const front = { name: "front", instructions: "FRONT", tools: ["helper"], function: { description: "front" } };
    return new AgentNetwork({ tools: [front, ...entries] }, "demo");
  }

  /**
   * Two agents named "helper" are an error that names the agent.
   */
  static testDuplicateIsAnError() {
    const network = ValidateNetworkTest.network([
      ValidateNetworkTest.agent("helper", "FIRST HELPER"),
      ValidateNetworkTest.agent("helper", "SECOND HELPER"),
    ]);
    assert.deepEqual(validateNetwork(network).errors, [
      'Two entries are named "helper". Agent and tool names must be unique in a network.',
    ]);
  }

  /**
   * A name used three times is reported once.
   */
  static testReportedOnce() {
    const helper = ValidateNetworkTest.agent("helper", "HELPER");
    const network = ValidateNetworkTest.network([helper, { ...helper }, { ...helper }]);
    assert.equal(validateNetwork(network).errors.length, 1);
  }

  /**
   * A network whose names are all different has no errors.
   */
  static testUniqueNamesPass() {
    const network = ValidateNetworkTest.network([ValidateNetworkTest.agent("helper", "HELPER")]);
    assert.deepEqual(validateNetwork(network).errors, []);
  }
}

test("two entries with one name are an error", ValidateNetworkTest.testDuplicateIsAnError);
test("a name used three times is reported once", ValidateNetworkTest.testReportedOnce);
test("unique names pass", ValidateNetworkTest.testUniqueNamesPass);
