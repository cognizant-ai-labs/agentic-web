// Checks that every page of the agentified examples points to its site's manifest with
// <link rel="agent-manifest"> (spec §3.3, issue #42), read the way the Stage 1 check reads it.
// Run from the repository root: node --test "tests/conformance/*.test.mjs"
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PageLinks } from "../../conformance/page_links.mjs";

const EXAMPLES = fileURLToPath(new URL("../../examples/", import.meta.url));
// Each page is read as if served from here, since the check reads only http(s) links.
const HOST = "https://examples.example/";

/**
 * The HTML pages of each agentified example.
 *
 * :return: The pages' paths.
 */
function examplePages() {
  return readdirSync(EXAMPLES)
    .filter((name) => name.endsWith("_agentified"))
    .flatMap((name) => readdirSync(join(EXAMPLES, name))
      .filter((file) => file.endsWith(".html"))
      .map((file) => join(EXAMPLES, name, file)));
}

test("the agentified examples have pages to check", () => {
  assert.ok(examplePages().length >= 3);
});

for (const page of examplePages()) {
  test(`${page.slice(EXAMPLES.length)} points to its site's manifest`, () => {
    const pageUrl = new URL(page.slice(EXAMPLES.length), HOST).href;
    const declared = PageLinks.read(readFileSync(page, "utf8"), pageUrl).manifests.filter((link) => link.declared);
    assert.equal(declared.length, 1);
    assert.ok(declared[0].url.startsWith(HOST));
    const manifestPath = join(EXAMPLES, declared[0].url.slice(HOST.length));
    assert.equal(manifestPath, join(page, "..", "agent-manifest.json"));
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.ok(Array.isArray(manifest.networks) && manifest.networks.length > 0);
  });
}
