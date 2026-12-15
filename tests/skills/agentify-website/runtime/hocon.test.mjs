// Checks that the skill's runtime HOCON parser stops with an error on a broken array,
// and still reads well-formed arrays.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { parseHocon } from "../../../../skills/agentify-website/runtime/hocon.js";

/**
 * Parses arrays with parseHocon, broken and well-formed.
 */
class HoconParserTest {
  /**
   * A "}" inside an array, as when a "]" is missing, raises a parse error. Without the
   * check, these inputs never finish and the test run runs out of memory.
   */
  static testBraceInsideArray() {
    for (const text of ["a: [}]", "{\"tools\": [ {\"name\": \"x\"} }", "a: [1, }"]) {
      assert.throws(parseHocon.bind(null, text), /unexpected '}' inside array/, text);
    }
  }

  /**
   * Well-formed arrays, including nested objects, a trailing comma and new lines as
   * separators, parse as before.
   */
  static testWellFormedArrays() {
    assert.deepEqual(parseHocon("{\"tools\": [ {\"name\": \"x\"} ]}"), {
      tools: [{name: "x"}],
    });
    assert.deepEqual(parseHocon("a: [1, 2,]\nb: [\n  x\n  {c: 3}\n]"), {
      a: [1, 2],
      b: ["x", {c: 3}],
    });
  }
}

test("a '}' inside an array raises a parse error", HoconParserTest.testBraceInsideArray);
test("well-formed arrays parse as before", HoconParserTest.testWellFormedArrays);
