// Checks that the visitor is not asked to approve a partner call that the caller's
// published allowed_peers refuses (issue #300). The runtime used to show the consent
// card first and apply the policy only afterwards, in resolveRemote.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn in which the caller's front agent calls the partner network once.
 */
class PeerPolicyConsentTest {
  /**
   * Build the two sites. The caller's network lists the partner as a tool.
   *
   * :param allowedPeers: The caller manifest's allowed_peers.
   * :return: The fake sites.
   */
  static sites(allowedPeers) {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [FakeSites.PARTNER_TOOL],
    });
    sites.files.get(`${FakeSites.CALLER}/agent-manifest.json`).allowed_peers = allowedPeers;
    return sites;
  }

  /**
   * Run one turn, allowing every card.
   *
   * :param sites: The fake sites.
   * :return: The cards shown, the trace events and the error that stopped the turn, if any.
   */
  static async runTurn(sites) {
    const run = {cards: [], trace: []};
    sites.install();
    try {
      const engine = new Engine({originUrl: FakeSites.CALLER, byokKey: FakeSites.KEY, modelOverride: "visitor-model"});
      engine.onConsent = async (info) => {
        run.cards.push(info);
        return "allow";
      };
      run.trace = engine.trace.events;
      await engine.runTurn(FakeSites.REQUEST);
    } catch (err) {
      // A refused MCP server stops the turn. Keep the cards shown before that.
      run.error = err;
    } finally {
      sites.restore();
    }
    return run;
  }

  /**
   * A partner left out of allowed_peers gets no card, and the turn reports the policy.
   */
  static async testRefusedPeerGetsNoCard() {
    const sites = PeerPolicyConsentTest.sites([]);
    const run = await PeerPolicyConsentTest.runTurn(sites);
    assert.deepEqual(run.cards.map((c) => c.peerOrigin), [], "A consent card was shown for a peer the policy refuses.");
    assert.match(JSON.stringify(run.trace), /partner\.test is not in caller_net's allowed_peers/);
    assert.ok(!sites.requests.some((r) => r.agent === "partner_front"), "The partner network ran.");
  }

  /**
   * An MCP server the policy refuses gets no discovery card, and is never asked for its tools.
   */
  static async testRefusedMcpGetsNoCard() {
    const mcpUrl = `${FakeSites.PARTNER}/mcp`;
    const sites = PeerPolicyConsentTest.sites([]);
    sites.files.get(`${FakeSites.CALLER}/caller_net.network.json`).tools[0].tools = [{url: mcpUrl}];
    const run = await PeerPolicyConsentTest.runTurn(sites);
    assert.deepEqual(run.cards.map((c) => `${c.kind}:${c.peerOrigin}`), [], "A discovery card was shown for an MCP server the policy refuses.");
    assert.match(String(run.error?.message), /partner\.test is not in caller_net's allowed_peers/);
    assert.ok(!sites.unexpected.includes(mcpUrl), "The refused MCP server was contacted.");
  }

  /**
   * A partner in allowed_peers still gets its card and runs once allowed.
   */
  static async testAllowedPeerStillAsks() {
    const sites = PeerPolicyConsentTest.sites([FakeSites.PARTNER]);
    const run = await PeerPolicyConsentTest.runTurn(sites);
    assert.deepEqual(run.cards.map((c) => c.peerOrigin), ["partner.test"]);
    assert.ok(sites.requests.some((r) => r.agent === "partner_front"), "The allowed partner network did not run.");
  }
}

test("a partner the caller's allowed_peers refuses gets no consent card", PeerPolicyConsentTest.testRefusedPeerGetsNoCard);
test("a partner in allowed_peers still gets its consent card", PeerPolicyConsentTest.testAllowedPeerStillAsks);
test("an MCP server the caller's allowed_peers refuses gets no discovery card", PeerPolicyConsentTest.testRefusedMcpGetsNoCard);
