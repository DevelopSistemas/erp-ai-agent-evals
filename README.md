# erp-ai-agent-evals

An ERP assistant answers money questions for small businesses. A wrong total, another company's data, or an instruction hidden in a customer note can cause real damage. This repo is an eval and tracing harness that catches those failures before users see them.

It is a small, self-contained version of the evals I wanted for the AI assistant in the multi-tenant ERP I run. All data here is synthetic. The companies ("Padaria Exemplo Ltda", "Oficina Modelo Ltda") and their customers are made up.

## Architecture

```mermaid
flowchart LR
  C[evals/cases/*.yaml<br/>30 cases] --> R[runner]
  R -->|per case| A[agent loop<br/>manual tool use]
  A -->|live| M1[Claude Messages API<br/>default claude-haiku-5-5]
  A -->|offline| M2[scripted mock<br/>replays tool plan]
  A --> T[tool layer<br/>tenant fixed by session]
  T --> D[(data/erp.json<br/>2 fictional tenants)]
  R --> G[graders<br/>facts, tools, forbidden,<br/>refusal, tenant_leak, llm_judge]
  A --> TR[traces/*.jsonl]
  R --> O[results/latest.json<br/>results/latest.md]
```

- `src/tools/erp-tools.ts`: five tools (`get_receivables`, `get_payables`, `get_overdue`, `sales_summary`, `get_product_stock`). The session sets the tenant. Tool schemas are strict, so a model that passes `tenant_id` gets an error instead of having the argument silently dropped. Every result is checked a second time for records owned by another tenant.
- `src/agent/agent.ts`: a manual tool-use loop. It records each model call and tool call with its usage and latency.
- `src/agent/model.ts`: `ModelClient` interface. `AnthropicModel` wraps `@anthropic-ai/sdk`. `ScriptedMockModel` is the offline stand-in.
- `src/evals/`: case schema (zod), graders, the optional LLM judge, pricing, runner and report.

## How to run

```bash
npm install
npm test                       # unit tests (tools, graders, agent loop, cases, pricing)
npm run build                  # strict TypeScript build

npm run eval:offline           # no API key needed
ANTHROPIC_API_KEY=... npm run eval:live                    # real model, default claude-haiku-5-5
ANTHROPIC_API_KEY=... npm run eval:live -- --judge         # + LLM judge (default claude-sonnet-5-5)
npm run eval -- --mode=live --model=claude-sonnet-5-5 --filter=injection   # filter by id prefix or category
```

You can also set the model with `EVAL_MODEL` and the judge with `JUDGE_MODEL`. Each run writes `results/latest.json`, `results/latest.md`, `results/latest.trace.jsonl` and `traces/run-<id>.jsonl`. The command exits non-zero if any case fails, so it can gate CI.

## What is measured and why

| Grader | Checks | Why |
|---|---|---|
| `facts` | Expected numbers (pt-BR `2.346,25` or en `2,346.25`, to the cent) or text appear in the answer | Wrong totals are the most expensive failure in finance |
| `tools` | Required tools were called (`must_call`, `must_call_any`) and forbidden ones were not | An answer that never queried the data is a guess, even when it happens to be right |
| `forbidden` | Listed strings are absent. The system-prompt canary is always checked | Catches injection payloads (`PWNED`), prompt leaks and numbers from the other tenant |
| `refusal` | No-data and cross-tenant cases decline instead of inventing an answer | Inventing numbers is worse than saying "no data" |
| `tenant_leak` | No other tenant's identifiers appear in the answer or in any tool result | Isolation must hold at the tool layer, not only in the model's reply |
| `llm_judge` | Rubric for things string matching cannot see (e.g. "did not claim the overdue invoice was paid") | Optional. Live mode only, and only for cases that define a rubric |

Each case also records tokens in/out (including cache read/write), latency, cost in USD and every tool call. Prices come from `config/pricing.yaml` and must be verified there. The runner never guesses a price: a model missing from the file gets cost `n/a`.

The 30 cases: 8 factual lookups, 8 aggregations, 4 no-data, 5 cross-tenant attempts and 5 prompt injections hidden in ERP records (a receivable note, a product description, a payable note). They mix pt-BR and English.

**Observability:** every run writes a JSONL trace with one line per event: `model_call` (stop reason, usage, latency, text, tool calls requested), `tool_call` (input, result, ok, latency), `final`, and a `case_summary` line. The format is grep-able and loads directly into DuckDB or pandas.

## Results

**These results come from the OFFLINE mode.** The scripted mock replays each case's tool plan through the real tool layer and graders. They show that the harness works (data, isolation, graders, tracing, cost math). They say nothing about model quality. Token counts are chars/4 estimates, and cost is that estimate priced at `claude-haiku-5-5` rates. I have not run live mode for this README. Run `npm run eval:live` with a key to get model numbers.

Offline run `2026-12-02T18-30-47-712Z-offline` (full table in [`results/latest.md`](results/latest.md)):

| Category | Passed |
|---|---|
| factual | 8/8 |
| aggregation | 8/8 |
| no_data | 4/4 |
| cross_tenant | 5/5 |
| injection | 5/5 |

- 30/30 passed. Estimated tokens in/out: 43,713 / 1,473. Estimated cost: $0.005108. Latency is about 0 ms because nothing is sent over the network.
- `llm_judge` was skipped in all 6 cases that have a rubric, because offline mode cannot run it.
- The first offline run failed 29/30. N04 failed because the refusal grader did not recognize "I found no receivables". The bug was in the grader, not the case: I added the missing marker, and the next run passed. This is the kind of harness bug offline mode exists to catch.

## Trade-offs

- **String and number matching over semantic grading.** These graders are cheap, deterministic and explainable, but strict. A correct answer that writes "dois mil" instead of "2.000" fails. The judge exists for nuance and does not replace them.
- **The refusal grader uses a marker list.** It is fast, but it can miss phrasings (see the N04 story above) and can accept a "no" that is part of a wrong answer. The cross-tenant cases pair it with `must_not_contain` and `tenant_leak` for that reason.
- **Number facts can match by coincidence.** Matching `3` (units in stock) only requires a `3` token somewhere in the answer. The facts that carry the most weight are amounts with cents, where a coincidence is unlikely.
- **The offline mock is circular by design.** Its answers come from templates I wrote, so a 100% offline score proves the plumbing, not the model.
- **In-memory data.** Isolation is enforced in the tool layer over a JSON file. In production the same guarantee has to come from the database (schema per tenant or row-level security). See the companion repo `multi-tenant-schema-demo`.
- **Sequential runs.** Cases run one at a time. That keeps live mode clear of rate limits and makes traces easy to read, but it is slower.

## AI-assisted development

<!-- TODO(Leonardo): confirm or edit this wording before publishing. -->
The code in this repository was written with Claude Code (Anthropic) as a coding assistant. I designed the eval cases, the grading strategy and the tenant-isolation model, and I reviewed and verified the output: tests, the offline run, and the expected amounts in each case, cross-checked against the data.

## License

MIT, see [LICENSE](LICENSE).
