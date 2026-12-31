// Checks that the ⚙ Developer log names the tool on each tool step.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { rowLabel } from "../../../../skills/agentify-website/runtime/ui.js";

/**
 * Tests the line the ⚙ Developer log shows for a step of the trace.
 *
 * runner.js records each tool an agent calls as a "tool" step, and sandbox.js records a
 * coded tool as a "tool_call" step. Both lines must name the tool.
 */
class LogToolNameTest {
  /**
   * Build a tool step as the trace reports it.
   *
   * :param kind: The step's kind, "tool" or "tool_call".
   * :return: The step.
   */
  static step(kind) {
    return {
      phase: "start",
      kind,
      tool: "website_search_rooms",
      toolKind: "site action",
    };
  }

  /**
   * A "tool" step, as runner.js records it, shows the tool's name and its kind.
   */
  static testRunnerToolStep() {
    const line = rowLabel(LogToolNameTest.step("tool"));
    assert.match(line, />TOOL</, "The line has no TOOL tag.");
    assert.match(line, /website_search_rooms/, "The line does not name the tool.");
    assert.match(line, /\(site action\)/, "The line does not say what kind of tool ran.");
  }

  /**
   * A "tool_call" step, as sandbox.js records it, shows the same line.
   */
  static testSandboxToolStep() {
    assert.equal(rowLabel(LogToolNameTest.step("tool_call")), rowLabel(LogToolNameTest.step("tool")));
  }

  /**
   * A tool's name is escaped, so a name with markup shows as text.
   */
  static testNameIsEscaped() {
    const step = LogToolNameTest.step("tool");
    step.tool = "<img src=x>";
    assert.ok(!rowLabel(step).includes("<img"), "The tool's name was not escaped.");
  }
}

test("a tool step from the runner names its tool in the developer log", LogToolNameTest.testRunnerToolStep);
test("a coded tool's step shows the same line", LogToolNameTest.testSandboxToolStep);
test("a tool's name is escaped in the developer log", LogToolNameTest.testNameIsEscaped);
