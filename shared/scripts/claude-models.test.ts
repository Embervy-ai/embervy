import { expect, test } from "bun:test";
import { claudeChoices, claudeModelArgument, modelsFromInitLine } from "./claude-models";

const line = (models: unknown[]) => JSON.stringify({ type: "control_response", response: { request_id: "r1", response: { models } } });

test("each model appears once, under its full id and with its version", () => {
  const signedOut = modelsFromInitLine(line([
    { value: "default", displayName: "Default (recommended)", resolvedModel: "claude-opus-5-6" },
    { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-6" },
    { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-4-5-20251001" },
    { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-5" },
    { value: "claude-opus-5-6[1m]", displayName: "Opus 5.6 (1M)" },
    { value: "opusplan", displayName: "Opus Plan" },
  ]), "r1");
  expect(claudeChoices(signedOut)).toEqual([
    { id: "claude-opus-5-6", label: "Opus 5.6" },
    { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
    { id: "claude-sonnet-5", label: "Sonnet 5" },
  ]);
  expect(claudeChoices(null)).toEqual([]);
});

test("only the families with a large window get its suffix", () => {
  expect(["claude-opus-5-6", "claude-opus-5", "claude-opus-4-6", "claude-fable-5-2", "claude-sonnet-5-6", "claude-opus-4-5", "claude-opus-4-1-20250805"].map(claudeModelArgument))
    .toEqual(["claude-opus-5-6[1m]", "claude-opus-5[1m]", "claude-opus-4-6[1m]", "claude-fable-5-2[1m]", "claude-sonnet-5-6", "claude-opus-4-5", "claude-opus-4-1-20250805"]);
});
