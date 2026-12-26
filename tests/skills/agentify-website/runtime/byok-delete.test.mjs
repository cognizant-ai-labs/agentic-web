// Deleting a saved setup must also stop this tab from using its key (#314).

import assert from "node:assert/strict";
import test from "node:test";
import { FakeStorage } from "./fake_storage.mjs";
import {
  deleteByokProfile,
  loadTabByokSetup,
  saveTabByokSetup,
  upsertByokProfile,
} from "../../../../skills/agentify-website/runtime/byok.js";

const KEY = "sk-test-not-a-real-key";
const OTHER_KEY = "sk-test-other-key";
const ROUTER = "http://127.0.0.1:9/v1";

/**
 * Run a test with fresh local and session storage, as a new tab on a non-loopback
 * host would have, so no cookie is involved.
 *
 * :param body: The test, given the two storages.
 */
function inTab(body) {
  return () => {
    const saved = {};
    for (const name of ["localStorage", "sessionStorage"]) {
      saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { value: new FakeStorage(), configurable: true, writable: true });
    }
    try {
      body();
    } finally {
      for (const [name, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  };
}

test("deleting the setup applied in this tab removes its key from the tab", inTab(() => {
  const { profile } = upsertByokProfile({ name: "Test", key: KEY, router: ROUTER, model: "m" });
  saveTabByokSetup({ key: KEY, router: ROUTER, model: "m" });
  assert.equal(loadTabByokSetup().key, KEY);

  deleteByokProfile(profile.id);

  assert.equal(loadTabByokSetup().key, "");
  assert.equal(sessionStorage.getItem("nsweb-byok-tab-key"), null);
  assert.equal(sessionStorage.getItem("nsweb-byok-key"), null);
}));

test("deleting another setup keeps the key this tab uses", inTab(() => {
  const { profile: other } = upsertByokProfile({ name: "Other", key: OTHER_KEY, router: ROUTER, model: "m" });
  upsertByokProfile({ name: "In use", key: KEY, router: ROUTER, model: "m" });
  saveTabByokSetup({ key: KEY, router: ROUTER, model: "m" });

  deleteByokProfile(other.id);

  assert.equal(loadTabByokSetup().key, KEY);
}));

test("deleting a setup removes a loose key with the same value", inTab(() => {
  const { profile } = upsertByokProfile({ name: "Test", key: KEY, router: ROUTER, model: "m" });
  sessionStorage.setItem("nsweb-byok-key", KEY);

  deleteByokProfile(profile.id);

  assert.equal(sessionStorage.getItem("nsweb-byok-key"), null);
  assert.equal(loadTabByokSetup().key, "");
}));
