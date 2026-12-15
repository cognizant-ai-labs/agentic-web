// Checks the message a visitor sees when the AI provider answers a model call with an
// HTTP error, such as a free key that ran out (429) or a refused key (401).
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The replies are copies of real providers' shapes. No provider is called.
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderHttpError } from "../../../../skills/agentify-website/runtime/provider-http-error.js";

/**
 * Builds ProviderHttpError from providers' error replies and checks the message.
 */
class ProviderHttpErrorTest {
  /**
   * Google AI Studio's 429 for a free key that used up its requests, as its
   * OpenAI-compatible endpoint sends it: an error object inside a list.
   */
  static GOOGLE_QUOTA = JSON.stringify([
    {
      error: {
        code: 429,
        message: "You exceeded your current quota, please check your plan and billing details. "
          + "For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.",
        status: "RESOURCE_EXHAUSTED",
      },
    },
  ], null, 2);

  /**
   * OpenAI's 401 for a wrong key. The key in it is made up.
   */
  static OPENAI_BAD_KEY = JSON.stringify({
    error: {
      message: "Incorrect API key provided: sk-proj-****0000. "
        + "You can find your API key at https://platform.openai.com/account/api-keys.",
      type: "invalid_request_error",
      param: null,
      code: "invalid_api_key",
    },
  });

  /**
   * A Google 429 reads as a reached limit with advice, and the provider's first sentence.
   */
  static testGoogleQuota() {
    const error = ProviderHttpError.fromReply(429, ProviderHttpErrorTest.GOOGLE_QUOTA,
      "https://generativelanguage.googleapis.com/v1beta/openai");
    assert.equal(error.message,
      "The AI provider at generativelanguage.googleapis.com has reached its limit (HTTP 429). "
      + "Wait a minute and try again, or choose another provider in ⚙ AI model settings. "
      + "It said: \"You exceeded your current quota, please check your plan and billing details.\"");
    assert.equal(error.status, 429);
    assert.equal(error.body, ProviderHttpErrorTest.GOOGLE_QUOTA);
    assert.equal(error.name, "ProviderHttpError");
  }

  /**
   * An OpenAI 401 says the key was not accepted, without the link after the first sentence.
   */
  static testRefusedKey() {
    const error = ProviderHttpError.fromReply(401, ProviderHttpErrorTest.OPENAI_BAD_KEY, "https://api.openai.com/v1");
    assert.equal(error.message,
      "The AI provider at api.openai.com did not accept the key (HTTP 401). "
      + "Check the key in ⚙ AI model settings. "
      + "It said: \"Incorrect API key provided: sk-proj-****0000.\"");
  }

  /**
   * A 403 asks the visitor to check the key and the model.
   */
  static testForbidden() {
    const error = ProviderHttpError.fromReply(403, "{\"error\": {\"message\": \"Permission denied\"}}", "https://router.test/v1");
    assert.equal(error.message,
      "The AI provider at router.test refused the request (HTTP 403). "
      + "Check the key and the model in ⚙ AI model settings. It said: \"Permission denied\"");
  }

  /**
   * An HTML error page is not shown. The visitor gets the status and the advice only.
   */
  static testHtmlPageIsLeftOut() {
    const error = ProviderHttpError.fromReply(503, "<html><body><h1>503 Service Unavailable</h1></body></html>",
      "https://router.test/v1");
    assert.equal(error.message, "The AI provider at router.test is busy or unavailable (HTTP 503). Try again in a moment.");
  }

  /**
   * Ollama's string error and a top-level "detail" are both found.
   */
  static testOtherShapes() {
    const ollama = ProviderHttpError.fromReply(404, "{\"error\": \"model 'qwen9' not found\"}", "http://localhost:11434/v1");
    assert.equal(ollama.message, "The AI provider at localhost:11434 refused the request (HTTP 404). It said: \"model 'qwen9' not found\"");
    const detail = ProviderHttpError.fromReply(400, "{\"detail\": \"Unknown model\"}", "https://router.test/v1");
    assert.equal(detail.message, "The AI provider at router.test refused the request (HTTP 400). It said: \"Unknown model\"");
    const plain = ProviderHttpError.fromReply(502, "upstream timed out", "https://router.test/v1");
    assert.equal(plain.message, "The AI provider at router.test is busy or unavailable (HTTP 502). Try again in a moment. It said: \"upstream timed out\"");
  }

  /**
   * A router on a relative URL, such as a same-site proxy, is named "The AI provider".
   * An empty reply adds nothing after the advice.
   */
  static testRelativeRouterAndEmptyReply() {
    const error = ProviderHttpError.fromReply(500, "", "/byok/v1");
    assert.equal(error.message, "The AI provider is busy or unavailable (HTTP 500). Try again in a moment.");
    assert.equal(error.body, "");
  }

  /**
   * A long message with no sentence end is cut at a word, with "…", to MAX_DETAIL.
   * The body the trace keeps is cut to MAX_BODY.
   */
  static testLongReply() {
    assert.equal(ProviderHttpError.shorten("word ".repeat(60)), `${"word ".repeat(32).trim()}…`);
    const error = ProviderHttpError.fromReply(400, "x".repeat(3000), "https://router.test/v1");
    assert.equal(error.body.length, ProviderHttpError.MAX_BODY);
    assert.ok(error.message.endsWith("…\""));
  }
}

test("a Google 429 says the limit is reached and what to do", ProviderHttpErrorTest.testGoogleQuota);
test("an OpenAI 401 says the key was not accepted", ProviderHttpErrorTest.testRefusedKey);
test("a 403 asks to check the key and the model", ProviderHttpErrorTest.testForbidden);
test("an HTML error page is not shown to the visitor", ProviderHttpErrorTest.testHtmlPageIsLeftOut);
test("string errors, detail fields and plain text are found", ProviderHttpErrorTest.testOtherShapes);
test("a relative router URL and an empty reply give a plain message", ProviderHttpErrorTest.testRelativeRouterAndEmptyReply);
test("a long reply is shortened for the chat and capped for the trace", ProviderHttpErrorTest.testLongReply);
