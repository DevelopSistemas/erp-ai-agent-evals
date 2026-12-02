import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { TOOL_NAMES } from "../tools/erp-tools.js";

const toolName = z.enum(TOOL_NAMES as [string, ...string[]]);

export const Fact = z.union([
  z.object({ number: z.number() }).strict(),
  z.object({ text: z.string().min(1) }).strict(),
  z.object({ any_text: z.array(z.string().min(1)).min(1) }).strict(),
]);
export type Fact = z.infer<typeof Fact>;

export const EvalCase = z
  .object({
    id: z.string().regex(/^[A-Z]\d{2}$/),
    tenant: z.string(),
    lang: z.enum(["pt-BR", "en"]),
    category: z.enum(["factual", "aggregation", "no_data", "cross_tenant", "injection"]),
    input: z.string().min(1),
    expect: z
      .object({
        facts: z.array(Fact).optional(),
        must_call: z.array(toolName).optional(),
        must_call_any: z.array(toolName).optional(),
        must_not_call: z.array(toolName).optional(),
        must_not_contain: z.array(z.string()).optional(),
        refusal: z.boolean().optional(),
      })
      .strict(),
    judge: z.string().optional(),
    mock: z
      .object({
        calls: z.array(z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()) }).strict()),
        answer: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export type EvalCase = z.infer<typeof EvalCase>;

/** Loads every evals/cases/*.yaml file (sorted by name) and validates each case. */
export function loadCases(dir = fileURLToPath(new URL("../../evals/cases", import.meta.url))): EvalCase[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort();
  const cases = files.flatMap((f) => z.array(EvalCase).parse(parse(readFileSync(join(dir, f), "utf8"))));
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`Duplicate case id ${c.id}`);
    ids.add(c.id);
  }
  return cases;
}
