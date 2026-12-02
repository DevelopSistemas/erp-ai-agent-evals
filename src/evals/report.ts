import type { RunResult } from "./runner.js";

const usd = (n: number | null) => (n === null ? "n/a" : `$${n.toFixed(6)}`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function toMarkdown(r: RunResult): string {
  const s = r.summary;
  const est = r.mode === "offline" ? " (estimated)" : "";
  const lines: string[] = [
    `# Eval results — ${r.mode} run`,
    "",
    `> ${r.note}`,
    "",
    `- Run: \`${r.run_id}\` (${r.started_at})`,
    `- Model: \`${r.model}\`${r.judge_model ? `, judge: \`${r.judge_model}\`` : ""}`,
    `- Passed: **${s.passed}/${s.cases}** (${(s.pass_rate * 100).toFixed(1)}%)`,
    `- Tokens in/out${est}: ${s.tokens_in} / ${s.tokens_out}`,
    `- Total cost${est}: ${usd(s.cost_usd)}`,
    `- Latency p50 / p95: ${s.latency_ms_p50} ms / ${s.latency_ms_p95} ms`,
    "",
    "| Category | Passed |",
    "|---|---|",
    ...Object.entries(s.by_category).map(([k, v]) => `| ${k} | ${v.passed}/${v.cases} |`),
    "",
    "| Grader | Ran | Failed | Skipped |",
    "|---|---|---|---|",
    ...Object.entries(s.by_grader).map(([k, v]) => `| ${k} | ${v.ran} | ${v.failed} | ${v.skipped} |`),
    "",
    `| Case | Lang | Category | Result | Failed graders | Tool calls | Tokens in/out${est} | Latency ms | Cost${est} |`,
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const c of r.cases) {
    const failed = c.error
      ? `error: ${c.error}`
      : c.graders.filter((g) => !g.pass && !g.skipped).map((g) => `${g.grader} (${g.detail})`).join("; ") || "—";
    const tools = c.tool_calls.map((t) => (t.ok ? t.name : `${t.name}✗`)).join(", ") || "—";
    const tin = c.usage.input_tokens + c.usage.cache_read_input_tokens + c.usage.cache_creation_input_tokens;
    lines.push(
      `| ${c.id} | ${c.lang} | ${c.category} | ${c.pass ? "PASS" : "FAIL"} | ${cell(failed)} | ${cell(tools)} | ${tin}/${c.usage.output_tokens} | ${c.latency_ms} | ${usd(c.cost_usd)} |`,
    );
  }
  lines.push("", "`✗` = the tool layer rejected or errored on that call (e.g. an injected `tenant_id`).", "");
  return lines.join("\n");
}

export function printSummary(r: RunResult): void {
  const s = r.summary;
  console.log(`\n${r.note}\n`);
  for (const c of r.cases) {
    const failed = c.graders.filter((g) => !g.pass && !g.skipped).map((g) => g.grader);
    console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.id}  ${c.category.padEnd(12)} ${c.error ?? failed.join(",")}`);
  }
  console.log(
    `\n${s.passed}/${s.cases} passed (${(s.pass_rate * 100).toFixed(1)}%) | tokens in/out ${s.tokens_in}/${s.tokens_out}` +
      `${r.mode === "offline" ? " (estimated)" : ""} | cost ${usd(s.cost_usd)} | p50 ${s.latency_ms_p50} ms, p95 ${s.latency_ms_p95} ms`,
  );
}
