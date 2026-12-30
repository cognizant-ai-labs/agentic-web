// Checks that a site's greet() keeps the runtime's hidden speaker in front of the greeting.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const SITES = [
  "skills/agentify-website/templates",
  "examples/guesthouse_agentified",
  "examples/harbor_tours_agentified",
  "examples/marrow_point_pizza_agentified",
];

/** The parts of the first chat message that greet() uses. */
class Bubble {
  /**
   * :param nodes: The message's child nodes.
   */
  constructor(nodes) {
    this.nodes = nodes;
  }

  querySelector(selector) {
    return this.nodes.find((node) => node.className === selector.slice(1)) || null;
  }

  set textContent(text) {
    this.nodes = [text];
  }

  prepend(node) {
    this.nodes.unshift(node);
  }
}

test("greet() keeps the hidden speaker in front of the greeting", async () => {
  for (const site of SITES) {
    const source = await readFile(new URL(`../../../../${site}/site.js`, import.meta.url), "utf8");
    // site.js imports its page's scripts, which need that page, so run greet() on its own.
    const method = source.match(/^  static greet\(\) \{\n[\s\S]*?\n  \}$/m)[0];
    const load = new Function("document", `return class AssistantMount { static GREETING = "Hello."; ${method} }`);
    const speaker = {className: "ns-sr"};
    for (const [before, after] of [[[speaker, "Old"], [speaker, "Hello."]], [["Old"], ["Hello."]]]) {
      const bubble = new Bubble(before);
      load({querySelector: () => bubble}).greet();
      assert.deepEqual(bubble.nodes, after, site);
    }
  }
});
