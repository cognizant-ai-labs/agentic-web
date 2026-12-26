// Checks that a partner's action bridge that never answers in a frame leaves a reason
// the visitor and the site can see (issue #252), before the runtime asks for a window.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The page is a stub: the bridge frame never posts "ready". Timers are mocked.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { ActionRegistry } from "../../../../skills/agentify-website/runtime/actions.js";
import { registerRemoteActions, setActionWindowPrompt } from "../../../../skills/agentify-website/runtime/action-transport.js";

const PARTNER = "https://partner.example";
const MANIFEST = { brand: "Partner", actions: { version: 1, bridge: "bridge/action-bridge.html" } };

/**
 * Installs a page whose bridge frame never answers, runs discovery and lets the frame
 * time out. The window prompt then answers with `windowResult`.
 *
 * :param windowResult: What the window prompt does: "blocked" rejects, as a closed or
 *   blocked window does.
 * :return: The registry and the error discovery ended with, if any.
 */
async function discoverWithSilentFrame(windowResult) {
  const saved = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    createElement: () => ({ contentWindow: {}, remove() {} }),
    body: { append() {} },
  };
  const asked = [];
  setActionWindowPrompt(async ({ origin }) => {
    asked.push(origin);
    if (windowResult === "blocked") throw new Error("Action window cancelled; action not started.");
  });
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const registry = new ActionRegistry();
  try {
    const loading = registerRemoteActions(registry, { base: PARTNER, network: "partner" }, MANIFEST).then(() => null, (e) => e);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(10000);
    const error = await loading;
    return { registry, error, asked };
  } finally {
    mock.timers.reset();
    setActionWindowPrompt(null);
    globalThis.window = saved.window;
    globalThis.document = saved.document;
  }
}

test("a bridge that doesn't answer in a frame leaves a discovery issue before the window is asked for", async () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    const { registry, error, asked } = await discoverWithSilentFrame("blocked");
    assert.deepEqual(asked, [PARTNER]);
    assert.match(error.message, /Action window cancelled/);
    assert.equal(registry.discoveryIssues.length, 1);
    const [issue] = registry.discoveryIssues;
    assert.equal(issue.base, PARTNER);
    assert.equal(issue.page, "Remote action bridge");
    assert.match(issue.reason, /Action bridge unavailable/);
    assert.match(issue.reason, /window was requested/);
    assert.equal(warn.mock.callCount(), 1);
  } finally {
    warn.mock.restore();
  }
});
