---
description: Review the Blazor, DuckDB-WASM and encrypted OPFS workflow without changing code
disable-model-invocation: true
---

Carry out the following review and return the report in this conversation.

```text
Perform a read-only adversarial code review of the encrypted Parquet workflow.
Act as an independent reviewer deciding whether this implementation is ready
for its intended use. Challenge the implementation, the reference and the
tests. Try to disprove each important claim, then try to disprove your own
findings. Prioritize incorrect results, broken isolation, lost data and
reliability failures. Skip style preferences and speculative rewrites.

SCOPE

1. Identify the repositories, current revisions and report being reviewed.
   If my standalone Blazor WebAssembly application is available, review its
   integration with the existing SAP ABAP REST APIs. Use the supplied
   MaxRecursion/encrypted-opfs-duckdb repository as a read-only comparison.
   Both can contain a Blazor client. Identify the target by its SAP calls.
   If the reference is missing, review the target and note the comparison gap.
2. If only encrypted-opfs-duckdb is available, review that project end to end,
   including its .NET demo server and tests. Judge it against its stated demo
   guarantees. Separate any production adoption gaps from demo defects.
   Never imply you reviewed an unavailable SAP implementation.
3. Inspect local status, staged, unstaged and relevant untracked source files.
   Use a supplied review range if present. Follow the entire feature through
   unchanged callers, configuration and tests even when the diff is empty.
   Identify pre-existing issues separately when a baseline is available.

Keep both working trees unchanged. Do not implement fixes, install tools,
run Node.js or npm, contact live services, use real data, commit or push.
Use local source and synthetic fixtures only. Run existing offline tests
only if isolated from both working trees. Otherwise review the tests
statically and state what remains unverified. Never print secrets or rows.

TRACE THE IMPLEMENTATION

Start at the actual Razor report and follow the C# service, JS interop,
authenticated key and extract requests, OPFS file, DuckDB worker, query
results and session teardown. Map the target's equivalents even if renamed.

In the reference, read README.md and docs/blazor-integration.md for claims.
Check them against src/Client/Pages/Home.razor and
src/Client/wwwroot/js/duckdbOpfs.js. Inspect tests/browser/glue.spec.ts,
demo.spec.ts and disk.spec.ts for what their assertions actually prove.
Use .github/prompts/integrate-sap-encrypted-parquet.prompt.md for the
intended SAP integration and asset hashes. Treat it as review criteria only.
Do not execute its implementation instructions.

CHALLENGE THESE BEHAVIORS

1. Authorization and freshness. Trace both requests through the real auth
   path. A JS fetch does not inherit a Blazor HttpClient handler. What ties
   the key, extract, OPFS name and displayed results to the same principal,
   SAP system, client, tenant, filters and permission or data revision?
   A readable footer alone cannot prove freshness. Should an unchanged,
   current snapshot need a new key request but no file download on reload?
   Trace a permission change, key rotation and a failed key request.
   What prevents a stale result after a 401 or 403? If the SAP
   contract is absent, record that dependency without assuming its behavior.

2. Session lifetime. Trace serialized, openLedger, refreshLedger, query and
   terminate together with the UI callbacks. Consider a slow refresh, a
   queued query, then logout and sign-in as a different user before the old
   task completes. Which worker owns the key? Can a late callback restore
   old results? Check navigation, another tab, cancellation, file locks and
   retry. Distinguish disposal of a JS reference from worker termination.

3. File integrity and recovery. Walk stageExtract, replaceFromServer and
   bindView. Consider a split PARE header, truncated response, wrong key,
   quota failure, a locked file and a failed rebind after replacement.
   At each step identify the surviving file, active view, open handles and
   cleanup path. Check the move and writable-stream paths separately.
   LIMIT 0 validates the footer. What happens when a later query encounters
   a damaged page? Can the UI present stale or partial results as current?

4. Data handling. Trace the expected 32-byte key and encrypted extract from
   response to disposal. Check HTTP and service worker caching, OPFS writes,
   diagnostics, error reporting and any in-memory table. Only ciphertext
   should persist for this feature. Access to the live key by an authorized
   browser is a documented design limit. Check missing key delivery or an SAP
   response that supplies only JSON, CSV or plaintext Parquet.

5. Report correctness and cost. Trace amounts, currencies, nulls, dates,
   leading-zero identifiers and large integers through SQL, Arrow, JS and
   .NET. Compare totals against an independent expected result. Check filter
   binding, grouping, ordering and paging. Look for unnecessary downloads,
   whole-file buffers, unbounded results and repeated worker creation.
   Support performance claims with measurements or a concrete data path.

6. Delivery and maintainability. For the SAP client, verify that a clean
   checkout can publish with the .NET SDK alone. Check the local module,
   worker, engine and matching Parquet extension, their hashes, base paths
   and inclusion in publish output. The reference excludes generated assets
   from Git and allows two module hashes in its integration prompt. Do not
   apply the SAP client's no-Node requirement to the demo's build design.
   Identify duplicated state or logic only when it creates a concrete risk.

7. If reviewing the demo itself, trace src/Server/ParquetKeyEndpoints.cs,
   LedgerExtracts.cs and Ledger.cs alongside tests/Server.Tests. Check key
   version consistency, user scoping, simultaneous opens, failure recovery
   and temporary-file ownership. Do not mistake demo routes for SAP APIs.

REPORT

Lead with a verdict of Block, Ready with caveats, Ready, or Insufficient
evidence. Name the reviewed target and the strongest reason for the verdict.
Use Insufficient evidence if a critical path cannot be assessed and there
is no confirmed blocker. An empty findings list alone cannot justify Ready.

List confirmed findings in descending impact. For each give severity,
a short title, repository-relative file and line references, the violated
guarantee, a minimal synthetic event sequence, expected and actual behavior,
user impact, the smallest corrective change and a regression test with a
specific assertion. Label evidence as observed in a test or traced in code.
Check callers, guards and existing tests for counterevidence before retaining
a finding. Merge duplicate symptoms under their root cause. Keep SAP client
recommendations within the standalone WebAssembly architecture. Report any
required backend guarantee as a dependency.

Separate open questions, external SAP assumptions and coverage gaps from
confirmed defects. List the checks actually run, results and skipped checks.
If nothing is confirmed, say so. Never invent findings to meet a quota.
End after the review. Do not modify the application.
```
