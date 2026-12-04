import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { config } from "@aihot/backend/config";
import { runBackup } from "@aihot/backend/operations/backup";

test("a store outage rotates verified local copies; corrupt retries never replace the last recoverable pair", async (t) => {
  const previousDir = config.dataDir;
  const dir = await mkdtemp(path.join(tmpdir(), "aihot-backup-"));
  config.dataDir = dir;
  t.after(async () => { config.dataDir = previousDir; await rm(dir, { recursive: true, force: true }); });
  const settings = { DB_BACKUP_STORE_SECRET_ID: "test", DB_BACKUP_STORE_SECRET_KEY: "test", DB_BACKUP_STORE_BUCKET: "test",
    DB_BACKUP_STORE_REGION: "test", DB_BACKUP_STORE_DOMAIN: "backup.invalid" };
  t.mock.property(process, "env", { ...process.env, ...settings });
  const uploads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: { body: AsyncIterable<Buffer> }) => {
    for await (const _chunk of init.body) { /* drain the upload */ }
    uploads.push(url.pathname);
    return new Response(null, { status: 503 });
  });
  let data = "";
  let fail: "dump" | "verify" | "tar" | null = null;
  const command = async (cmd: string, args: string[]) => {
    if (cmd === "pg_dump") {
      await writeFile(args[args.indexOf("--file") + 1]!, data);
      if (fail === "dump") throw new Error("dump interrupted");
    } else if (cmd === "pg_restore") {
      if (fail === "verify") throw new Error("corrupt dump");
    } else if (cmd === "tar" && args[0] === "-czf") {
      await writeFile(args[1]!, fail === "tar" ? "partial" : data);
    } else if (cmd === "tar" && fail === "tar") throw new Error("corrupt archive");
  };
  const backups = path.join(dir, "backups");
  const names = async () => (await readdir(backups)).sort();
  const stamp = (day: number) => `202602${String(day).padStart(2, "0")}0000`;
  const attempt = (day: number) => runBackup(new Date(`2026-02-${String(day).padStart(2, "0")}T00:00:00Z`), command);
  for (let day = 1; day <= 4; day++) {
    data = `generation ${day}`;
    await assert.rejects(attempt(day), /HTTP 503/);
  }
  const pair = (day: number) => [`aihot-${stamp(day)}.dump`, `aihot-files-${stamp(day)}.tar.gz`];
  const complete = [2, 3, 4].flatMap(pair).sort();
  assert.deepEqual(await names(), complete);
  assert.equal(uploads.length, 4);

  data = "unverified";
  for (fail of ["dump", "verify"] as const) {
    await assert.rejects(attempt(4), /dump/); // same timestamp as the newest verified pair
    assert.deepEqual(await names(), complete, "partial outputs are removed on error");
    for (const file of pair(4)) assert.equal(await readFile(path.join(backups, file), "utf8"), "generation 4");
  }
  assert.equal(uploads.length, 4, "invalid dumps never reach the store");

  fail = "tar";
  for (let day = 4; day <= 8; day++) {
    data = `db only ${day}`;
    await assert.rejects(attempt(day), /HTTP 503/);
  }
  const retained = await names();
  for (const file of pair(4)) assert.equal(await readFile(path.join(backups, file), "utf8"), "generation 4");
  assert.equal(retained.filter(n => n.endsWith(".dump")).length, 3);
  assert.equal(retained.filter(n => n.endsWith(".tar.gz")).length, 3);
  assert.equal(retained.length, 6, "failed pack attempts do not accumulate temporary files");
  assert.equal(await readFile(path.join(backups, `aihot-${stamp(8)}-db.dump`), "utf8"), "db only 8");
});
