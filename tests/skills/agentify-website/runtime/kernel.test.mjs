// Checks that the skill's runtime filters sly_data by an allow rule in each of
// neuro-san's three forms: a list, a dict and a boolean. Also checks which rule it uses
// for what goes to a partner.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { allowedDownstreamSly, filterSlyData } from "../../../../skills/agentify-website/runtime/kernel.js";

/**
 * Filters one visitor's sly_data with filterSlyData and checks which fields pass. Also
 * checks which rule allowedDownstreamSly picks for what goes to a partner.
 */
class KernelTest {
  /**
   * The sly_data the rules are applied to.
   */
  static SLY_DATA = {
    postcode: "AB1 2CD",
    customer_name: "Ada",
    account: "acct-42",
    note: null,
  };

  /**
   * A list passes the fields it names. A null entry, a missing field and a field with no
   * value are skipped.
   */
  static testList() {
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, ["postcode", null, "missing", "note"]), {
      postcode: "AB1 2CD",
    });
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, []), {});
  }

  /**
   * "*" in a list names a field called "*", as in neuro-san. It does not pass every
   * field.
   */
  static testStarIsAFieldName() {
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, ["*"]), {});
    assert.deepEqual(filterSlyData({"*": 1, postcode: "AB1 2CD"}, ["*"]), {"*": 1});
  }

  /**
   * A dict passes a field mapped to true, keeps back one mapped to false, and passes a
   * field mapped to a string under that new name.
   */
  static testDict() {
    const rule = {
      postcode: true,
      customer_name: false,
      account: "account_id",
    };
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, rule), {
      postcode: "AB1 2CD",
      account_id: "acct-42",
    });
  }

  /**
   * true passes every field, and false passes none.
   */
  static testBooleans() {
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, true), KernelTest.SLY_DATA);
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, false), {});
  }

  /**
   * With no sly_data, every form of rule gives an empty result and none throws.
   */
  static testEmptySlyData() {
    for (const rule of [["postcode"], {postcode: true}, true, false, null]) {
      assert.deepEqual(filterSlyData({}, rule), {}, JSON.stringify(rule));
      assert.deepEqual(filterSlyData(null, rule), {}, JSON.stringify(rule));
    }
  }

  /**
   * A plain string is not one of the forms, so it passes nothing, not even the fields
   * named by its letters.
   */
  static testStringRule() {
    assert.deepEqual(filterSlyData({p: 1, o: 2}, "postcode"), {});
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, "*"), {});
  }

  /**
   * Only the visitor's own fields pass. A name that is only on every object's prototype
   * passes nothing, and a field renamed to "__proto__" stays a plain field.
   */
  static testOwnFieldsOnly() {
    assert.deepEqual(filterSlyData(KernelTest.SLY_DATA, ["constructor", "toString"]), {});
    const out = filterSlyData(KernelTest.SLY_DATA, {postcode: "__proto__"});
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(Object.keys(out), ["__proto__"]);
  }

  /**
   * Build an agent spec with a plain allow.sly_data rule for the postcode.
   *
   * :param toDownstream: The allow.to_downstream block, or undefined for none.
   * :return: The agent spec.
   */
  static plainRuleSpec(toDownstream) {
    const allow = {sly_data: ["postcode"]};
    if (toDownstream !== undefined) allow.to_downstream = toDownstream;
    return {allow: allow};
  }

  /**
   * A plain allow.sly_data rule counts only when allow.to_downstream has no sly_data rule.
   * A to_downstream rule wins, even an empty or null one.
   */
  static testPlainRuleIsAFallback() {
    assert.deepEqual(allowedDownstreamSly(KernelTest.plainRuleSpec(undefined)), ["postcode"]);
    assert.deepEqual(allowedDownstreamSly(KernelTest.plainRuleSpec({})), ["postcode"]);
    assert.deepEqual(allowedDownstreamSly(KernelTest.plainRuleSpec(["customer_name"])), ["postcode"]);
    assert.deepEqual(allowedDownstreamSly(KernelTest.plainRuleSpec({sly_data: ["customer_name"]})), ["customer_name"]);
    assert.deepEqual(allowedDownstreamSly(KernelTest.plainRuleSpec({sly_data: []})), []);
    assert.equal(allowedDownstreamSly(KernelTest.plainRuleSpec({sly_data: null})), null);
    assert.equal(allowedDownstreamSly({allow: "postcode"}), null);
    assert.equal(allowedDownstreamSly({}), null);
    assert.equal(allowedDownstreamSly(null), null);
  }
}

test("a list rule passes the fields it names", KernelTest.testList);
test("\"*\" in a list names a field, not every field", KernelTest.testStarIsAFieldName);
test("a dict rule passes, keeps back and renames fields", KernelTest.testDict);
test("true passes every field and false passes none", KernelTest.testBooleans);
test("with no sly_data, no form of rule throws", KernelTest.testEmptySlyData);
test("a plain string rule passes nothing", KernelTest.testStringRule);
test("only the visitor's own fields pass", KernelTest.testOwnFieldsOnly);
test("a plain allow.sly_data rule counts only with no to_downstream rule", KernelTest.testPlainRuleIsAFallback);
