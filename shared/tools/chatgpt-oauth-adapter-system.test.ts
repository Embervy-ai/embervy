import { describe, expect, test } from "bun:test";
import { chatToResponsesInput } from "./chatgpt-oauth-adapter.ts";

// Preserve every system message so multiple instruction blocks remain effective.

describe("chatToResponsesInput: system messages", () => {
  test("without a system message the default instruction stays", () => {
    const { instructions, input } = chatToResponsesInput([{ role: "user", content: "hi" }], "instructions");
    expect(instructions).toBe("You are a helpful assistant.");
    expect(input).toHaveLength(1);
  });

  test("a single system message comes through unchanged", () => {
    const { instructions } = chatToResponsesInput([
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
    ], "instructions");
    expect(instructions).toBe("Be brief.");
  });

  test("several system messages are joined in order, none is dropped", () => {
    const { instructions, input } = chatToResponsesInput([
      { role: "system", content: "First rule." },
      { role: "user", content: "hi" },
      { role: "system", content: "Second rule." },
      { role: "system", content: [{ type: "text", text: "Third" }, { type: "text", text: "rule." }] },
    ], "instructions");
    expect(instructions).toBe("First rule.\n\nSecond rule.\n\nThird\nrule.");
    expect(input).toHaveLength(1);
    expect(input[0].role).toBe("user");
  });
});

// The Astra line never serves `instructions` from the prompt cache on the subscription backend,
// so the system text can travel as one leading developer message instead.
import { anthropicToResponsesInput, isMainCall, rememberReasoning, resolveSystemPlacement, SYSTEM_POINTER } from "./chatgpt-oauth-adapter.ts";

const developerItem = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });

describe("system placement setting", () => {
  test("unset, empty and instructions keep the instructions field", () => {
    expect(resolveSystemPlacement(undefined)).toBe("instructions");
    expect(resolveSystemPlacement("")).toBe("instructions");
    expect(resolveSystemPlacement("instructions")).toBe("instructions");
  });

  test("developer is accepted regardless of case and padding", () => {
    expect(resolveSystemPlacement("developer")).toBe("developer");
    expect(resolveSystemPlacement("  Developer ")).toBe("developer");
  });

  test("an unknown value falls back to instructions", () => {
    expect(resolveSystemPlacement("system")).toBe("instructions");
  });
});

describe("chatToResponsesInput: system as a leading developer message", () => {
  test("a single system message becomes the first input item", () => {
    const { instructions, input } = chatToResponsesInput([
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
    ], "developer");
    expect(instructions).toBe(SYSTEM_POINTER);
    expect(input).toHaveLength(2);
    expect(input[0]).toEqual(developerItem("Be brief."));
    expect(input[1].role).toBe("user");
  });

  test("several system messages are joined in order into that one item, wherever they stood", () => {
    const { instructions, input } = chatToResponsesInput([
      { role: "system", content: "First rule." },
      { role: "user", content: "hi" },
      { role: "system", content: "Second rule." },
      { role: "system", content: [{ type: "text", text: "Third" }, { type: "text", text: "rule." }] },
    ], "developer");
    expect(instructions).toBe(SYSTEM_POINTER);
    expect(input).toHaveLength(2);
    expect(input[0]).toEqual(developerItem("First rule.\n\nSecond rule.\n\nThird\nrule."));
    expect(input[1].role).toBe("user");
  });

  test("without a system message nothing is added", () => {
    const { instructions, input } = chatToResponsesInput([{ role: "user", content: "hi" }], "developer");
    expect(instructions).toBe("You are a helpful assistant.");
    expect(input).toHaveLength(1);
    expect(input[0].role).toBe("user");
  });

  test("a growing conversation keeps every earlier item byte-identical", () => {
    const first = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "one" },
      { role: "assistant", content: "1" },
    ];
    const a = chatToResponsesInput(first, "developer").input;
    const b = chatToResponsesInput([...first, { role: "user", content: "two" }], "developer").input;
    expect(b.slice(0, a.length).map((item) => JSON.stringify(item))).toEqual(a.map((item) => JSON.stringify(item)));
    expect(b).toHaveLength(a.length + 1);
  });

  test("the default placement is unchanged", () => {
    const { instructions, input } = chatToResponsesInput([
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
    ], "instructions");
    expect(instructions).toBe("Be brief.");
    expect(input).toHaveLength(1);
  });
});

describe("anthropicToResponsesInput: system placement", () => {
  const messages = [{ role: "user", content: "hi" }];

  test("a string system becomes the first input item", () => {
    const { instructions, input } = anthropicToResponsesInput({ system: "Be brief.", messages }, "developer");
    expect(instructions).toBe(SYSTEM_POINTER);
    expect(input).toHaveLength(2);
    expect(input[0]).toEqual(developerItem("Be brief."));
  });

  test("system blocks are joined with newlines, as in the instructions field", () => {
    const body = { system: [{ type: "text", text: "First." }, { type: "text", text: "Second." }], messages };
    expect(anthropicToResponsesInput(body, "developer").input[0]).toEqual(developerItem("First.\nSecond."));
    expect(anthropicToResponsesInput(body, "instructions").instructions).toBe("First.\nSecond.");
  });

  test("without a system nothing is added", () => {
    const { instructions, input } = anthropicToResponsesInput({ messages }, "developer");
    expect(instructions).toBe("You are a helpful assistant.");
    expect(input).toHaveLength(1);
  });

  test("the default placement is unchanged", () => {
    const { instructions, input } = anthropicToResponsesInput({ system: "Be brief.", messages }, "instructions");
    expect(instructions).toBe("Be brief.");
    expect(input).toHaveLength(1);
  });
});

describe("system placement: wiring and edges", () => {
  test("the environment variable selects the placement for calls that do not name one", () => {
    const script = `import { chatToResponsesInput } from ${JSON.stringify(import.meta.dir + "/chatgpt-oauth-adapter.ts")};
      console.log(JSON.stringify(chatToResponsesInput([{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }])));`;
    const run = (value?: string) => {
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.ADAPTER_SYSTEM_PLACEMENT;
      if (value !== undefined) env.ADAPTER_SYSTEM_PLACEMENT = value;
      const result = Bun.spawnSync([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "pipe" });
      return JSON.parse(result.stdout.toString().trim().split("\n").pop()!);
    };
    const unset = run();
    expect(unset.instructions).toBe("Be brief.");
    expect(unset.input).toHaveLength(1);
    const developer = run("developer");
    expect(developer.instructions).toBe(SYSTEM_POINTER);
    expect(developer.input[0]).toEqual(developerItem("Be brief."));
  });

  test("the pointer names the developer message", () => {
    expect(SYSTEM_POINTER).toContain("first developer message");
  });

  test("empty system text gets no developer item on either route", () => {
    for (const content of ["", "   \n", null, undefined, []]) {
      const messages = [{ role: "system", content }, { role: "user", content: "hi" }];
      expect(chatToResponsesInput(messages, "developer")).toEqual(chatToResponsesInput(messages, "instructions"));
    }
    for (const system of ["", "  \n", [], [{ type: "text", text: "" }]]) {
      const body = { system, messages: [{ role: "user", content: "hi" }] };
      expect(anthropicToResponsesInput(body, "developer")).toEqual(anthropicToResponsesInput(body, "instructions"));
    }
  });

  test("replayed reasoning stays with its own turn behind the leading item", () => {
    const id = crypto.randomUUID();
    const system = { role: "system", content: `Replay rule ${id}` };
    const user = { role: "user", content: `again ${id}` };
    const assistant = { role: "assistant", content: `same ${id}` };
    const answer = (encrypted: string) => [
      { type: "reasoning", id: `rs_${encrypted}`, summary: [], encrypted_content: encrypted },
      { type: "message", content: [{ type: "output_text", text: assistant.content }] },
    ];
    const encryptedOf = (input: any[]) => input.filter((item) => item.type === "reasoning").map((item) => item.encrypted_content);

    const first = chatToResponsesInput([system, user], "developer").input;
    rememberReasoning(answer(`E1-${id}`), first);
    const second = chatToResponsesInput([system, user, assistant, user], "developer").input;
    expect(encryptedOf(second)).toEqual([`E1-${id}`]);
    rememberReasoning(answer(`E2-${id}`), second);
    const third = chatToResponsesInput([system, user, assistant, user, assistant, user], "developer").input;
    expect(encryptedOf(third)).toEqual([`E1-${id}`, `E2-${id}`]);
    expect(third[0]).toEqual(developerItem(system.content));
  });

  test("the leading developer item does not turn a side call into a main call", () => {
    const kinds = ["developer/message", "user/message", "assistant/message", "user/message"];
    expect(isMainCall({ items: ["s", "a", "b", "c"], kinds }, 500)).toBe(false);
    expect(isMainCall({ items: ["a", "b", "c", "d"], kinds: kinds.slice(1).concat("assistant/message") }, 500)).toBe(true);
    expect(isMainCall({ items: ["s", "a", "b", "c", "d"], kinds: kinds.concat("assistant/message") }, 500)).toBe(true);
    expect(isMainCall({ items: ["s", "a"], kinds: kinds.slice(0, 2) }, 20001)).toBe(true);
  });
});
