# AGENTS.md

Project codename: **ORION**

"ORION" is the codename of this repository, `pi-codex-compact`.

## Where to look

- `docs/DESIGN.md` — technical design (in Chinese): cache-friendly same-prefix summarization, async/boundary compaction, triggers, hybrid retention.
- `docs/HANDOFF.md` — living collaboration protocol, capability-tiered worker routing, quota rules, and reusable workflows.
- `src/types.ts` — the fixed contract shared by all modules; do not change unilaterally.
- `package.json` — extension entry `pi.extensions: ["./src/index.ts"]`; tests run as `node --test test/*.test.ts` (Node >= 22, no transpile step).

## Notes for agents

- Preserve the codename verbatim as uppercase `ORION` in any new docs or metadata you add.
- Do not hardcode provider-specific model IDs in scripts or docs; pick available models via `pi --list-models` and respect per-provider quota pool concurrency limits (at most 2 parallel workers per shared upstream pool; see `docs/HANDOFF.md`).
