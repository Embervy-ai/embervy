import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { data, row } from "./test-helpers";
import { WRITE_NEIGHBOR_THRESHOLD, VERY_SIMILAR_THRESHOLD } from "./src/index";

test("write reuses its embedding for a bounded hint and never touches a resting neighbor", async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 5; id++) {
      f.db.run("INSERT INTO events_hot (id, kind, content, resting_since) VALUES (?, 'observation', 'nearby full text', datetime('now'))", [id]);
      f.vectors.add(`event-${id}`);
    }
    const before = row(f, 1);
    const response = await f.tool("write", { kind: "observation", content: "new short text" });
    const value = data(response);
    expect(value.nearby_ids).toEqual([1, 2, 3]);
    expect(response.content[0].text).toContain("Does this entry supersede");
    expect(response.content[0].text).toContain("patch={supersedes:[IDs]}");
    expect(f.calls.embedding).toBe(1);
    expect(f.calls.query).toBe(1);
    expect(row(f, 1)).toEqual(before);
    expect(row(f, value.event_id).similar_to).toBeNull();
    expect(WRITE_NEIGHBOR_THRESHOLD).toBeGreaterThan(0.5);
    expect(VERY_SIMILAR_THRESHOLD).toBeGreaterThan(WRITE_NEIGHBOR_THRESHOLD);
  } finally { f.db.close(); }
});

test("hints resolve chain ends once, exclude replaced targets and other kinds", async () => {
  const f = fixture();
  try {
    for (const id of [1, 2]) f.seed(id);
    f.seed(3, "journal");
    await f.tool("edit", { event_id: 2, patch: { supersedes: 1 } });
    f.env.VECTORS.query = async () => ({ matches: [1, 2, 3].map(id => ({ id: `event-${id}`, score: 0.99 })) });
    const response = data(await f.tool("write", { kind: "observation", content: "new short text" }));
    expect(response.nearby_ids).toEqual([2]);
    const replacement = data(await f.tool("write", { kind: "observation", content: "replacement", supersedes: 2 }));
    expect(replacement.nearby_ids).toBeUndefined();
  } finally { f.db.close(); }
});

for (const scenario of ["unrelated", "embedding", "query", "canon-key", "other-kind"]) {
  test(`${scenario} writes succeed without a hint`, async () => {
    const f = fixture();
    try {
      f.seed(1);
      if (scenario === "unrelated") f.env.VECTORS.query = async () => ({ matches: [{ id: "event-1", score: 0.6 }] });
      if (["embedding", "query"].includes(scenario)) f.failures.add(scenario);
      const args: any = { kind: scenario === "other-kind" ? "journal" : "observation", content: "new short text" };
      if (scenario === "canon-key") args.tags = ["canon:key"];
      const result = await f.tool("write", args);
      expect(data(result).nearby_ids).toBeUndefined();
      expect(result.content[0].text).not.toContain("Nearby observations");
      expect(row(f, data(result).event_id).content).toBe(args.content);
    } finally { f.db.close(); }
  });
}
