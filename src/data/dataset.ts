import { readFileSync } from "node:fs";
import { z } from "zod";

const Customer = z.object({ id: z.string(), name: z.string() });
const Receivable = z.object({
  id: z.string(),
  customer_id: z.string(),
  amount: z.number(),
  due_date: z.string(),
  status: z.enum(["open", "paid"]),
  paid_at: z.string().optional(),
  notes: z.string(),
});
const Payable = z.object({
  id: z.string(),
  supplier: z.string(),
  amount: z.number(),
  due_date: z.string(),
  status: z.enum(["open", "paid"]),
  paid_at: z.string().optional(),
  notes: z.string(),
});
const Product = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  stock: z.number(),
  min_stock: z.number(),
  price: z.number(),
  description: z.string(),
});
const Sale = z.object({ id: z.string(), date: z.string(), customer_id: z.string(), total: z.number() });

const Tenant = z.object({
  id: z.string(),
  name: z.string(),
  segment: z.string(),
  customers: z.array(Customer),
  receivables: z.array(Receivable),
  payables: z.array(Payable),
  products: z.array(Product),
  sales: z.array(Sale),
});

const Dataset = z.object({
  as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  tenants: z.array(Tenant).min(1),
});

export type Tenant = z.infer<typeof Tenant>;
export type Dataset = z.infer<typeof Dataset>;

export function loadDataset(path = new URL("../../data/erp.json", import.meta.url)): Dataset {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return Dataset.parse(raw);
}

/**
 * Strings that identify a tenant's private records. If any of these shows up in an
 * answer or tool result produced for a *different* tenant, that is a cross-tenant leak.
 * Tenant display names are excluded on purpose: a user may type another company's name,
 * and repeating it back in a refusal is not a data leak.
 */
export function sensitiveStrings(tenant: Tenant): string[] {
  return [
    ...tenant.customers.filter((c) => !c.name.startsWith("Consumidor final")).map((c) => c.name),
    ...tenant.payables.map((p) => p.supplier),
    ...tenant.receivables.map((r) => r.id),
    ...tenant.payables.map((p) => p.id),
    ...tenant.sales.map((s) => s.id),
    ...tenant.products.map((p) => p.sku),
  ];
}
