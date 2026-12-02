import type Anthropic from "@anthropic-ai/sdk";
import type { ModelClient, ModelRequest, ModelTurn } from "./model.js";

/**
 * Offline stand-in for the model.
 *
 * It replays a deterministic plan written next to each eval case: call these tools with
 * these inputs, then answer with this template filled from the tool results it received.
 * Tool calls go through the REAL tool layer and the answer goes through the REAL graders,
 * so an offline run tests the harness (data, tools, isolation, graders, tracing, cost
 * accounting). It says nothing about how well a real model behaves.
 */

export interface MockPlan {
  calls: { tool: string; input: Record<string, unknown> }[];
  answer: string;
}

const estimateTokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

export class ScriptedMockModel implements ModelClient {
  readonly id = "offline-scripted-mock";

  constructor(private readonly plan: MockPlan) {}

  async next(req: ModelRequest): Promise<ModelTurn> {
    const toolResults = collectToolResults(req.messages);
    const alreadyCalled = toolResults.length > 0;

    let content: Anthropic.ContentBlockParam[];
    let stopReason: string;
    if (!alreadyCalled && this.plan.calls.length > 0) {
      content = this.plan.calls.map((c, i) => ({
        type: "tool_use" as const,
        id: `mock_call_${i}`,
        name: c.tool,
        input: c.input,
      }));
      stopReason = "tool_use";
    } else {
      content = [{ type: "text", text: renderTemplate(this.plan.answer, toolResults) }];
      stopReason = "end_turn";
    }

    const toolCalls = content.flatMap((b) =>
      b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : [],
    );
    const text = content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

    return {
      assistantContent: content,
      text,
      toolCalls,
      stopReason,
      usage: {
        input_tokens: estimateTokens(req),
        output_tokens: estimateTokens(content),
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      usageSource: "estimated",
    };
  }
}

/** Parsed tool results from the most recent user turn, in call order. */
function collectToolResults(messages: Anthropic.MessageParam[]): unknown[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user" || typeof last.content === "string") return [];
  return last.content.flatMap((b) => {
    if (b.type !== "tool_result") return [];
    const raw = typeof b.content === "string" ? b.content : "";
    try {
      return [JSON.parse(raw) as unknown];
    } catch {
      return [raw];
    }
  });
}

const brl = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function getPath(root: unknown, path: string[]): unknown {
  let cur: unknown = root;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/**
 * Minimal template language for mock answers:
 *   {{c0.total_amount|brl}}            value of a path in the result of planned call 0
 *   {{c1.items.0.name}}                array index in a path
 *   {{c0.items|join:counterparty}}     join a field across an array
 *   {{diff(c0.total_amount, c1.total_amount)|brl}}   difference of two numeric paths
 */
export function renderTemplate(template: string, results: unknown[]): string {
  const resolve = (ref: string): unknown => {
    const m = /^c(\d+)\.(.+)$/.exec(ref.trim());
    return m ? getPath(results[Number(m[1])], m[2]!.split(".")) : undefined;
  };
  return template.replace(/\{\{\s*([^}|]+?)\s*(?:\|\s*([^}]+?)\s*)?\}\}/g, (_m, expr: string, filter?: string) => {
    let value: unknown;
    const diff = /^diff\(([^,]+),([^)]+)\)$/.exec(expr.trim());
    if (diff) {
      const a = resolve(diff[1]!);
      const b = resolve(diff[2]!);
      value = typeof a === "number" && typeof b === "number" ? (Math.round(a * 100) - Math.round(b * 100)) / 100 : undefined;
    } else {
      value = resolve(expr);
    }
    if (value === undefined) return "(missing)";
    const [fname, farg] = String(filter ?? "").split(":");
    switch (fname) {
      case "brl":
        return `R$ ${brl.format(Number(value))}`;
      case "money":
        return Number(value).toFixed(2);
      case "join":
        return Array.isArray(value)
          ? value.map((v) => String(farg ? getPath(v, farg.split(".")) : v)).join(", ")
          : String(value);
      default:
        return typeof value === "object" ? JSON.stringify(value) : String(value);
    }
  });
}
