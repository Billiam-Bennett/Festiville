import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../server/accounts.js";
import { huntDay, huntSpots, describePlace, collectToken, foundToday, secondsToNextHunt } from "../server/hunt.js";
import { HUNT, STARTING_CREDITS } from "../shared/economy.js";
import { applyLayout, FENCE, LAYOUT } from "../shared/venue.js";
import { defaultLayout, SPAWN } from "../shared/layout.js";
import { blockingBoxes } from "../shared/camps.js";
import { blockedAt, WALK_LIMIT } from "../shared/sim.js";
import { GIVERS } from "../shared/quests-data.js";

applyLayout(defaultLayout());

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "fv-hunt-"));
  return { dir, store: new AccountStore({ dir }), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("each day has its own tokens, the same for everyone", () => {
  const a = huntSpots("2026-11-23"), b = huntSpots("2026-11-23"), c = huntSpots("2026-11-24");
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.map((s) => [s.x, s.z]), c.map((s) => [s.x, s.z]));
  assert.equal(a.length, HUNT.tokens);
  assert.deepEqual(a.map((s) => s.i), [...Array(HUNT.tokens).keys()]);
});

test("tokens are inside the fence, clear of stalls/tents/trees, spread out, with a hint", () => {
  const blocks = blockingBoxes(LAYOUT.items);
  for (let d = 0; d < 60; d++) {
    const day = huntDay(Date.UTC(2026, 11, 1) + d * 86400_000);   // 60 days in a row
    const spots = huntSpots(day);
    assert.equal(spots.length, HUNT.tokens, day);
    for (const s of spots) {
      assert.ok(Math.abs(s.x) < FENCE - 7 && Math.abs(s.z) < FENCE - 7, `${day} token ${s.i} inside the fence`);
      assert.ok(!blocks.some((b) => s.x > b.x0 && s.x < b.x1 && s.z > b.z0 && s.z < b.z1), `${day} token ${s.i} is inside a ${blocks.find((b) => s.x > b.x0 && s.x < b.x1 && s.z > b.z0 && s.z < b.z1)?.type}`);
      assert.ok(typeof s.hint === "string" && s.hint.length > 5, `${day} hint`);
      assert.ok(Math.hypot(s.x - SPAWN.x, s.z - SPAWN.z) >= 16, `${day} token ${s.i} is where players spawn`);
      for (const t of spots) if (t !== s) assert.ok(Math.hypot(s.x - t.x, s.z - t.z) >= 25, `${day} tokens ${s.i} and ${t.i} too close`);
    }
  }
});

// A flood fill from the spawn point over a 1 m grid, with the real collision (shared/sim.js).
test("every token can be walked to from the gate: not across the river, not walled in", () => {
  const N = Math.floor(WALK_LIMIT), W = 2 * N + 1, seen = new Uint8Array(W * W);
  const at = (x, z) => (z + N) * W + (x + N);
  const queue = [[SPAWN.x, SPAWN.z]];
  seen[at(SPAWN.x, SPAWN.z)] = 1;
  for (let q = 0; q < queue.length; q++) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = queue[q][0] + dx, z = queue[q][1] + dz;
    if (Math.abs(x) > N || Math.abs(z) > N || seen[at(x, z)] || blockedAt(x, z)) continue;
    seen[at(x, z)] = 1;
    queue.push([x, z]);
  }
  for (let d = 0; d < 60; d++) {
    const day = huntDay(Date.UTC(2026, 11, 1) + d * 86400_000);
    for (const s of huntSpots(day)) {
      const near = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([a, b]) => [Math.floor(s.x) + a, Math.floor(s.z) + b]);
      assert.ok(near.some(([x, z]) => Math.hypot(x - s.x, z - s.z) < HUNT.range && seen[at(x, z)]), `${day} token ${s.i} at ${s.x}, ${s.z} can't be reached`);
    }
  }
});

test("hints point at real places", () => {
  const find = (type, label) => LAYOUT.items.find((i) => i.type === type && i.label === label);
  const court = find("area", "Food Court"), main = find("stage", "Main Stage"), field = find("area", "Main Field"), grove = find("area", "The Grove");
  assert.equal(describePlace(court.x, court.z), "Somewhere around the Food Court");
  assert.match(describePlace(main.x - 14, main.z + 14, LAYOUT.items, [], []), /south-west of the Main Stage/);
  assert.match(describePlace(GIVERS[0].x + 1, GIVERS[0].z + 1, LAYOUT.items.filter((i) => i.type !== "area")), new RegExp(`Right by ${GIVERS[0].name}`));   // quest givers are landmarks too
  assert.match(describePlace(0, FENCE - 5, [], [], []), /north of the main gate/);
  assert.match(describePlace(-FENCE + 10, -FENCE + 10, [], [], []), /fence, north-west side/);
  // A whole section is too big to be a hint by itself: it says which part.
  const only = (a) => [a];
  assert.equal(describePlace(field.x + field.w * 0.4, field.z - field.d * 0.4, only(field), [], []), "In the north-east of the Main Field");
  assert.equal(describePlace(grove.x, grove.z, only(grove), [], []), "In the middle of The Grove");
});

test("a month of hints: none of them just names a whole section, and none says \"the The\"", () => {
  for (let d = 0; d < 30; d++) for (const s of huntSpots(huntDay(Date.UTC(2027, 0, 1) + d * 86400_000))) {
    assert.doesNotMatch(s.hint, /the the/i, s.hint);
    const big = LAYOUT.items.find((i) => i.type === "area" && i.label && Math.max(i.w, i.d) > 72 && new RegExp(`around (the )?${i.label}$`).test(s.hint));
    assert.ok(!big, s.hint);
  }
});

test("collecting: must be close, once per token per day, bonus for all of them", async () => {
  const { dir, store, done } = temp();
  try {
    const { account } = await store.signup("Hunter", "tacos-forever");
    const day = "2026-11-23", spots = huntSpots(day);
    const at = (s, off = 0) => ({ x: s.x + off, z: s.z });
    assert.match(collectToken(store, account.id, { day, spots, i: 0, pos: at(spots[0], HUNT.range + 0.5) }).error, /closer/);
    assert.match(collectToken(store, account.id, { day, spots, i: 99, pos: at(spots[0]) }).error, /no token/);
    let total = 0;
    for (const s of spots) {
      const out = collectToken(store, account.id, { day, spots, i: s.i, pos: at(s, 1) });
      assert.ok(!out.error, out.error);
      total += out.credits;
      assert.equal(out.complete, s.i === spots.length - 1);
      assert.match(collectToken(store, account.id, { day, spots, i: s.i, pos: at(s) }).error, /already/);
    }
    assert.equal(total, HUNT.tokens * HUNT.perToken + HUNT.bonus);
    assert.equal(store.balance(store.get(account.id)), STARTING_CREDITS + total);
    assert.deepEqual(foundToday(store.get(account.id), day), [0, 1, 2, 3, 4]);
    // The next day starts fresh.
    const next = "2026-11-24", spots2 = huntSpots(next);
    assert.deepEqual(foundToday(store.get(account.id), next), []);
    assert.equal(collectToken(store, account.id, { day: next, spots: spots2, i: 2, pos: at(spots2[2]) }).credits, HUNT.perToken);
    // Every token is in the credits ledger, the last one marked complete.
    const reasons = readFileSync(join(dir, "credits-ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).reason);
    assert.ok(reasons.includes(`hunt:${day}:4:complete`) && reasons.includes(`hunt:${next}:2`), reasons.join());
  } finally { done(); }
});

test("hunt days are UTC days", () => {
  assert.equal(huntDay(Date.UTC(2026, 10, 23, 23, 59)), "2026-11-23");
  assert.equal(huntDay(Date.UTC(2026, 10, 24, 0, 0)), "2026-11-24");
  assert.equal(secondsToNextHunt(Date.UTC(2026, 10, 23, 23, 0)), 3600);
});
