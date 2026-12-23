import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("public/app.js", import.meta.url), "utf8");
const handler = source.slice(source.indexOf("  if (doctorBtn) {", source.indexOf("  loadDoctorStatus();")), source.indexOf("  function renderDoctorReport(data)"));

for (const timeout of [true, false]) {
  test(`doctor click ${timeout ? "times out" : "finishes"} and releases the button`, async () => {
    let click: () => Promise<void>;
    let timer: () => void;
    let cleared = false;
    let signal: AbortSignal;
    const classes = new Set<string>();
    const button = { disabled: false, classList: { add: (s: string) => classes.add(s), remove: (s: string) => classes.delete(s) },
      addEventListener: (_: string, fn: () => Promise<void>) => { click = fn; } };
    const reports: any[] = [];
    const badges: any[] = [];
    const fetch = (_: string, options: any) => {
      signal = options.signal;
      if (!timeout) return Promise.resolve({ json: async () => ({ report: { summary: { pass: 1 } } }) });
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    new Function("doctorBtn", "fetch", "AbortController", "setTimeout", "clearTimeout", "renderDoctorReport", "setDoctorBadge", handler)(
      button, fetch, AbortController, (fn: () => void, ms: number) => { expect(ms).toBe(60_000); timer = fn; return 1; },
      () => { cleared = true; }, (data: any) => reports.push(data), (...args: any[]) => badges.push(args));
    const done = click!();
    expect(button.disabled).toBe(true);
    if (timeout) timer!();
    await done;
    expect(button.disabled).toBe(false);
    expect(classes.has("running")).toBe(false);
    expect(cleared).toBe(true);
    expect(signal!.aborted).toBe(timeout);
    if (timeout) { expect(reports).toEqual([{ timeout: true }]); expect(badges).toEqual([]); }
    else expect(reports[0].report.summary.pass).toBe(1);
  });
}


test("renderDoctorReport scrolls to the top of the inserted report instead of the bottom", () => {
  const fnSrc = source.slice(source.indexOf("  function renderDoctorReport(data) {"), source.indexOf("  let replyTo = null;"));
  const run = (opts: { offsetParentIsMain: boolean; divOffsetTop: number; mainOffsetTop: number; hasScrollIntoView?: boolean }) => {
    let scrolledIntoView: any = null;
    const main: any = {
      offsetTop: opts.mainOffsetTop,
      scrollHeight: 4200,
      scrollTop: 900,
      appendChild: (_el: any) => {},
    };
    const div: any = {
      className: "",
      innerHTML: "",
      textContent: "",
      offsetTop: opts.divOffsetTop,
      offsetParent: opts.offsetParentIsMain ? main : {},
      addEventListener: () => {},
      ...(opts.hasScrollIntoView ? { scrollIntoView: (arg: any) => { scrolledIntoView = arg; } } : {}),
    };
    const doc = {
      getElementById: (id: string) => (id === "messages" ? main : null),
      createElement: () => div,
    };
    new Function("document", "t", "doctorReportHtml", "setDoctorBadge", "doctorCheckHtml", `${fnSrc}\nrenderDoctorReport({ report: { ok: true } });`)(
      doc, (k: string) => k, () => "<p>PASS</p>", () => {}, () => ""
    );
    return { scrollTop: main.scrollTop, scrolledIntoView };
  };

  // Same offsetParent (e.g. body): scrolls to div.offsetTop - main.offsetTop, NOT scrollHeight (4200)
  expect(run({ offsetParentIsMain: false, divOffsetTop: 1560, mainOffsetTop: 60 }).scrollTop).toBe(1500);
  // main is offsetParent: scrolls directly to div.offsetTop
  expect(run({ offsetParentIsMain: true, divOffsetTop: 1480, mainOffsetTop: 60 }).scrollTop).toBe(1480);
});
