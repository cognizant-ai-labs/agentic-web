// Checks how runtime/runner.js gives website actions to agents: through toolbox agents, or
// to every agent in a network file built before them.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The actions are small fakes and the model is scripted. Nothing is fetched and no model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { ActionRegistry } from "../../../../skills/agentify-website/runtime/actions.js";
import { AgentNetwork, validateNetwork } from "../../../../skills/agentify-website/runtime/kernel.js";
import { buildToolTable, runAgent } from "../../../../skills/agentify-website/runtime/runner.js";
import { TraceBus } from "../../../../skills/agentify-website/runtime/trace.js";
import { ScriptedModel } from "../../../../skills/agentify-website/templates/tests/scripted_model.mjs";

/**
 * Tests website tools built from toolbox agents, and the fallback for network files built
 * before them.
 *
 * The site is a pizza shop with four registered actions, three of them in agentTools. The
 * toolbox network has a front agent with two subagents, each listing its own entries. The
 * older network has the same agents and no toolbox agents.
 */
class RunnerToolboxTest {
  /**
   * This page's origin.
   */
  static BASE = "http://127.0.0.1:8080";

  /**
   * This page's network name.
   */
  static NETWORK = "little_oven_pizza";

  /**
   * A partner site's origin.
   */
  static PARTNER_BASE = "http://localhost:8081";

  /**
   * The note runner.js adds to an agent that has website tools.
   */
  static NOTE = "Website operations are connected as website_* tools";

  /**
   * The actions the page's site-actions.js would register.
   */
  static ACTIONS = [
    {
      name: "get_menu",
      description: "Read the menu with prices and allergens.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "add_to_cart",
      description: "Add pizzas to the cart. Call website_get_menu first for the exact names.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          pizza: {
            type: "string",
          },
          quantity: {
            type: "integer",
            minimum: 1,
            maximum: 99,
          },
        },
        required: [
          "pizza",
          "quantity",
        ],
      },
    },
    {
      name: "place_order",
      description: "Place the order in the cart. The visitor confirms first.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
          },
        },
        required: [
          "name",
        ],
      },
    },
    {
      name: "secret_admin",
      description: "An action the site does not let the model call.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ];

  /**
   * The actions the manifest's agentTools lists. secret_admin is left out on purpose.
   */
  static AGENT_TOOLS = [
    "get_menu",
    "add_to_cart",
    "place_order",
  ];

  /**
   * Every action call that reached the page, in order.
   */
  static calls = [];

  /**
   * Every confirmation the page was asked for, in order.
   */
  static confirmations = [];

  /**
   * Clear the recorded calls and confirmations.
   */
  static reset() {
    RunnerToolboxTest.calls = [];
    RunnerToolboxTest.confirmations = [];
  }

  /**
   * Record an action call and return a result, as a page operation would.
   *
   * :param name: The action name.
   * :param args: The validated arguments.
   * :return: A plain result.
   */
  static execute(name, args) {
    RunnerToolboxTest.calls.push({
      name: name,
      args: args,
    });
    return {
      ok: true,
      action: name,
    };
  }

  /**
   * Approve a confirmation and record it.
   *
   * :param items: The actions waiting for confirmation.
   * :return: True.
   */
  static async approve(items) {
    RunnerToolboxTest.confirmations.push(items);
    return true;
  }

  /**
   * Decline a confirmation and record it.
   *
   * :param items: The actions waiting for confirmation.
   * :return: False.
   */
  static async decline(items) {
    RunnerToolboxTest.confirmations.push(items);
    return false;
  }

  /**
   * Create a registry with the given actions, registered for this page's network.
   *
   * :param actions: The action definitions.
   * :return: The action registry.
   */
  static registry(actions) {
    const registry = new ActionRegistry();
    const scope = {
      base: RunnerToolboxTest.BASE,
      network: RunnerToolboxTest.NETWORK,
    };
    for (const action of actions) {
      registry.register(scope, {
        ...action,
        execute: RunnerToolboxTest.execute.bind(null, action.name),
      });
    }
    return registry;
  }

  /**
   * Return an LLM agent spec.
   *
   * :param name: The agent name.
   * :param tools: Its tools list.
   * :return: The spec.
   */
  static agent(name, tools) {
    return {
      name: name,
      function: { description: `The ${name}.` },
      instructions: `You are the ${name}.`,
      tools: tools,
    };
  }

  /**
   * Return a toolbox agent for a site action, as the build writes it for a listed name.
   *
   * :param action: The action name.
   * :return: The toolbox agent, whose name and toolbox tool are both website_<action>.
   */
  static toolboxAgent(action) {
    return {
      name: `website_${action}`,
      toolbox: `website_${action}`,
    };
  }

  /**
   * The network with two subagents, each listing its own toolbox agents.
   *
   * :return: The network config.
   */
  static toolboxConfig() {
    return {
      cruse: true,
      tools: [
        RunnerToolboxTest.agent("front", [
          "menu_agent",
          "order_agent",
        ]),
        RunnerToolboxTest.agent("menu_agent", [
          "website_get_menu",
        ]),
        RunnerToolboxTest.agent("order_agent", [
          "website_add_to_cart",
          "website_place_order",
        ]),
        RunnerToolboxTest.toolboxAgent("get_menu"),
        RunnerToolboxTest.toolboxAgent("add_to_cart"),
        RunnerToolboxTest.toolboxAgent("place_order"),
      ],
    };
  }

  /**
   * A network file as the build wrote it before toolbox agents: the front agent and one
   * subagent, and no toolbox agents.
   *
   * :return: The network config.
   */
  static oldConfig() {
    return {
      cruse: true,
      tools: [
        RunnerToolboxTest.agent("front", [
          "order_agent",
        ]),
        RunnerToolboxTest.agent("order_agent", []),
      ],
    };
  }

  /**
   * Build the runner context the engine passes for this page's own network.
   *
   * :param config: The network config.
   * :param model: The scripted model, or null.
   * :param confirm: The confirmation callback.
   * :param actions: The actions to register.
   * :return: The context.
   */
  static context(config, model, confirm, actions) {
    const network = new AgentNetwork(config, RunnerToolboxTest.NETWORK);
    return {
      network: network,
      manifest: { actions: { agentTools: RunnerToolboxTest.AGENT_TOOLS } },
      actions: RunnerToolboxTest.registry(actions),
      baseOrigin: RunnerToolboxTest.BASE,
      displayOrigin: new URL(RunnerToolboxTest.BASE).host,
      trace: new TraceBus(),
      isTop: true,
      frontMan: network.findFrontMan(),
      history: [],
      llm: model,
      confirmWebsiteActions: confirm,
      noticeWebsiteAction: () => ({ done() {} }),
    };
  }

  /**
   * Return the tool names and table one agent gets.
   *
   * :param ctx: The runner context.
   * :param agent: The agent name.
   * :return: The tool names, the table and the schemas.
   */
  static async tools(ctx, agent) {
    const built = await buildToolTable(ctx, ctx.network.getAgentSpec(agent), [], null);
    return {
      names: Array.from(built.toolByName.keys()),
      table: built.toolByName,
      schemas: built.toolSchemas,
    };
  }

  /**
   * Return the toolbox_skip notes of a trace as "tool: reason" strings.
   *
   * :param trace: The trace bus.
   * :return: The notes, in order.
   */
  static skips(trace) {
    const found = [];
    for (const event of trace.events) {
      if (event.kind === "toolbox_skip") {
        found.push(`${event.tool}: ${event.reason}`);
      }
    }
    return found;
  }

  /**
   * A script for one handoff: the front agent asks order_agent, which calls one tool.
   *
   * :param tool: The website tool order_agent calls.
   * :param args: Its arguments.
   * :return: The scripted model.
   */
  static handoffModel(tool, args) {
    return new ScriptedModel([
      {
        tool: "order_agent",
        arguments: { request: "Please do this for the visitor." },
      },
      {
        tool: tool,
        arguments: args,
      },
      { text: "Done for the front agent." },
      { text: "Done for the visitor." },
    ]);
  }

  /**
   * The toolbox network passes the runtime's validation as it is.
   */
  static testValidates() {
    const network = new AgentNetwork(RunnerToolboxTest.toolboxConfig(), RunnerToolboxTest.NETWORK);
    assert.deepEqual(validateNetwork(network).errors, []);
  }

  /**
   * Each agent gets only the actions it lists, with the action's own description and
   * schema. The front agent lists none and gets none.
   */
  static async testEachAgentGetsItsOwn() {
    const ctx = RunnerToolboxTest.context(RunnerToolboxTest.toolboxConfig(), null, RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS);
    assert.deepEqual((await RunnerToolboxTest.tools(ctx, "front")).names, [
      "menu_agent",
      "order_agent",
      "render_cruse",
    ]);
    assert.deepEqual((await RunnerToolboxTest.tools(ctx, "menu_agent")).names, [
      "website_get_menu",
      "render_cruse",
    ]);
    const order = await RunnerToolboxTest.tools(ctx, "order_agent");
    assert.deepEqual(order.names, [
      "website_add_to_cart",
      "website_place_order",
      "render_cruse",
    ]);
    assert.equal(order.schemas[0].function.description, RunnerToolboxTest.ACTIONS[1].description);
    assert.deepEqual(order.schemas[0].function.parameters, RunnerToolboxTest.ACTIONS[1].inputSchema);
    assert.equal(order.table.get("website_add_to_cart").kind, "website");
  }

  /**
   * In a whole turn, the front agent hands off to order_agent, whose action call reaches
   * the page with the model's arguments. A write action runs without asking.
   */
  static async testSubagentRunsItsAction() {
    RunnerToolboxTest.reset();
    const model = RunnerToolboxTest.handoffModel("website_add_to_cart", {
      pizza: "Margherita",
      quantity: 2,
    });
    const ctx = RunnerToolboxTest.context(RunnerToolboxTest.toolboxConfig(), model, RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS);
    const result = await runAgent(ctx, ctx.frontMan, "Add two Margherita pizzas.", null, []);
    assert.equal(result.text, "Done for the visitor.");
    assert.deepEqual(model.toolNames(0), [
      "menu_agent",
      "order_agent",
      "render_cruse",
    ]);
    assert.deepEqual(model.toolNames(1), [
      "website_add_to_cart",
      "website_place_order",
      "render_cruse",
    ]);
    assert.deepEqual(RunnerToolboxTest.calls, [
      {
        name: "add_to_cart",
        args: {
          pizza: "Margherita",
          quantity: 2,
        },
      },
    ]);
    assert.deepEqual(RunnerToolboxTest.confirmations, []);
  }

  /**
   * An irreversible action from a toolbox agent still asks the visitor first. Declining
   * runs nothing, and approving runs it once.
   */
  static async testIrreversibleAsksFirst() {
    const cases = [
      {
        confirm: RunnerToolboxTest.decline,
        calls: 0,
        status: "cancelled",
      },
      {
        confirm: RunnerToolboxTest.approve,
        calls: 1,
        status: "succeeded",
      },
    ];
    for (const item of cases) {
      RunnerToolboxTest.reset();
      const model = RunnerToolboxTest.handoffModel("website_place_order", { name: "Sam Lee" });
      const ctx = RunnerToolboxTest.context(RunnerToolboxTest.toolboxConfig(), model, item.confirm, RunnerToolboxTest.ACTIONS);
      await runAgent(ctx, ctx.frontMan, "Place the order for Sam Lee.", null, []);
      assert.equal(RunnerToolboxTest.confirmations.length, 1);
      assert.equal(RunnerToolboxTest.confirmations[0][0].action, "place_order");
      assert.equal(RunnerToolboxTest.calls.length, item.calls);
      assert.equal(model.toolResults(2)[0].status, item.status);
    }
  }

  /**
   * Create a registry with the actions a partner's bridge catalog shares with this page:
   * book_tour runs on the partner's bridge, and add_to_cart only in the partner's own
   * window.
   *
   * :return: The action registry.
   */
  static partnerRegistry() {
    const registry = new ActionRegistry();
    const scope = {
      base: RunnerToolboxTest.PARTNER_BASE,
      network: "marrow_point_harbor_tours",
    };
    const shared = [
      {
        name: "book_tour",
        description: "Book a harbor tour. The visitor confirms in the tour site's window.",
        effect: "irreversible",
        availability: "bridge",
      },
      {
        name: "add_to_cart",
        description: "Add a tour to the tour site's cart.",
        effect: "write",
        availability: "top-level",
      },
    ];
    for (const action of shared) {
      registry.register(scope, {
        ...action,
        inputSchema: {
          type: "object",
          properties: {},
        },
        execute: RunnerToolboxTest.execute.bind(null, action.name),
      });
    }
    return registry;
  }

  /**
   * A partner network run on this page gets, through its toolbox agents, only the actions
   * its own bridge shares with this page. Entries that name this page's actions get
   * nothing, and a network that claims this page's origin and name gets none either while
   * isTop is false.
   */
  static async testPartnerGetsOnlyItsShared() {
    const config = {
      tools: [
        RunnerToolboxTest.agent("tours_front", [
          "booking_agent",
        ]),
        RunnerToolboxTest.agent("booking_agent", [
          "website_book_tour",
          "website_add_to_cart",
        ]),
        RunnerToolboxTest.toolboxAgent("book_tour"),
        RunnerToolboxTest.toolboxAgent("add_to_cart"),
      ],
    };
    // As engine.js runs a partner: its own origin, network and manifest, and isTop false.
    // The registry is this page's, which never loaded the partner's action module.
    const network = new AgentNetwork(config, "marrow_point_harbor_tours");
    const trace = new TraceBus();
    const partner = {
      network: network,
      manifest: {
        actions: {
          agentTools: [
            "book_tour",
            "add_to_cart",
          ],
        },
      },
      actions: RunnerToolboxTest.registry(RunnerToolboxTest.ACTIONS),
      baseOrigin: RunnerToolboxTest.PARTNER_BASE,
      displayOrigin: new URL(RunnerToolboxTest.PARTNER_BASE).host,
      trace: trace,
      isTop: false,
      frontMan: network.findFrontMan(),
      confirmWebsiteActions: RunnerToolboxTest.approve,
      noticeWebsiteAction: () => ({ done() {} }),
    };
    assert.deepEqual((await RunnerToolboxTest.tools(partner, "booking_agent")).names, []);
    assert.deepEqual(RunnerToolboxTest.skips(trace), [
      "website_book_tour: no such action is registered for this network",
      "website_add_to_cart: no such action is registered for this network",
    ]);
    // Once the partner's bridge shares book_tour, its toolbox agent for it becomes a tool.
    // Its add_to_cart runs only in its own window, so that one stays out.
    const bridged = {
      ...partner,
      actions: RunnerToolboxTest.partnerRegistry(),
      trace: new TraceBus(),
    };
    assert.deepEqual((await RunnerToolboxTest.tools(bridged, "booking_agent")).names, [
      "website_book_tour",
    ]);
    assert.deepEqual(RunnerToolboxTest.skips(bridged.trace), [
      "website_add_to_cart: a partner network gets only actions its bridge shares",
    ]);
    const sameScope = {
      ...partner,
      network: new AgentNetwork(config, RunnerToolboxTest.NETWORK),
      baseOrigin: RunnerToolboxTest.BASE,
      trace: new TraceBus(),
    };
    assert.deepEqual((await RunnerToolboxTest.tools(sameScope, "booking_agent")).names, []);
  }

  /**
   * A network file built before toolbox agents names none. Each agent then gets every
   * action in agentTools, as older runtimes gave them. secret_admin stays out.
   */
  static async testOldNetworkGivesEveryAgentAll() {
    const ctx = RunnerToolboxTest.context(RunnerToolboxTest.oldConfig(), null, RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS);
    assert.deepEqual((await RunnerToolboxTest.tools(ctx, "front")).names, [
      "order_agent",
      "website_get_menu",
      "website_add_to_cart",
      "website_place_order",
      "render_cruse",
    ]);
    const order = await RunnerToolboxTest.tools(ctx, "order_agent");
    assert.deepEqual(order.names, [
      "website_get_menu",
      "website_add_to_cart",
      "website_place_order",
      "render_cruse",
    ]);
    assert.equal(order.schemas[1].function.description, RunnerToolboxTest.ACTIONS[1].description);
    assert.equal(order.table.get("website_add_to_cart").kind, "website");
  }

  /**
   * A partner's network file built before toolbox agents still gets the actions its
   * bridge shares with this page. Its add_to_cart runs only in its own window, so that one
   * stays out.
   */
  static async testOldPartnerNetworkKeepsShared() {
    const network = new AgentNetwork(RunnerToolboxTest.oldConfig(), "marrow_point_harbor_tours");
    const partner = {
      network: network,
      manifest: {
        actions: {
          agentTools: [
            "book_tour",
            "add_to_cart",
          ],
        },
      },
      actions: RunnerToolboxTest.partnerRegistry(),
      baseOrigin: RunnerToolboxTest.PARTNER_BASE,
      displayOrigin: new URL(RunnerToolboxTest.PARTNER_BASE).host,
      trace: new TraceBus(),
      isTop: false,
      frontMan: network.findFrontMan(),
      confirmWebsiteActions: RunnerToolboxTest.approve,
      noticeWebsiteAction: () => ({ done() {} }),
    };
    assert.deepEqual((await RunnerToolboxTest.tools(partner, "front")).names, [
      "order_agent",
      "website_book_tour",
      "render_cruse",
    ]);
  }

  /**
   * A toolbox agent that names no registered action, or one outside agentTools, is left out
   * with a trace note. A REST toolbox agent with a URL keeps its old kind, and so does one
   * whose toolbox tool is not a website_ one, even when it names a registered action.
   */
  static async testBadAgentsLeftOut() {
    const config = RunnerToolboxTest.toolboxConfig();
    config.tools[2].tools = [
      "website_add_to_cart",
      "website_refund",
      "website_secret_admin",
      "weather",
      "old_form",
    ];
    config.tools.push(RunnerToolboxTest.toolboxAgent("refund"));
    config.tools.push(RunnerToolboxTest.toolboxAgent("secret_admin"));
    config.tools.push({
      name: "weather",
      toolbox: "requests_get",
      args: { url: "https://weather.example.com/today" },
    });
    config.tools.push({
      name: "old_form",
      toolbox: "add_to_cart",
    });
    const ctx = RunnerToolboxTest.context(config, null, RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS);
    const order = await RunnerToolboxTest.tools(ctx, "order_agent");
    assert.deepEqual(order.names, [
      "website_add_to_cart",
      "weather",
      "old_form",
      "render_cruse",
    ]);
    assert.equal(order.table.get("weather").kind, "toolbox");
    assert.equal(order.table.get("old_form").kind, "toolbox");
    assert.deepEqual(RunnerToolboxTest.skips(ctx.trace), [
      "website_refund: no such action is registered for this network",
      "website_secret_admin: not listed in the manifest's actions.agentTools",
    ]);
  }

  /**
   * The note about website tools reaches only the agents that have some. The front agent
   * lists no entries, so its two calls carry no note, and order_agent's two calls do.
   */
  static async testNoteOnlyWhereToolsAre() {
    const model = RunnerToolboxTest.handoffModel("website_add_to_cart", {
      pizza: "Margherita",
      quantity: 1,
    });
    // Only the agentTools actions: an action outside them would be listed as a proposal
    // instead, and then no agent gets the note.
    const ctx = RunnerToolboxTest.context(RunnerToolboxTest.toolboxConfig(), model, RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS.slice(0, 3));
    await runAgent(ctx, ctx.frontMan, "Add a Margherita.", null, []);
    const notes = [];
    for (const call of model.calls) {
      notes.push(call.messages[0].content.includes(RunnerToolboxTest.NOTE));
    }
    assert.deepEqual(notes, [
      false,
      true,
      true,
      false,
    ]);
  }

  /**
   * In a network file built before toolbox agents, every agent has website tools, so every
   * model call carries the note, as with older runtimes.
   */
  static async testOldNetworkNoteEverywhere() {
    const model = new ScriptedModel([
      {
        tool: "order_agent",
        arguments: { request: "Please add a Margherita for the visitor." },
      },
      { text: "I have no tool for that." },
      { text: "Sorry, I can't add it here." },
    ]);
    const ctx = RunnerToolboxTest.context(RunnerToolboxTest.oldConfig(), model, RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS.slice(0, 3));
    await runAgent(ctx, ctx.frontMan, "Add a Margherita.", null, []);
    assert.equal(model.calls.length, 3);
    for (const call of model.calls) {
      assert.ok(call.messages[0].content.includes(RunnerToolboxTest.NOTE));
    }
  }

  /**
   * A write is shown, with its site and arguments, before it runs, and then its outcome.
   * Without the page's notice it is not a tool at all (spec 3.1).
   */
  static async testWriteIsShownFirst() {
    const seen = [];
    const ctx = RunnerToolboxTest.context(RunnerToolboxTest.toolboxConfig(),
      RunnerToolboxTest.handoffModel("website_add_to_cart", { pizza: "Margherita", quantity: 2 }),
      RunnerToolboxTest.approve, RunnerToolboxTest.ACTIONS);
    ctx.noticeWebsiteAction = (item) => {
      seen.push({ item: item, ranBefore: RunnerToolboxTest.calls.length });
      return { done: (receipt) => seen.push({ status: receipt?.status }) };
    };
    RunnerToolboxTest.reset();
    await runAgent(ctx, "front", "Add two Margheritas.", null, []);
    assert.equal(RunnerToolboxTest.calls.length, 1);
    assert.equal(seen[0].ranBefore, 0, "The write ran before it was shown.");
    assert.deepEqual(seen[0].item, {
      action: "add_to_cart",
      origin: new URL(RunnerToolboxTest.BASE).origin,
      effect: "write",
      arguments: { pizza: "Margherita", quantity: 2 },
    });
    assert.equal(seen[1].status, "succeeded");

    delete ctx.noticeWebsiteAction;
    const tools = await RunnerToolboxTest.tools(ctx, "order_agent");
    assert.ok(!tools.names.includes("website_add_to_cart"), "An unseen write was still offered.");
    assert.ok(tools.names.includes("website_place_order"));
  }
}

test("a toolbox network passes the runtime's validation", RunnerToolboxTest.testValidates);
test("each agent gets only the actions its toolbox agents name", RunnerToolboxTest.testEachAgentGetsItsOwn);
test("a subagent's action call reaches the page", RunnerToolboxTest.testSubagentRunsItsAction);
test("an irreversible action from a toolbox agent still asks first", RunnerToolboxTest.testIrreversibleAsksFirst);
test("a partner network's toolbox agents get only the actions its bridge shares", RunnerToolboxTest.testPartnerGetsOnlyItsShared);
test("an older network file without toolbox agents gives every agent its actions", RunnerToolboxTest.testOldNetworkGivesEveryAgentAll);
test("an older partner network file keeps the actions its bridge shares", RunnerToolboxTest.testOldPartnerNetworkKeepsShared);
test("bad toolbox agents are left out with a note; REST ones keep their kind", RunnerToolboxTest.testBadAgentsLeftOut);
test("the website-tools note reaches only agents that have website tools", RunnerToolboxTest.testNoteOnlyWhereToolsAre);
test("in an older network file every agent gets the website-tools note", RunnerToolboxTest.testOldNetworkNoteEverywhere);
test("a write is shown before it runs, and is no tool without the notice", RunnerToolboxTest.testWriteIsShownFirst);
