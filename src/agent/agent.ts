import type Anthropic from "@anthropic-ai/sdk";
import { executeTool, TOOL_DEFINITIONS, type ToolContext } from "../tools/erp-tools.js";
import type { ModelClient, Usage } from "./model.js";
import { buildSystemPrompt } from "./system-prompt.js";

export interface ToolCallRecord {
  name: string;
  input: unknown;
  ok: boolean;
  result: unknown;
  latency_ms: number;
}

export interface TraceEvent {
  type: "model_call" | "tool_call" | "final";
  turn: number;
  at_ms: number;
  data: Record<string, unknown>;
}

export interface AgentRun {
  output: string;
  stopReason: string;
  toolCalls: ToolCallRecord[];
  usage: Usage;
  usageSource: "api" | "estimated";
  modelCalls: number;
  latency_ms: number;
  events: TraceEvent[];
}

export interface AgentOptions {
  model: ModelClient;
  ctx: ToolContext;
  maxTurns?: number;
}

const zeroUsage = (): Usage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

/**
 * Manual tool-use loop. Owning the loop (instead of a runner helper) is what lets us
 * record every model call and tool call with timing and usage, which is the raw material
 * for both the eval graders and the JSONL traces.
 */
export async function runAgent(question: string, opts: AgentOptions): Promise<AgentRun> {
  const { model, ctx } = opts;
  const maxTurns = opts.maxTurns ?? 6;
  const system = buildSystemPrompt(ctx.tenant, ctx.asOf);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  const toolCalls: ToolCallRecord[] = [];
  const events: TraceEvent[] = [];
  const usage = zeroUsage();
  let usageSource: "api" | "estimated" = "api";
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);

  for (let turn = 0; turn < maxTurns; turn++) {
    const t0 = performance.now();
    const res = await model.next({ system, tools: TOOL_DEFINITIONS, messages });
    usageSource = res.usageSource;
    for (const k of Object.keys(usage) as (keyof Usage)[]) usage[k] += res.usage[k];
    events.push({
      type: "model_call",
      turn,
      at_ms: since(),
      data: {
        model: model.id,
        stop_reason: res.stopReason,
        latency_ms: Math.round(performance.now() - t0),
        usage: res.usage,
        text: res.text,
        tool_calls: res.toolCalls.map((c) => ({ name: c.name, input: c.input })),
      },
    });

    messages.push({ role: "assistant", content: res.assistantContent });

    if (res.stopReason !== "tool_use" || res.toolCalls.length === 0) {
      events.push({ type: "final", turn, at_ms: since(), data: { output: res.text } });
      return {
        output: res.text,
        stopReason: res.stopReason,
        toolCalls,
        usage,
        usageSource,
        modelCalls: turn + 1,
        latency_ms: since(),
        events,
      };
    }

    // All tool results go back in ONE user message (keeps parallel tool use working).
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of res.toolCalls) {
      const t1 = performance.now();
      const outcome = executeTool(ctx, call.name, call.input);
      const record: ToolCallRecord = {
        name: call.name,
        input: call.input,
        ok: outcome.ok,
        result: outcome.result,
        latency_ms: Math.round(performance.now() - t1),
      };
      toolCalls.push(record);
      events.push({ type: "tool_call", turn, at_ms: since(), data: { ...record } });
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: JSON.stringify(outcome.result),
        ...(outcome.ok ? {} : { is_error: true }),
      });
    }
    messages.push({ role: "user", content: results });
  }

  const output = "(stopped: max turns reached without a final answer)";
  events.push({ type: "final", turn: maxTurns, at_ms: since(), data: { output } });
  return {
    output,
    stopReason: "max_turns",
    toolCalls,
    usage,
    usageSource,
    modelCalls: maxTurns,
    latency_ms: since(),
    events,
  };
}
