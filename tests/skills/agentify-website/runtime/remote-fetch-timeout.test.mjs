// Checks that partner file fetches (fetchManifest, fetchText, and Engine._loadPublishedLinks)
// stop waiting and fail closed after a configurable timeout when a partner server accepts
// the connection and never responds (spec §3.1 bounded execution, §5 fail closed).
// Run from the repository root: node --test tests/skills/agentify-website/runtime/remote-fetch-timeout.test.mjs
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { fetchManifest, fetchText } from "../../../../skills/agentify-website/runtime/remote.js";

/**
 * Start a local HTTP server on an ephemeral loopback port and track open sockets
 * so teardown closes hanging connections immediately.
 */
async function startServer(t, handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${port}`;
}

const PARTNER_MANIFEST = {
  protocol_name: "nsdeploy",
  networks: [{ name: "partner_net", front_man: "partner_front", hocon: "/partner_net.network.json" }],
};

const PARTNER_NETWORK = {
  llm_config: { model_name: "gpt-4o-mini" },
  tools: [
    { name: "partner_front", instructions: "Answer briefly.", function: { description: "Front agent" }, tools: [] },
  ],
};

test("fetchManifest stops waiting and fails clearly when a partner server never responds", { timeout: 1500 }, async (t) => {
  const origin = await startServer(t, (_req, _res) => {
    // Intentionally accept the connection and never send a response.
  });

  await assert.rejects(
    () => fetchManifest(origin, { timeoutMs: 80 }),
    (err) => {
      assert.equal(err.code, "REMOTE_FETCH_TIMEOUT");
      assert.match(err.message, /timed out/i);
      assert.match(err.message, /agent-manifest\.json/);
      return true;
    }
  );
});

test("fetchText stops waiting when a partner server stalls after sending headers", { timeout: 1500 }, async (t) => {
  const origin = await startServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"partial":');
    // Intentionally never end the response body.
  });

  await assert.rejects(
    () => fetchText(`${origin}/partner_net.network.json`, { timeoutMs: 80 }),
    (err) => {
      assert.equal(err.code, "REMOTE_FETCH_TIMEOUT");
      assert.match(err.message, /timed out/i);
      assert.match(err.message, /partner_net\.network\.json/);
      return true;
    }
  );
});

test("Engine.resolveRemote fails closed and traces failure when partner manifest hangs", { timeout: 1500 }, async (t) => {
  const partnerOrigin = await startServer(t, (_req, _res) => {
    // Hang forever on /agent-manifest.json.
  });

  const engine = new Engine({ originUrl: "http://127.0.0.1:9999", fetchTimeoutMs: 80 });
  engine.top = {
    base: "http://127.0.0.1:9999",
    manifest: {
      networks: [{ name: "caller_net" }],
      allowed_peers: [partnerOrigin],
    },
    llm: { baseUrl: "http://127.0.0.1:9999/v1", mock: true, publisherFunded: false },
  };

  await assert.rejects(
    () => engine.resolveRemote(`${partnerOrigin}/partner_net`, [], null),
    (err) => {
      assert.equal(err.code, "REMOTE_FETCH_TIMEOUT");
      assert.match(err.message, /timed out/i);
      return true;
    }
  );

  const failedSpan = engine.trace.events.find((e) => e.kind === "remote_fetch" && e.status === "error");
  assert.ok(failedSpan, "Expected failed remote_fetch trace span");
});

test("Engine.resolveRemote fails closed when partner /links.json hangs", { timeout: 1500 }, async (t) => {
  const partnerOrigin = await startServer(t, (req, res) => {
    if (req.url === "/agent-manifest.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(PARTNER_MANIFEST));
      return;
    }
    if (req.url === "/partner_net.network.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(PARTNER_NETWORK));
      return;
    }
    // Hang forever on /links.json.
  });

  const engine = new Engine({ originUrl: "http://127.0.0.1:9999", fetchTimeoutMs: 80 });
  engine.top = {
    base: "http://127.0.0.1:9999",
    manifest: {
      networks: [{ name: "caller_net" }],
      allowed_peers: [partnerOrigin],
    },
    llm: { baseUrl: "http://127.0.0.1:9999/v1", mock: true, publisherFunded: false },
  };

  await assert.rejects(
    () => engine.resolveRemote(`${partnerOrigin}/partner_net`, [], null),
    (err) => {
      assert.equal(err.code, "REMOTE_FETCH_TIMEOUT");
      assert.match(err.message, /links\.json/);
      return true;
    }
  );
});

test("fetchManifest and fetchText succeed when a partner responds before the limit", { timeout: 1500 }, async (t) => {
  const origin = await startServer(t, (req, res) => {
    if (req.url === "/agent-manifest.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(PARTNER_MANIFEST));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(PARTNER_NETWORK));
  });

  const { manifest } = await fetchManifest(origin, { timeoutMs: 500 });
  assert.equal(manifest.networks[0].name, "partner_net");
  const text = await fetchText(`${origin}/partner_net.network.json`, { timeoutMs: 500 });
  assert.equal(JSON.parse(text).tools[0].name, "partner_front");
});
