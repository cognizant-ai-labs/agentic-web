// Checks what runtime/runner.js tells an agent another agent calls as a tool: the request,
// and each other argument the called agent's function declares, as neuro-san's
// ArgumentAssigner writes them ("The priority is 'cheapest'.").
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The model is scripted. Nothing is fetched and no model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { AgentNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";
import { agentRequestText, runAgent } from "../../../../skills/agentify-website/runtime/runner.js";
import { TraceBus } from "../../../../skills/agentify-website/runtime/trace.js";
import { ScriptedModel } from "../../../../skills/agentify-website/templates/tests/scripted_model.mjs";

/**
 * A front agent calls desk, whose function declares request, priority, regions and filters.
 */
class AgentArgumentsTest {
  static BASE = "http://127.0.0.1:8080";

  static PROPERTIES = {
    request: { type: "string" },
    priority: { type: "string" },
    regions: { type: "array", items: { type: "string" } },
    filters: { type: "object" },
  };

  static config() {
    return {
      tools: [
        { name: "front", function: { description: "The front." }, instructions: "You are the front.", tools: ["desk"] },
        {
          name: "desk",
          function: { description: "Compares offers.", parameters: { type: "object", properties: AgentArgumentsTest.PROPERTIES, required: ["request"] } },
          instructions: "You are the desk.",
        },
      ],
    };
  }

  /**
   * Run the front agent, which calls desk once with these arguments.
   *
   * :param args: desk's arguments.
   * :return: The text desk's model was given as the user's message.
   */
  static async deskInput(args) {
    const network = new AgentNetwork(AgentArgumentsTest.config(), "shop");
    const model = new ScriptedModel([{ tool: "desk", arguments: args }, { text: "Desk done." }, { text: "Front done." }]);
    const ctx = {
      network,
      manifest: {},
      baseOrigin: AgentArgumentsTest.BASE,
      displayOrigin: new URL(AgentArgumentsTest.BASE).host,
      trace: new TraceBus(),
      isTop: true,
      frontMan: network.findFrontMan(),
      history: [],
      llm: model,
    };
    await runAgent(ctx, ctx.frontMan, "Find the cheapest.", null, []);
    const user = model.calls[1].messages.filter((m) => m.role === "user");
    return user.at(-1).content;
  }

  /**
   * A desk called with only a request gets the request text, as before.
   */
  static async testRequestOnly() {
    assert.equal(await AgentArgumentsTest.deskInput({ request: "Compare hotel prices." }), "Compare hotel prices.");
  }

  /**
   * Every other declared argument follows the request, one sentence each.
   */
  static async testOtherArguments() {
    const text = await AgentArgumentsTest.deskInput({
      request: "Compare hotel prices.",
      priority: "cheapest",
      regions: ["EU", "UK"],
      filters: { stars: 4 },
    });
    assert.equal(text, "Compare hotel prices.\nThe priority is 'cheapest'.\nThe regions are EU, UK.\nThe filters is \"stars\": 4.");
  }

  /**
   * A value of another shape than its declared type is written as it is: a lone string for
   * a list does not stop the call, and a number for an object is not cut short.
   */
  static async testValueShapeWins() {
    const text = await AgentArgumentsTest.deskInput({ request: "Compare hotel prices.", regions: "EU", filters: 120 });
    assert.equal(text, "Compare hotel prices.\nThe regions are EU.\nThe filters is 120.");
    assert.equal(agentRequestText({ request: "Go.", filters: true }, AgentArgumentsTest.PROPERTIES), "Go.\nThe filters is true.");
    assert.equal(agentRequestText({ request: "Go.", filters: { a: [1, 2], b: { c: "d" } } }, AgentArgumentsTest.PROPERTIES), "Go.\nThe filters is \"a\": [1, 2], \"b\": {\"c\": \"d\"}.");
  }

  /**
   * As in neuro-san, an argument the function does not declare, or a null one, is left out.
   */
  static testUndeclaredAndNull() {
    const text = agentRequestText({ request: "Go.", priority: null, made_up: "x" }, AgentArgumentsTest.PROPERTIES);
    assert.equal(text, "Go.");
    // With no declared properties, every argument is passed, as neuro-san does.
    assert.equal(agentRequestText({ request: "Go.", made_up: 3 }, undefined), "Go.\nThe made_up is 3.");
    // Names that exist on every object are still undeclared.
    assert.equal(agentRequestText({ request: "Go.", toString: "x", constructor: "y" }, AgentArgumentsTest.PROPERTIES), "Go.");
    // An empty properties object declares nothing, as in Python where {} is falsy.
    assert.equal(agentRequestText({ request: "Go.", made_up: 3 }, {}), "Go.\nThe made_up is 3.");
  }

  /**
   * Arguments with no request, input or input_string still arrive whole, as JSON.
   */
  static testNoRequestText() {
    assert.equal(agentRequestText({ priority: "fastest" }, AgentArgumentsTest.PROPERTIES), "{\"priority\":\"fastest\"}");
  }
}

test("an agent called with only a request gets the request text", AgentArgumentsTest.testRequestOnly);
test("an agent gets each other argument its function declares", AgentArgumentsTest.testOtherArguments);
test("a value's own shape decides how it is written", AgentArgumentsTest.testValueShapeWins);
test("undeclared and null arguments are left out", AgentArgumentsTest.testUndeclaredAndNull);
test("arguments with no request text arrive as JSON", AgentArgumentsTest.testNoRequestText);
