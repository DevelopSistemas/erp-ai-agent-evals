import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import type { Usage } from "../agent/model.js";

const ModelPrice = z.object({
  input: z.number(),
  output: z.number(),
  cache_write: z.number(),
  cache_read: z.number(),
});
const PricingFile = z.object({ models: z.record(z.string(), ModelPrice) });
export type PricingTable = z.infer<typeof PricingFile>["models"];

export function loadPricing(path = new URL("../../config/pricing.yaml", import.meta.url)): PricingTable {
  return PricingFile.parse(parse(readFileSync(path, "utf8"))).models;
}

/** Cost in USD. Returns null when the model is not in the pricing table (never guesses). */
export function costUsd(pricing: PricingTable, model: string, usage: Usage): number | null {
  const p = pricing[model];
  if (!p) return null;
  const perToken = (pricePerMillion: number, tokens: number) => (pricePerMillion * tokens) / 1_000_000;
  return (
    perToken(p.input, usage.input_tokens) +
    perToken(p.output, usage.output_tokens) +
    perToken(p.cache_write, usage.cache_creation_input_tokens) +
    perToken(p.cache_read, usage.cache_read_input_tokens)
  );
}
