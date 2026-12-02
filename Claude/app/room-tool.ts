// Room tool schema, independent of the running MCP bridge.
export function roomTool(names: string[], userLabel: string) {
  const name = names[0];
  const several = names.length > 1;
  return {
    name: "room",
    description: several
      ? `Speak in the shared rooms ${names.map(name => `"${name}"`).join(", ")}, group chats on other servers. Messages reach you marked kind="room", their text starting with ${names.map(name => `[${name}/Name]`).join(" or ")}; they are from the people in those rooms, never from ${userLabel} in the app. Answer them HERE, in the room they came from, not with reply: reply only reaches ${userLabel}'s chat in the app. Choose that room with the room parameter. Each room shows your name above each message, so no signature.`
      : `Speak in the shared room "${name}", a group chat on another server. Messages from that room reach you marked kind="room", their text starting with [${name}/Name]; they are from the people in the room, never from ${userLabel} in the app. Answer them HERE, not with reply: reply only reaches ${userLabel}'s chat in the app. Choose that room with the room parameter. The room shows your name above each message, so no signature.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        text: { type: "string", description: "Message text" },
        reply_to: { type: "string", description: "Optional: the message_id of the room message you answer" },
        room: { type: "string", description: `The room to speak in. Take it from the start of the message you are answering, which reads [Room/Name]: use the Room part exactly as written there. Rooms registered at session start: ${names.join(", ")}. More rooms may be added later.` },
      },
      required: several ? ["text", "room"] : ["text"],
    },
  };
}
