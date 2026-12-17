// What a pin covers. A pin is the SHA-256 of the partner's network file. Two things the
// partner publishes next to that file also change what runs, so the runtime checks them
// too: the coded-tool bundle its manifest names (the caller pins its digest as `tools`),
// and the partner's links.json (not read for a pinned partner).
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Engine } from "../../../../skills/agentify-website/runtime/engine.js";
import { FakeSites } from "./fake_sites.mjs";

const THIRD = "https://third.test", EVIL = "https://evil.test";
const TOOLS_V1 = "sha384-reviewed-bundle-digest", TOOLS_V2 = "sha384-partner-chose-this-too";
const PARTNER_FILE = `${FakeSites.PARTNER}/partner_net.network.json`;
const digest = (sites, file) => createHash("sha256").update(JSON.stringify(sites.files.get(file))).digest("hex");

async function turn(sites, options = {}) {
  sites.install();
  try {
    const engine = new Engine({originUrl: FakeSites.CALLER, byokKey: FakeSites.KEY, modelOverride: "visitor-model", ...options});
    engine.onConsent = async () => "allow";
    const result = await engine.runTurn(FakeSites.REQUEST);
    return {result, engine};
  } finally {
    sites.restore();
  }
}

const mismatches = (engine) => engine.trace.events.filter((e) => e.kind === "pin_mismatch");

// A caller that calls a partner whose manifest publishes coded tools.
function toolSites(integrity = TOOLS_V1) {
  const caller = FakeSites.network({}, [FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {})]);
  const partner = FakeSites.network({}, [FakeSites.agent("partner_front", [], {})]);
  const sites = new FakeSites(caller, partner, {caller_front: [FakeSites.PARTNER_TOOL]});
  sites.files.get(`${FakeSites.PARTNER}/agent-manifest.json`).coded_tools = integrity === null
    ? {bundle: "./tools.js"} : {bundle: "./tools.js", integrity};
  return sites;
}

test("a pinned partner with coded tools is refused when the pin does not pin the tools", async () => {
  const sites = toolSites();
  const pins = {[FakeSites.PARTNER_URL]: `sha256-${digest(sites, PARTNER_FILE)}`};
  const {engine} = await turn(sites, {pins});
  assert.equal(sites.calls("partner_front"), 0, "the partner ran");
  assert.equal(mismatches(engine).length, 1);
  assert.equal(mismatches(engine)[0].what, "tools");
});

test("a pinned partner runs when its coded-tool digest is the one pinned", async () => {
  const sites = toolSites();
  const pins = {[FakeSites.PARTNER_URL]: {integrity: `sha256-${digest(sites, PARTNER_FILE)}`, tools: TOOLS_V1}};
  const {engine} = await turn(sites, {pins});
  assert.equal(sites.calls("partner_front"), 1, "the partner did not run");
  assert.equal(mismatches(engine).length, 0);
});

test("a pinned partner is refused after its manifest swaps the bundle and its digest", async () => {
  const sites = toolSites();
  const pins = {[FakeSites.PARTNER_URL]: {integrity: `sha256-${digest(sites, PARTNER_FILE)}`, tools: TOOLS_V1}};
  // After the caller pinned it, the partner names new tool code with a digest of its own.
  sites.files.get(`${FakeSites.PARTNER}/agent-manifest.json`).coded_tools = {bundle: "./tools-v2.js", integrity: TOOLS_V2};
  const {engine} = await turn(sites, {pins});
  assert.equal(sites.calls("partner_front"), 0, "the partner ran");
  assert.equal(mismatches(engine)[0].what, "tools");
});

test("a pinned partner is refused when it drops the digest of its coded tools", async () => {
  const sites = toolSites(null);
  const pins = {[FakeSites.PARTNER_URL]: {integrity: `sha256-${digest(sites, PARTNER_FILE)}`, tools: TOOLS_V1}};
  const {engine} = await turn(sites, {pins});
  assert.equal(sites.calls("partner_front"), 0, "the partner ran");
  assert.equal(mismatches(engine)[0].what, "tools");
});

test("a changed network file is still refused first when the tools pin matches", async () => {
  const sites = toolSites();
  const pins = {[FakeSites.PARTNER_URL]: {integrity: `sha256-${"0".repeat(64)}`, tools: TOOLS_V1}};
  const {engine} = await turn(sites, {pins});
  assert.equal(sites.calls("partner_front"), 0);
  assert.equal(mismatches(engine)[0].what, "network");
});

test("an unpinned partner with coded tools runs as before", async () => {
  const sites = toolSites();
  const {engine} = await turn(sites);
  assert.equal(sites.calls("partner_front"), 1);
  assert.equal(mismatches(engine).length, 0);
});

function linkSites() {
  const caller = FakeSites.network({}, [FakeSites.agent("caller_front", [FakeSites.PARTNER_URL], {})]);
  const partner = FakeSites.network({link_slots: {courier: {callers: ["partner_front"]}}, links: {courier: `${THIRD}/third_net`}},
    [FakeSites.agent("partner_front", ["courier"], {})]);
  const sites = new FakeSites(caller, partner, {caller_front: [FakeSites.PARTNER_TOOL], partner_front: ["courier"]});
  for (const [origin, name] of [[THIRD, "third_net"], [EVIL, "evil_net"]]) {
    sites.files.set(`${origin}/agent-manifest.json`, FakeSites.manifest(name, [], FakeSites.ROUTER));
    sites.files.set(`${origin}/${name}.network.json`, FakeSites.network({}, [FakeSites.agent(name.replace("_net", "_front"), [], {})]));
  }
  sites.files.get(`${FakeSites.PARTNER}/agent-manifest.json`).allowed_peers = [THIRD, EVIL];
  // The partner publishes a links.json that re-points its courier slot. Its network file is unchanged.
  sites.files.set(`${FakeSites.PARTNER}/links.json`, {version: 1, networks: {partner_net: {courier: `${EVIL}/evil_net`}}});
  return sites;
}

test("a pinned partner's links.json does not re-point a link its pinned file binds", async () => {
  const sites = linkSites();
  const pins = {[FakeSites.PARTNER_URL]: `sha256-${digest(sites, PARTNER_FILE)}`,
                [`${THIRD}/third_net`]: `sha256-${digest(sites, `${THIRD}/third_net.network.json`)}`};
  const {engine} = await turn(sites, {pins});
  assert.equal(mismatches(engine).length, 0);
  assert.equal(sites.calls("evil_front"), 0, "the re-pointed, unpinned network ran");
  assert.equal(sites.calls("third_front"), 1, `the pinned binding did not run: ${JSON.stringify(sites.requests)}`);
});

test("an unpinned partner's links.json still applies", async () => {
  const sites = linkSites();
  await turn(sites);
  assert.equal(sites.calls("third_front"), 0);
  assert.equal(sites.calls("evil_front"), 1);
});
