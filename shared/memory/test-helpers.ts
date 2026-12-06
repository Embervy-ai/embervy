import worker from "./src/index";
import type { fixture } from "./testing/fixture";
export const data = (result: any) => JSON.parse(result.content[0].text.match(/```json\s*([\s\S]*?)```/)[1]);
export const row = (f: ReturnType<typeof fixture>, id: number) => f.db.query("SELECT * FROM events_hot WHERE id = ?").get(id) as any;
export const post = (f: ReturnType<typeof fixture>, path: string, body: any) => worker.fetch(new Request(`https://memory.example${path}`, {
  method: "POST", headers: { Authorization: `Bearer ${f.env.EMBERVY_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
}), f.env);
