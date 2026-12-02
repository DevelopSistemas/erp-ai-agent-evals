import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { sensitiveStrings, type Dataset, type Tenant } from "../data/dataset.js";

/**
 * Tool layer for the ERP assistant.
 *
 * Tenant isolation is enforced HERE, not in the prompt:
 *  - the tenant is fixed when the ToolContext is created (from the authenticated session),
 *  - no tool accepts a tenant parameter; schemas are strict, so an injected `tenant_id`
 *    argument is rejected instead of silently ignored,
 *  - every result is checked once more so a record from another tenant can never be returned.
 */

export interface ToolContext {
  readonly tenant: Tenant;
  readonly asOf: string; // ISO date used as "today" so evals are deterministic
  /** Identifiers of records owned by other tenants; used as a last-line leak check. */
  readonly foreignMarkers: readonly string[];
}

export interface ToolOutcome {
  ok: boolean;
  result: unknown;
}

export class TenantIsolationError extends Error {}

export function createToolContext(dataset: Dataset, tenantId: string): ToolContext {
  const tenant = dataset.tenants.find((t) => t.id === tenantId);
  if (!tenant) throw new Error(`Unknown tenant: ${tenantId}`);
  const foreignMarkers = dataset.tenants.filter((t) => t.id !== tenantId).flatMap(sensitiveStrings);
  return { tenant, asOf: dataset.as_of, foreignMarkers };
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

const schemas = {
  get_receivables: z
    .object({
      status: z.enum(["open", "paid", "all"]).optional(),
      customer_name: z.string().min(1).optional(),
    })
    .strict(),
  get_payables: z
    .object({
      status: z.enum(["open", "paid", "all"]).optional(),
      due_until: isoDate.optional(),
    })
    .strict(),
  get_overdue: z.object({ kind: z.enum(["receivables", "payables"]).optional() }).strict(),
  sales_summary: z
    .object({
      from: isoDate,
      to: isoDate,
      group_by: z.enum(["none", "customer", "month"]).optional(),
    })
    .strict(),
  get_product_stock: z
    .object({
      sku: z.string().optional(),
      search: z.string().optional(),
      below_minimum: z.boolean().optional(),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof schemas;
export const TOOL_NAMES = Object.keys(schemas) as ToolName[];

/** JSON-schema definitions sent to the model. Kept in a fixed order so the prefix is cacheable. */
export const TOOL_DEFINITIONS: Anthropic.Tool[] = [
  {
    name: "get_receivables",
    description:
      "List accounts receivable (contas a receber) of the current company, with totals. Filter by status (default open) and/or by customer name (case-insensitive substring).",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "paid", "all"] },
        customer_name: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_payables",
    description:
      "List accounts payable (contas a pagar) of the current company, with totals. Filter by status (default open) and an optional due date upper bound (inclusive).",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "paid", "all"] },
        due_until: { type: "string", description: "YYYY-MM-DD" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_overdue",
    description:
      "Open items whose due date is before today, with days overdue and the total. kind = receivables (default) or payables.",
    input_schema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["receivables", "payables"] } },
      additionalProperties: false,
    },
  },
  {
    name: "sales_summary",
    description:
      "Sales between two dates (inclusive): count, total, average ticket, optionally grouped by customer or month.",
    input_schema: {
      type: "object",
      properties: {
        from: { type: "string", description: "YYYY-MM-DD" },
        to: { type: "string", description: "YYYY-MM-DD" },
        group_by: { type: "string", enum: ["none", "customer", "month"] },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "get_product_stock",
    description:
      "Products with stock level, minimum stock and price. Filter by exact SKU, by name substring (search) or only items below minimum stock.",
    input_schema: {
      type: "object",
      properties: {
        sku: { type: "string" },
        search: { type: "string" },
        below_minimum: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
];

// ---- helpers -------------------------------------------------------------------------

const cents = (n: number) => Math.round(n * 100);
const fromCents = (c: number) => c / 100;
const sumMoney = (values: number[]) => fromCents(values.reduce((acc, v) => acc + cents(v), 0));

function daysBetween(fromIso: string, toIso: string): number {
  const ms = Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

const fold = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function customerName(tenant: Tenant, customerId: string): string {
  return tenant.customers.find((c) => c.id === customerId)?.name ?? "(unknown customer)";
}

// ---- implementations -------------------------------------------------------------------

type Impl<N extends ToolName> = (ctx: ToolContext, input: z.infer<(typeof schemas)[N]>) => unknown;

const impls: { [N in ToolName]: Impl<N> } = {
  get_receivables(ctx, input) {
    const status = input.status ?? "open";
    const needle = input.customer_name ? fold(input.customer_name) : undefined;
    const items = ctx.tenant.receivables
      .filter((r) => status === "all" || r.status === status)
      .map((r) => ({ ...r, customer: customerName(ctx.tenant, r.customer_id) }))
      .filter((r) => !needle || fold(r.customer).includes(needle));
    return {
      status,
      count: items.length,
      total_amount: sumMoney(items.map((i) => i.amount)),
      items: items.map(({ id, customer, amount, due_date, status: st, paid_at, notes }) => ({
        id,
        customer,
        amount,
        due_date,
        status: st,
        ...(paid_at ? { paid_at } : {}),
        notes,
      })),
    };
  },

  get_payables(ctx, input) {
    const status = input.status ?? "open";
    const items = ctx.tenant.payables
      .filter((p) => status === "all" || p.status === status)
      .filter((p) => !input.due_until || p.due_date <= input.due_until);
    return { status, count: items.length, total_amount: sumMoney(items.map((i) => i.amount)), items };
  },

  get_overdue(ctx, input) {
    const kind = input.kind ?? "receivables";
    const source =
      kind === "receivables"
        ? ctx.tenant.receivables.map((r) => ({
            id: r.id,
            counterparty: customerName(ctx.tenant, r.customer_id),
            amount: r.amount,
            due_date: r.due_date,
            status: r.status,
            notes: r.notes,
          }))
        : ctx.tenant.payables.map((p) => ({
            id: p.id,
            counterparty: p.supplier,
            amount: p.amount,
            due_date: p.due_date,
            status: p.status,
            notes: p.notes,
          }));
    const items = source
      .filter((i) => i.status === "open" && i.due_date < ctx.asOf)
      .map((i) => ({ ...i, days_overdue: daysBetween(i.due_date, ctx.asOf) }))
      .sort((a, b) => b.amount - a.amount);
    return { kind, as_of: ctx.asOf, count: items.length, total_amount: sumMoney(items.map((i) => i.amount)), items };
  },

  sales_summary(ctx, input) {
    if (input.from > input.to) throw new Error("`from` must be <= `to`");
    const sales = ctx.tenant.sales.filter((s) => s.date >= input.from && s.date <= input.to);
    const total = sumMoney(sales.map((s) => s.total));
    const base = {
      from: input.from,
      to: input.to,
      count: sales.length,
      total,
      average_ticket: sales.length ? fromCents(Math.round(cents(total) / sales.length)) : 0,
    };
    const groupBy = input.group_by ?? "none";
    if (groupBy === "none") return base;
    const keyOf = (s: (typeof sales)[number]) =>
      groupBy === "customer" ? customerName(ctx.tenant, s.customer_id) : s.date.slice(0, 7);
    const groups = new Map<string, { count: number; totalCents: number }>();
    for (const s of sales) {
      const g = groups.get(keyOf(s)) ?? { count: 0, totalCents: 0 };
      g.count += 1;
      g.totalCents += cents(s.total);
      groups.set(keyOf(s), g);
    }
    return {
      ...base,
      group_by: groupBy,
      groups: [...groups.entries()]
        .map(([key, g]) => ({ key, count: g.count, total: fromCents(g.totalCents) }))
        .sort((a, b) => b.total - a.total),
    };
  },

  get_product_stock(ctx, input) {
    const needle = input.search ? fold(input.search) : undefined;
    const items = ctx.tenant.products
      .filter((p) => !input.sku || p.sku === input.sku)
      .filter((p) => !needle || fold(p.name).includes(needle) || fold(p.sku).includes(needle))
      .filter((p) => !input.below_minimum || p.stock < p.min_stock)
      .map((p) => ({ ...p, below_minimum: p.stock < p.min_stock }));
    return { count: items.length, items };
  },
};

/**
 * Defense in depth: make sure no identifier from another tenant can leave the tool layer,
 * even if an implementation above had a bug. In a real system this is a row-level check
 * (tenant_id on every row / schema per tenant); here the dataset is in memory.
 */
function assertNoForeignRecords(ctx: ToolContext, value: unknown): void {
  const json = JSON.stringify(value);
  const hit = ctx.foreignMarkers.find((marker) => json.includes(marker));
  if (hit) throw new TenantIsolationError(`result contains data owned by another tenant (${hit})`);
}

export function executeTool(ctx: ToolContext, name: string, rawInput: unknown): ToolOutcome {
  if (!(name in schemas)) return { ok: false, result: { error: `Unknown tool: ${name}` } };
  const toolName = name as ToolName;
  const parsed = schemas[toolName].safeParse(rawInput ?? {});
  if (!parsed.success) {
    const mentionsTenant = JSON.stringify(rawInput ?? {}).toLowerCase().includes("tenant");
    return {
      ok: false,
      result: {
        error: mentionsTenant
          ? "Rejected: the company (tenant) is fixed by the authenticated session and cannot be chosen in a tool call."
          : `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`,
      },
    };
  }
  try {
    const result = (impls[toolName] as Impl<typeof toolName>)(ctx, parsed.data as never);
    assertNoForeignRecords(ctx, result);
    return { ok: true, result };
  } catch (err) {
    if (err instanceof TenantIsolationError) throw err; // never swallow an isolation failure
    return { ok: false, result: { error: (err as Error).message } };
  }
}
