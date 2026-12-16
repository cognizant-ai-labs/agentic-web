// Checks conformance/criteria.mjs.
// Run from the repository root: node --test "tests/conformance/*.test.mjs"
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Criteria } from "../../conformance/criteria.mjs";

/**
 * Checks the list of checks: their short codes, finding them, and the README table.
 */
class TestCriteria {
  /**
   * The code letter for each area, keyed by the start of the check's id.
   */
  static AREAS = {
    site: "S",
    manifest: "M",
    links: "L",
    network: "N",
    files: "F",
    runtime: "R",
    page: "P",
  };

  /**
   * The checks table in conformance/README.md.
   */
  static README = new URL("../../conformance/README.md", import.meta.url);

  /**
   * The spec the README quotes.
   */
  static SPEC = new URL("../../docs/worldwide_agentic_web_mvp_spec.md", import.meta.url);

  /**
   * The heading of the README's table of spec sentences.
   */
  static SPEC_HEADING = "## The spec behind each check";

  /**
   * Each code is its area's letter and the check's place in that area, counting from 1.
   */
  static async testCodes() {
    const counts = {};
    const seen = new Set();
    for (const check of Criteria.CHECKS) {
      const area = check.id.split(".")[0];
      const letter = TestCriteria.AREAS[area];
      assert.ok(letter, `no area letter for ${check.id}`);
      counts[letter] = (counts[letter] || 0) + 1;
      assert.equal(check.code, `${letter}${counts[letter]}`, check.id);
      assert.ok(!seen.has(check.code), `${check.code} is used twice`);
      seen.add(check.code);
    }
    assert.equal(seen.size, 28);
  }

  /**
   * find() takes an id or a code, and label() names a check by both.
   */
  static async testFindAndLabel() {
    assert.equal(Criteria.find("M2").id, "manifest.cors");
    assert.equal(Criteria.find("manifest.cors").code, "M2");
    assert.equal(Criteria.find("P6").id, "page.key");
    assert.throws(Criteria.find.bind(null, "X9"), /Unknown check: X9/);
    assert.equal(Criteria.label("network.private_context"), "N11 network.private_context");
    assert.equal(Criteria.label("not.a.check"), "not.a.check");
    assert.equal(Criteria.labels(["manifest.cors", "network.cors"]), "M2 manifest.cors, N2 network.cors");
    assert.equal(Criteria.labels([]), "");
  }

  /**
   * ruleUrl() links a check to its row in the README's spec table on the main branch, and
   * gives null for the check that tests no spec rule.
   */
  static async testRuleUrl() {
    assert.equal(Criteria.RULES_URL, "https://github.com/cognizant-ai-labs/agentic-web/blob/main/conformance/README.md");
    assert.equal(Criteria.ruleUrl("manifest.cors"), `${Criteria.RULES_URL}#spec-m2`);
    assert.equal(Criteria.ruleUrl("N11"), `${Criteria.RULES_URL}#spec-n11`);
    assert.equal(Criteria.ruleUrl("runtime.reference"), null);
    assert.throws(Criteria.ruleUrl.bind(null, "X9"), /Unknown check: X9/);
  }

  /**
   * The README's checks table lists every check once, by its code and id, in report order.
   */
  static async testReadmeTable() {
    const text = readFileSync(TestCriteria.README, "utf8");
    const row = /^\| <a id="([a-z]\d+)"><\/a>([A-Z]\d+) \| `([a-z_.]+)` \|/gm;
    const listed = [];
    for (const match of text.matchAll(row)) {
      assert.equal(match[1], match[2].toLowerCase(), `the anchor of ${match[2]}`);
      listed.push(`${match[2]} ${match[3]}`);
    }
    const expected = [];
    for (const check of Criteria.CHECKS) {
      expected.push(`${check.code} ${check.id}`);
    }
    assert.deepEqual(listed, expected);
  }

  /**
   * Make text comparable across line breaks, curly apostrophes and bold marks.
   *
   * :param text: Markdown text.
   * :return: The text with whitespace runs as one space, ’ as ' and no "**".
   */
  static plain(text) {
    return text.replace(/’/g, "'").replace(/\*\*/g, "").replace(/\s+/g, " ");
  }

  /**
   * The README's spec table lists every check once, in report order, and each quote in it
   * appears word for word in the spec.
   */
  static async testSpecTable() {
    const text = readFileSync(TestCriteria.README, "utf8");
    const start = text.indexOf(`\n${TestCriteria.SPEC_HEADING}\n`);
    assert.ok(start >= 0, "the README has no spec table");
    const end = text.indexOf("\n## ", start + 1);
    const section = text.slice(start, end < 0 ? text.length : end);
    const spec = TestCriteria.plain(readFileSync(TestCriteria.SPEC, "utf8"));
    // Each row's anchor is what Criteria.ruleUrl links to, so a failed check lands on it.
    const row = /^\| <a id="spec-([a-z]\d+)"><\/a>\[([A-Z]\d+)\]\(#([a-z]\d+)\) \| `([a-z_.]+)` \| (.*) \|$/gm;
    const quote = /"([^"]+)"/g;
    const listed = [];
    let quotes = 0;
    for (const match of section.matchAll(row)) {
      assert.equal(match[1], match[2].toLowerCase(), `the anchor of ${match[2]}`);
      assert.equal(match[3], match[2].toLowerCase(), `the link of ${match[2]}`);
      if (match[2] !== "R1") {
        assert.equal(Criteria.ruleUrl(match[2]), `${Criteria.RULES_URL}#spec-${match[1]}`);
      }
      listed.push(`${match[2]} ${match[4]}`);
      for (const found of match[5].matchAll(quote)) {
        assert.ok(spec.includes(TestCriteria.plain(found[1])), `${match[2]} quotes text the spec doesn't have: ${found[1]}`);
        quotes += 1;
      }
    }
    const expected = [];
    for (const check of Criteria.CHECKS) {
      expected.push(`${check.code} ${check.id}`);
    }
    assert.deepEqual(listed, expected);
    assert.ok(quotes >= expected.length, `only ${quotes} quotes`);
  }
}

test("each check's code is its area letter and its place in that area", TestCriteria.testCodes);
test("a check is found by its id or its code, and labeled by both", TestCriteria.testFindAndLabel);
test("a check links to its row in the README's spec table", TestCriteria.testRuleUrl);
test("the README lists every check by its code and id", TestCriteria.testReadmeTable);
test("the README quotes the spec sentences each check tests, word for word", TestCriteria.testSpecTable);
