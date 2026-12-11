// Checks that a link the visitor types into an unbound link slot obeys the published
// peer policy of the network that asks for it (issue #63, item 1). The runtime used to
// contact the typed site to validate it, then allow its origin for the whole page.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs one visitor turn on a caller site whose front agent calls an unbound link slot,
 * and records what the visitor typed and every site the runtime contacted.
 */
class LinkPolicyTest {
  static SLOT = "tour_desk";

  static OUTSIDE = "https://outside.test";

  /**
   * Build sites where the caller's front agent calls the link slot once, then answers.
   *
   * :param policy: The caller manifest's peer_policy.
   * :return: The fake sites.
   */
  static sites(policy) {
    const caller = FakeSites.network({
      link_slots: {
        [LinkPolicyTest.SLOT]: {
          callers: ["caller_front"],
        },
      },
    }, [
      FakeSites.agent("caller_front", [LinkPolicyTest.SLOT], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [LinkPolicyTest.SLOT],
    });
    sites.files.get(`${FakeSites.CALLER}/agent-manifest.json`).peer_policy = policy;
    return sites;
  }

  /**
   * Run one visitor turn in which the visitor types target into the link prompt and
   * allows every card.
   *
   * :param sites: The fake sites.
   * :param target: The URL the visitor types.
   * :return: The run: the cards shown and the trace events.
   */
  static async runTurn(sites, target) {
    const run = {
      cards: [],
      trace: [],
    };
    sites.install();
    try {
      const engine = new Engine({
        originUrl: FakeSites.CALLER,
        byokKey: FakeSites.KEY,
        modelOverride: "visitor-model",
      });
      engine.onLinkRequired = async () => target;
      engine.onConsent = async (info) => {
        run.cards.push(info);
        return "allow";
      };
      run.trace = engine.trace.events;
      await engine.runTurn(FakeSites.REQUEST);
    } finally {
      sites.restore();
    }
    return run;
  }

  /**
   * The URLs on the outside site that the runtime asked for.
   *
   * :param sites: The fake sites.
   * :return: The URLs, in order.
   */
  static outsideRequests(sites) {
    return sites.unexpected.filter((url) => url.startsWith(LinkPolicyTest.OUTSIDE));
  }

  /**
   * Under a closed policy, a typed link to an origin not in allowed_peers is refused
   * before the runtime contacts it, and the agent is told why.
   */
  static async testClosedPolicyRefusesUnlistedOrigin() {
    const sites = LinkPolicyTest.sites({mode: "closed"});
    const run = await LinkPolicyTest.runTurn(sites, `${LinkPolicyTest.OUTSIDE}/tour_desk`);
    assert.deepEqual(LinkPolicyTest.outsideRequests(sites), [], "The runtime contacted a site the policy excludes.");
    assert.equal(run.cards.length, 0, "The visitor was asked to allow a call the policy excludes.");
    assert.match(JSON.stringify(run.trace), /outside\.test is not in caller_net's allowed_peers/);
  }

  /**
   * Under a closed policy, a typed link to an origin in allowed_peers still links and
   * runs after the visitor's card.
   */
  static async testClosedPolicyLinksListedOrigin() {
    const sites = LinkPolicyTest.sites({mode: "closed"});
    const run = await LinkPolicyTest.runTurn(sites, FakeSites.PARTNER_URL);
    assert.equal(run.cards.length, 1);
    assert.equal(sites.calls("partner_front"), 1, "The linked partner did not run.");
    assert.deepEqual(sites.unexpected, []);
  }

  /**
   * Under an open policy, a typed link to an origin in deny_origins is refused before
   * the runtime contacts it.
   */
  static async testOpenPolicyRefusesDeniedOrigin() {
    const sites = LinkPolicyTest.sites({mode: "open", deny_origins: [LinkPolicyTest.OUTSIDE]});
    const run = await LinkPolicyTest.runTurn(sites, `${LinkPolicyTest.OUTSIDE}/tour_desk`);
    assert.deepEqual(LinkPolicyTest.outsideRequests(sites), [], "The runtime contacted a denied site.");
    assert.equal(run.cards.length, 0);
  }
}

test("a closed policy refuses a typed link to an unlisted origin before contacting it", LinkPolicyTest.testClosedPolicyRefusesUnlistedOrigin);
test("a closed policy still links a typed link to a listed origin", LinkPolicyTest.testClosedPolicyLinksListedOrigin);
test("an open policy refuses a typed link to a denied origin before contacting it", LinkPolicyTest.testOpenPolicyRefusesDeniedOrigin);
