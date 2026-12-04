import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { sha256 } from "@aihot/backend/lib/ids";

const T = tag();
const provider = await stub((_hit, req) => {
  const { input } = JSON.parse(req.body) as { input: string[] };
  return { data: input.map((text, index) => ({ index, embedding: text.startsWith("invalid-") ? [1, 0, 1] : [0, 1] })) };
});
Object.assign(process.env, { EMBEDDING_MODEL: `stub-${T}`, EMBEDDING_DIMS: "2", EMBEDDING_API_KEY: "test-key", EMBEDDING_BASE_URL: provider.url });
const { EMBEDDING_MODEL, cosine, ensureEmbeddings } = await import("@aihot/backend/providers/embeddings");
const { RecallVectorCache } = await import("@aihot/backend/events/group");
after(async () => {
  await provider.close();
  await sql`DELETE FROM embeddings WHERE model IN (${EMBEDDING_MODEL}, ${`other-${T}`})`;
  await closeDb();
});

async function stored(kind: "fact" | "article", id: string, text: string, vector: number[], model = EMBEDDING_MODEL) {
  await sql`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector)
    VALUES (${kind}, ${id}, ${model}, ${sha256(text)}, ${vector})
    ON CONFLICT (kind, ref_id, model) DO UPDATE SET text_hash = EXCLUDED.text_hash, vector = EXCLUDED.vector`;
}

test("fact recall keeps stored vector precision and invalidates changed fact or story text", async () => {
  const id = `cache-${T}`;
  await stored("fact", id, "fact｜story", [0.123456789, 0.987654321]);
  const [row] = await sql<{ vector: number[] }[]>`SELECT vector FROM embeddings WHERE kind = 'fact' AND ref_id = ${id}`;
  const cold = await ensureEmbeddings("fact", [{ id, text: "fact｜story" }]);
  const warm = await ensureEmbeddings("fact", [{ id, text: "fact｜story" }]);
  assert.deepEqual(cold.get(id), row!.vector);
  assert.deepEqual(warm.get(id), row!.vector);
  // A new title must never reuse the old vector, even while that vector is still cached.
  await stored("fact", id, "fact｜renamed story", [0, 1]);
  const changed = await ensureEmbeddings("fact", [{ id, text: "fact｜renamed story" }]);
  assert.deepEqual(changed.get(id), [0, 1]);
  await stored("article", id, "fact｜renamed story", [1, 0]);
  assert.deepEqual((await ensureEmbeddings("article", [{ id, text: "fact｜renamed story" }])).get(id), [1, 0]);
});

test("a same-text stored-vector repair is picked up after bounded cache expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const id = `expiry-${T}`;
  await stored("fact", id, "unchanged", [1, 0]);
  assert.deepEqual((await ensureEmbeddings("fact", [{ id, text: "unchanged" }])).get(id), [1, 0]);
  await stored("fact", id, "unchanged", [0, 1]);
  t.mock.timers.tick(5 * 60_000 + 1);
  assert.deepEqual((await ensureEmbeddings("fact", [{ id, text: "unchanged" }])).get(id), [0, 1]);
});

test("fact cache evicts beyond its bounded window", async () => {
  const id = `eviction-${T}`;
  await stored("fact", id, "old", [1, 0]);
  await ensureEmbeddings("fact", [{ id, text: "old" }]);
  const items = Array.from({ length: 4096 }, (_, i) => ({ id: `window-${T}-${i}`, text: `fact ${i}` }));
  const rows = items.map((item) => ({ kind: "fact", ref_id: item.id, model: EMBEDDING_MODEL, text_hash: sha256(item.text), vector: [0, 1] }));
  await sql`INSERT INTO embeddings ${sql(rows)}`;
  assert.equal((await ensureEmbeddings("fact", items)).size, items.length);
  await stored("fact", id, "old", [0, 1]);
  assert.deepEqual((await ensureEmbeddings("fact", [{ id, text: "old" }])).get(id), [0, 1]);
});

test("recall evicts the oldest vector at capacity, not the active window", () => {
  const cache = new RecallVectorCache();
  const vector = Float32Array.of(1, 0);
  for (let i = 0; i < 30_000; i++) cache.set(String(i), "hash", vector);
  assert.equal(cache.get("0", "hash"), vector); // now more recent than 1
  cache.set("30000", "hash", vector);
  assert.equal(cache.get("1"), undefined);
  assert.equal(cache.get("0"), vector);
  assert.equal(cache.get("2"), vector);
  assert.equal(cache.get("30000", "changed"), undefined);
});

test("cosine does not score a shared prefix in either direction", () => {
  const a = Float32Array.of(1, 0), b = [1, 0, 1];
  assert.equal(cosine(a, b), null);
  assert.equal(cosine(b, a), null);
  assert.equal(cosine([], []), null);
  assert.equal(cosine(a, [1, 0]), 1);
});

test("a matching text hash is insufficient across embedding models or dimensions", async () => {
  const items = ["other-model", "old-dims"].map((key) => ({ id: `${key}-${T}`, text: `${key}-${T}` }));
  await stored("article", items[0]!.id, items[0]!.text, [1, 0], `other-${T}`);
  await stored("article", items[1]!.id, items[1]!.text, [1, 0, 1]);
  const hits = provider.hits();
  assert.deepEqual([...(await ensureEmbeddings("article", items)).values()], [[0, 1], [0, 1]]);
  assert.equal(provider.hits(), hits + 1);
  assert.deepEqual([...(await ensureEmbeddings("article", items)).values()], [[0, 1], [0, 1]]);
  assert.equal(provider.hits(), hits + 1, "the repaired vectors are reusable");
});

test("a wrong-length provider response stores none of the batch", async () => {
  const items = ["valid", "invalid"].map((key) => ({ id: `${key}-${T}`, text: `${key}-${T}` }));
  await assert.rejects(ensureEmbeddings("article", items), /dimensions/);
  const rows = await sql`SELECT ref_id FROM embeddings WHERE model = ${EMBEDDING_MODEL} AND ref_id = ANY(${items.map((i) => i.id)}::text[])`;
  assert.equal(rows.length, 0);
});
