// Checks how the skill's runtime carries private context (sly_data) for site actions,
// outside every model's messages. An action gets only the keys its definition reads and
// may set only the keys it writes. The chat keeps the keys its front agent sends up until
// a new chat.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// Everything is built in memory. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { ActionRegistry, pickSlyData } from "../../../../skills/agentify-website/runtime/actions.js";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { AgentNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";
import { dispatchToolCall } from "../../../../skills/agentify-website/runtime/runner.js";

/**
 * Builds a page with one action that reads and writes a booking code, and a front agent
 * whose allow block names that code, then checks where the code goes.
 */
class SlyDataTest {
  /**
   * The visitor's page and the partner it calls.
   */
  static PAGE = "http://127.0.0.1:8080";

  /**
   * The code the action writes, which no result a model reads may hold.
   */
  static NEW_CODE = "HT-NEW1";

  /**
   * A network whose front agent passes the booking code up, down and back from partners.
   *
   * :return: The AgentNetwork.
   */
  static network() {
    return new AgentNetwork({
      tools: [
        {
          name: "front",
          instructions: "Answer the visitor.",
          tools: [],
          allow: {
            to_upstream: {
              sly_data: ["tour_code"],
            },
            to_downstream: {
              sly_data: ["tour_code"],
            },
            from_downstream: {
              sly_data: ["tour_code"],
            },
          },
        },
      ],
    }, "guesthouse");
  }

  /**
   * Describe an action that records the sly_data it got and returns a new code, plus a key
   * it may not write.
   *
   * :param name: The action name.
   * :param slyData: The definition's slyData policy, or undefined for none.
   * :param seen: A list that gets each call's context.slyData.
   * :return: The action definition.
   */
  static definition(name, slyData, seen) {
    return {
      name: name,
      description: `The ${name} action.`,
      effect: "write",
      availability: "local-only",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      slyData: slyData,
      execute: SlyDataTest.answer.bind(null, seen),
    };
  }

  /**
   * Record the call's sly_data and answer with a new code and an extra key.
   *
   * :param seen: The list to add the call's context.slyData to.
   * :param args: The call's arguments.
   * :param context: The call's context.
   * :return: A result with a sly_data part.
   */
  static answer(seen, args, context) {
    seen.push(context.slyData);
    return {
      ok: true,
      sly_data: {
        tour_code: SlyDataTest.NEW_CODE,
        other_key: "not declared",
      },
    };
  }

  /**
   * The runner context for the page's own network.
   *
   * :param registry: The action registry.
   * :param slyData: The turn's sly_data.
   * :return: The context.
   */
  static context(registry, slyData) {
    return {
      network: SlyDataTest.network(),
      frontMan: "front",
      manifest: {
        actions: {
          agentTools: ["swap_code", "no_policy"],
        },
      },
      actions: registry,
      baseOrigin: SlyDataTest.PAGE,
      displayOrigin: "127.0.0.1:8080",
      isTop: true,
      noticeWebsiteAction: () => ({ done() {} }),
      slyData: slyData,
      trace: {
        note: SlyDataTest.ignore,
      },
    };
  }

  /**
   * Ignore a trace note.
   */
  static ignore() {
    return undefined;
  }

  /**
   * The registry executes an action with only the keys it reads, and moves the result's
   * sly_data, cut to the keys it writes, off the result and onto the receipt.
   */
  static async testRegistrySplitsTheResult() {
    const registry = new ActionRegistry();
    const seen = [];
    const ref = registry.register({base: SlyDataTest.PAGE, network: "guesthouse"}, SlyDataTest.definition("swap_code", {
      reads: ["tour_code"],
      writes: ["tour_code"],
    }, seen));
    const plan = registry.prepare({kind: "action", action: ref, arguments: {}});
    plan[0].slyData = {
      tour_code: "HT-OLD1",
      secret: "never passed",
    };
    const receipts = await registry.execute(plan, SlyDataTest.approve, "test");
    assert.deepEqual(seen, [{tour_code: "HT-OLD1"}]);
    assert.deepEqual(receipts[0].result, {ok: true});
    assert.deepEqual(receipts[0].slyData, {tour_code: SlyDataTest.NEW_CODE});
  }

  /**
   * Approve every confirmation.
   *
   * :return: True.
   */
  static async approve() {
    return true;
  }

  /**
   * A malformed slyData policy is refused when the action registers.
   */
  static testBadPoliciesAreRefused() {
    const registry = new ActionRegistry();
    const scope = {
      base: SlyDataTest.PAGE,
      network: "guesthouse",
    };
    const bad = [
      "tour_code",
      {reads: "tour_code"},
      {writes: ["__proto__"]},
      {reads: ["has space"]},
    ];
    for (const policy of bad) {
      assert.throws(registry.register.bind(registry, scope, SlyDataTest.definition("swap_code", policy, [])), /slyData/, JSON.stringify(policy));
    }
  }

  /**
   * A website tool's receipt, which the model reads, has no sly_data and no code. The code
   * the action writes joins the turn's sly_data, and other keys stay as they were.
   */
  static async testWebsiteToolKeepsTheCodeFromTheModel() {
    const registry = new ActionRegistry();
    const scope = {
      base: SlyDataTest.PAGE,
      network: "guesthouse",
    };
    const ref = registry.register(scope, SlyDataTest.definition("swap_code", {reads: ["tour_code"], writes: ["tour_code"]}, []));
    const ctx = SlyDataTest.context(registry, {
      tour_code: "HT-OLD1",
      secret: "kept",
    });
    const receipt = await dispatchToolCall(ctx, {kind: "website", ref: ref}, {}, null, []);
    assert.equal(receipt.status, "succeeded");
    assert.ok(!Object.hasOwn(receipt, "slyData"), "The receipt the model reads holds sly_data.");
    assert.ok(!JSON.stringify(receipt).includes(SlyDataTest.NEW_CODE), "The receipt the model reads holds the code.");
    assert.deepEqual(ctx.slyData, {tour_code: SlyDataTest.NEW_CODE, secret: "kept"});
  }

  /**
   * An action whose definition writes no keys cannot change sly_data, and its result's
   * sly_data still never reaches the model.
   */
  static async testAnActionWithoutAPolicyWritesNothing() {
    const registry = new ActionRegistry();
    const seen = [];
    const ref = registry.register({base: SlyDataTest.PAGE, network: "guesthouse"}, SlyDataTest.definition("no_policy", undefined, seen));
    const ctx = SlyDataTest.context(registry, {tour_code: "HT-OLD1"});
    const receipt = await dispatchToolCall(ctx, {kind: "website", ref: ref}, {}, null, []);
    assert.deepEqual(seen, [{}], "An action that reads no keys got sly_data.");
    assert.deepEqual(receipt.result, {ok: true});
    assert.deepEqual(ctx.slyData, {tour_code: "HT-OLD1"});
  }

  /**
   * An action that writes null changes nothing, as in neuro-san: the old value stays.
   */
  static async testWritingNullChangesNothing() {
    const registry = new ActionRegistry();
    const scope = {
      base: SlyDataTest.PAGE,
      network: "guesthouse",
    };
    const definition = SlyDataTest.definition("swap_code", {reads: [], writes: ["tour_code"]}, []);
    definition.execute = SlyDataTest.clearCode;
    const ref = registry.register(scope, definition);
    const ctx = SlyDataTest.context(registry, {tour_code: "HT-OLD1"});
    const receipt = await dispatchToolCall(ctx, {kind: "website", ref: ref}, {}, null, []);
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(ctx.slyData, {tour_code: "HT-OLD1"});
    assert.deepEqual(pickSlyData({tour_code: null, other: undefined}, ["tour_code", "other"]), {});
  }

  /**
   * Answer with the booking code set to null.
   *
   * :return: A result whose sly_data sets the code to null.
   */
  static clearCode() {
    return {
      ok: true,
      sly_data: {tour_code: null},
    };
  }

  /**
   * The chat keeps what its front agent sends up, reports each change once, and, as
   * neuro-san's client does, never drops a kept key until a new chat.
   */
  static testChatKeepsWhatComesUp() {
    const engine = {
      slyData: {},
    };
    const keep = Engine.prototype.keepSlyData.bind(engine);
    assert.deepEqual(keep({tour_code: "HT-1"}), [{key: "tour_code", value: "HT-1"}]);
    assert.deepEqual(keep({tour_code: "HT-1"}), [], "An unchanged key was reported again.");
    assert.deepEqual(keep({tour_code: "HT-2"}), [{key: "tour_code", value: "HT-2"}]);
    assert.deepEqual(keep({}), []);
    assert.deepEqual(engine.slyData, {tour_code: "HT-2"});
    Engine.prototype.resetHistory.call(Object.assign(engine, {
      actionPresentations: new Map(),
      actionSubmissions: new Map(),
    }));
    assert.deepEqual(engine.slyData, {});
  }
}

test("the registry gives an action only the keys it reads and keeps its writes off the result", SlyDataTest.testRegistrySplitsTheResult);
test("a malformed slyData policy is refused at registration", SlyDataTest.testBadPoliciesAreRefused);
test("a website tool's code joins sly_data and never the model's receipt", SlyDataTest.testWebsiteToolKeepsTheCodeFromTheModel);
test("an action with no slyData policy cannot change sly_data", SlyDataTest.testAnActionWithoutAPolicyWritesNothing);
test("an action that writes null changes nothing", SlyDataTest.testWritingNullChangesNothing);
test("the chat keeps what its front agent sends up until a new chat", SlyDataTest.testChatKeepsWhatComesUp);
