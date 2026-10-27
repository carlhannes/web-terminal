import { test } from "node:test";
import assert from "node:assert/strict";

import { RateLimiter } from "./registry";

test("RateLimiter allows `max` attempts per window per key, then blocks until it passes", () => {
  const rl = new RateLimiter(2, 1000);
  assert.ok(rl.allow("ip|alice", 0));
  assert.ok(rl.allow("ip|alice", 10));
  assert.ok(!rl.allow("ip|alice", 20)); // third attempt inside the window
  assert.ok(rl.allow("ip|bob", 20)); // other keys are independent
  assert.ok(rl.allow("ip|alice", 1000)); // a new window
});

test("RateLimiter.prune forgets expired windows so distinct keys can't pile up", () => {
  const rl = new RateLimiter(5, 1000);
  for (let i = 0; i < 100; i++) rl.allow(`ip|user${i}`, 0);
  rl.allow("ip|fresh", 900); // its window runs until 1900
  assert.equal(rl.prune(1000), 100);
  assert.equal(rl.prune(1000), 0);
  assert.equal(rl.prune(1900), 1);
});
