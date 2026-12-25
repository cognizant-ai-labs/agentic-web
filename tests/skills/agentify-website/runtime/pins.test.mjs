// Checks caller pins: a site can record the SHA-256 of a partner's network definition,
// and the runtime runs that partner only while the definition it fetches still matches.
// A changed definition is refused before any of it runs, even for a partner the visitor
// chose "Always allow" for, and the calling agent gets a tool error, not "user declined".
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Engine, pinMatches } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn on a caller site whose front agent calls the partner network
 * once, with or without pins.
 */
class PinTest {
  /**
   * Build the two sites. The caller's front agent calls the partner, then answers.
   *
   * :return: The fake sites.
   */
  static sites() {
    const caller = FakeSites.network({}, [FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {})]);
    const partner = FakeSites.network({}, [FakeSites.agent("partner_front", [], {})]);
    return new FakeSites(caller, partner, {caller_front: [FakeSites.PARTNER_TOOL]});
  }

  /**
   * The SHA-256 of the partner's definition, as the stub fetch serves it.
   *
   * :param sites: The fake sites.
   * :param encoding: "hex" or "base64".
   * :return: The digest.
   */
  static digest(sites, encoding = "hex") {
    const body = JSON.stringify(sites.files.get(`${FakeSites.PARTNER}/partner_net.network.json`));
    return createHash("sha256").update(body).digest(encoding);
  }

  /**
   * Run one visitor turn on the caller site.
   *
   * :param sites: The fake sites.
   * :param setup: Called with the engine before the turn, to add pins or hooks.
   * :param options: More Engine options, such as pins.
   * :return: {result, engine, toolResults}, where toolResults lists every tool result
   *   the caller's model was sent.
   */
  static async runTurn(sites, setup = () => {}, options = {}) {
    const toolResults = [];
    const chat = sites.chat.bind(sites);
    sites.chat = (init) => {
      for (const message of JSON.parse(init.body).messages) {
        if (message.role === "tool") {
          toolResults.push(String(message.content));
        }
      }
      return chat(init);
    };
    sites.install();
    try {
      const engine = new Engine({originUrl: FakeSites.CALLER, byokKey: FakeSites.KEY, modelOverride: "visitor-model", ...options});
      setup(engine);
      const result = await engine.runTurn(FakeSites.REQUEST);
      return {result, engine, toolResults};
    } finally {
      sites.restore();
    }
  }

  /**
   * Publish the caller's links.json with these pins.
   *
   * :param sites: The fake sites.
   * :param pins: Network URL -> pin.
   */
  static publishPins(sites, pins) {
    sites.files.set(`${FakeSites.CALLER}/links.json`, {version: 1, networks: {caller_net: {}}, pins: pins});
  }

  /**
   * Remember "Always allow" for the partner, and count consent hook calls.
   *
   * :param engine: The engine.
   * :param asked: An array that gets one entry per consent hook call.
   */
  static alwaysAllowPartner(engine, asked) {
    engine.consent.set(new URL(FakeSites.PARTNER).host, "always");
    engine.onConsent = async (info) => {
      asked.push(info);
      return "allow";
    };
  }

  /**
   * With no pin and no hook, the partner runs as before.
   */
  static async testNoPinUnchanged() {
    const sites = PinTest.sites();
    const {result, engine, toolResults} = await PinTest.runTurn(sites);
    assert.equal(result.text, "caller_front answer");
    assert.equal(sites.calls("partner_front"), 1, "The partner did not run.");
    assert.equal(toolResults.length, 1);
    assert.match(toolResults[0], /partner_front answer/);
    assert.equal(engine.trace.events.some((event) => event.kind === "pin_mismatch"), false);
    assert.deepEqual(sites.unexpected, []);
  }

  /**
   * A pin that matches, given to the engine in hex or published in links.json in base64,
   * lets the partner run.
   */
  static async testMatchingPinRuns() {
    const sites = PinTest.sites();
    const pins = {[FakeSites.PARTNER_URL]: `sha256-${PinTest.digest(sites)}`};
    const fromOption = await PinTest.runTurn(sites, () => {}, {pins});
    assert.equal(sites.calls("partner_front"), 1, "The partner pinned by option did not run.");
    assert.match(fromOption.toolResults[0], /partner_front answer/);

    const published = PinTest.sites();
    PinTest.publishPins(published, {[`${FakeSites.PARTNER_URL}/`]: `sha256-${PinTest.digest(published, "base64")}`});
    const fromLinks = await PinTest.runTurn(published);
    assert.equal(published.calls("partner_front"), 1, "The partner pinned in links.json did not run.");
    assert.match(fromLinks.toolResults[0], /partner_front answer/);
    assert.deepEqual(published.unexpected, []);
  }

  /**
   * A pin that no longer matches stops the partner before it runs, even when the
   * visitor chose "Always allow" for it. The caller's agent gets a tool error that says
   * why, and the trace has a pin_mismatch event.
   */
  static async testMismatchDeclinedBeforeRun() {
    const sites = PinTest.sites();
    const stale = `sha256-${"0".repeat(64)}`;
    PinTest.publishPins(sites, {[FakeSites.PARTNER_URL]: stale});
    const asked = [];
    const {result, engine, toolResults} = await PinTest.runTurn(sites, (engine) => PinTest.alwaysAllowPartner(engine, asked));
    assert.equal(result.text, "caller_front answer");
    assert.equal(sites.calls("partner_front"), 0, "The changed partner ran.");
    assert.equal(asked.length, 0, "Remembered consent should skip the consent hook.");
    assert.equal(toolResults.length, 1);
    assert.match(toolResults[0], /^Error from tool 'partner_net': .*changed since this site pinned it/);
    assert.doesNotMatch(toolResults[0], /declined/);
    const mismatch = engine.trace.events.find((event) => event.kind === "pin_mismatch");
    assert.ok(mismatch, "No pin_mismatch trace event.");
    assert.equal(mismatch.expected, stale);
    assert.equal(mismatch.actual, `sha256-${PinTest.digest(sites)}`);
  }

  /**
   * A malformed pin never matches, so the partner does not run.
   */
  static async testMalformedPinFailsClosed() {
    const sites = PinTest.sites();
    const {toolResults} = await PinTest.runTurn(sites, () => {}, {pins: {[FakeSites.PARTNER_URL]: {integrity: "md5-abc"}}});
    assert.equal(sites.calls("partner_front"), 0, "A partner with a malformed pin ran.");
    assert.match(toolResults[0], /changed since this site pinned it/);
  }

  /**
   * The onPeerDefinition hook sees the digest and the parsed definition before the
   * partner runs, and declining it stops the partner, also for a remembered host.
   */
  static async testHookDeclines() {
    const sites = PinTest.sites();
    const seen = [];
    const asked = [];
    const {engine, toolResults} = await PinTest.runTurn(sites, (engine) => {
      PinTest.alwaysAllowPartner(engine, asked);
      engine.onPeerDefinition = async (peer) => {
        seen.push(peer);
        return "decline";
      };
    });
    assert.equal(sites.calls("partner_front"), 0, "The declined partner ran.");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, FakeSites.PARTNER_URL);
    assert.equal(seen[0].sha256, PinTest.digest(sites));
    assert.equal(seen[0].pin, null);
    assert.equal(seen[0].network.tools[0].name, "partner_front");
    assert.match(toolResults[0], /^Error from tool 'partner_net': this site declined to run/);
    assert.ok(engine.trace.events.some((event) => event.kind === "peer_definition_declined"));
  }

  /**
   * pinMatches accepts hex and base64 SHA-256 pins and nothing else.
   */
  static testPinMatches() {
    const hex = createHash("sha256").update("x").digest("hex");
    const b64 = createHash("sha256").update("x").digest("base64");
    assert.equal(pinMatches(`sha256-${hex}`, hex), true);
    assert.equal(pinMatches(`sha256-${hex.toUpperCase()}`, hex), true);
    assert.equal(pinMatches(`sha256-${b64}`, hex), true);
    assert.equal(pinMatches(`sha384-${b64}`, hex), false);
    assert.equal(pinMatches("", hex), false);
    assert.equal(pinMatches(`sha256-${hex}`, ""), false);
  }
}

test("with no pin, a partner network runs as before", PinTest.testNoPinUnchanged);
test("a matching pin, by option or in links.json, lets the partner run", PinTest.testMatchingPinRuns);
test("a changed partner is refused before it runs, even when always allowed", PinTest.testMismatchDeclinedBeforeRun);
test("a malformed pin fails closed", PinTest.testMalformedPinFailsClosed);
test("onPeerDefinition sees the digest and can decline the partner", PinTest.testHookDeclines);
test("pinMatches accepts hex and base64 SHA-256 pins only", PinTest.testPinMatches);
