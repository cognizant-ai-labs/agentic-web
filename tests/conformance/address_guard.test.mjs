// Checks conformance/address_guard.mjs.
// Run from the repository root: node --test "tests/conformance/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { AddressGuard } from "../../conformance/address_guard.mjs";

/**
 * Checks that the guard refuses the runner's computer and network, by number and by name,
 * and lets public addresses through to the wrapped fetch.
 */
class TestAddressGuard {
  /**
   * The addresses each stand-in name resolves to.
   */
  static NAMES = {
    "public.example": ["93.184.215.14"],
    "mixed.example": ["93.184.215.14", "10.1.2.3"],
    "inside.example": ["192.168.1.20"],
    "self.example": ["198.51.100.77"],
  };

  /**
   * The stand-in network interfaces: one public address of the runner's own.
   */
  static INTERFACES = {
    en0: [
      {
        address: "198.51.100.77",
      },
    ],
  };

  /**
   * Stand in for dns.promises.lookup with { all: true }.
   *
   * :param host: The name.
   * :param options: The lookup's options.
   * :return: The addresses, as [{ address, family }].
   * :raises Error: With code ENOTFOUND for a name it doesn't know.
   */
  static async lookup(host, options) {
    const found = TestAddressGuard.NAMES[host];
    if (found === undefined) {
      const error = new Error(`getaddrinfo ENOTFOUND ${host}`);
      error.code = "ENOTFOUND";
      throw error;
    }
    const entries = [];
    for (const address of found) {
      entries.push({
        address: address,
        family: address.includes(":") ? 6 : 4,
      });
    }
    return entries;
  }

  /**
   * Stand in for fetch: note the URL and answer 200.
   *
   * :param calls: The list the URL is added to.
   * :param url: The URL.
   * :param init: The fetch options.
   * :return: A 200 Response.
   */
  static async stubFetch(calls, url, init) {
    calls.push(String(url));
    return new Response("{}", {
      status: 200,
    });
  }

  /**
   * Run one URL through a guarded stand-in fetch.
   *
   * :param url: The URL.
   * :param allowLoopback: True for a check of one site.
   * :return: { error, calls }: the error thrown or null, and the URLs the fetch got.
   */
  static async attempt(url, allowLoopback) {
    const guard = new AddressGuard(TestAddressGuard.lookup, TestAddressGuard.INTERFACES);
    const calls = [];
    const guarded = guard.wrap(TestAddressGuard.stubFetch.bind(null, calls), allowLoopback);
    let error = null;
    try {
      await guarded(url, {});
    } catch (caught) {
      error = caught;
    }
    return {
      error: error,
      calls: calls,
    };
  }

  /**
   * Addresses by number: private, link-local and loopback are refused before any request,
   * and loopback only when the run checks other people's sites.
   */
  static async testNumbers() {
    const cases = [
      ["https://10.0.0.5/", false, "10.0.0.5, a private address"],
      ["https://169.254.169.254/latest/meta-data/", false, "169.254.169.254, a link-local address"],
      ["https://127.0.0.2/", false, "127.0.0.2, a loopback address"],
      ["https://[::1]/", false, "::1, a loopback address"],
      ["https://198.51.100.77/", false, "198.51.100.77, a documentation address"],
    ];
    for (const [url, allowLoopback, message] of cases) {
      const result = await TestAddressGuard.attempt(url, allowLoopback);
      assert.notEqual(result.error, null, url);
      assert.equal(result.error.code, AddressGuard.CODE, url);
      assert.equal(result.error.message, message, url);
      assert.deepEqual(result.calls, [], url);
    }
    const single = await TestAddressGuard.attempt("https://127.0.0.2/", true);
    assert.equal(single.error, null);
    assert.deepEqual(single.calls, ["https://127.0.0.2/"]);
  }

  /**
   * Names: a loopback name, a name with any address inside, and a name that resolves to
   * the runner's own address are refused; a public name and an unknown one go to the fetch.
   */
  static async testNames() {
    const refused = [
      ["https://localhost./", "localhost. is the runner's own computer"],
      ["https://mixed.example/", "mixed.example resolves to 10.1.2.3, a private address"],
      ["https://inside.example/", "inside.example resolves to 192.168.1.20, a private address"],
    ];
    for (const [url, message] of refused) {
      const result = await TestAddressGuard.attempt(url, false);
      assert.equal(result.error === null ? null : result.error.message, message, url);
      assert.deepEqual(result.calls, [], url);
    }
    const loopback = await TestAddressGuard.attempt("https://localhost:8080/", true);
    assert.equal(loopback.error, null);
    for (const url of ["https://public.example/agent-manifest.json", "https://unknown.example/"]) {
      const result = await TestAddressGuard.attempt(url, false);
      assert.equal(result.error, null, url);
      assert.deepEqual(result.calls, [url]);
    }
  }

  /**
   * A public address the runner's own computer holds is refused as one of its addresses.
   */
  static async testRunnerAddress() {
    const guard = new AddressGuard(TestAddressGuard.lookup, {
      en0: [
        {
          address: "93.184.215.14",
        },
      ],
    });
    assert.equal(await guard.problem("https://public.example/", false), "public.example resolves to 93.184.215.14, one of the runner's own addresses");
  }
}

test("addresses on the runner's computer or network are refused by number", TestAddressGuard.testNumbers);
test("names that resolve to the runner's network are refused, others go out", TestAddressGuard.testNames);
test("the runner's own public address is refused", TestAddressGuard.testRunnerAddress);
