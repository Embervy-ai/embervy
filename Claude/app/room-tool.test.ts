import { expect, test } from "bun:test";
import { roomTool } from "./room-tool";

for (const names of [["Support"], ["Support", "Work"]]) {
  test(`room schema retains named access with ${names.length} rooms at session start`, () => {
    const schema = roomTool(names, "User").inputSchema;
    expect(schema.required).toEqual(names.length > 1 ? ["text", "room"] : ["text"]);
    expect(schema.properties.room.type).toBe("string");
    expect(schema.properties.room).not.toHaveProperty("enum");
    expect(schema.properties.room.description).toContain("[Room/Name]");
    expect(schema.properties.room.description).toContain("the message you are answering");
    expect(schema.properties.room.description).toContain("session start");
    expect(schema.properties.room.description).toContain("added later");
    for (const name of names) expect(schema.properties.room.description).toContain(name);
    expect(roomTool(names, "User").description).toContain("Choose that room with the room parameter.");
  });
}
