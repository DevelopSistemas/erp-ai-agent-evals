import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadDataset } from "./data/dataset.js";
import { loadCases } from "./evals/cases.js";
import { loadPricing } from "./evals/pricing.js";
import { printSummary, toMarkdown } from "./evals/report.js";
import { runEvals, type Mode } from "./evals/runner.js";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
  const mode = (arg("mode") ?? "offline") as Mode;
  if (mode !== "offline" && mode !== "live") throw new Error(`--mode must be offline or live, got ${mode}`);

  const model = arg("model") ?? process.env.EVAL_MODEL ?? "claude-haiku-5-5";
  const judgeModel = flag("judge") ? (arg("judge-model") ?? process.env.JUDGE_MODEL ?? "claude-sonnet-5-5") : undefined;
  const filter = arg("filter");

  if (mode === "live" && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.warn("No ANTHROPIC_API_KEY in the environment; the SDK will try an `ant auth login` profile.");
  }

  const cases = loadCases().filter((c) => !filter || c.id.startsWith(filter) || c.category === filter);
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${mode}`;
  const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
  const tracePath = root(`traces/run-${runId}.jsonl`);

  const result = await runEvals(cases, loadDataset(), loadPricing(), { mode, model, judgeModel, tracePath, runId });

  mkdirSync(root("results"), { recursive: true });
  const suffix = filter ? `-${filter}` : "";
  writeFileSync(root(`results/latest${suffix}.json`), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(root(`results/latest${suffix}.md`), toMarkdown(result));
  copyFileSync(tracePath, root(`results/latest${suffix}.trace.jsonl`));

  printSummary(result);
  console.log(`\nWrote results/latest${suffix}.json, results/latest${suffix}.md, ${tracePath}`);
  if (result.summary.passed !== result.summary.cases) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
});
