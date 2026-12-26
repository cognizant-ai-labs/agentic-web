// Checks that a page can stop a message it no longer wants (issue #315). A signal given to
// streamTurn() or runTurn() stops the message's model calls, on the visitor's site and in a
// partner network, the message fails with the signal's reason, and it adds nothing to the
// history, so a new chat started meanwhile stays empty.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn through the Engine with a router that can hold an agent's model
 * call open, and stops it from the page.
 */
class StopTurnTest {
  /**
   * Build sites where the caller's front agent calls the given tools, then answers. It
   * can call the partner, whose front agent answers at once.
   *
   * :param calls: The tools the caller's front agent calls.
   * :return: The fake sites.
   */
  static sites(calls = []) {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    return new FakeSites(caller, partner, {caller_front: calls});
  }

  /**
   * Make the router hold an agent's model calls open until their request is aborted.
   *
   * :param sites: The fake sites.
   * :param agent: The agent whose calls are held.
   * :return: The held calls, as they come. Each has aborted, true once its request was
   *   aborted.
   */
  static hold(sites, agent) {
    const held = [];
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      const reply = chat(init);
      if (sites.requests[sites.requests.length - 1].agent !== agent) {
        return reply;
      }
      return new Promise((resolve, reject) => {
        const call = {aborted: false};
        held.push(call);
        init.signal?.addEventListener("abort", () => {
          call.aborted = true;
          reject(init.signal.reason);
        }, {once: true});
      });
    };
    return held;
  }

  /**
   * Start one visitor turn on the caller site, as a stream of events, and keep its
   * events as they come.
   *
   * :param signal: The page's signal for the turn.
   * :return: The engine, and the turn: its events so far, and ended, true once its stream
   *   has ended.
   */
  static start(signal) {
    const engine = new Engine({
      originUrl: FakeSites.CALLER,
      byokKey: FakeSites.KEY,
      modelOverride: "visitor-model",
    });
    engine.onConsent = async () => "allow";
    const turn = {events: [], ended: false};
    const read = async () => {
      try {
        for await (const event of engine.streamTurn(FakeSites.REQUEST, {signal})) {
          turn.events.push(event);
        }
      } catch {
        // A failed turn's stream throws after its turn.failed event, which is kept.
      } finally {
        turn.ended = true;
      }
    };
    read();
    return {engine, turn};
  }

  /**
   * Let the turn run until a condition holds or the turn has had 500 turns of the event
   * loop.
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
   * Check that the turn failed with the page's reason.
   *
   * :param turn: The turn.
   */
  static assertStopped(turn) {
    const last = turn.events[turn.events.length - 1];
    assert.equal(last?.type, "turn.failed", "The stopped message did not fail.");
    assert.equal(last.error, "The visitor started a new chat.");
  }

  /**
   * The page stops a message whose model call is still running and starts a new chat.
   * The call stops, the message fails, and the new chat's history stays empty.
   */
  static async testSignalStopsARunningMessage() {
    const sites = StopTurnTest.sites();
    const held = StopTurnTest.hold(sites, "caller_front");
    sites.install();
    try {
      const controller = new AbortController();
      const {engine, turn} = StopTurnTest.start(controller.signal);
      assert.ok(await StopTurnTest.until(() => held.length === 1), "The front agent did not call its model.");
      engine.resetHistory();
      controller.abort(new Error("The visitor started a new chat."));
      assert.ok(await StopTurnTest.until(() => turn.ended), "The message was still running after the page stopped it.");
      assert.equal(held[0].aborted, true, "The model request was not stopped.");
      StopTurnTest.assertStopped(turn);
      assert.deepEqual(engine.history, [], "The stopped message wrote into the new chat.");
      assert.deepEqual(sites.unexpected, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A partner's model call is the message's too, so it stops with it.
   */
  static async testSignalStopsAPartnerCall() {
    const sites = StopTurnTest.sites([FakeSites.PARTNER_TOOL]);
    const held = StopTurnTest.hold(sites, "partner_front");
    sites.install();
    try {
      const controller = new AbortController();
      const {engine, turn} = StopTurnTest.start(controller.signal);
      assert.ok(await StopTurnTest.until(() => held.length === 1), "The partner did not call its model.");
      controller.abort(new Error("The visitor started a new chat."));
      assert.ok(await StopTurnTest.until(() => turn.ended), "The message was still running after the page stopped it.");
      assert.equal(held[0].aborted, true, "The partner's model request was not stopped.");
      StopTurnTest.assertStopped(turn);
      assert.deepEqual(engine.history, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * A message whose signal has already aborted calls no model.
   */
  static async testAbortedSignalCallsNoModel() {
    const sites = StopTurnTest.sites();
    sites.install();
    try {
      const {engine, turn} = StopTurnTest.start(AbortSignal.abort(new Error("The visitor started a new chat.")));
      assert.ok(await StopTurnTest.until(() => turn.ended), "The message did not end.");
      assert.equal(sites.requests.length, 0, "A model was called for a message already stopped.");
      StopTurnTest.assertStopped(turn);
      assert.deepEqual(engine.history, []);
    } finally {
      sites.restore();
    }
  }

  /**
   * Aborting after the message has finished changes nothing: its answer stays in the
   * history.
   */
  static async testAbortAfterTheMessageKeepsIt() {
    const sites = StopTurnTest.sites();
    sites.install();
    try {
      const controller = new AbortController();
      const {engine, turn} = StopTurnTest.start(controller.signal);
      assert.ok(await StopTurnTest.until(() => turn.ended), "The message did not end.");
      controller.abort(new Error("The visitor started a new chat."));
      assert.equal(turn.events[turn.events.length - 1].type, "turn.completed");
      assert.deepEqual(engine.history.map((m) => m.role), ["user", "assistant"]);
    } finally {
      sites.restore();
    }
  }
}

test("a page's signal stops a running message, and it adds nothing to the history", StopTurnTest.testSignalStopsARunningMessage);
test("a page's signal stops a partner's model call too", StopTurnTest.testSignalStopsAPartnerCall);
test("a message whose signal has already aborted calls no model", StopTurnTest.testAbortedSignalCallsNoModel);
test("aborting after the message has finished keeps it", StopTurnTest.testAbortAfterTheMessageKeepsIt);
