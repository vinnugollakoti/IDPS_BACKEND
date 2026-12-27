import assert from "node:assert/strict";
import { test } from "node:test";
import { expoBatches } from "../lib/expoBatches";

test("broadcasts separate Expo projects and preserve all recipients in batches of at most 100", () => {
  const roles = ["PARENT", "DRIVER", "TEACHER", "RECEPTIONIST", "CHAIRMAN"];
  const tokens = Array.from({length: 507}, (_, i) => ({ id: i, user: {role: roles[i % roles.length]} }));
  const batches = expoBatches(tokens);
  for (const batch of batches) {
    assert.ok(batch.length > 0 && batch.length <= 100);
    const roles = new Set(batch.map(row => row.user.role));
    if (roles.has("PARENT") || roles.has("DRIVER")) assert.equal(roles.size, 1);
  }
  assert.deepEqual(batches.flat().sort((a,b) => a.id - b.id), tokens);
  assert.deepEqual(expoBatches([]), []);
});
