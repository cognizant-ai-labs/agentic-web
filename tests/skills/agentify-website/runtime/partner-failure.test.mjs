// Checks what the skill's runtime reports when a partner network fails while it runs
// (issue #63, item 4). The calling agent's tool call fails too, so the turn's events
// say tool.failed. The agent still reads "Error from <host>: ...", which the partner
// rules tell it to report as no answer (templates/network.hocon), and the turn goes on.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn in which the caller's front agent calls a partner network, and
 * collects the turn's events.
 */
class PartnerFailureTest {
  /**
   * Build sites where the caller's front agent calls the partner once, then answers.
   * The sites also keep each tool result the caller's front agent reads, in `read`.
   *
   * :param status: The HTTP status the router answers the partner's model calls with,
   *   or 200 to answer them as scripted.
   * :return: The fake sites.
   */
  static sites(status) {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [FakeSites.PARTNER_TOOL],
    });
    sites.read = [];
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      const reply = chat(init);
      const agent = sites.requests[sites.requests.length - 1].agent;
      // What the caller's front agent reads back, such as the partner tool's result.
      if (agent === "caller_front") {
        for (const message of JSON.parse(init.body).messages) {
          if (message.role === "tool") {
            sites.read.push(message.content);
          }
        }
      }
      // The partner's model call is refused, as by a provider over its rate limit.
      if (status !== 200 && agent === "partner_front") {
        return new Response(JSON.stringify({error: {message: "Rate limit reached."}}), {
          status: status,
          headers: {
            "Content-Type": "application/json",
          },
        });
      }
      return reply;
    };
    return sites;
  }

  /**
   * Run one visitor turn on the caller site, as a stream of events. The visitor allows
   * the partner call.
   *
   * :param sites: The fake sites.
   * :return: The turn's events, in order.
   */
  static async streamTurn(sites) {
    const events = [];
    sites.install();
    try {
      const engine = new Engine({
        originUrl: FakeSites.CALLER,
        byokKey: FakeSites.KEY,
        modelOverride: "visitor-model",
      });
      engine.onConsent = async () => "allow";
      for await (const event of engine.streamTurn(FakeSites.REQUEST)) {
        events.push(event);
      }
    } finally {
      sites.restore();
    }
    return events;
  }

  /**
   * The event that ends the caller's call to the partner.
   *
   * :param events: The turn's events.
   * :return: The tool.completed or tool.failed event for the partner tool.
   */
  static partnerCallEnd(events) {
    const ends = [];
    for (const event of events) {
      if ((event.type === "tool.completed" || event.type === "tool.failed") && event.tool.name === FakeSites.PARTNER_TOOL) {
        ends.push(event);
      }
    }
    assert.equal(ends.length, 1, "The partner tool was not called once.");
    return ends[0];
  }

  /**
   * The type of the turn's last event.
   *
   * :param events: The turn's events.
   * :return: The type, such as turn.completed.
   */
  static lastType(events) {
    return events[events.length - 1].type;
  }

  /**
   * A partner whose model call is refused with HTTP 429 fails the calling tool call.
   * The calling agent reads "Error from <host>: ...", and answers the visitor.
   */
  static async testFailedPartnerFailsTheCall() {
    const sites = PartnerFailureTest.sites(429);
    const events = await PartnerFailureTest.streamTurn(sites);
    const end = PartnerFailureTest.partnerCallEnd(events);
    assert.equal(end.type, "tool.failed", "The partner failed, but the call to it was reported as completed.");
    assert.match(end.resultPreview, /^Error from partner\.test: /);
    assert.equal(sites.read.length, 1, "The caller's agent did not go on after the failed call.");
    assert.match(sites.read[0], /^Error from partner\.test: /, "The caller's agent did not read that the partner failed while it ran.");
    assert.equal(sites.calls("partner_front"), 1);
    assert.equal(PartnerFailureTest.lastType(events), "turn.completed");
  }

  /**
   * A partner that answers still completes the calling tool call.
   */
  static async testAnsweringPartnerCompletesTheCall() {
    const sites = PartnerFailureTest.sites(200);
    const events = await PartnerFailureTest.streamTurn(sites);
    const end = PartnerFailureTest.partnerCallEnd(events);
    assert.equal(end.type, "tool.completed");
    assert.match(end.resultPreview, /partner_front answer/);
    assert.equal(PartnerFailureTest.lastType(events), "turn.completed");
  }
}

test("a partner that fails while it runs fails the call to it", PartnerFailureTest.testFailedPartnerFailsTheCall);
test("a partner that answers completes the call to it", PartnerFailureTest.testAnsweringPartnerCompletesTheCall);
