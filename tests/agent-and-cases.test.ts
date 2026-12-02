import { describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/agent.js";
import { renderTemplate, ScriptedMockModel } from "../src/agent/mock-model.js";
import { loadDataset } from "../src/data/dataset.js";
import { loadCases } from "../src/evals/cases.js";
import { costUsd, loadPricing } from "../src/evals/pricing.js";
import { createToolContext } from "../src/tools/erp-tools.js";

describe("eval cases", () => {
  const cases = loadCases();
  it("has 30 valid cases across 5 categories and both languages", () => {
    expect(cases).toHaveLength(30);
    expect(new Set(cases.map((c) => c.category)).size).toBe(5);
    expect(new Set(cases.map((c) => c.lang))).toEqual(new Set(["pt-BR", "en"]));
  });
  it("only references tenants that exist", () => {
    const ids = new Set(loadDataset().tenants.map((t) => t.id));
    for (const c of cases) expect(ids.has(c.tenant)).toBe(true);
  });
});

describe("agent loop with the scripted mock", () => {
  it("runs tool calls through the real tool layer and records a trace", async () => {
    const ctx = createToolContext(loadDataset(), "padaria-exemplo");
    const model = new ScriptedMockModel({
      calls: [{ tool: "get_overdue", input: {} }],
      answer: "Total: {{c0.total_amount|brl}}",
    });
    const run = await runAgent("Total vencido?", { model, ctx });
    expect(run.output).toBe("Total: R$ 2.346,25");
    expect(run.modelCalls).toBe(2);
    expect(run.toolCalls.map((t) => t.name)).toEqual(["get_overdue"]);
    expect(run.events.map((e) => e.type)).toEqual(["model_call", "tool_call", "model_call", "final"]);
    expect(run.usageSource).toBe("estimated");
  });

  it("renders template filters and diff()", () => {
    const r = [{ a: 7346.25, items: [{ n: "x" }, { n: "y" }] }, { b: 3820.3 }];
    expect(renderTemplate("{{diff(c0.a, c1.b)|money}} {{c0.items|join:n}} {{c0.nope}}", r)).toBe("3525.95 x, y (missing)");
  });
});

describe("pricing", () => {
  it("prices tokens per million and refuses to guess unknown models", () => {
    const pricing = loadPricing();
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const p = pricing["claude-haiku-5-5"]!;
    expect(costUsd(pricing, "claude-haiku-5-5", usage)).toBeCloseTo(p.input + p.output, 10);
    expect(costUsd(pricing, "some-unknown-model", usage)).toBeNull();
  });
});
