// Checks the chat's live regions, keyboard focus, dialog and labels in headless Chrome,
// on a page that mounts the runtime alone, without the template's site.js
// (runtime/README.md, "ui.js").
// It checks the page's markup and focus, not what a screen reader says.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The router is a local fake. Without Chrome the test is skipped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CdpClient } from "../../../linking/chrome/cdp_client.mjs";
import { ChromeLauncher } from "../../../linking/chrome/chrome_launcher.mjs";

/**
 * Serves a copy of the guesthouse example whose page only mounts the runtime, opens it
 * in Chrome, and talks to it with a scripted router.
 *
 * The visitor's message picks the reply: "fail" gets an HTTP error, "choice" a choice
 * card, "form" a form, "partner" a call to a partner site, and anything else a short
 * answer. The model list holds one model.
 */
class AccessibilityTest {
  static REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  static SITE_PORT = 8250;
  static DEVTOOLS_PORT = 8251;
  static PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Runtime only</title></head>
<body>
<input id="page-field" aria-label="A field of the page">
<div id="agent-app"></div>
<script type="module">
import { boot } from "./runtime/index.js";
await boot("#agent-app", { originUrl: new URL("./", location.href).href, sandboxWorkerUrl: "./runtime/sandbox-worker.js" });
</script>
</body></html>
`;
  static CHOICE = {
    version: 1,
    components: [{id: "pick", kind: "choice", title: "Pick a room", options: [{title: "Loft"}, {title: "Cabin"}]}],
  };

  static FORM = {
    version: 1,
    components: [{id: "order", kind: "form", title: "Extras", schema: {type: "object", properties: {
      extras: {type: "array", title: "Toppings", description: "Pick any.", items: {enum: ["olives", "basil"]}},
      name: {type: "string", title: "Name", description: "Name for the order."},
    }}}],
  };

  /**
   * Start the fake router on a free port.
   *
   * :return: The server and its base URL.
   */
  static async router() {
    const server = http.createServer(AccessibilityTest.answer);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {server, base: `http://127.0.0.1:${server.address().port}`};
  }

  /**
   * Answer a CORS preflight or a chat request.
   *
   * :param req: The request.
   * :param res: The response.
   */
  static answer(req, res) {
    const body = [];
    req.on("data", (chunk) => body.push(chunk));
    req.on("end", () => {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
      res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] || "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      if (req.method === "GET" && req.url.endsWith("/models")) {
        res.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify({data: [{id: "listed-model"}]}));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(204).end();
        return;
      }
      const request = JSON.parse(Buffer.concat(body).toString("utf8"));
      const last = request.messages.map((message) => message.role).lastIndexOf("user");
      const user = String(request.messages[last].content);
      const answered = request.messages.slice(last).some((message) => message.role === "tool");
      if (user.startsWith("fail")) {
        res.writeHead(401, {"Content-Type": "application/json"}).end(JSON.stringify({error: {message: "Fake failure."}}));
        return;
      }
      let delta = {content: "A short answer."};
      if (user.startsWith("choice") && !answered) {
        delta = AccessibilityTest.toolCall("render_cruse", {presentation: AccessibilityTest.CHOICE});
      } else if (user.startsWith("form") && !answered) {
        delta = AccessibilityTest.toolCall("render_cruse", {presentation: AccessibilityTest.FORM});
      } else if (user.startsWith("partner") && !answered) {
        const partner = request.tools.find((tool) => tool.function.name.includes("little_oven"));
        delta = AccessibilityTest.toolCall(partner.function.name, {request: "What is on the menu?"});
      }
      // Slow enough for the test to see the turn's progress text.
      setTimeout(() => {
        const chunk = {model: "fake", choices: [{delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop"}]};
        res.writeHead(200, {"Content-Type": "text/event-stream"}).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }, 600);
    });
  }

  /**
   * Make a streamed reply that calls one tool.
   *
   * :param name: The tool's name.
   * :param args: Its arguments.
   * :return: The reply's delta.
   */
  static toolCall(name, args) {
    return {tool_calls: [{index: 0, id: "call_1", type: "function", function: {name, arguments: JSON.stringify(args)}}]};
  }

  /**
   * Copy the guesthouse example, give it the bare page and the fake router,
   * and drop its page actions.
   *
   * :param out: The temp folder.
   * :param base: The fake router's base URL.
   * :return: The site folder.
   */
  static async site(out, base) {
    const folder = path.join(out, "site");
    await cp(path.join(AccessibilityTest.REPO, "examples", "guesthouse_agentified"), folder, {recursive: true});
    await writeFile(path.join(folder, "index.html"), AccessibilityTest.PAGE);
    const file = path.join(folder, "agent-manifest.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    // The example's page actions need the example's page.
    delete manifest.actions;
    manifest.llm_router = {base_url: `${base}/v1`, publisher_funded: true, mock: false, byok_router: `${base}/v1`};
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
    return folder;
  }

  /**
   * Serve the site with the skill's serve_site.mjs, and wait for its "Open" line.
   *
   * :param folder: The site folder.
   * :return: The server process.
   */
  static async serve(folder) {
    const script = path.join(AccessibilityTest.REPO, "skills", "agentify-website", "scripts", "serve_site.mjs");
    const child = spawn(process.execPath, [script, folder, "--host", "127.0.0.1", "--port", String(AccessibilityTest.SITE_PORT)],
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
   * :param page: The page: a CdpClient and its session.
   * :param expression: The script.
   * :param label: What is awaited, for the error.
   */
  static async waitFor(page, expression, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await page.client.evaluate(page.session, expression).catch(() => false)) return;
      await CdpClient.sleep(50);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  }

  /**
   * Send a chat message without moving focus.
   *
   * :param page: The page.
   * :param text: The message.
   */
  static async send(page, text) {
    await page.client.evaluate(page.session, `{
  document.querySelector("#ns-input").value = ${JSON.stringify(text)};
  document.querySelector("#ns-send").click();
  true;
}`);
  }

  /**
   * Wait until no turn is running.
   *
   * :param page: The page.
   */
  static async turnEnd(page) {
    await AccessibilityTest.waitFor(page,
      `document.querySelector(".ns-inputbar").dataset.turnActive === "false"`, "the turn to end");
  }

  /**
   * Press Enter as a keyboard does, on the focused element.
   *
   * :param page: The page.
   */
  static async pressEnter(page) {
    const key = {key: "Enter", code: "Enter", windowsVirtualKeyCode: 13};
    await page.client.send("Input.dispatchKeyEvent", {type: "keyDown", text: "\r", ...key}, page.session);
    await page.client.send("Input.dispatchKeyEvent", {type: "keyUp", ...key}, page.session);
  }

  /**
   * Press Tab, or Shift+Tab, as a keyboard does.
   *
   * :param page: The page.
   * :param shift: Whether Shift is held.
   */
  static async pressTab(page, shift = false) {
    const key = {key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0};
    await page.client.send("Input.dispatchKeyEvent", {type: "rawKeyDown", ...key}, page.session);
    await page.client.send("Input.dispatchKeyEvent", {type: "keyUp", ...key}, page.session);
  }

  /**
   * Press Escape as a keyboard does, on the focused element.
   *
   * :param page: The page.
   */
  static async pressEscape(page) {
    const key = {key: "Escape", code: "Escape", windowsVirtualKeyCode: 27};
    await page.client.send("Input.dispatchKeyEvent", {type: "keyDown", ...key}, page.session);
    await page.client.send("Input.dispatchKeyEvent", {type: "keyUp", ...key}, page.session);
  }

  /**
   * Replies land in a log, errors are alerts, and the one status line stays in the page
   * while only its text changes.
   *
   * :param page: The page.
   */
  static async checkLiveRegions(page) {
    const before = await page.client.evaluate(page.session, `{
  window.statusLine = document.querySelector(".ns-chat [role=status]");
  ({ log: document.querySelector("#ns-msgs").getAttribute("role"), text: statusLine.textContent,
     inLog: !!statusLine.closest("[role=log]") });
}`);
    assert.deepEqual(before, {log: "log", text: "", inLog: false});
    await AccessibilityTest.send(page, "hello");
    await AccessibilityTest.waitFor(page, `statusLine.isConnected && statusLine.textContent !== ""`, "progress text");
    const during = await page.client.evaluate(page.session,
      `document.querySelector(".ns-turn-status").getAttribute("aria-hidden")`);
    assert.equal(during, "true", "A screen reader would get the progress text twice.");
    await AccessibilityTest.turnEnd(page);
    const after = await page.client.evaluate(page.session, `({
  same: document.querySelector(".ns-chat [role=status]") === statusLine, text: statusLine.textContent,
  reply: [...document.querySelectorAll("#ns-msgs .ns-msg.bot")].at(-1).textContent,
  alerts: document.querySelectorAll("#ns-msgs [role=alert]").length })`);
    assert.deepEqual(after, {same: true, text: "", reply: "Assistant: A short answer.", alerts: 0});
    await AccessibilityTest.send(page, "fail");
    await AccessibilityTest.waitFor(page, `!!document.querySelector("#ns-msgs [role=alert]")`, "the error");
    await AccessibilityTest.turnEnd(page);
  }

  /**
   * Each message says who wrote it, in text a screen reader gets, and the chat input
   * has a label.
   *
   * :param page: The page.
   */
  static async checkNames(page) {
    const names = await page.client.evaluate(page.session, `{
  const text = (selector) => [...document.querySelectorAll("#ns-msgs " + selector)].map((el) => el.textContent);
  ({ welcome: text(".ns-msg")[0].startsWith("Assistant: "), user: text(".ns-msg.user")[0],
     error: text("[role=alert]")[0].startsWith("Assistant: "),
     input: [...document.querySelector("#ns-input").labels].map((label) => label.textContent) });
}`);
    assert.deepEqual(names, {welcome: true, user: "You: hello", error: true, input: ["Message"]});
  }

  /**
   * Agent cards are buttons that say their state, open with Enter, and keep focus while
   * a turn redraws them. Their details are a modal dialog named by its heading. It takes
   * focus on Close and keeps the page behind it inert, and closing it, with Escape or
   * Close, gives focus back to the card.
   *
   * :param page: The page.
   */
  static async checkAgentCards(page) {
    const cards = await page.client.evaluate(page.session, `[...document.querySelectorAll(".ns-anode")].map(
  (card) => ({ tag: card.tagName, type: card.type, state: /Status: (idle|active|done)/.test(card.textContent) }))`);
    assert.ok(cards.length >= 1);
    for (const card of cards) {
      assert.deepEqual(card, {tag: "BUTTON", type: "button", state: true});
    }
    await page.client.evaluate(page.session, `{
  window.card = document.querySelector(".ns-anode");
  card.focus();
  true;
}`);
    await AccessibilityTest.send(page, "hello");
    await AccessibilityTest.turnEnd(page);
    const kept = await page.client.evaluate(page.session,
      `document.activeElement === card && card.textContent.includes("Status: done")`);
    assert.equal(kept, true, "A redraw took focus from the card, or did not update it.");
    const modal = `({ open: document.querySelector("#ns-modal").open,
  onClose: document.activeElement.getAttribute("aria-label") === "Close", onCard: document.activeElement === card })`;
    const opened = {open: true, onClose: true, onCard: false};
    const closed = {open: false, onClose: false, onCard: true};
    await AccessibilityTest.pressEnter(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), opened);
    await AccessibilityTest.pressEscape(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), closed);
    await AccessibilityTest.pressEnter(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), opened);
    // Enter on the focused Close button.
    await AccessibilityTest.pressEnter(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), closed);
    // Escape once focus has left the overlay and the chat.
    await AccessibilityTest.pressEnter(page);
    await page.client.evaluate(page.session, `{
  document.activeElement.blur();
  true;
}`);
    await AccessibilityTest.pressEscape(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), closed);
    // The dialog is modal and named, and nothing behind it takes focus.
    await AccessibilityTest.pressEnter(page);
    const dialog = await page.client.evaluate(page.session, `{
  const dialog = document.querySelector("#ns-modal");
  const heading = document.getElementById(dialog.getAttribute("aria-labelledby"));
  const behind = ["#page-field", "#ns-input", ".ns-anode"].filter((selector) => {
    document.querySelector(selector).focus();
    return !dialog.contains(document.activeElement);
  });
  ({ tag: dialog.tagName, modal: dialog.matches(":modal"),
     named: dialog.contains(heading) && heading.textContent.trim() !== "", behind });
}`);
    assert.deepEqual(dialog, {tag: "DIALOG", modal: true, named: true, behind: []});
    // Tab never reaches the page. With one control, focus may rest on the body.
    for (const shift of [false, false, false, true, true, true]) {
      await AccessibilityTest.pressTab(page, shift);
      assert.equal(await page.client.evaluate(page.session,
        `document.activeElement === document.body || !!document.activeElement.closest("#ns-modal")`), true);
    }
    await AccessibilityTest.pressEscape(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), closed);
    // A mouse click opens it too, and focus still returns to the card.
    await page.client.evaluate(page.session, `{
  document.querySelector("#ns-input").focus();
  card.click();
  true;
}`);
    await AccessibilityTest.pressEscape(page);
    assert.deepEqual(await page.client.evaluate(page.session, modal), closed);
  }

  /**
   * A choice made with the keyboard leaves focus on its named card, during and after
   * the turn it starts.
   *
   * :param page: The page.
   */
  static async checkChoiceFocus(page) {
    await AccessibilityTest.send(page, "choice");
    await AccessibilityTest.waitFor(page, `!!document.querySelector(".ns-w-choice")`, "the choice card");
    await AccessibilityTest.turnEnd(page);
    await page.client.evaluate(page.session, `{
  document.querySelector(".ns-w-choice").focus();
  true;
}`);
    await AccessibilityTest.pressEnter(page);
    await AccessibilityTest.waitFor(page, `document.querySelector(".ns-w-choice").disabled`, "the locked card");
    const focused = `({ card: document.activeElement.className.split(" ")[0],
  role: document.activeElement.getAttribute("role"), name: document.activeElement.getAttribute("aria-label") })`;
    const expected = {card: "ns-widget", role: "group", name: "Pick a room"};
    assert.deepEqual(await page.client.evaluate(page.session, focused), expected);
    await AccessibilityTest.turnEnd(page);
    assert.deepEqual(await page.client.evaluate(page.session, focused), expected);
  }

  /**
   * The consent card is a named group. It takes focus from the chat and gives it back,
   * and leaves focus in a field of the page. The status line is empty while it waits.
   *
   * :param page: The page.
   */
  static async checkConsentFocus(page) {
    const open = `!!document.querySelector(".ns-consent-actions")`;
    const decline = `{
  document.querySelector('.ns-consent-actions [data-d="decline"]').click();
  true;
}`;
    await page.client.evaluate(page.session, `{
  document.querySelector("#ns-input").focus();
  true;
}`);
    await AccessibilityTest.send(page, "partner");
    await AccessibilityTest.waitFor(page, open, "the consent card");
    const card = await page.client.evaluate(page.session, `{
  const card = document.querySelector(".ns-consent");
  const title = card.querySelector(".ns-consent-title");
  ({ role: card.getAttribute("role"), named: card.getAttribute("aria-label") === title.textContent,
     focused: document.activeElement === title, tabIndex: title.tabIndex });
}`);
    assert.deepEqual(card, {role: "group", named: true, focused: true, tabIndex: -1});
    assert.equal(await page.client.evaluate(page.session, `document.querySelector("#ns-turn-live").textContent`), "",
      "The status line names the partner before the visitor answered.");
    // A status that arrives while the card waits stays out of the status line too.
    await AccessibilityTest.send(page, "steer");
    await AccessibilityTest.waitFor(page,
      `document.querySelector(".ns-turn-status-text")?.textContent.startsWith("Update received")`, "the steering status");
    assert.equal(await page.client.evaluate(page.session, `document.querySelector("#ns-turn-live").textContent`), "");
    await page.client.evaluate(page.session, decline);
    assert.equal(await page.client.evaluate(page.session, `document.activeElement.id`), "ns-input");
    await AccessibilityTest.turnEnd(page);

    await AccessibilityTest.send(page, "partner again");
    // Before the card appears, as a visitor who went on to the page's own form.
    await page.client.evaluate(page.session, `{
  document.querySelector("#page-field").focus();
  true;
}`);
    await AccessibilityTest.waitFor(page, open, "the second consent card");
    assert.equal(await page.client.evaluate(page.session, `document.activeElement.id`), "page-field");
    await page.client.evaluate(page.session, decline);
    assert.equal(await page.client.evaluate(page.session, `document.activeElement.id`), "page-field");
    await AccessibilityTest.turnEnd(page);

    // A card that arrives while the agent details are open closes them and takes focus.
    await AccessibilityTest.send(page, "partner once more");
    await page.client.evaluate(page.session, `{
  document.querySelector(".ns-anode").click();
  true;
}`);
    assert.equal(await page.client.evaluate(page.session, `document.querySelector("#ns-modal").open`), true);
    await AccessibilityTest.waitFor(page, open, "the third consent card");
    assert.deepEqual(await page.client.evaluate(page.session, `({ open: document.querySelector("#ns-modal").open,
  title: document.activeElement.className })`), {open: false, title: "ns-consent-title"});
    await page.client.evaluate(page.session, decline);
    await AccessibilityTest.turnEnd(page);
  }

  /**
   * Whether an element is in the accessibility tree.
   *
   * :param page: The page.
   * :param selector: The element's CSS selector.
   * :return: False when Chrome ignores the element.
   */
  static async exposed(page, selector) {
    const {result} = await page.client.send("Runtime.evaluate",
      {expression: `document.querySelector(${JSON.stringify(selector)})`}, page.session);
    const {nodes} = await page.client.send("Accessibility.getPartialAXTree",
      {objectId: result.objectId, fetchRelatives: false}, page.session);
    return !nodes[0].ignored;
  }

  /**
   * While the agent details are open, the chat is inert, so a status line inside them
   * carries the turn's status, a note that a reply arrived, and an error. It stays empty
   * while a card waits, starts empty each time, and closing the details changes nothing
   * in the chat's live regions.
   *
   * :param page: The page.
   */
  static async checkDetailsStatus(page) {
    const line = `document.querySelector("#ns-modal-live").textContent`;
    const openDetails = async () => {
      assert.equal(await page.client.evaluate(page.session, `{
  document.querySelector(".ns-anode").click();
  document.querySelector("#ns-modal").open;
}`), true);
      assert.equal(await page.client.evaluate(page.session, line), "");
    };
    // Close the details, and count the changes in the chat's live regions after that.
    const closeDetails = async () => {
      await page.client.evaluate(page.session, `{
  window.__changes = 0;
  window.__watch = new MutationObserver((records) => { window.__changes += records.length; });
  for (const selector of ["#ns-msgs", "#ns-turn-live"]) {
    window.__watch.observe(document.querySelector(selector), { childList: true, characterData: true, subtree: true });
  }
  document.querySelector(".ns-modal-close").click();
  true;
}`);
      await CdpClient.sleep(100);
      return page.client.evaluate(page.session, `window.__watch.disconnect(); window.__changes;`);
    };

    await openDetails();
    // The clicks are a script's, which reach the inert Send button.
    await AccessibilityTest.send(page, "hello");
    await AccessibilityTest.send(page, "steer");
    await AccessibilityTest.waitFor(page, `${line}.startsWith("Applying your latest guidance")`, "the status in the details");
    assert.equal(await AccessibilityTest.exposed(page, "#ns-modal-live"), true);
    assert.equal(await AccessibilityTest.exposed(page, "#ns-turn-live"), false);
    await AccessibilityTest.turnEnd(page);
    assert.equal(await page.client.evaluate(page.session, line), "A reply arrived in the chat.");
    assert.equal(await closeDetails(), 0);
    assert.equal(await AccessibilityTest.exposed(page, "#ns-modal-live"), false);

    await openDetails();
    await AccessibilityTest.send(page, "fail");
    await AccessibilityTest.turnEnd(page);
    assert.equal(await page.client.evaluate(page.session,
      `${line} === [...document.querySelectorAll("#ns-msgs [role=alert]")].at(-1).textContent`), true);
    assert.equal(await closeDetails(), 0);

    await AccessibilityTest.send(page, "partner while reading");
    await AccessibilityTest.waitFor(page, `!!document.querySelector(".ns-consent-actions")`, "the consent card");
    await openDetails();
    await AccessibilityTest.send(page, "steer");
    await AccessibilityTest.waitFor(page,
      `document.querySelector(".ns-turn-status-text")?.textContent.startsWith("Update received")`, "the steering status");
    assert.equal(await page.client.evaluate(page.session, line), "");
    await closeDetails();
    await page.client.evaluate(page.session, `{
  document.querySelector('.ns-consent-actions [data-d="decline"]').click();
  true;
}`);
    await AccessibilityTest.turnEnd(page);
  }

  /**
   * The card for a partner's window is a named group that takes focus on its title, and
   * Cancel puts focus back in the chat input.
   *
   * :param page: The page.
   */
  static async checkWindowCard(page) {
    // The runtime's own bridge client asks for the window, as a partner's write does.
    await page.client.evaluate(page.session, `(async () => {
  const { ActionBridgeClient } = await import("./runtime/action-transport.js");
  document.querySelector("#ns-input").focus();
  new ActionBridgeClient(new URL("./bridge/", location.href).href, "A partner").connect(true).catch(() => {});
  return true;
})()`);
    await AccessibilityTest.waitFor(page, `!!document.querySelector(".ns-action-window")`, "the window card");
    const card = await page.client.evaluate(page.session, `{
  const card = document.querySelector(".ns-action-window");
  const title = card.querySelector(".ns-consent-title");
  ({ role: card.getAttribute("role"), named: card.getAttribute("aria-label") === title.textContent,
     focused: document.activeElement === title, inLog: !!card.closest("[role=log]") });
}`);
    assert.deepEqual(card, {role: "group", named: true, focused: true, inLog: true});
    await page.client.evaluate(page.session, `{
  const cancel = document.querySelector('.ns-action-window [data-d="cancel"]');
  cancel.focus();
  cancel.click();
  true;
}`);
    assert.equal(await page.client.evaluate(page.session, `document.activeElement.id`), "ns-input");
  }

  /**
   * A multi-choice field is a group named by its legend, and a submitted form dims its
   * fields, not its text.
   *
   * :param page: The page.
   */
  static async checkForm(page) {
    await AccessibilityTest.send(page, "form");
    await AccessibilityTest.waitFor(page, `!!document.querySelector(".ns-w-form")`, "the form");
    await AccessibilityTest.turnEnd(page);
    const group = await page.client.evaluate(page.session, `{
  const group = document.querySelector(".ns-w-multi").parentElement;
  ({ tag: group.tagName, name: group.querySelector(":scope > legend")?.textContent,
     description: document.getElementById(group.getAttribute("aria-describedby"))?.textContent });
}`);
    assert.deepEqual(group, {tag: "FIELDSET", name: "Toppings", description: "Pick any."});
    await page.client.evaluate(page.session, `{
  document.querySelector(".ns-w-form [type=submit]").click();
  true;
}`);
    await AccessibilityTest.turnEnd(page);
    const dimmed = await page.client.evaluate(page.session, `{
  const opacity = (el) => el ? Number(getComputedStyle(el).opacity) * opacity(el.parentElement) : 1;
  const card = document.querySelector(".ns-w-form").closest(".ns-widget");
  ({ done: card.classList.contains("done"), text: opacity(card.querySelector(".ns-w-fdesc")),
     field: opacity(card.querySelector("input[type=text]")) < 1 });
}`);
    assert.deepEqual(dimmed, {done: true, text: 1, field: true});
  }

  /**
   * The Developer button says whether it is pressed, a log row opens from the keyboard,
   * and an error in the log has the row's own text color.
   *
   * :param page: The page.
   */
  static async checkDeveloperLog(page) {
    const pressed = `document.querySelector("#ns-devtoggle").getAttribute("aria-pressed")`;
    assert.equal(await page.client.evaluate(page.session, pressed), "false");
    await page.client.evaluate(page.session, `{
  document.querySelector("#ns-devtoggle").focus();
  true;
}`);
    await AccessibilityTest.pressEnter(page);
    assert.equal(await page.client.evaluate(page.session, pressed), "true");
    const rows = await page.client.evaluate(page.session, `{
  const detail = [...document.querySelectorAll("#ns-rows pre")];
  const errors = [...document.querySelectorAll("#ns-rows .ns-err")];
  window.summary = document.querySelector("#ns-rows summary");
  summary?.focus();
  ({ some: detail.length > 0, disclosed: detail.every((pre) => pre.parentElement.tagName === "DETAILS"),
     errors: errors.length > 0 && errors.every((el) => getComputedStyle(el).color === getComputedStyle(el.closest(".ns-row")).color),
     focused: !!summary && document.activeElement === summary });
}`);
    assert.deepEqual(rows, {some: true, disclosed: true, errors: true, focused: true});
    await AccessibilityTest.pressEnter(page);
    await AccessibilityTest.waitFor(page, `summary.parentElement.open`, "the row to open");
    // A row added with detail, and never updated, is a disclosure too.
    assert.equal(await page.client.evaluate(page.session, `{
  window.__nsweb.trace.note("probe", { preview: "one row" });
  !!document.querySelector("#ns-rows .k-probe > details > pre");
}`), true);
  }

  /**
   * A settings message is a status, and the field it is about is marked invalid and
   * described by it until the visitor edits that field.
   *
   * :param page: The page.
   * :param base: The fake router's base URL.
   */
  static async checkSettingsErrors(page, base) {
    const field = (id) => `({ focused: document.activeElement.id === "${id}",
  invalid: document.getElementById("${id}").getAttribute("aria-invalid"),
  describedBy: document.getElementById("${id}").getAttribute("aria-describedby") })`;
    const marked = {focused: true, invalid: "true", describedBy: "ns-profile-hint"};
    await page.client.evaluate(page.session, `{
  document.querySelector(".ns-settings").open = true;
  document.querySelector("#ns-apply").click();
  true;
}`);
    assert.equal(await page.client.evaluate(page.session,
      `document.querySelector("#ns-profile-hint").getAttribute("role")`), "status");
    assert.deepEqual(await page.client.evaluate(page.session, field("ns-key")), marked);
    // Two keystrokes of an unrecognized key change the status once.
    const changes = await page.client.evaluate(page.session, `{
  const key = document.querySelector("#ns-key");
  const watch = new MutationObserver(() => {});
  watch.observe(document.querySelector("#ns-profile-hint"), { childList: true });
  for (const value of ["abc", "abcd"]) {
    key.value = value;
    key.dispatchEvent(new Event("input"));
  }
  watch.takeRecords().length;
}`);
    assert.equal(changes, 1);
    await page.client.evaluate(page.session, `{
  const set = (id, value) => { document.getElementById(id).value = value; };
  set("ns-key", "sk-test-not-a-key");
  document.querySelector("#ns-key").dispatchEvent(new Event("input"));
  set("ns-router", ${JSON.stringify(`${base}/own`)});
  set("ns-model", "unlisted-model");
  document.querySelector("#ns-apply").click();
  true;
}`);
    await AccessibilityTest.waitFor(page,
      `document.querySelector("#ns-profile-hint").textContent.includes("unlisted-model")`, "the model error");
    assert.deepEqual(await page.client.evaluate(page.session, field("ns-model")), marked);
    assert.equal(await page.client.evaluate(page.session,
      `document.querySelector("#ns-key").getAttribute("aria-invalid")`), null);
    await page.client.evaluate(page.session, `{
  document.querySelector("#ns-model").dispatchEvent(new Event("input"));
  true;
}`);
    assert.deepEqual(await page.client.evaluate(page.session, field("ns-model")),
      {focused: true, invalid: null, describedBy: null});
  }

  /**
   * Open the page once, and run every check on it.
   */
  static async testChatLiveRegionsAndFocus() {
    const out = await mkdtemp(path.join(os.tmpdir(), "accessibility-"));
    const router = await AccessibilityTest.router();
    let server = null;
    let chrome = null;
    let client = null;
    try {
      server = await AccessibilityTest.serve(await AccessibilityTest.site(out, router.base));
      chrome = new ChromeLauncher(ChromeLauncher.locate(process.env.CHROME), AccessibilityTest.DEVTOOLS_PORT,
        path.join(out, "profile"), path.join(out, "chrome.log"));
      await chrome.start();
      client = await CdpClient.connect(AccessibilityTest.DEVTOOLS_PORT);
      const {targetId} = await client.send("Target.createTarget", {url: "about:blank"});
      const {sessionId} = await client.send("Target.attachToTarget", {targetId, flatten: true});
      await client.send("Page.navigate", {url: `http://127.0.0.1:${AccessibilityTest.SITE_PORT}/`}, sessionId);
      // A page in the background gets no focus events.
      await client.send("Emulation.setFocusEmulationEnabled", {enabled: true}, sessionId);
      const page = {client, session: sessionId};
      await AccessibilityTest.waitFor(page, `!!window.__nsweb`, "the runtime to boot");

      await AccessibilityTest.checkLiveRegions(page);
      await AccessibilityTest.checkNames(page);
      await AccessibilityTest.checkAgentCards(page);
      await AccessibilityTest.checkChoiceFocus(page);
      await AccessibilityTest.checkConsentFocus(page);
      await AccessibilityTest.checkDetailsStatus(page);
      await AccessibilityTest.checkWindowCard(page);
      await AccessibilityTest.checkForm(page);
      await AccessibilityTest.checkDeveloperLog(page);
      // Last, because it changes the settings form.
      await AccessibilityTest.checkSettingsErrors(page, router.base);
    } finally {
      client?.close();
      await chrome?.stop();
      server?.kill();
      router.server.close();
      await rm(out, {recursive: true, force: true});
    }
  }
}

const chromeFound = (() => {
  try {
    return !!ChromeLauncher.locate(process.env.CHROME);
  } catch {
    return false;
  }
})();
test("the chat uses live regions, keeps keyboard focus and names its controls",
  {skip: chromeFound ? false : "Chrome is not installed; set CHROME to its binary to run this check."},
  AccessibilityTest.testChatLiveRegionsAndFocus);
