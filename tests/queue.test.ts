import assert from "node:assert/strict";
import { test } from "node:test";
import { PgBoss } from "pg-boss";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";

test("concurrent queue callers share startup failure and can start a fresh boss on recovery", async (t) => {
  const starts: PgBoss[] = [];
  const stops: PgBoss[] = [];
  t.mock.method(PgBoss.prototype, "start", async function (this: PgBoss) {
    starts.push(this);
    if (starts.length === 1) throw new Error("database unavailable");
    return this;
  });
  t.mock.method(PgBoss.prototype, "stop", async function (this: PgBoss) {
    stops.push(this);
    if (this === starts[0]) throw new Error("cleanup failed");
  });
  await Promise.all([getBoss(), getBoss()].map(p => assert.rejects(p, /database unavailable/)));
  assert.equal(starts.length, 1);
  assert.deepEqual(stops, [starts[0]]);
  const [a, b] = await Promise.all([getBoss(), getBoss()]);
  assert.equal(starts.length, 2);
  assert.notEqual(a, starts[0]);
  assert.equal(a, b);
  assert.equal(await getBoss(), a);
  await stopBoss();
});
