import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("Brain archive projection retains marks from both sides and drops tool output", () => {
  const root = mkdtempSync(join(tmpdir(), "key-field-brain-"));
  try {
    const script = `import { historyToMarkdown } from ${JSON.stringify(join(import.meta.dir, "brain.ts"))};
      const mark = "[Key field · abcdef123456]";
      const history = [
        {role:"user",content:"Here is the key.\\n\\n"+mark},
        {role:"assistant",content:null,tool_calls:[{id:"read-key",type:"function",function:{name:"shell",arguments:JSON.stringify({command:"bun shared/scripts/key-field.ts read abcdef123456"})}}]},
        {role:"tool",tool_call_id:"read-key",content:"CANARY-tool-output-only-5821"},
        {role:"assistant",content:null,tool_calls:[{id:"reply",type:"function",function:{name:"mcp__app__reply",arguments:JSON.stringify({text:"Here is the value.\\n\\n"+mark})}}]},
      ];
      console.log(JSON.stringify(["house","brain"].map(style => historyToMarkdown(history,{name:"Session_1",date:"2026-01-01"},style))));`;
    const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: root,
      env: { PATH: process.env.PATH!, HOME: root, EMBERVY_HOME: root, BRAIN_DIR: root }, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const archives = JSON.parse(run.stdout.toString());
    for (const archive of archives) {
      expect(archive).toContain("Here is the key.\n\n[Key field · abcdef123456]");
      expect(archive).toContain("Here is the value.\n\n[Key field · abcdef123456]");
      expect(archive).not.toContain("CANARY-tool-output-only-5821");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
