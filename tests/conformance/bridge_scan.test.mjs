// Checks the action bridge scan and the runtime.reference warnings it gives.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BridgeScan } from "../../conformance/bridge_scan.mjs";
import { SiteCheck } from "../../conformance/site_check.mjs";
import { StubWeb } from "./stub_web.mjs";

/**
 * Checks BridgeScan alone, then through a site check.
 */
class TestBridgeScan {
  /**
   * The reference runtime's transport, whose protocol name the scan looks for.
   */
  static TRANSPORT = new URL("../../skills/agentify-website/runtime/action-transport.js", import.meta.url);

  /**
   * A bridge page that loads one script, as the template's does.
   */
  static PAGE = "<!doctype html><script type=\"module\" src=\"../runtime/action-bridge.js\"></script>";

  /**
   * Make a get function over fixed files.
   *
   * :param files: Text by path on https://site.example.
   * :return: The function, as BridgeScan.scan takes it.
   */
  static getter(files) {
    return async (url) => {
      const path = new URL(url).pathname;
      if (!Object.hasOwn(files, path)) {
        return {
          ok: false,
          url: url,
          text: "",
        };
      }
      return {
        ok: true,
        url: url,
        text: files[path],
      };
    };
  }

  /**
   * Scan a bridge at /bridge/action-bridge.html over fixed files.
   *
   * :param files: Text by path.
   * :return: The scan's answer.
   */
  static async scan(files) {
    return BridgeScan.scan(`${StubWeb.SITE}/bridge/action-bridge.html`, TestBridgeScan.getter(files));
  }

  /**
   * A JavaScript route.
   *
   * :param body: The script.
   * :return: The route.
   */
  static script(body) {
    return {
      status: 200,
      headers: {
        "Content-Type": "text/javascript",
      },
      body: body,
    };
  }

  /**
   * The routes of the good fake site, with actions and a bridge.
   *
   * :param actions: The manifest's actions.
   * :param files: More routes, by path.
   * :return: The routes.
   */
  static site(actions, files) {
    const manifest = StubWeb.manifest();
    manifest.actions = actions;
    const routes = StubWeb.site(manifest, StubWeb.network());
    for (const [path, route] of Object.entries(files)) {
      routes[`${StubWeb.SITE}${path}`] = route;
    }
    return routes;
  }

  /**
   * Check the fake site and return its report.
   *
   * :param routes: The routes.
   * :param timeoutMs: The per-request time limit, or undefined for the default.
   * :return: The Report.
   */
  static async check(routes, timeoutMs) {
    const web = new StubWeb(routes);
    return new SiteCheck(`${StubWeb.SITE}/`, {
      fetch: web.fetch,
      origin: null,
      timeoutMs: timeoutMs,
    }).run();
  }

  /**
   * Return the runtime.reference warnings of a report.
   *
   * :param report: The Report.
   * :return: Their messages.
   */
  static warnings(report) {
    const messages = [];
    for (const finding of report.findingsOf("runtime.reference")) {
      if (finding.status === "warn") {
        messages.push(finding.message);
      }
    }
    return messages;
  }

  /**
   * The scan looks for the name the runtime's transport uses.
   */
  static testProtocolMatchesRuntime() {
    const transport = readFileSync(TestBridgeScan.TRANSPORT, "utf8");
    assert.ok(transport.includes(`const protocol = "${BridgeScan.PROTOCOL}";`));
  }

  /**
   * The template's bridge answers, found through a script and one of its imports.
   */
  static async testTemplateBridgeAnswers() {
    const answer = await TestBridgeScan.scan({
      "/bridge/action-bridge.html": TestBridgeScan.PAGE,
      "/runtime/action-bridge.js": "import { serveActionBridge } from \"./action-transport.js\";\nserveActionBridge();",
      "/runtime/action-transport.js": `const protocol = "${BridgeScan.PROTOCOL}";`,
    });
    assert.equal(answer, "yes");
  }

  /**
   * A bridge with its own message names, every script read, does not answer.
   */
  static async testOwnProtocolDoesNotAnswer() {
    const answer = await TestBridgeScan.scan({
      "/bridge/action-bridge.html": "<script type=\"module\" src=\"../js/bridge.mjs\"></script>",
      "/js/bridge.mjs": "import { act } from \"./actions.mjs\";\naddEventListener(\"message\", (e) => e.data.type === \"ping\" && act());",
      "/js/actions.mjs": "export function act() {}",
    });
    assert.equal(answer, "no");
  }

  /**
   * A script that is not served, a package import, import() or a cross-origin script
   * leaves the answer unknown, never "no".
   */
  static async testUnreadScriptsAreUnknown() {
    assert.equal(await TestBridgeScan.scan({
      "/bridge/action-bridge.html": TestBridgeScan.PAGE,
    }), "unknown");
    assert.equal(await TestBridgeScan.scan({
      "/bridge/action-bridge.html": "<script type=\"module\">import { setup } from \"bridge-package\"; setup();</script>",
    }), "unknown");
    assert.equal(await TestBridgeScan.scan({
      "/bridge/action-bridge.html": "<script type=\"module\">import(\"./late.js\");</script>",
    }), "unknown");
    assert.equal(await TestBridgeScan.scan({
      "/bridge/action-bridge.html": "<script src=\"https://cdn.example/bridge.js\"></script>",
    }), "unknown");
    assert.equal(await TestBridgeScan.scan({}), "unknown");
  }

  /**
   * Minified pages and scripts lead to the same scripts: a src with no quotes, and an
   * import or export with no space before its braces or "*".
   */
  static async testMinifiedBridgeAnswers() {
    const transport = `const protocol = "${BridgeScan.PROTOCOL}";`;
    assert.equal(await TestBridgeScan.scan({
      "/bridge/action-bridge.html": "<script type=module src=../runtime/action-bridge.js></script>",
      "/runtime/action-bridge.js": "import { serveActionBridge } from \"./action-transport.js\";",
      "/runtime/action-transport.js": transport,
    }), "yes");
    for (const script of ["import{s as e}from\"./chunk.js\";e();", "import*as e from\"./chunk.js\";e.s();", "export{s}from\"./chunk.js\";"]) {
      assert.equal(await TestBridgeScan.scan({
        "/bridge/action-bridge.html": TestBridgeScan.PAGE,
        "/runtime/action-bridge.js": script,
        "/runtime/chunk.js": transport,
      }), "yes", script);
    }
    assert.equal(await TestBridgeScan.scan({
      "/bridge/action-bridge.html": "<script type=\"module\">import{setup}from\"https://cdn.example/bridge.js\";setup()</script>",
    }), "unknown");
  }

  /**
   * A site with the template's bridge gets no bridge warning.
   */
  static async testGoodBridgeHasNoWarning() {
    const routes = TestBridgeScan.site({
      version: 1,
      bridge: "./bridge/action-bridge.html",
      agentTools: [
        "find_trips",
      ],
    }, {
      "/bridge/action-bridge.html": StubWeb.html(TestBridgeScan.PAGE, 200),
      "/runtime/action-bridge.js": TestBridgeScan.script("import \"./action-transport.js\";"),
      "/runtime/action-transport.js": TestBridgeScan.script(`const protocol = "${BridgeScan.PROTOCOL}";`),
    });
    const report = await TestBridgeScan.check(routes);
    assert.equal(report.result(), "PASS");
    assert.deepEqual(TestBridgeScan.warnings(report).filter((m) => m.includes("bridge")), []);
  }

  /**
   * A bridge that never answers, or no bridge at all, warns and leaves the result alone.
   */
  static async testSilentBridgeWarns() {
    const silent = TestBridgeScan.site({
      version: 1,
      bridge: "./bridge/action-bridge.html",
    }, {
      "/bridge/action-bridge.html": StubWeb.html("<script src=\"../js/bridge.js\"></script>", 200),
      "/js/bridge.js": TestBridgeScan.script("addEventListener(\"message\", () => {});"),
    });
    let report = await TestBridgeScan.check(silent);
    assert.equal(report.result(), "PASS");
    const [warning] = TestBridgeScan.warnings(report).filter((m) => m.includes("bridge"));
    assert.ok(warning.includes(`never sends the reference runtime's "ready" message`), warning);
    assert.ok(warning.includes("bridge/action-bridge.html that build_network.mjs copies"), warning);
    report = await TestBridgeScan.check(TestBridgeScan.site({
      version: 1,
    }, {}));
    assert.equal(report.result(), "PASS");
    assert.ok(TestBridgeScan.warnings(report).some((m) => m.includes("no actions.bridge")));
    report = await TestBridgeScan.check(TestBridgeScan.site({
      version: 1,
      bridge: "https://elsewhere.example/bridge.html",
    }, {}));
    assert.ok(TestBridgeScan.warnings(report).some((m) => m.includes("not on this site's origin")));
  }

  /**
   * Actions of another version, or none, get no bridge check, since the reference
   * runtime opens no bridge for them.
   */
  static async testOtherActionsAreSkipped() {
    for (const actions of [undefined, { agentTools: ["find_trips"] }, { version: 2 }]) {
      const report = await TestBridgeScan.check(TestBridgeScan.site(actions, {}));
      assert.deepEqual(TestBridgeScan.warnings(report).filter((m) => m.includes("bridge")), []);
    }
  }

  /**
   * A bridge script is not an agent file, so a key in it fails no check.
   */
  static async testBridgeFilesAreNotScanned() {
    const key = `sk-proj-${"a1B2c3D4".repeat(5)}`;
    const routes = TestBridgeScan.site({
      version: 1,
      bridge: "./bridge/action-bridge.html",
    }, {
      "/bridge/action-bridge.html": StubWeb.html("<script src=\"../js/bridge.js\"></script>", 200),
      "/js/bridge.js": TestBridgeScan.script(`const key = "${key}";`),
    });
    const report = await TestBridgeScan.check(routes);
    assert.equal(report.statusOf("files.secrets"), "pass");
  }

  /**
   * A bridge that does not answer in time gives no warning and keeps the result.
   */
  static async testSlowBridgeKeepsTheResult() {
    const routes = TestBridgeScan.site({
      version: 1,
      bridge: "./bridge/action-bridge.html",
    }, {
      "/bridge/action-bridge.html": StubWeb.hang(),
    });
    const report = await TestBridgeScan.check(routes, 20);
    assert.equal(report.result(), "PASS", report.lines().join("\n"));
    assert.deepEqual(TestBridgeScan.warnings(report).filter((m) => m.includes("bridge")), []);
  }

  /**
   * When the site's time limit has run out, the bridge check says nothing and throws
   * nothing, so it cannot make the site DOWN.
   */
  static async testOutOfTimeSaysNothing() {
    const web = new StubWeb(TestBridgeScan.site({
      version: 1,
      bridge: "./bridge/action-bridge.html",
    }, {
      "/bridge/action-bridge.html": StubWeb.html("<script src=\"../js/bridge.js\"></script>", 200),
    }));
    const check = new SiteCheck(`${StubWeb.SITE}/`, {
      fetch: web.fetch,
      origin: null,
    });
    check.fetcher.siteSignal = AbortSignal.abort();
    await check.checkBridge({
      base: StubWeb.SITE,
      manifest: {
        actions: {
          version: 1,
          bridge: "./bridge/action-bridge.html",
        },
      },
    });
    assert.deepEqual(check.report.findingsOf("runtime.reference"), []);
    assert.ok(check.fetcher.files.length > 0);
    for (const file of check.fetcher.files) {
      assert.ok(check.hintFiles.has(file));
    }
  }
}

test("the scan looks for the protocol name the runtime uses", TestBridgeScan.testProtocolMatchesRuntime);
test("the template's bridge answers", TestBridgeScan.testTemplateBridgeAnswers);
test("a bridge with its own message names does not answer", TestBridgeScan.testOwnProtocolDoesNotAnswer);
test("scripts the scan cannot read leave the answer unknown", TestBridgeScan.testUnreadScriptsAreUnknown);
test("a minified bridge page or script leads to what it loads", TestBridgeScan.testMinifiedBridgeAnswers);
test("a site with the template's bridge gets no bridge warning", TestBridgeScan.testGoodBridgeHasNoWarning);
test("a silent, missing or foreign bridge warns under runtime.reference and keeps the result", TestBridgeScan.testSilentBridgeWarns);
test("actions without version 1 get no bridge check", TestBridgeScan.testOtherActionsAreSkipped);
test("bridge scripts are not scanned for keys", TestBridgeScan.testBridgeFilesAreNotScanned);
test("a bridge that does not answer in time gives no warning", TestBridgeScan.testSlowBridgeKeepsTheResult);
test("out of time, the bridge check says nothing and throws nothing", TestBridgeScan.testOutOfTimeSaysNothing);
