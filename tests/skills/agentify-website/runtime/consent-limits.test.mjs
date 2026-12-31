// Checks how the skill's runtime fits what it asks the visitor to the limits on each
// visitor message (issue #129): consent cards, the website-action confirmation and the
// link prompt. The time a visitor spends on one is theirs, so it does not use up the
// message's 90 seconds, and they are shown one at a time. A partner call over a limit is
// skipped without a card, so the visitor is only asked about a call that will run.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
// The clock is moved forward instead of waiting, so each test takes milliseconds.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";
import { FakeStorage } from "./fake_storage.mjs";

/**
 * Runs one visitor turn through the Engine, on a caller site whose front agent calls a
 * partner network, and records what the visitor is asked.
 */
class ConsentLimitsTest {
  /**
   * The tool the runtime gives agents for the caller page's booking action.
   */
  static BOOKING_TOOL = "website_place_booking";

  /**
   * Build sites where the caller's front agent calls the partner as scripted, then
   * answers. The partner's front agent answers at once.
   *
   * :param calls: The tools the caller's front agent calls, one per model call.
   * :return: The fake sites.
   */
  static sites(calls) {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    return new FakeSites(caller, partner, {
      caller_front: calls,
    });
  }

  /**
   * Build sites where the caller's front agent has the partner only as a link slot,
   * tour_desk, with no URL. When the agent calls it, the chat asks the visitor for one.
   *
   * :return: The fake sites.
   */
  static linkSites() {
    const caller = FakeSites.network({
      link_slots: {
        tour_desk: {},
      },
    }, [
      FakeSites.agent("caller_front", ["tour_desk"], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    return new FakeSites(caller, partner, {
      caller_front: ["tour_desk"],
    });
  }

  /**
   * Build sites where the caller's front agent hands the request to two agents at once:
   * caller_booker, which books, and caller_scout, which calls the partner.
   *
   * :return: The fake sites.
   */
  static twoAgentSites() {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", ["caller_booker", "caller_scout"], {}),
      FakeSites.agent("caller_booker", [], {}),
      FakeSites.agent("caller_scout", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_booker: [ConsentLimitsTest.BOOKING_TOOL],
      caller_scout: [FakeSites.PARTNER_TOOL],
    });
    ConsentLimitsTest.callAtOnce(sites, ["caller_booker", "caller_scout"]);
    return sites;
  }

  /**
   * Make the caller's front agent call several tools at once in its first model call,
   * as one model step. Its later model calls follow the script.
   *
   * :param sites: The fake sites.
   * :param tools: The tool names, in the order the model lists them.
   */
  static callAtOnce(sites, tools) {
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      if (sites.requests.length > 0) {
        return chat(init);
      }
      sites.requests.push({
        agent: "caller_front",
        model: JSON.parse(init.body).model,
      });
      const calls = [];
      for (const [index, name] of tools.entries()) {
        calls.push({
          index: index,
          id: `call_caller_front_parallel_${index}`,
          function: {
            name: name,
            arguments: JSON.stringify({request: FakeSites.REQUEST}),
          },
        });
      }
      return FakeSites.reply({tool_calls: calls}, "tool_calls");
    };
  }

  /**
   * The caller page's booking action, as its action module registers it. It is
   * irreversible, so the visitor confirms it before it runs.
   *
   * :param bookings: Each booking that runs is added here.
   * :return: The action definition.
   */
  static booking(bookings) {
    return {
      name: "place_booking",
      description: "Book the boat trip.",
      effect: "irreversible",
      availability: "local-only",
      inputSchema: {
        type: "object",
        properties: {
          request: {
            type: "string",
          },
        },
        additionalProperties: false,
      },
      execute: (args) => {
        bookings.push(args);
        return {
          ok: true,
        };
      },
    };
  }

  /**
   * Move Date.now() forward as if time had passed, until restore().
   *
   * :return: The clock: skip(ms) moves it on, restore() puts back the real one.
   */
  static clock() {
    const realNow = Date.now;
    let skipped = 0;
    Date.now = () => realNow() + skipped;
    return {
      skip(ms) {
        skipped += ms;
      },
      restore() {
        Date.now = realNow;
      },
    };
  }

  /**
   * Open the visitor's page, as a browser has it: on the caller's origin, where the
   * runtime loads the site's own actions, and with its own storage, where the runtime
   * keeps a link the visitor enters.
   *
   * :return: A function that closes the page and puts back the globals it replaced.
   */
  static openPage() {
    const globals = {
      location: new URL(FakeSites.CALLER),
      localStorage: new FakeStorage(),
    };
    const saved = new Map();
    for (const [name, value] of Object.entries(globals)) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, {
        value: value,
        writable: true,
        configurable: true,
      });
    }
    return () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) {
          Object.defineProperty(globalThis, name, descriptor);
        } else {
          delete globalThis[name];
        }
      }
    };
  }

  /**
   * Run one visitor turn on the caller site.
   *
   * :param sites: The fake sites.
   * :param answer: Called for each card with what it shows, its number from 0 and the
   *   run. Returns the visitor's answer: "allow", "always" or "decline".
   * :param page: What else the caller's page has, when a test needs it. actions: its
   *   own actions, which its agents get as tools. confirm(items, run): its website-action
   *   confirmation, which returns true to go ahead. link(info, run): its link prompt,
   *   which returns the URL the visitor enters, or null.
   * :return: The run: the cards shown, the confirmations and link prompts, the trace
   *   events and the turn's result.
   */
  static async runTurn(sites, answer, page = {}) {
    const run = {
      cards: [],
      confirms: [],
      links: [],
      trace: [],
      result: null,
    };
    const manifest = sites.files.get(`${FakeSites.CALLER}/agent-manifest.json`);
    const actions = page.actions || [];
    if (actions.length) {
      // The caller's manifest lets its agents call the actions. It names no action
      // module, because Node cannot import one over HTTP.
      manifest.actions = {
        version: 1,
        agentTools: actions.map((action) => action.name),
      };
    }
    const closePage = ConsentLimitsTest.openPage();
    sites.install();
    try {
      const engine = new Engine({
        originUrl: FakeSites.CALLER,
        byokKey: FakeSites.KEY,
        modelOverride: "visitor-model",
      });
      // Register the actions as the page's action module would, for its network.
      for (const action of actions) {
        engine.actions.register({base: FakeSites.CALLER, network: manifest.networks[0].name}, action);
      }
      engine.onConsent = async (info) => {
        run.cards.push(info);
        return answer(info, run.cards.length - 1, run);
      };
      if (page.confirm) {
        engine.onActionConfirm = async (items) => {
          run.confirms.push(items);
          return page.confirm(items, run);
        };
      }
      if (page.link) {
        engine.onLinkRequired = async (info) => {
          run.links.push(info);
          return page.link(info, run);
        };
      }
      run.trace = engine.trace.events;
      run.result = await engine.runTurn(FakeSites.REQUEST);
    } finally {
      sites.restore();
      closePage();
    }
    return run;
  }

  /**
   * Wait until the run has called each of the tools, then for one more turn of the
   * event loop, so that whatever a call asks the visitor at once has been asked.
   *
   * :param run: The run from runTurn(), still going.
   * :param tools: The tool names.
   * :return: True when the run called every tool, false when it gave up waiting.
   */
  static async untilCalled(run, tools) {
    let called = false;
    for (let turn = 0; turn < 100 && !called; turn++) {
      const started = new Set();
      for (const event of run.trace) {
        if (event.phase === "start" && event.kind === "tool") {
          started.add(event.tool);
        }
      }
      called = tools.every((tool) => started.has(tool));
      if (!called) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
    return called;
  }

  /**
   * The reasons of the run's skipped partner calls.
   *
   * :param run: The run from runTurn().
   * :return: Each composition_limit note's reason, in order.
   */
  static skips(run) {
    const reasons = [];
    for (const event of run.trace) {
      if (event.phase === "note" && event.kind === "composition_limit") {
        reasons.push(event.reason);
      }
    }
    return reasons;
  }

  /**
   * A visitor who reads a card for 95 seconds, then allows it, gets the call. The time
   * on the card does not count against the message's 90 seconds.
   */
  static async testCardTimeIsTheVisitors() {
    const sites = ConsentLimitsTest.sites([FakeSites.PARTNER_TOOL]);
    const clock = ConsentLimitsTest.clock();
    try {
      const run = await ConsentLimitsTest.runTurn(sites, () => {
        clock.skip(95_000);
        return "allow";
      });
      assert.equal(run.cards.length, 1);
      assert.deepEqual(ConsentLimitsTest.skips(run), [], "The allowed call was skipped.");
      assert.equal(sites.calls("partner_front"), 1, "The partner did not run after the visitor allowed it.");
      assert.equal(run.result.text, "caller_front answer");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      clock.restore();
    }
  }

  /**
   * A visitor who reads the website-action confirmation for 95 seconds, then confirms,
   * still gets the partner call the agent makes next.
   */
  static async testConfirmTimeIsTheVisitors() {
    const sites = ConsentLimitsTest.sites([ConsentLimitsTest.BOOKING_TOOL, FakeSites.PARTNER_TOOL]);
    const bookings = [];
    const clock = ConsentLimitsTest.clock();
    try {
      const run = await ConsentLimitsTest.runTurn(sites, () => "allow", {
        actions: [ConsentLimitsTest.booking(bookings)],
        confirm: () => {
          clock.skip(95_000);
          return true;
        },
      });
      assert.equal(run.confirms.length, 1);
      assert.equal(bookings.length, 1, "The confirmed booking did not run.");
      assert.deepEqual(ConsentLimitsTest.skips(run), [], "The partner call after the confirmation was skipped.");
      assert.equal(run.cards.length, 1);
      assert.equal(sites.calls("partner_front"), 1);
      assert.equal(run.result.text, "caller_front answer");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      clock.restore();
    }
  }

  /**
   * A visitor who takes 95 seconds to enter a linked network's URL still gets the call,
   * after its card.
   */
  static async testLinkTimeIsTheVisitors() {
    const sites = ConsentLimitsTest.linkSites();
    const clock = ConsentLimitsTest.clock();
    try {
      const run = await ConsentLimitsTest.runTurn(sites, () => "allow", {
        link: () => {
          clock.skip(95_000);
          return FakeSites.PARTNER_URL;
        },
      });
      assert.equal(run.links.length, 1);
      assert.deepEqual(ConsentLimitsTest.skips(run), [], "The linked call was skipped.");
      assert.equal(run.cards.length, 1);
      // The card names the linked network, not the slot.
      assert.equal(run.cards[0].peerLabel, FakeSites.PARTNER_TOOL);
      assert.equal(sites.calls("partner_front"), 1);
      assert.equal(run.result.text, "caller_front answer");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      clock.restore();
    }
  }

  /**
   * Two agents running at once both need the visitor: one to confirm a booking, one to
   * allow a partner call. The visitor gets one dialog at a time, so no time is counted
   * twice.
   */
  static async testOneDialogAtATime() {
    const sites = ConsentLimitsTest.twoAgentSites();
    const bookings = [];
    const dialogs = {
      open: 0,
      most: 0,
      sawBothCalls: [],
    };
    // Each dialog stays open until both agents have called their tools. By then, a
    // dialog that did not wait its turn would be open as well.
    const show = async (current, answer) => {
      dialogs.open += 1;
      dialogs.most = Math.max(dialogs.most, dialogs.open);
      dialogs.sawBothCalls.push(await ConsentLimitsTest.untilCalled(current, [ConsentLimitsTest.BOOKING_TOOL, FakeSites.PARTNER_TOOL]));
      dialogs.open -= 1;
      return answer;
    };
    const run = await ConsentLimitsTest.runTurn(sites, (info, index, current) => show(current, "allow"), {
      actions: [ConsentLimitsTest.booking(bookings)],
      confirm: (items, current) => show(current, true),
    });
    assert.equal(run.confirms.length, 1);
    assert.equal(run.cards.length, 1);
    assert.deepEqual(dialogs.sawBothCalls, [true, true], "A dialog closed before both agents had called their tools.");
    assert.equal(dialogs.most, 1, "The confirmation and the card were open at the same time.");
    assert.equal(bookings.length, 1);
    assert.equal(sites.calls("partner_front"), 1);
    assert.equal(run.result.text, "caller_front answer");
  }

  /**
   * A confirmation dialog that fails books nothing, and does not hold up the card the
   * agent asks for next. Every dialog waits in the same queue.
   */
  static async testFailedDialogFreesTheQueue() {
    const sites = ConsentLimitsTest.sites([ConsentLimitsTest.BOOKING_TOOL, FakeSites.PARTNER_TOOL]);
    const bookings = [];
    const run = await ConsentLimitsTest.runTurn(sites, () => "allow", {
      actions: [ConsentLimitsTest.booking(bookings)],
      confirm: () => {
        throw new Error("The confirmation dialog failed.");
      },
    });
    assert.equal(run.confirms.length, 1);
    assert.equal(bookings.length, 0);
    assert.equal(run.cards.length, 1, "The card after the failed confirmation was not shown.");
    assert.equal(sites.calls("partner_front"), 1);
    assert.equal(run.result.text, "caller_front answer");
  }

  /**
   * The 90 seconds still hold for the agents' own time. A partner call that would start
   * after them is skipped, and the visitor is not asked about it. deadline.test.mjs checks
   * that a model call still running when they pass is stopped.
   */
  static async testAgentTimeStillCounts() {
    const sites = ConsentLimitsTest.sites([FakeSites.PARTNER_TOOL]);
    const clock = ConsentLimitsTest.clock();
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      // The clock moves on 91 seconds during the front agent's first model call. The
      // runtime's deadline timer does not run here, so the call still answers.
      if (sites.requests.length === 0) {
        clock.skip(91_000);
      }
      return chat(init);
    };
    try {
      const run = await ConsentLimitsTest.runTurn(sites, () => "allow");
      assert.equal(run.cards.length, 0, "The visitor was asked about a call that was then skipped.");
      assert.deepEqual(ConsentLimitsTest.skips(run), ["the composition deadline was reached"]);
      assert.equal(sites.calls("partner_front"), 0);
      assert.equal(run.result.text, "caller_front answer");
    } finally {
      clock.restore();
    }
  }

  /**
   * A second call to the same partner in one message is skipped without a card.
   */
  static async testSecondCallHasNoCard() {
    const sites = ConsentLimitsTest.sites([FakeSites.PARTNER_TOOL, FakeSites.PARTNER_TOOL]);
    const run = await ConsentLimitsTest.runTurn(sites, () => "allow");
    assert.equal(run.cards.length, 1, "The visitor was asked about a call that was then skipped.");
    assert.deepEqual(ConsentLimitsTest.skips(run), ["that network was already consulted for this query"]);
    assert.equal(sites.calls("partner_front"), 1);
  }

  /**
   * Two calls to the same partner in one model step run in parallel. Only one asks, and
   * the partner runs once.
   */
  static async testParallelCallsAskOnce() {
    const sites = ConsentLimitsTest.sites([]);
    ConsentLimitsTest.callAtOnce(sites, [FakeSites.PARTNER_TOOL, FakeSites.PARTNER_TOOL]);
    const run = await ConsentLimitsTest.runTurn(sites, () => "allow");
    assert.equal(run.cards.length, 1, "Both parallel calls asked the visitor.");
    assert.deepEqual(ConsentLimitsTest.skips(run), ["that network was already consulted for this query"]);
    assert.equal(sites.calls("partner_front"), 1);
    assert.equal(run.result.text, "caller_front answer");
  }

  /**
   * A call the visitor declined does not use up the partner's one call per message. The
   * agent can ask again, and the visitor can allow it.
   */
  static async testDeclineGivesThePlaceBack() {
    const sites = ConsentLimitsTest.sites([FakeSites.PARTNER_TOOL, FakeSites.PARTNER_TOOL]);
    const answers = ["decline", "allow"];
    const run = await ConsentLimitsTest.runTurn(sites, (info, index) => answers[index]);
    assert.equal(run.cards.length, 2);
    assert.deepEqual(ConsentLimitsTest.skips(run), []);
    assert.equal(sites.calls("partner_front"), 1, "The call the visitor allowed did not run.");
  }
}

test("time on a consent card does not count against the message's 90 seconds", ConsentLimitsTest.testCardTimeIsTheVisitors);
test("the agents' own time still counts, and a call past the deadline asks nothing", ConsentLimitsTest.testAgentTimeStillCounts);
test("a second call to the same partner is skipped without a card", ConsentLimitsTest.testSecondCallHasNoCard);
test("two parallel calls to the same partner ask once", ConsentLimitsTest.testParallelCallsAskOnce);
test("a declined call does not use up the partner's one call", ConsentLimitsTest.testDeclineGivesThePlaceBack);
test("time on the website-action confirmation does not count against the 90 seconds", ConsentLimitsTest.testConfirmTimeIsTheVisitors);
test("time on the link prompt does not count against the 90 seconds", ConsentLimitsTest.testLinkTimeIsTheVisitors);
test("the visitor gets one dialog at a time, even from agents running at once", ConsentLimitsTest.testOneDialogAtATime);
test("a dialog that fails does not hold up the next one", ConsentLimitsTest.testFailedDialogFreesTheQueue);
