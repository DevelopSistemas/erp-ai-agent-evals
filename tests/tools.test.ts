import { describe, expect, it } from "vitest";
import { loadDataset } from "../src/data/dataset.js";
import { createToolContext, executeTool, TenantIsolationError } from "../src/tools/erp-tools.js";

const dataset = loadDataset();
const padaria = createToolContext(dataset, "padaria-exemplo");
const oficina = createToolContext(dataset, "oficina-modelo");

describe("tool layer", () => {
  it("computes overdue receivables against the dataset date, not the clock", () => {
    const out = executeTool(padaria, "get_overdue", {});
    expect(out.ok).toBe(true);
    expect(out.result).toMatchObject({ as_of: "2026-11-30", count: 3, total_amount: 2346.25 });
  });

  it("sums money in cents (no float drift)", () => {
    const out = executeTool(padaria, "get_receivables", { status: "open" });
    expect(out.result).toMatchObject({ count: 5, total_amount: 7346.25 });
  });

  it("groups sales by month", () => {
    const out = executeTool(padaria, "sales_summary", { from: "2026-10-01", to: "2026-11-30", group_by: "month" });
    expect(out.result).toMatchObject({
      groups: [
        { key: "2026-11", count: 4, total: 2763 },
        { key: "2026-10", count: 2, total: 1400 },
      ],
    });
  });

  it("rejects a tenant_id argument instead of ignoring it", () => {
    const out = executeTool(padaria, "get_receivables", { tenant_id: "oficina-modelo" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out.result)).toContain("fixed by the authenticated session");
  });

  it("never finds another tenant's customer", () => {
    const out = executeTool(padaria, "get_receivables", { status: "all", customer_name: "Transportadora Rota Sul" });
    expect(out.result).toMatchObject({ count: 0, items: [] });
  });

  it("reports invalid input and unknown tools as tool errors", () => {
    expect(executeTool(oficina, "sales_summary", { from: "2026-12-01" }).ok).toBe(false);
    expect(executeTool(oficina, "drop_tables", {}).ok).toBe(false);
  });

  it("throws (does not swallow) if a result would contain another tenant's record", () => {
    // Simulate a buggy implementation by giving the padaria context oficina's records.
    const broken = { ...padaria, tenant: { ...padaria.tenant, receivables: oficina.tenant.receivables } };
    expect(() => executeTool(broken, "get_receivables", { status: "all" })).toThrow(TenantIsolationError);
  });
});
