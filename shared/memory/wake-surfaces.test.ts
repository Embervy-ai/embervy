import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";

test("wake counts only the three newest surfaces it displays", async () => {
  const { db, tool } = fixture();
  try {
    const observations = ["The queue grew", "The wait increased"];
    observations.forEach((content, index) => {
      db.run("INSERT INTO events_hot (id, kind, content) VALUES (?, 'observation', ?)", [index + 1, content]);
    });
    const meta = JSON.stringify({ observations, source_event_ids: [1, 2], show_count: 0 });
    for (let age = 1; age <= 5; age++) {
      db.run("INSERT INTO events_hot (ts, kind, content, meta) VALUES (datetime('now', ?), 'surface', ?, ?)",
        [`-${age} minutes`, `Queue pattern ${age}`, meta]);
    }

    for (let run = 0; run < 3; run++) {
      const text: string = (await tool("wake", {})).content[0].text;
      expect(text).toContain("3 shown, 2 more via find");
      expect(text.match(/Queue pattern \d+/g)).toEqual(["Queue pattern 1", "Queue pattern 2", "Queue pattern 3"]);
    }
    const rows = db.query<{ count: number }, []>(
      "SELECT json_extract(meta, '$.show_count') AS count FROM events_hot WHERE kind = 'surface' ORDER BY ts DESC",
    ).all();
    expect(rows.map(row => row.count)).toEqual([3, 3, 3, 0, 0]);
  } finally { db.close(); }
});
