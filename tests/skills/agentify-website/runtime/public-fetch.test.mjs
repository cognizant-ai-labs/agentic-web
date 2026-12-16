// Checks that the skill's runtime fetches a site's public agent files without cookies
// (issue #63, item 3): the manifest, the network file and links.json, on the visitor's
// site and on a partner's, and the manifest it reads to check a saved router.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine, isPublishedMockRouter } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Records the credentials mode of each request for a public agent file.
 */
class PublicFetchTest {
  /**
   * Say whether a URL is one of a site's public agent files.
   *
   * :param url: The request URL.
   * :return: True for agent-manifest.json, a network file or links.json.
   */
  static isPublicFile(url) {
    return /\/(agent-manifest\.json|[^/]+\.network\.json|links\.json)$/.test(new URL(url).pathname);
  }

  /**
   * A turn in which the caller's front agent calls the partner fetches each site's
   * public files with credentials "omit".
   */
  static async testTurnOmitsCredentials() {
    const caller = FakeSites.network({}, [
      FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {}),
    ]);
    const partner = FakeSites.network({}, [
      FakeSites.agent("partner_front", [], {}),
    ]);
    const sites = new FakeSites(caller, partner, {
      caller_front: [FakeSites.PARTNER_TOOL],
    });
    const seen = [];
    const serve = sites.fetch.bind(sites);
    sites.fetch = (input, init = {}) => {
      if (PublicFetchTest.isPublicFile(String(input))) {
        seen.push(`${new URL(String(input)).href} ${init.credentials}`);
      }
      return serve(input, init);
    };
    sites.install();
    try {
      const engine = new Engine({
        originUrl: FakeSites.CALLER,
        byokKey: FakeSites.KEY,
        modelOverride: "visitor-model",
      });
      const result = await engine.runTurn(FakeSites.REQUEST);
      assert.equal(result.text, "caller_front answer");
    } finally {
      sites.restore();
    }
    for (const url of [
      `${FakeSites.CALLER}/agent-manifest.json`,
      `${FakeSites.CALLER}/caller_net.network.json`,
      `${FakeSites.CALLER}/links.json`,
      `${FakeSites.PARTNER}/agent-manifest.json`,
      `${FakeSites.PARTNER}/partner_net.network.json`,
    ]) {
      assert.ok(seen.some((entry) => entry.startsWith(`${url} `)), `${url} was not fetched.`);
    }
    for (const entry of seen) {
      assert.ok(entry.endsWith(" omit"), `Fetched with cookies: ${entry}`);
    }
  }

  /**
   * The check of a saved router reads that router's manifest with credentials "omit".
   */
  static async testRouterCheckOmitsCredentials() {
    const seen = [];
    const fetchImpl = async (input, init = {}) => {
      seen.push(init.credentials);
      return new Response(JSON.stringify({llm_router: {mock: true, base_url: FakeSites.ROUTER}}), {status: 200});
    };
    assert.equal(await isPublishedMockRouter(FakeSites.ROUTER, fetchImpl), true);
    assert.deepEqual(seen, ["omit"]);
  }
}

test("a turn fetches each site's public agent files without cookies", PublicFetchTest.testTurnOmitsCredentials);
test("the saved-router check reads the manifest without cookies", PublicFetchTest.testRouterCheckOmitsCredentials);
