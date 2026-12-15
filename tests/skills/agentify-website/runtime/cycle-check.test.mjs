// Checks that the tool listing drops a partner that points back into the calling chain,
// also when the networks are served from a subfolder of their host.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { remoteIsInChain } from "../../../../skills/agentify-website/runtime/runner.js";

/**
 * The invocation chain holds `${base}::${network name}` for each network on the way,
 * where base is the folder the network is served from.
 */
class CycleCheckTest {
  static SUBPATH_BASE = "https://site.example/redteam";
  static ROOT_BASE = "https://site.example";
  static PARTNER_BASE = "https://partner.test/tours";

  /**
   * Inside a partner network, "/desk_b" is the partner's network, not one on the
   * visitor's site.
   */
  static testRelativeReferenceInPartner() {
    assert.equal(remoteIsInChain("/desk_b", CycleCheckTest.PARTNER_BASE, ["https://partner.test::desk_b"]), true);
    assert.equal(remoteIsInChain("/desk_b", CycleCheckTest.PARTNER_BASE, [`${CycleCheckTest.ROOT_BASE}::desk_b`]), false);
  }
}

test("a network served from a subfolder is found in the chain", () => {
  const chain = [`${CycleCheckTest.SUBPATH_BASE}::desk_b`];
  assert.equal(remoteIsInChain("https://site.example/redteam/desk_b", CycleCheckTest.ROOT_BASE, chain), true);
});

test("a relative reference from a subfolder site is found in the chain", () => {
  const chain = [`${CycleCheckTest.SUBPATH_BASE}::desk_b`];
  assert.equal(remoteIsInChain("desk_b", CycleCheckTest.SUBPATH_BASE, chain), true);
});

test("a network served from the root of its host is found in the chain", () => {
  const chain = [`${CycleCheckTest.ROOT_BASE}::desk_b`];
  assert.equal(remoteIsInChain("https://site.example/desk_b", CycleCheckTest.ROOT_BASE, chain), true);
  assert.equal(remoteIsInChain("/desk_b", CycleCheckTest.ROOT_BASE, chain), true);
});

test("a different network or folder is not in the chain", () => {
  const chain = [`${CycleCheckTest.SUBPATH_BASE}::desk_b`];
  assert.equal(remoteIsInChain("https://site.example/redteam/desk_c", CycleCheckTest.ROOT_BASE, chain), false);
  assert.equal(remoteIsInChain("https://site.example/other/desk_b", CycleCheckTest.ROOT_BASE, chain), false);
  assert.equal(remoteIsInChain("https://other.example/redteam/desk_b", CycleCheckTest.ROOT_BASE, chain), false);
});

test("an invalid reference is not reported as a cycle", () => {
  assert.equal(remoteIsInChain("http://", CycleCheckTest.ROOT_BASE, [`${CycleCheckTest.ROOT_BASE}::x`]), false);
});

test("inside a partner, a relative reference is read against the partner's site", CycleCheckTest.testRelativeReferenceInPartner);
