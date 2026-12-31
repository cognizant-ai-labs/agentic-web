// Checks in headless Chrome that the chat tells the page when an answer is in the chat
// (issue #322): an "ns-answer" event reaches document with the answer's text, its turn and
// its bubble, and the bubble already shows the text when the event arrives.
// Run from the repository root: node --test "tests/**/*.test.mjs"
// The router is a local fake that answers "Hello.". Without Chrome the test is skipped.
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
import { PageScripts } from "../../../linking/chrome/page_scripts.mjs";

/**
 * Serves the guesthouse example with a publisher-funded fake router, opens it in Chrome,
 * listens for "ns-answer" on document and sends a message.
 */
class AnswerEventTest {
  static REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  static SITE_PORT = 8797;
  static DEVTOOLS_PORT = 9787;
  static ANSWER = "Hello.";

  /**
   * Start the fake router on a free port. It answers CORS preflights, a model list, and
   * every chat request with one chunk of ANSWER.
   *
   * :return: The server and its base URL.
   */
  static async router() {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
        res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] || "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        if (req.method === "OPTIONS") {
          res.writeHead(204).end();
        } else if (req.url.endsWith("/models")) {
          res.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify({data: [{id: "alibaba/qwen3.8-flash"}]}));
        } else {
          const chunk = {model: "alibaba/qwen3.8-flash", choices: [{delta: {content: AnswerEventTest.ANSWER}, finish_reason: "stop"}]};
          res.writeHead(200, {"Content-Type": "text/event-stream"}).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {server, base: `http://127.0.0.1:${server.address().port}`};
  }

  /**
   * Copy the guesthouse example and point its default router at the fake, paid for by the
   * site, so a visitor needs no key.
   *
   * :param out: The temp folder.
   * :param base: The fake router's base URL.
   * :return: The site folder.
   */
  static async site(out, base) {
    const folder = path.join(out, "site");
    await cp(path.join(AnswerEventTest.REPO, "examples", "guesthouse_agentified"), folder, {recursive: true});
    const file = path.join(folder, "agent-manifest.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    manifest.llm_router = {base_url: `${base}/v1`, publisher_funded: true, mock: false};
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
    const script = path.join(AnswerEventTest.REPO, "skills", "agentify-website", "scripts", "serve_site.mjs");
    const child = spawn(process.execPath, [script, folder, "--host", "127.0.0.1", "--port", String(AnswerEventTest.SITE_PORT)],
      {stdio: ["ignore", "pipe", "inherit"]});
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => String(chunk).includes("Open ") && resolve());
      child.on("exit", (code) => reject(new Error(`serve_site.mjs exited with ${code}`)));
    });
    return child;
  }

  /**
   * Evaluate a page script until its value is truthy, and return that value.
   *
   * :param client: The CdpClient.
   * :param session: The page's session.
   * :param expression: The script.
   * :param label: What is awaited, for the error.
   * :return: The script's value.
   */
  static async waitFor(client, session, expression, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const value = await client.evaluate(session, expression).catch(() => null);
      if (value) return value;
      await CdpClient.sleep(100);
    }
    throw new Error(`Timed out waiting for ${label}.`);
  }

  /**
   * A listener on document gets one "ns-answer" per answer, with the answer's text, its
   * turn id and the bubble that shows it, already filled in.
   */
  static async testAnswerEventReachesThePage() {
    const out = await mkdtemp(path.join(os.tmpdir(), "answer-event-"));
    const fake = await AnswerEventTest.router();
    let server = null;
    let chrome = null;
    let client = null;
    try {
      server = await AnswerEventTest.serve(await AnswerEventTest.site(out, fake.base));
      chrome = new ChromeLauncher(ChromeLauncher.locate(process.env.CHROME), AnswerEventTest.DEVTOOLS_PORT,
        path.join(out, "profile"), path.join(out, "chrome.log"));
      await chrome.start();
      client = await CdpClient.connect(AnswerEventTest.DEVTOOLS_PORT);
      const {targetId} = await client.send("Target.createTarget", {url: "about:blank"});
      const {sessionId} = await client.send("Target.attachToTarget", {targetId, flatten: true});
      await client.send("Page.navigate", {url: `http://127.0.0.1:${AnswerEventTest.SITE_PORT}/`}, sessionId);
      await AnswerEventTest.waitFor(client, sessionId, PageScripts.ready(), "the runtime to boot");

      // Keep what the page could read at the moment each event arrives.
      await client.evaluate(sessionId, `{
  window.__answers = [];
  document.addEventListener("ns-answer", (event) => {
    const element = event.detail.element;
    window.__answers.push({
      text: event.detail.text,
      turnId: event.detail.turnId,
      isBotBubble: !!element && element.matches(".ns-msg.bot") && element.isConnected,
      shown: element ? element.textContent : null,
    });
  });
  true;
}`);
      await client.evaluate(sessionId, PageScripts.send("Hi"));
      const answers = await AnswerEventTest.waitFor(client, sessionId,
        `window.__answers.length ? JSON.stringify(window.__answers) : ""`, "the ns-answer event");
      const [answer, ...more] = JSON.parse(answers);
      assert.deepEqual(more, [], "One answer gave more than one ns-answer event.");
      assert.equal(answer.text, AnswerEventTest.ANSWER);
      assert.ok(answer.turnId, "The event has no turn id.");
      assert.ok(answer.isBotBubble, "The event's element is not the answer's bubble in the chat.");
      assert.match(answer.shown, /Hello\./, "The bubble did not show the answer yet when the event arrived.");
    } finally {
      client?.close();
      await chrome?.stop();
      server?.kill();
      fake.server.close();
      // Chrome's helper processes can still write to the profile just after it exits.
      await rm(out, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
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
test("the chat tells the page with ns-answer once an answer is in the chat",
  {skip: chromeFound ? false : "Chrome is not installed; set CHROME to its binary to run this check."},
  AnswerEventTest.testAnswerEventReachesThePage);
