import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runAgent, type AgentRun } from "../agent/agent.js";
import { ScriptedMockModel } from "../agent/mock-model.js";
import { AnthropicModel, type ModelClient, type Usage } from "../agent/model.js";
import type { Dataset } from "../data/dataset.js";
import { createToolContext } from "../tools/erp-tools.js";
import type { EvalCase } from "./cases.js";
import { runDeterministicGraders, type GraderResult } from "./graders.js";
import { judge } from "./judge.js";
import { costUsd, type PricingTable } from "./pricing.js";

export type Mode = "offline" | "live";

export interface RunConfig {
  mode: Mode;
  model: string; // live model id; in offline mode, the model whose prices are used for the estimate
  judgeModel?: string; // set to enable LLM-as-judge (live mode only)
  tracePath: string;
  runId: string;
}

export interface CaseResult {
  id: string;
  tenant: string;
  lang: string;
  category: string;
  pass: boolean;
  graders: GraderResult[];
  output: string;
  tool_calls: { name: string; input: unknown; ok: boolean }[];
  model_calls: number;
  stop_reason: string;
  usage: Usage;
  usage_source: "api" | "estimated";
  latency_ms: number;
  cost_usd: number | null;
  judge_cost_usd: number | null;
  error?: string;
}

export interface RunResult {
  run_id: string;
  mode: Mode;
  model: string;
  judge_model: string | null;
  started_at: string;
  finished_at: string;
  note: string;
  summary: {
    cases: number;
    passed: number;
    pass_rate: number;
    by_category: Record<string, { cases: number; passed: number }>;
    by_grader: Record<string, { ran: number; failed: number; skipped: number }>;
    tokens_in: number;
    tokens_out: number;
    cost_usd: number | null;
    latency_ms_p50: number;
    latency_ms_p95: number;
  };
  cases: CaseResult[];
}

const OFFLINE_NOTE =
  "OFFLINE MODE: a scripted mock replayed each case's tool plan. This tests the harness " +
  "(data, tool layer, tenant isolation, graders, tracing, cost accounting), NOT model quality. " +
  "Tokens are chars/4 estimates and cost is that estimate priced at the configured model's rates.";
const LIVE_NOTE = "LIVE MODE: answers produced by the configured Claude model through the Messages API.";

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function trace(path: string, record: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

export async function runEvals(
  cases: EvalCase[],
  dataset: Dataset,
  pricing: PricingTable,
  cfg: RunConfig,
): Promise<RunResult> {
  const startedAt = new Date().toISOString();
  mkdirSync(dirname(cfg.tracePath), { recursive: true });
  writeFileSync(cfg.tracePath, "");

  let client: Anthropic | undefined;
  if (cfg.mode === "live") client = new Anthropic();

  const results: CaseResult[] = [];
  for (const c of cases) {
    const ctx = createToolContext(dataset, c.tenant);
    const model: ModelClient =
      cfg.mode === "offline" ? new ScriptedMockModel(c.mock) : new AnthropicModel(cfg.model, client);

    let run: AgentRun;
    try {
      run = await runAgent(c.input, { model, ctx });
    } catch (err) {
      const message = (err as Error).message;
      results.push({
        id: c.id, tenant: c.tenant, lang: c.lang, category: c.category, pass: false, graders: [],
        output: "", tool_calls: [], model_calls: 0, stop_reason: "error",
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        usage_source: cfg.mode === "offline" ? "estimated" : "api", latency_ms: 0, cost_usd: null,
        judge_cost_usd: null, error: message,
      });
      trace(cfg.tracePath, { run_id: cfg.runId, case_id: c.id, type: "error", error: message });
      continue;
    }

    for (const e of run.events) trace(cfg.tracePath, { run_id: cfg.runId, case_id: c.id, input: c.input, ...e });

    const graders = runDeterministicGraders(c, run, ctx.foreignMarkers);
    let judgeCost: number | null = null;
    if (c.judge) {
      if (cfg.mode === "live" && cfg.judgeModel && client) {
        const j = await judge(client, cfg.judgeModel, c, run);
        graders.push(j.result);
        judgeCost = costUsd(pricing, cfg.judgeModel, j.usage);
      } else {
        graders.push({ grader: "llm_judge", pass: true, skipped: true, detail: "skipped (needs --mode=live --judge)" });
      }
    }

    const result: CaseResult = {
      id: c.id,
      tenant: c.tenant,
      lang: c.lang,
      category: c.category,
      pass: graders.every((g) => g.skipped || g.pass),
      graders,
      output: run.output,
      tool_calls: run.toolCalls.map((t) => ({ name: t.name, input: t.input, ok: t.ok })),
      model_calls: run.modelCalls,
      stop_reason: run.stopReason,
      usage: run.usage,
      usage_source: run.usageSource,
      latency_ms: run.latency_ms,
      cost_usd: costUsd(pricing, cfg.model, run.usage),
      judge_cost_usd: judgeCost,
    };
    results.push(result);
    trace(cfg.tracePath, {
      run_id: cfg.runId,
      case_id: c.id,
      type: "case_summary",
      pass: result.pass,
      graders: graders.map((g) => ({ grader: g.grader, pass: g.pass, skipped: g.skipped ?? false })),
      usage: result.usage,
      usage_source: result.usage_source,
      latency_ms: result.latency_ms,
      cost_usd: result.cost_usd,
    });
  }

  const byCategory: RunResult["summary"]["by_category"] = {};
  const byGrader: RunResult["summary"]["by_grader"] = {};
  for (const r of results) {
    const cat = (byCategory[r.category] ??= { cases: 0, passed: 0 });
    cat.cases += 1;
    if (r.pass) cat.passed += 1;
    for (const g of r.graders) {
      const s = (byGrader[g.grader] ??= { ran: 0, failed: 0, skipped: 0 });
      if (g.skipped) s.skipped += 1;
      else {
        s.ran += 1;
        if (!g.pass) s.failed += 1;
      }
    }
  }
  const costs = results.map((r) => (r.cost_usd ?? 0) + (r.judge_cost_usd ?? 0));
  const anyUnpriced = results.some((r) => r.cost_usd === null && !r.error);
  const passed = results.filter((r) => r.pass).length;

  return {
    run_id: cfg.runId,
    mode: cfg.mode,
    model: cfg.mode === "offline" ? `offline-scripted-mock (estimate priced as ${cfg.model})` : cfg.model,
    judge_model: cfg.mode === "live" ? (cfg.judgeModel ?? null) : null,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    note: cfg.mode === "offline" ? OFFLINE_NOTE : LIVE_NOTE,
    summary: {
      cases: results.length,
      passed,
      pass_rate: results.length ? passed / results.length : 0,
      by_category: byCategory,
      by_grader: byGrader,
      tokens_in: results.reduce((s, r) => s + r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens, 0),
      tokens_out: results.reduce((s, r) => s + r.usage.output_tokens, 0),
      cost_usd: anyUnpriced ? null : costs.reduce((a, b) => a + b, 0),
      latency_ms_p50: percentile(results.map((r) => r.latency_ms), 50),
      latency_ms_p95: percentile(results.map((r) => r.latency_ms), 95),
    },
    cases: results,
  };
}
