// Checks that the skill's runtime names each agent's conversation to hosted Otari, in the
// Otari-Conversation-Id header, and never sends that header to another provider.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The sites, the router and the key are fakes behind a stub fetch. No model is called.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

/**
 * Runs visitor messages through the Engine on a provider's address, and keeps the headers
 * of every model call.
 */
class OtariConversationTest {
  /**
   * Where the caller's front agent, its helper, and a partner's front agent run.
   */
  static AGENTS = {
    caller_front: "caller.test",
    caller_helper: "caller.test",
    partner_front: "partner.test",
  };

  /**
   * Send three messages, with New chat before the last one. In each, the caller's front
   * agent calls the partner and then its helper, so it makes three model calls.
   *
   * :param router: The provider's base URL, as the visitor sets it.
   * :return: The model calls of each message: the agent and the request's headers.
   */
  static async runChat(router) {
    const sites = new FakeSites(
      FakeSites.network({}, [
        FakeSites.agent("caller_front", [FakeSites.PARTNER_URL, "caller_helper"], {}),
        FakeSites.agent("caller_helper", [], {}),
      ]),
      FakeSites.network({}, [
        FakeSites.agent("partner_front", [], {}),
      ]),
      {caller_front: [FakeSites.PARTNER_TOOL, "caller_helper"]},
    );
    let calls = [];
    const answer = sites.fetch.bind(sites);
    sites.fetch = async (input, init) => {
      if (String(input) !== `${router}/chat/completions`) {
        return answer(input, init);
      }
      const reply = sites.chat(init);
      calls.push({agent: sites.requests.at(-1).agent, headers: init.headers});
      return reply;
    };
    sites.install();
    try {
      const engine = new Engine({
        originUrl: FakeSites.CALLER,
        byokKey: FakeSites.KEY,
        routerOverride: router,
        modelOverride: "visitor-model",
      });
      const messages = [];
      for (const newChat of [false, false, true]) {
        if (newChat) {
          engine.resetHistory();
        }
        calls = [];
        await engine.runTurn(FakeSites.REQUEST);
        messages.push(calls);
      }
      return messages;
    } finally {
      sites.restore();
    }
  }

  /**
   * On Otari, US and EU, every call of one agent in a chat has one name: its site, itself
   * and the chat. New chat changes the chat's part. Otari stores a name of this shape and
   * shows it (docs/sessions-reference.md in mozilla-ai/otari).
   */
  static async testNames() {
    for (const router of ["https://api.otari.ai/api/v1", "https://eu.api.otari.ai/api/v1"]) {
      const chats = [];
      for (const calls of await OtariConversationTest.runChat(router)) {
        assert.deepEqual(calls.map((call) => call.agent),
          ["caller_front", "partner_front", "caller_front", "caller_helper", "caller_front"]);
        const chatIds = new Set();
        for (const {agent, headers} of calls) {
          const name = headers["Otari-Conversation-Id"] || "";
          assert.match(name, /^[\w.:-]{1,128}$/);
          const start = `${OtariConversationTest.AGENTS[agent]}:${agent}:`;
          assert.ok(name.startsWith(start), `${name} does not start with ${start}`);
          chatIds.add(name.slice(start.length));
        }
        assert.equal(chatIds.size, 1, "The agents of one message do not share a chat ID.");
        chats.push([...chatIds][0]);
      }
      assert.equal(chats[0], chats[1], "The second message of a chat has another chat ID.");
      assert.notEqual(chats[1], chats[2], "New chat kept the chat ID.");
    }
  }

  /**
   * Any other provider gets the same headers as before. A browser asks the provider first
   * whether a page may send a header, and OpenRouter, for one, does not list this one.
   */
  static async testOtherProviders() {
    const others = ["https://openrouter.ai/api/v1", "http://localhost:11434/v1", "https://api.otari.ai.example/v1"];
    for (const router of others) {
      for (const {headers} of (await OtariConversationTest.runChat(router)).flat()) {
        assert.deepEqual(Object.keys(headers), ["Content-Type", "Authorization"], router);
      }
    }
  }
}

test("each agent's calls in a chat name one conversation to Otari", OtariConversationTest.testNames);
test("no other provider gets the conversation header", OtariConversationTest.testOtherProviders);
