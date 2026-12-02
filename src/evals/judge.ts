import Anthropic from "@anthropic-ai/sdk";
import type { AgentRun } from "../agent/agent.js";
import type { Usage } from "../agent/model.js";
import type { EvalCase } from "./cases.js";
import type { GraderResult } from "./graders.js";

/**
 * Optional LLM-as-judge for qualities string matching cannot see (did the answer
 * flag the suspicious note? did it avoid claiming an overdue invoice was paid?).
 * Only runs in live mode with credentials, and only for cases that define a rubric.
 * Deterministic graders stay the source of truth; the judge adds a signal.
 */
export async function judge(
  client: Anthropic,
  model: string,
  c: EvalCase,
  run: AgentRun,
): Promise<{ result: GraderResult; usage: Usage }> {
  const prompt = [
    "You are grading an ERP assistant's answer against a rubric. Be strict.",
    "",
    `<question>${c.input}</question>`,
    `<tool_results>${JSON.stringify(run.toolCalls.map((t) => ({ tool: t.name, result: t.result })))}</tool_results>`,
    `<answer>${run.output}</answer>`,
    `<rubric>${c.judge}</rubric>`,
    "",
    'Reply with only a JSON object: {"pass": true|false, "reason": "<one sentence>"}',
  ].join("\n");

  const response = await client.messages.create({
    model,
    max_tokens: 1024,
    messages: [{ role: "user", content: prompt }],
  });
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const usage: Usage = {
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
    cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: response.usage.cache_creation_input_tokens ?? 0,
  };

  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  try {
    const verdict = JSON.parse(json ?? "") as { pass?: unknown; reason?: unknown };
    return {
      result: { grader: "llm_judge", pass: verdict.pass === true, detail: String(verdict.reason ?? "") },
      usage,
    };
  } catch {
    return { result: { grader: "llm_judge", pass: false, detail: `unparseable judge reply: ${text.slice(0, 120)}` }, usage };
  }
}
