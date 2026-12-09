import { test } from "node:test";
import assert from "node:assert/strict";

import { vncTarget } from "./vnc-bridge";

test("vncTarget: a machine's console or screen 1 to 9, nothing else", () => {
  assert.deepEqual(vncTarget("/vnc/dev"), { machine: "dev" });
  assert.deepEqual(vncTarget("/vnc/dev-1/3"), { machine: "dev-1", screen: 3 });
  for (const bad of [
    "/vnc/dev/0",
    "/vnc/dev/10",
    "/vnc/dev/1/x",
    "/vnc/de;v/1",
    "/vnc/",
    "/vnc/dev/",
  ])
    assert.equal(vncTarget(bad), null, bad);
});
