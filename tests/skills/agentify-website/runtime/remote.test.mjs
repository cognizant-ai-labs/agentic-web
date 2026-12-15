// Checks how the skill's runtime finds the network a partner address points to, and that
// the cache and the cycle check use the same key for it.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { RemoteRegistry } from "../../../../skills/agentify-website/runtime/remote.js";

/**
 * Reads partner addresses with RemoteRegistry.peerOf and checks the folder, name and key.
 */
class RemoteRegistryTest {
  /**
   * The folder of a partner network served from a subfolder of its host.
   */
  static PARTNER_BASE = "https://partner.test/tours";

  /**
   * A full address names its own folder and network, whatever the base.
   */
  static testFullAddress() {
    assert.deepEqual(RemoteRegistry.peerOf("https://site.example/redteam/desk_b", RemoteRegistryTest.PARTNER_BASE), {
      folder: "https://site.example/redteam",
      name: "desk_b",
      key: "https://site.example/redteam::desk_b",
    });
  }

  /**
   * A relative address is read against the base, which is the folder of the network that
   * lists it. "/desk_b" is at the root of the partner's host, and "desk_b" is in its folder.
   */
  static testRelativeAddress() {
    assert.equal(RemoteRegistry.peerOf("/desk_b", RemoteRegistryTest.PARTNER_BASE).key, "https://partner.test::desk_b");
    assert.equal(RemoteRegistry.peerOf("desk_b", RemoteRegistryTest.PARTNER_BASE).key, "https://partner.test/tours::desk_b");
  }

  /**
   * The cache and the cycle check use the key that peerOf gives.
   */
  static testSameKeyEverywhere() {
    const peer = RemoteRegistry.peerOf("https://site.example/redteam/desk_b", RemoteRegistryTest.PARTNER_BASE);
    const registry = new RemoteRegistry();
    assert.equal(registry.cacheKey(peer.folder, peer.name), peer.key);
    assert.throws(registry.checkCycle.bind(registry, [peer.key], peer.folder, peer.name), {code: "COMPOSITION_CYCLE"});
  }

  /**
   * An address that is not a URL raises a TypeError.
   */
  static testInvalidAddress() {
    assert.throws(RemoteRegistry.peerOf.bind(null, "http://", RemoteRegistryTest.PARTNER_BASE), TypeError);
  }

  /**
   * The name is decoded, so it matches the name the manifest lists. The key uses the
   * decoded name too, as the engine's call chain does.
   */
  static testEncodedName() {
    assert.deepEqual(RemoteRegistry.peerOf("https://partner.test/tours/caf%C3%A9", RemoteRegistryTest.PARTNER_BASE), {
      folder: "https://partner.test/tours",
      name: "café",
      key: "https://partner.test/tours::café",
    });
    assert.equal(RemoteRegistry.peerOf("https://partner.test/tours/café", RemoteRegistryTest.PARTNER_BASE).name, "café");
    assert.equal(RemoteRegistry.peerOf("my net", RemoteRegistryTest.PARTNER_BASE).name, "my net");
  }

  /**
   * A name that is not valid encoding stays as it is, and an address with no name gives
   * no name.
   */
  static testNameThatCannotBeDecoded() {
    assert.equal(RemoteRegistry.peerOf("https://partner.test/tours/100%", RemoteRegistryTest.PARTNER_BASE).name, "100%");
    assert.equal(RemoteRegistry.peerOf("https://partner.test/", RemoteRegistryTest.PARTNER_BASE).name, undefined);
  }
}

test("a full partner address names its own folder and network", RemoteRegistryTest.testFullAddress);
test("a relative partner address is read against the folder of the network that lists it", RemoteRegistryTest.testRelativeAddress);
test("the cache and the cycle check use the same key as peerOf", RemoteRegistryTest.testSameKeyEverywhere);
test("an address that is not a URL raises a TypeError", RemoteRegistryTest.testInvalidAddress);
test("a partner's network name is decoded", RemoteRegistryTest.testEncodedName);
test("a name that is not valid encoding stays as it is", RemoteRegistryTest.testNameThatCannotBeDecoded);
