// Checks the "Agents working for you" panel in headless Chrome when two partner networks
// share a host (issue #112): each gets its own card, a call or model call lights the card of
// the network it belongs to, and a card's details show only what its own network did.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// No partner is contacted. The test emits the trace events the engine and the runner emit
// for a partner's fetch, call and run (runtime/engine.js and runtime/runner.js), with the
// same fields and parents. Without Chrome the test is skipped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CdpClient } from "../../../linking/chrome/cdp_client.mjs";
import { ChromeLauncher } from "../../../linking/chrome/chrome_launcher.mjs";
import { PageScripts } from "../../../linking/chrome/page_scripts.mjs";

/**
 * Serves the guesthouse example with a second partner network on its harbor tours host,
 * opens it in Chrome, and reads the panel's cards.
 */
class PartnerCardsTest {
  static REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  static SITE_PORT = 8797;
  static DEVTOOLS_PORT = 9787;
  // The guesthouse's harbor tours partner, and a second network the test adds on its host.
  static TOURS = "http://localhost:8081/marrow_point_harbor_tours";
  static KAYAKS = "http://localhost:8081/kayaks/sea_kayak_desk";
  // An MCP server some tests add on the same host.
  static MCP = "http://localhost:8081/mcp";

  /**
   * Copy the guesthouse example and add the second network to its front agent's tools.
   * Its routers point at a closed local port, so no request leaves this machine.
   *
   * :param out: The temp folder.
   * :param mcp: Whether to add the MCP server on the partners' host too.
   * :return: The site folder.
   */
  static async site(out, {mcp = false} = {}) {
    const folder = path.join(out, "site");
    await cp(path.join(PartnerCardsTest.REPO, "examples", "guesthouse_agentified"), folder, {recursive: true});
    const manifestFile = path.join(folder, "agent-manifest.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    manifest.llm_router = {base_url: "http://127.0.0.1:9/v1", mock: false, byok_router: "http://127.0.0.1:9/v1"};
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    const file = path.join(folder, "tidewhistle_guesthouse.network.json");
    const network = JSON.parse(await readFile(file, "utf8"));
    network.link_labels[PartnerCardsTest.KAYAKS] = "Sea Kayak Desk";
    const front = network.tools.find((tool) => tool.name === "tidewhistle_assistant");
    front.tools.push(PartnerCardsTest.KAYAKS);
    if (mcp) front.tools.push(PartnerCardsTest.MCP);
    await writeFile(file, `${JSON.stringify(network, null, 2)}\n`);
    return folder;
  }

  /**
   * Serve the site with the skill's serve_site.mjs, and wait for its "Open" line.
   *
   * :param folder: The site folder.
   * :return: The server process.
   */
  static async serve(folder) {
    const script = path.join(PartnerCardsTest.REPO, "skills", "agentify-website", "scripts", "serve_site.mjs");
    const child = spawn(process.execPath, [script, folder, "--host", "127.0.0.1", "--port", String(PartnerCardsTest.SITE_PORT)],
      {stdio: ["ignore", "pipe", "inherit"]});
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => String(chunk).includes("Open ") && resolve());
      child.on("exit", (code) => reject(new Error(`serve_site.mjs exited with ${code}`)));
    });
    return child;
  }

  /**
   * Evaluate a page script until its value is truthy.
   *
   * :param client: The CdpClient.
   * :param session: The page's session.
   * :param expression: The script.
   * :param label: What is awaited, for the error.
   */
  static async waitFor(client, session, expression, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await client.evaluate(session, expression).catch(() => false)) return;
      await CdpClient.sleep(100);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  }

  /**
   * A script that gives the page window.partnerTrace, which emits trace events as the
   * engine and the runner do, with their fields and parents. The spans nest as in a real
   * message: the run, its front agent, the agent's tool call, the partner's fetch and call
   * under that tool call, then the partner's own agent and what it does.
   * - run() starts a message and returns its front agent's span. end(agent) ends both.
   * - call(agent, ref, base, brand, text, fetched) is agent's tool call to the partner
   *   network at ref, read against base, the folder of the network that lists it. The
   *   network is fetched first unless fetched is true, as when its session is cached. It
   *   returns the call's span, which stays open, as it does while the partner runs.
   * - agent(call, origin, name) starts the partner's front agent, run by the call.
   * - model(agent, origin) is a finished model call of agent.
   * - rest(agent, origin, url) is a finished tool call of agent to a backend at url.
   * - mcp(agent, url) is a finished tool call of agent to the MCP server at url.
   * - link(reference, target) is the note the engine makes when a link reaches a network.
   *
   * :return: The script.
   */
  static tracer() {
    return `{
  const trace = window.__nsweb.trace;
  const tool = (agent) => trace.start("tool", { parent: agent, origin: trace.spans.get(agent).origin, tool: "partner" });
  window.partnerTrace = {
    run: () => trace.start("agent", { parent: trace.start("run", { origin: location.host }), origin: location.host, agent: "tidewhistle_assistant" }),
    end(agent) {
      trace.end(agent);
      trace.end(trace.spans.get(agent).parent);
    },
    call(agent, ref, base, brand, text, fetched = false) {
      const parent = tool(agent);
      const target = new URL(ref, base + "/");
      const folder = new URL("./", target).href.replace(/\\/$/, "");
      const network = target.pathname.split("/").filter(Boolean).pop();
      const fetchedUrls = { manifest: folder + "/agent-manifest.json", hocon: folder + "/" + network + ".hocon", toolBundle: null };
      if (!fetched) {
        const fetch = trace.start("remote_fetch", { parent, origin: location.host, peerOrigin: target.host, url: ref });
        trace.end(fetch, { network, fetchedUrls, peerOrigin: target.host, brand });
      }
      return trace.start("remote_call", {
        parent, origin: location.host, peerOrigin: target.host, method: "fetch-and-run-locally", fetchedUrls,
        requestPayload: { user_message: { text } }, network, brand,
      });
    },
    agent: (call, origin, name) => trace.start("agent", { parent: call, origin, agent: name }),
    model: (agent, origin) => trace.end(trace.start("model_call", { parent: agent, origin, model: "partner-model", mock: true }), {}),
    rest: (agent, origin, url) => trace.end(trace.start("rest_call", { parent: tool(agent), origin, method: "GET", url }), {}),
    mcp: (agent, url) => trace.end(trace.start("mcp_call", { parent: tool(agent), peerOrigin: new URL(url).host, url, method: "tools/call", args: {} }), {}),
    link: (reference, target) => trace.note("link", { origin: location.host, network: "tidewhistle_guesthouse", reference, target }),
  };
  true;
}`;
  }

  /**
   * The panel's cards: name, address and status.
   *
   * :param client: The CdpClient.
   * :param session: The page's session.
   * :return: The cards.
   */
  static async cards(client, session) {
    return JSON.parse(await client.evaluate(session, `JSON.stringify([...document.querySelectorAll("#ns-anodes .ns-anode")].map((el) => ({
  name: el.querySelector(".ns-aname").textContent,
  address: el.querySelector(".ns-aaddr")?.textContent || "",
  status: el.querySelector(".ns-adot").title,
})))`));
  }

  /**
   * The panel's cards on the harbor tours host.
   *
   * :param client: The CdpClient.
   * :param session: The page's session.
   * :return: The cards.
   */
  static async hostCards(client, session) {
    return (await PartnerCardsTest.cards(client, session)).filter((card) => card.address.startsWith("localhost:8081/"));
  }

  /**
   * Open the details of the card with this address.
   *
   * :param client: The CdpClient.
   * :param session: The page's session.
   * :param address: The card's address.
   * :return: The details: title, role line and activity lines.
   */
  static async details(client, session, address) {
    const details = JSON.parse(await client.evaluate(session, `{
  const card = [...document.querySelectorAll("#ns-anodes .ns-anode")]
    .find((el) => el.querySelector(".ns-aaddr")?.textContent === ${JSON.stringify(address)});
  card?.click();
  const modal = document.querySelector("#ns-modal-card");
  JSON.stringify(card ? {
    title: modal.querySelector("h4").textContent,
    role: modal.querySelector(".ns-mrole").textContent,
    activity: [...modal.querySelectorAll(".ns-mact")].map((el) => el.textContent),
  } : null);
}`));
    assert.ok(details, `No card has the address ${address}.`);
    return details;
  }

  /**
   * Type a link in the chat's link form, as a visitor does when a network is not linked yet.
   *
   * :param client: The CdpClient.
   * :param session: The page's session.
   * :param reference: The name of the network to link.
   * :param url: The URL typed.
   */
  static async typeLink(client, session, reference, url) {
    await client.evaluate(session, `{
  window.__nsweb.engine.onLinkRequired({ reference: ${JSON.stringify(reference)} });
  const form = [...document.querySelectorAll(".ns-linker-form")].pop();
  form.querySelector("input").value = ${JSON.stringify(url)};
  form.requestSubmit();
  true;
}`);
  }

  /**
   * Open the site in Chrome, run checks on the page, and clean up.
   *
   * :param check: Called with the CdpClient and the page's session.
   * :param options: Passed to site().
   */
  static async withPage(check, options = {}) {
    const out = await mkdtemp(path.join(os.tmpdir(), "partner-cards-"));
    let server = null;
    let chrome = null;
    let client = null;
    try {
      server = await PartnerCardsTest.serve(await PartnerCardsTest.site(out, options));
      chrome = new ChromeLauncher(ChromeLauncher.locate(process.env.CHROME), PartnerCardsTest.DEVTOOLS_PORT,
        path.join(out, "profile"), path.join(out, "chrome.log"));
      await chrome.start();
      client = await CdpClient.connect(PartnerCardsTest.DEVTOOLS_PORT);
      const {targetId} = await client.send("Target.createTarget", {url: "about:blank"});
      const {sessionId} = await client.send("Target.attachToTarget", {targetId, flatten: true});
      await client.send("Page.navigate", {url: `http://127.0.0.1:${PartnerCardsTest.SITE_PORT}/`}, sessionId);
      await PartnerCardsTest.waitFor(client, sessionId, PageScripts.ready(), "the runtime to boot");
      await client.evaluate(sessionId, PartnerCardsTest.tracer());
      await check(client, sessionId);
    } finally {
      client?.close();
      await chrome?.stop();
      server?.kill();
      await rm(out, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
    }
  }

  /**
   * Each network on the harbor tours host has its own card. A call lights and names only
   * the card of the network it calls, also when its session is cached and nothing is
   * fetched. A model call or a backend call in a partner's run is that partner's. A card's
   * details name its own network and list only what it did.
   */
  static async testOneCardPerNetwork() {
    await PartnerCardsTest.withPage(async (client, session) => {
      const tours = "localhost:8081/marrow_point_harbor_tours";
      const kayaks = "localhost:8081/kayaks/sea_kayak_desk";
      const cards = (toursStatus, kayakStatus) => [
        {name: "Marrow Point Harbor Tours", address: tours, status: toursStatus},
        {name: "Sea Kayak Desk", address: kayaks, status: kayakStatus},
      ];
      assert.deepEqual(await PartnerCardsTest.hostCards(client, session), cards("idle", "idle"),
        "The two networks on one host do not each have a card.");

      await client.evaluate(session, `{
  window.front = partnerTrace.run();
  window.kayakCall = partnerTrace.call(front, ${JSON.stringify(PartnerCardsTest.KAYAKS)}, location.origin, "🛶 Sea Kayak Desk", "Two kayaks on Saturday?");
  true;
}`);
      assert.deepEqual(await PartnerCardsTest.hostCards(client, session), cards("idle", "active"),
        "The kayak call did not light and name only the kayak network's card.");

      await client.evaluate(session, `{
  partnerTrace.call(front, ${JSON.stringify(PartnerCardsTest.TOURS)}, location.origin, "⛵ Marrow Point Harbor Tours", "A tour on Sunday?");
  true;
}`);
      assert.deepEqual(await PartnerCardsTest.hostCards(client, session), cards("active", "done"));

      await client.evaluate(session, `{
  window.kayakFront = partnerTrace.agent(kayakCall, "localhost:8081", "sea_kayak_assistant");
  partnerTrace.model(kayakFront, "localhost:8081");
  true;
}`);
      assert.deepEqual(await PartnerCardsTest.hostCards(client, session), cards("done", "active"),
        "A model call in the kayak network's run did not light its card.");

      await client.evaluate(session, `{ partnerTrace.rest(kayakFront, "localhost:8081", "http://localhost:8081/kayaks/api/boats"); true; }`);
      assert.equal(await client.evaluate(session, `document.querySelector("#ns-status-text").textContent`),
        "Checking Sea Kayak Desk systems…", "A backend call in the kayak network's run is not named for that network.");

      await client.evaluate(session, `{
  partnerTrace.call(front, ${JSON.stringify(PartnerCardsTest.TOURS)}, location.origin, "⛵ Marrow Point Harbor Tours", "And on Monday?", true);
  true;
}`);
      assert.deepEqual(await PartnerCardsTest.hostCards(client, session), cards("active", "done"),
        "A call on the harbor tours network's cached session did not light its card.");

      const toursDetails = await PartnerCardsTest.details(client, session, tours);
      assert.deepEqual(toursDetails, {
        title: "⛵ Marrow Point Harbor Tours",
        role: `partner network · ${tours}`,
        activity: ["→ Asked: “A tour on Sunday?”", "→ Asked: “And on Monday?”"],
      }, "The harbor tours card's details are not its own network's.");
      const kayakDetails = await PartnerCardsTest.details(client, session, kayaks);
      assert.deepEqual(kayakDetails.activity, [
        "→ Asked: “Two kayaks on Saturday?”",
        "Agent “sea_kayak_assistant” started",
        "LLM call (partner-model) [mock]",
        "Backend call: http://localhost:8081/kayaks/api/boats",
      ], "The kayak card's details are not its own network's.");
    });
  }

  /**
   * A partner's own "/name" partner address is read against that partner's site, as
   * Engine.resolveRemote reads it, not against this page's. So its fetch and call share
   * one card, at the partner's host.
   */
  static async testNestedRelativeAddress() {
    await PartnerCardsTest.withPage(async (client, session) => {
      const before = await PartnerCardsTest.cards(client, session);
      await client.evaluate(session, `{
  const kayakCall = partnerTrace.call(partnerTrace.run(), ${JSON.stringify(PartnerCardsTest.KAYAKS)}, location.origin, "🛶 Sea Kayak Desk", "Two kayaks?");
  const kayakFront = partnerTrace.agent(kayakCall, "localhost:8081", "sea_kayak_assistant");
  partnerTrace.call(kayakFront, "/rentals_desk", "http://localhost:8081/kayaks", "🛶 Kayak Rentals", "Paddles too?");
  true;
}`);
      const after = await PartnerCardsTest.cards(client, session);
      assert.deepEqual(after.slice(before.length),
        [{name: "Kayak Rentals", address: "localhost:8081/rentals_desk", status: "active"}],
        "The kayak network's own partner does not have exactly one card, at its address.");
    });
  }

  /**
   * A link typed in the chat shows a card for its host while the engine checks it. When
   * the engine's link note names the network, that card becomes the network's, and the
   * network's fetch and call add no other.
   */
  static async testTypedLinkBecomesItsNetwork() {
    await PartnerCardsTest.withPage(async (client, session) => {
      const before = (await PartnerCardsTest.cards(client, session)).length;
      await PartnerCardsTest.typeLink(client, session, "ferry_desk", "http://localhost:8082/");
      assert.deepEqual((await PartnerCardsTest.cards(client, session)).slice(before),
        [{name: "localhost:8082", address: "", status: "idle"}], "The typed link did not show a card for its host.");

      await client.evaluate(session, `{ partnerTrace.link("ferry_desk", "http://localhost:8082/ferry_desk"); true; }`);
      assert.deepEqual((await PartnerCardsTest.cards(client, session)).slice(before),
        [{name: "localhost:8082", address: "localhost:8082/ferry_desk", status: "idle"}],
        "The typed link's card did not become the card of the network it reached.");

      await client.evaluate(session, `{
  partnerTrace.call(partnerTrace.run(), "http://localhost:8082/ferry_desk", location.origin, "🚢 Ferry Desk", "Ferry times?");
  true;
}`);
      assert.deepEqual((await PartnerCardsTest.cards(client, session)).slice(before),
        [{name: "Ferry Desk", address: "localhost:8082/ferry_desk", status: "active"}],
        "The linked network's fetch and call did not use the typed link's card.");
      assert.equal((await PartnerCardsTest.details(client, session, "localhost:8082/ferry_desk")).title, "🚢 Ferry Desk");
    });
  }

  /**
   * A link typed to a host whose networks have cards shows no other card, before or after
   * it reaches one of those networks.
   */
  static async testTypedLinkToShownHost() {
    await PartnerCardsTest.withPage(async (client, session) => {
      const before = await PartnerCardsTest.cards(client, session);
      await PartnerCardsTest.typeLink(client, session, "harbor_tours", "http://localhost:8081/");
      assert.deepEqual(await PartnerCardsTest.cards(client, session), before,
        "A link typed to a host with cards showed another card.");

      await client.evaluate(session, `{
  partnerTrace.link("harbor_tours", ${JSON.stringify(PartnerCardsTest.TOURS)});
  partnerTrace.call(partnerTrace.run(), ${JSON.stringify(PartnerCardsTest.TOURS)}, location.origin, "⛵ Marrow Point Harbor Tours", "A tour?");
  true;
}`);
      assert.equal((await PartnerCardsTest.cards(client, session)).length, before.length,
        "The linked network got a card besides its own.");
    });
  }

  /**
   * A typed link that reaches no network (its check failed) leaves no card once its run
   * ends, so a network later called on that host has one card, not two.
   */
  static async testFailedLinkLeavesNoCard() {
    await PartnerCardsTest.withPage(async (client, session) => {
      const before = (await PartnerCardsTest.cards(client, session)).length;
      await client.evaluate(session, `{ window.front = partnerTrace.run(); true; }`);
      await PartnerCardsTest.typeLink(client, session, "ferry_desk", "http://localhost:8082/");
      assert.equal((await PartnerCardsTest.cards(client, session)).length, before + 1,
        "The typed link did not show a card for its host.");

      await client.evaluate(session, `{ partnerTrace.end(front); true; }`);
      assert.equal((await PartnerCardsTest.cards(client, session)).length, before,
        "The card of a link that reached no network stayed after its run.");

      await client.evaluate(session, `{
  partnerTrace.call(partnerTrace.run(), "http://localhost:8082/ferry_desk", location.origin, "🚢 Ferry Desk", "Ferry times?");
  true;
}`);
      assert.deepEqual((await PartnerCardsTest.cards(client, session)).slice(before),
        [{name: "Ferry Desk", address: "localhost:8082/ferry_desk", status: "active"}]);
    });
  }

  /**
   * An MCP server on a partner network's host keeps a card of its own, whose details list
   * only the calls to it, not what the network on its host did.
   */
  static async testMcpServerOnPartnerHost() {
    await PartnerCardsTest.withPage(async (client, session) => {
      await client.evaluate(session, `{
  const front = partnerTrace.run();
  const kayakCall = partnerTrace.call(front, ${JSON.stringify(PartnerCardsTest.KAYAKS)}, location.origin, "🛶 Sea Kayak Desk", "Two kayaks?");
  partnerTrace.model(partnerTrace.agent(kayakCall, "localhost:8081", "sea_kayak_assistant"), "localhost:8081");
  partnerTrace.mcp(front, ${JSON.stringify(PartnerCardsTest.MCP)});
  true;
}`);
      const mcp = await PartnerCardsTest.details(client, session, "localhost:8081/mcp");
      assert.deepEqual(mcp, {
        title: "🌐 Destination service",
        role: "hosted MCP server · localhost:8081/mcp",
        activity: ["MCP tools/call"],
      }, "The MCP server's card lists what the network on its host did.");
      const kayakDetails = await PartnerCardsTest.details(client, session, "localhost:8081/kayaks/sea_kayak_desk");
      assert.deepEqual(kayakDetails.activity,
        ["→ Asked: “Two kayaks?”", "Agent “sea_kayak_assistant” started", "LLM call (partner-model) [mock]"],
        "The kayak card lists the call to the MCP server on its host.");
    }, {mcp: true});
  }
}

const chromeFound = (() => {
  try {
    return !!ChromeLauncher.locate(process.env.CHROME);
  } catch {
    return false;
  }
})();
const skip = chromeFound ? false : "Chrome is not installed; set CHROME to its binary to run this check.";
test("two partner networks on one host each get a card, lit, named and detailed on their own",
  {skip}, PartnerCardsTest.testOneCardPerNetwork);
test("a partner's /name partner address is read against the partner's site",
  {skip}, PartnerCardsTest.testNestedRelativeAddress);
test("a typed link's card becomes the card of the network it reaches",
  {skip}, PartnerCardsTest.testTypedLinkBecomesItsNetwork);
test("a typed link to a host that has cards adds none", {skip}, PartnerCardsTest.testTypedLinkToShownHost);
test("a typed link that reaches no network leaves no card after its run",
  {skip}, PartnerCardsTest.testFailedLinkLeavesNoCard);
test("an MCP server on a partner's host lists only the calls to it",
  {skip}, PartnerCardsTest.testMcpServerOnPartnerHost);
