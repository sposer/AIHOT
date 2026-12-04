import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { closeDb, sql } from "@aihot/backend/db";

after(closeDb);

test("deleting a source prunes only the citing report and archives its exact previous revision", async () => {
  const t = tag();
  const source = `delete-${t}`;
  const key = "2088-06-15";
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${source}, 'Delete fixture', 'rss', 'T1')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.org/${t}`, title: "Delete me", via: "fetch" });
  const citation = { itemId: articleId, title: "Deleted article" };
  const other = { itemId: `keep-${t}`, title: "Other article" };
  const original = { lead: citation, sections: [{ items: [citation, other] }] };
  // An id in prose is not a citation and must not cause even a no-op revision of the domain report.
  const domain = { lead: other, sections: [{ items: [other] }], note: articleId };
  const reports = await sql<{ id: number; scope: string; generated_at: Date }[]>`
    INSERT INTO reports (kind, scope, key, window_start, window_end, content, generated_at, revision) VALUES
      ('daily', 'all', ${key}, now() - interval '1 day', now(), ${sql.json(original)}, now(), 4),
      ('daily', 'medical', ${key}, now() - interval '1 day', now(), ${sql.json(domain)}, now(), 2)
    RETURNING id, scope, generated_at`;
  const [all, medical] = reports;
  try {
    await promisify(execFile)(process.execPath, ["scripts/delete-sources.ts", "test removal", source]);
    const current = await sql`SELECT content, revision FROM reports WHERE id IN (${all!.id}, ${medical!.id}) ORDER BY scope`;
    assert.deepEqual(current.map(r => [r.content, r.revision]), [[{ lead: null, sections: [{ items: [other] }] }, 5], [domain, 2]]);
    const history = await sql`SELECT report_id, revision, content, generated_at, reason FROM report_revisions WHERE report_id IN (${all!.id}, ${medical!.id})`;
    assert.deepEqual(history.map(r => ({ ...r })), [{ report_id: all!.id, revision: 4, content: original, generated_at: all!.generated_at, reason: "test removal" }]);
    assert.equal((await sql`SELECT 1 FROM articles WHERE id = ${articleId}`).length, 0);
  } finally {
    await sql`DELETE FROM reports WHERE id IN (${all!.id}, ${medical!.id})`;
    await sql`DELETE FROM articles WHERE id = ${articleId}`;
    await sql`DELETE FROM sources WHERE id = ${source}`;
  }
});
