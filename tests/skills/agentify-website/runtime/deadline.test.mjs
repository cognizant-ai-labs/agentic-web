// Checks that the 90 seconds each visitor message gets also hold for model calls already
// running (issue #63, item 2). A model call still running when they pass is stopped, on
// the visitor's site and in a partner network, and the message fails with the reason. Time
// the visitor spends on a dialog still does not count, neither for a model call nor for a
// call that starts meanwhile, and no timer outlives a message. An agent that uses all its
// steps on tool calls fails, instead of giving an empty answer.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
// The clock is mocked, so no test waits 90 seconds.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { DeadlineClock, OUT_OF_TIME, consumeAgentBudget, consumeRemoteBudget } from "../../../../skills/agentify-website/runtime/runner.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn through the Engine while the test moves the clock, with a router
 * that can hold an agent's model calls open.
 */
class DeadlineTest {
  /**
   * The clock functions the tests mock. setImmediate stays real, so a turn can run on
   * between ticks.
   */
  static MOCKED = ["setTimeout", "Date"];

  /**
   * Build sites where the caller's front agent calls the given tools, one per model call,
   * then answers. It can call the partner and its own scout. The partner's front agent
   * answers at once, and so does the scout unless it is given calls.
   *
   * :param calls: The tools the caller's front agent calls.
   * :param front: More fields for the caller's front agent, such as max_steps.
   * :param scout: More fields for the scout.
   * :param scoutCalls: The tools the scout calls before it answers.
   * :return: The fake sites.
   */
  static sites(calls, {front = {}, scout = {}, scoutCalls = []} = {}) {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL, "caller_scout"], front),
      FakeSites.agent("caller_scout", [], scout),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    return new FakeSites(caller, partner, {
      caller_front: calls,
      caller_scout: scoutCalls,
    });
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
   * Make the router hold an agent's model calls open, as a provider that takes the
   * request and then sends nothing. A held call ends when its request is aborted, as a
   * browser's fetch ends one.
   *
   * :param sites: The fake sites.
   * :param agent: The agent whose model calls are held.
   * :param count: How many of its model calls are held, from the first. The router
   *   answers the rest as usual. All of them when undefined.
   * :param wording: The message of the AbortError an aborted held call fails with, as a
   *   client that words an aborted request in its own way gives. Undefined to fail with
   *   the abort's reason, as fetch does.
   * :return: The held calls, as they come. Each has aborted, true once its request was
   *   aborted.
   */
  static hold(sites, agent, {count = Infinity, wording} = {}) {
    const held = [];
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      const reply = chat(init);
      if (sites.requests[sites.requests.length - 1].agent !== agent || held.length >= count) {
        return reply;
      }
      return new Promise((resolve, reject) => {
        const call = {
          aborted: false,
        };
        held.push(call);
        init.signal?.addEventListener("abort", () => {
          call.aborted = true;
          reject(wording === undefined ? init.signal.reason : new DOMException(wording, "AbortError"));
        }, {once: true});
      });
    };
    return held;
  }

  /**
   * Make the router keep an agent's first model call waiting until the test lets it
   * answer, as a slow provider does. Its answer then follows the script.
   *
   * :param sites: The fake sites.
   * :param agent: The agent whose first model call waits.
   * :return: The gate: started, true once the call was made, and open, which lets it
   *   answer.
   */
  static gate(sites, agent) {
    const gate = {
      started: false,
      open: null,
    };
    const opened = new Promise((resolve) => {
      gate.open = resolve;
    });
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      const reply = chat(init);
      if (gate.started || sites.requests[sites.requests.length - 1].agent !== agent) {
        return reply;
      }
      gate.started = true;
      return opened.then(() => reply);
    };
    return gate;
  }

  /**
   * Keep track of the timers set while a test runs, so it can check that none is left.
   * Call it after the clock is mocked, so it wraps the mocked functions.
   *
   * :param t: The test context.
   * :return: The timers that are set and have not yet run or been cleared.
   */
  static trackTimers(t) {
    const live = new Set();
    const setTimer = globalThis.setTimeout;
    const clearTimer = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
      const timer = setTimer((...given) => {
        live.delete(timer);
        callback(...given);
      }, delay, ...args);
      live.add(timer);
      return timer;
    });
    t.mock.method(globalThis, "clearTimeout", (timer) => {
      live.delete(timer);
      clearTimer(timer);
    });
    return live;
  }

  /**
   * Open the caller site's chat.
   *
   * :param onConsent: The visitor's answer to each consent card, or undefined to allow.
   * :return: The engine.
   */
  static engine(onConsent) {
    const engine = new Engine({
      originUrl: FakeSites.CALLER,
      byokKey: FakeSites.KEY,
      modelOverride: "visitor-model",
    });
    engine.onConsent = onConsent || (async () => "allow");
    return engine;
  }

  /**
   * Start one visitor turn on the caller site, as a stream of events, and keep its
   * events as they come.
   *
   * :param engine: The caller site's engine, or undefined for one from engine().
   * :return: The turn: its stream, its events so far, and ended, true once its stream
   *   has ended.
   */
  static start(engine = DeadlineTest.engine()) {
    const turn = {
      stream: engine.streamTurn(FakeSites.REQUEST),
      events: [],
      ended: false,
    };
    const read = async () => {
      try {
        for await (const event of turn.stream) {
          turn.events.push(event);
        }
      } catch {
        // A failed turn's stream throws after its turn.failed event, which is kept.
      } finally {
        turn.ended = true;
      }
    };
    read();
    return turn;
  }

  /**
   * Let the turn run, without moving the clock, until a condition holds or the turn has
   * had 500 turns of the event loop.
   *
   * :param condition: Returns true when the test can go on.
   * :return: Whether the condition holds.
   */
  static async until(condition) {
    for (let turn = 0; turn < 500 && !condition(); turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return condition();
  }

  /**
   * The event that ends a tool call in the turn.
   *
   * :param events: The turn's events.
   * :param name: The tool name.
   * :return: The tool.completed or tool.failed event.
   */
  static toolEnd(events, name) {
    const ends = events.filter((event) => (event.type === "tool.completed" || event.type === "tool.failed") && event.tool.name === name);
    assert.equal(ends.length, 1, `The ${name} tool was not called once.`);
    return ends[0];
  }

  /**
   * How the trace ended each model call, in the order the calls started.
   *
   * :param engine: The engine the turn ran on.
   * :return: Each model_call span's status and error.
   */
  static modelCalls(engine) {
    return [...engine.trace.spans.values()]
      .filter((span) => span.kind === "model_call")
      .map(({status, error}) => ({status, error}));
  }

  /**
   * Why the turn's agent and partner calls were skipped, from the trace.
   *
   * :param engine: The engine the turn ran on.
   * :return: The reason for each skipped call, in order.
   */
  static skips(engine) {
    return engine.trace.events
      .filter((event) => event.phase === "note" && event.kind === "composition_limit")
      .map((event) => event.reason);
  }

  /**
   * Check that the turn failed because its 90 seconds ran out.
   *
   * :param turn: The turn from start(), ended.
   */
  static assertOutOfTime(turn) {
    const last = turn.events[turn.events.length - 1];
    assert.equal(last.type, "turn.failed", "The message did not fail when its 90 seconds ran out.");
    assert.equal(last.error, OUT_OF_TIME);
  }

  /**
   * A model call that never answers runs until the message's 90 seconds are up, then
   * stops, and the message fails with the reason.
   */
  static async testHeldCallStopsAtTheDeadline(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const sites = DeadlineTest.sites([]);
    const held = DeadlineTest.hold(sites, "caller_front");
    sites.install();
    try {
      const turn = DeadlineTest.start();
      assert.ok(await DeadlineTest.until(() => held.length === 1), "The front agent did not call its model.");
      t.mock.timers.tick(89_999);
      assert.equal(await DeadlineTest.until(() => turn.ended), false, "The message ended before its 90 seconds were up.");
      assert.equal(held[0].aborted, false);
      t.mock.timers.tick(1);
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message was still running after its 90 seconds.");
      assert.equal(held[0].aborted, true, "The model request was not stopped.");
      DeadlineTest.assertOutOfTime(turn);
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A partner network's model call that never answers stops at the deadline too. The
   * call to the partner fails, no model call starts after the deadline, and the message
   * fails with the reason.
   */
  static async testHeldPartnerCallStopsAtTheDeadline(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const sites = DeadlineTest.sites([FakeSites.PARTNER_TOOL]);
    const held = DeadlineTest.hold(sites, "partner_front");
    sites.install();
    try {
      const turn = DeadlineTest.start();
      assert.ok(await DeadlineTest.until(() => held.length === 1), "The partner did not call its model.");
      t.mock.timers.tick(90_000);
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message was still running after its 90 seconds.");
      assert.equal(held[0].aborted, true, "The partner's model request was not stopped.");
      const end = DeadlineTest.toolEnd(turn.events, FakeSites.PARTNER_TOOL);
      assert.equal(end.type, "tool.failed");
      assert.match(end.resultPreview, /^Error from partner\.test: /);
      assert.equal(sites.calls("caller_front"), 1, "A model call started after the deadline.");
      DeadlineTest.assertOutOfTime(turn);
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * The time a visitor spends on a dialog is theirs, so it does not stop a model call
   * that runs meanwhile. The front agent calls the partner and its own scout at once. The
   * scout's model call is held while the visitor reads the partner's consent card for 95
   * seconds. After the card the agents get their 90 seconds, and no more.
   */
  static async testDialogTimeDoesNotStopACall(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const sites = DeadlineTest.sites([]);
    DeadlineTest.callAtOnce(sites, [FakeSites.PARTNER_TOOL, "caller_scout"]);
    const held = DeadlineTest.hold(sites, "caller_scout");
    const card = {
      sawScoutCall: false,
      stoppedScoutCall: true,
      closed: false,
    };
    sites.install();
    try {
      const turn = DeadlineTest.start(DeadlineTest.engine(async () => {
        card.sawScoutCall = await DeadlineTest.until(() => held.length === 1);
        t.mock.timers.tick(95_000);
        await new Promise((resolve) => setImmediate(resolve));
        card.stoppedScoutCall = !!held[0]?.aborted;
        card.closed = true;
        return "allow";
      }));
      assert.ok(await DeadlineTest.until(() => card.closed), "The visitor was not asked about the partner.");
      assert.ok(card.sawScoutCall, "The scout did not call its model while the card was open.");
      assert.equal(card.stoppedScoutCall, false, "Time on the card stopped the scout's model call.");
      assert.ok(await DeadlineTest.until(() => sites.calls("partner_front") === 1), "The partner did not run after the card.");
      t.mock.timers.tick(89_999);
      assert.equal(await DeadlineTest.until(() => held[0].aborted), false, "The agents did not get their 90 seconds after the card.");
      t.mock.timers.tick(1);
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message was still running 90 seconds after the card.");
      assert.equal(held[0].aborted, true);
      DeadlineTest.assertOutOfTime(turn);
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A call that starts while the visitor has a dialog open is not skipped as late, even
   * when the dialog stays open past the message's 90 seconds. The checks that skip late
   * calls ask the message's clock, which stands still then, as the model calls do. Here
   * the scout's model call answers 95 seconds in, while the partner's card is still open,
   * and the scout's call to its helper still runs.
   */
  static async testDialogTimeDoesNotSkipACall(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL, "caller_scout"], {}),
      FakeSites.agent("caller_scout", ["caller_helper"], {}),
      FakeSites.agent("caller_helper", [], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {caller_scout: ["caller_helper"]});
    DeadlineTest.callAtOnce(sites, [FakeSites.PARTNER_TOOL, "caller_scout"]);
    const scout = DeadlineTest.gate(sites, "caller_scout");
    const card = {
      helperCalls: 0,
      closed: false,
    };
    sites.install();
    try {
      const engine = DeadlineTest.engine(async () => {
        await DeadlineTest.until(() => scout.started);
        t.mock.timers.tick(95_000);
        scout.open();
        // The scout's model call now asks for its helper, 95 seconds into the message.
        await DeadlineTest.until(() => sites.calls("caller_helper") === 1 || DeadlineTest.skips(engine).length > 0);
        card.helperCalls = sites.calls("caller_helper");
        card.closed = true;
        return "allow";
      });
      const turn = DeadlineTest.start(engine);
      assert.ok(await DeadlineTest.until(() => card.closed), "The visitor was not asked about the partner.");
      assert.deepEqual(DeadlineTest.skips(engine), [], "A call that started while the card was open was skipped as late.");
      assert.equal(card.helperCalls, 1, "The scout's helper did not run while the card was open.");
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message did not end.");
      assert.equal(sites.calls("partner_front"), 1, "The partner did not run after the card.");
      const last = turn.events[turn.events.length - 1];
      assert.equal(last.type, "turn.completed");
      assert.equal(last.result.text, "caller_front answer");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * Both budget checks ask the message's clock. While the visitor has a dialog open its
   * time stands still, so neither check calls a new call late, however long the dialog
   * stays open. After the dialog the clock runs on from where it stood: both checks skip
   * new calls from the moved deadline, by the time itself even before the clock's timer
   * has run, and a dialog opened then does not give back the time.
   */
  static async testBudgetChecksAskTheClock(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const engine = DeadlineTest.engine();
    const composition = {
      remoteCalls: 0,
      peerCalls: new Map(),
      maxRemoteCalls: 4,
      maxCallsPerPeer: 1,
      agentCalls: 0,
      maxAgentCalls: 24,
      deadline: Date.now() + 90_000,
    };
    composition.clock = new DeadlineClock(composition);
    try {
      t.mock.timers.tick(30_000);
      const onTheCard = await engine.askVisitor(async () => {
        t.mock.timers.tick(120_000);
        return [consumeAgentBudget(composition), consumeRemoteBudget(composition, "partner.test::partner_front")];
      }, composition);
      assert.deepEqual(onTheCard, [null, null], "A call that started while a dialog was open was skipped as late.");
      t.mock.timers.tick(59_999);
      assert.equal(consumeAgentBudget(composition), null, "The agents did not get the rest of their 90 seconds after the dialog.");
      // The deadline passes before the clock's timer runs, as on a busy page. setTime moves
      // the mocked Date without running timers, where tick would run the clock's timer.
      t.mock.timers.setTime(Date.now() + 1);
      assert.equal(composition.clock.signal.aborted, false);
      assert.equal(consumeAgentBudget(composition), "the 90-second query deadline was reached");
      assert.equal(consumeRemoteBudget(composition, "other.test::other_front"), "the composition deadline was reached");
      const late = await engine.askVisitor(async () => {
        t.mock.timers.tick(10_000);
        return consumeAgentBudget(composition);
      }, composition);
      assert.equal(late, "the 90-second query deadline was reached", "A dialog gave back time that had run out.");
      assert.equal(composition.clock.signal.aborted, true, "The clock did not stop the message after a dialog opened at its deadline.");
    } finally {
      composition.clock.end();
    }
  }

  /**
   * The LangChain runner (?runner=langchain) calls its model through the helper the
   * runtime passes it, so its model calls stop at the deadline too, with its bundle as it
   * is.
   */
  static async testLangChainCallStopsAtTheDeadline(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const sites = DeadlineTest.sites([]);
    const held = DeadlineTest.hold(sites, "caller_front");
    sites.install();
    try {
      const engine = DeadlineTest.engine();
      await engine.enableLangChain();
      const turn = DeadlineTest.start(engine);
      assert.ok(await DeadlineTest.until(() => held.length === 1), "The LangChain runner did not call the model.");
      t.mock.timers.tick(90_000);
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message was still running after its 90 seconds.");
      assert.equal(held[0].aborted, true, "The model request was not stopped.");
      DeadlineTest.assertOutOfTime(turn);
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A client may fail an aborted request with its own words, such as a plain AbortError.
   * The visitor still reads why the call was stopped, and the trace shows the call failed
   * for that reason, not that the visitor steered it.
   */
  static async testOtherAbortErrorsSayWhy(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const sites = DeadlineTest.sites([]);
    const held = DeadlineTest.hold(sites, "caller_front", {wording: "The operation was aborted."});
    sites.install();
    try {
      const engine = DeadlineTest.engine();
      const turn = DeadlineTest.start(engine);
      assert.ok(await DeadlineTest.until(() => held.length === 1), "The front agent did not call its model.");
      t.mock.timers.tick(90_000);
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message was still running after its 90 seconds.");
      assert.equal(held[0].aborted, true, "The model request was not stopped.");
      DeadlineTest.assertOutOfTime(turn);
      assert.deepEqual(DeadlineTest.modelCalls(engine), [{status: "error", error: OUT_OF_TIME}], "The trace does not say why the call stopped.");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * No timer outlives a message. The clock stops when its turn ends, whether the turn
   * completed or failed, and an ended clock does not start again, as when a dialog closes
   * after its message has ended.
   */
  static async testNoTimerOutlivesAMessage(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const live = DeadlineTest.trackTimers(t);
    for (const calls of [[], [FakeSites.FOREVER]]) {
      const sites = DeadlineTest.sites(calls, {front: {max_steps: 2}});
      sites.install();
      try {
        const turn = DeadlineTest.start();
        assert.ok(await DeadlineTest.until(() => turn.ended), "The message did not end.");
        const last = turn.events[turn.events.length - 1];
        assert.equal(live.size, 0, `A timer outlived a message that ended with ${last.type}.`);
      } finally {
        sites.restore();
      }
    }
    const clock = new DeadlineClock({deadline: Date.now() + 90_000});
    assert.equal(live.size, 1);
    clock.end();
    clock.resume();
    assert.equal(live.size, 0, "An ended clock started again.");
  }

  /**
   * Steering still stops the front agent's model call, now that its signal comes with the
   * deadline's. A message the visitor adds while the call runs aborts it, and the agent
   * calls its model again with the message. The trace shows the stopped call as steered.
   */
  static async testSteeringStillStopsACall(t) {
    t.mock.timers.enable({apis: DeadlineTest.MOCKED});
    const sites = DeadlineTest.sites([]);
    const held = DeadlineTest.hold(sites, "caller_front", {count: 1});
    sites.install();
    try {
      const engine = DeadlineTest.engine();
      const turn = DeadlineTest.start(engine);
      assert.ok(await DeadlineTest.until(() => held.length === 1), "The front agent did not call its model.");
      assert.ok(turn.stream.steer("For three people, please."), "The turn did not take the visitor's message.");
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message did not end after steering.");
      assert.equal(held[0].aborted, true, "Steering did not stop the model call.");
      assert.equal(sites.calls("caller_front"), 2);
      assert.match(sites.chatBodies[1], /For three people, please\./, "The next model call did not get the visitor's message.");
      const last = turn.events[turn.events.length - 1];
      assert.equal(last.type, "turn.completed");
      assert.equal(last.result.text, "caller_front answer");
      assert.deepEqual(DeadlineTest.modelCalls(engine).map((call) => call.status), ["steered", "ok"], "The trace does not show the steered call.");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A front agent whose model calls a tool on every step, until its steps run out, makes
   * the message fail with that reason, instead of giving the visitor an empty answer.
   */
  static async testStepsRunOut() {
    const sites = DeadlineTest.sites([FakeSites.FOREVER], {front: {max_steps: 3}});
    sites.install();
    try {
      const turn = DeadlineTest.start();
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message did not end.");
      assert.equal(sites.calls("caller_front"), 3);
      const last = turn.events[turn.events.length - 1];
      assert.equal(last.type, "turn.failed", "The message ended with an empty answer.");
      assert.match(last.error, /caller_front used all 3 of its steps on tool calls/);
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A helper whose model calls a tool on every step, until its steps run out, fails its
   * tool call, so its caller does not take an empty answer for one. The front agent still
   * answers.
   */
  static async testHelperStepsRunOut() {
    const sites = DeadlineTest.sites(["caller_scout"], {scout: {max_steps: 2}, scoutCalls: [FakeSites.FOREVER]});
    sites.install();
    try {
      const turn = DeadlineTest.start();
      assert.ok(await DeadlineTest.until(() => turn.ended), "The message did not end.");
      assert.equal(sites.calls("caller_scout"), 2);
      const end = DeadlineTest.toolEnd(turn.events, "caller_scout");
      assert.equal(end.type, "tool.failed", "The scout's empty answer was taken for one.");
      assert.match(end.resultPreview, /caller_scout used all 2 of its steps on tool calls/);
      const last = turn.events[turn.events.length - 1];
      assert.equal(last.type, "turn.completed");
      assert.equal(last.result.text, "caller_front answer");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }
}

test("a model call still running at the deadline stops, and the message fails", DeadlineTest.testHeldCallStopsAtTheDeadline);
test("a partner's model call still running at the deadline stops too", DeadlineTest.testHeldPartnerCallStopsAtTheDeadline);
test("time on a dialog does not stop a model call running meanwhile", DeadlineTest.testDialogTimeDoesNotStopACall);
test("time on a dialog does not skip a call that starts meanwhile", DeadlineTest.testDialogTimeDoesNotSkipACall);
test("the budget checks ask the message's clock", DeadlineTest.testBudgetChecksAskTheClock);
test("the LangChain runner's model call stops at the deadline too", DeadlineTest.testLangChainCallStopsAtTheDeadline);
test("a client's own words for an aborted call still tell the visitor and the trace why", DeadlineTest.testOtherAbortErrorsSayWhy);
test("no timer outlives a message", DeadlineTest.testNoTimerOutlivesAMessage);
test("steering still stops the front agent's model call", DeadlineTest.testSteeringStillStopsACall);
test("an agent that uses all its steps on tool calls fails instead of answering with nothing", DeadlineTest.testStepsRunOut);
test("a helper that uses all its steps on tool calls fails its tool call, and the front agent still answers", DeadlineTest.testHelperStepsRunOut);
