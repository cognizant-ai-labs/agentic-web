// Checks that the skill's runtime rejects a manifest front_man that is not an agent of
// its network, as spec §3.1 asks ("Reject ... an invalid front agent ... before any model
// call") and as the conformance check already does (network.front_agent).
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { AgentNetwork, validateNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Builds networks and manifests whose front_man is or is not one of the agents.
 */
class FrontManTest {
  /**
   * A network with a front agent that calls a helper.
   *
   * :param extra: More entries after the two agents.
   * :return: The network definition.
   */
  static network(extra) {
    return FakeSites.network({llm_config: {model_name: "caller-model"}}, [
      FakeSites.agent("caller_front", ["caller_helper"], {}),
      FakeSites.agent("caller_helper", [], {}),
      ...extra,
    ]);
  }

  /**
   * Run one visitor turn on a caller whose manifest names the given front_man.
   *
   * :param front: The front_man the manifest names.
   * :return: The fake sites, and the error the turn threw, or null.
   */
  static async runTurn(front) {
    const partner = FakeSites.network({}, [FakeSites.agent("partner_front", [], {})]);
    const sites = new FakeSites(FrontManTest.network([]), partner, {caller_front: [], caller_helper: []});
    sites.files.get(`${FakeSites.CALLER}/agent-manifest.json`).networks[0].front_man = front;
    sites.install();
    try {
      const engine = new Engine({originUrl: FakeSites.CALLER, byokKey: FakeSites.KEY});
      await engine.runTurn(FakeSites.REQUEST, {});
      return {sites, error: null};
    } catch (error) {
      return {sites, error};
    } finally {
      sites.restore();
    }
  }

  /**
   * A front_man that names no agent stops the turn before any model call.
   */
  static async testEngineRefusesMissingFrontMan() {
    const {sites, error} = await FrontManTest.runTurn("ghost");
    assert.match(String(error?.message), /front_man "ghost" is not an agent in the network\./);
    assert.deepEqual(sites.requests, []);
  }

  /**
   * A front_man that names an agent runs as before.
   */
  static async testEngineRunsWithValidFrontMan() {
    const {error} = await FrontManTest.runTurn("caller_front");
    assert.equal(error, null);
  }

  /**
   * A front_man that names no entry, or names a coded or toolbox tool, is an error.
   */
  static testInvalidFrontMan() {
    const tools = [{name: "lookup", class: "lookup.Lookup", function: {description: "lookup"}}, {name: "maps", toolbox: "maps"}];
    const cases = [
      ["ghost", 'front_man "ghost" is not an agent in the network.'],
      ["lookup", 'front_man "lookup" is a coded tool, not an agent.'],
      ["maps", 'front_man "maps" is a toolbox tool, not an agent.'],
    ];
    for (const [front, error] of cases) {
      const network = new AgentNetwork(FrontManTest.network(tools), "caller_net", front);
      assert.deepEqual(validateNetwork(network).errors, [error], front);
    }
  }

  /**
   * Any agent of the network is a valid front_man, and declaring one does not change
   * the agent the run starts at.
   */
  static testValidFrontManKeepsTheStart() {
    const network = new AgentNetwork(FrontManTest.network([]), "caller_net", "caller_helper");
    assert.deepEqual(validateNetwork(network).errors, []);
    assert.equal(network.findFrontMan(), "caller_front");
  }
}

test("the engine refuses a front_man that is not an agent", FrontManTest.testEngineRefusesMissingFrontMan);
test("the engine runs a network whose front_man is an agent", FrontManTest.testEngineRunsWithValidFrontMan);
test("a front_man that is missing or a tool is an error", FrontManTest.testInvalidFrontMan);
test("a valid front_man passes and keeps the start agent", FrontManTest.testValidFrontManKeepsTheStart);
