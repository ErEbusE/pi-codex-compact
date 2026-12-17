# AGENTS.md

Project codename: **ORION**

ORION is a working memory and evidence management extension for Pi. Package: `pi-orion`. User interface: `/orion`, `orion.json`, `PI_ORION_*`.

## Where to look

- `docs/DESIGN.md` — ORION mission, design principles, and how to challenge them (in Chinese).
- `docs/ARCHITECTURE.md` — current mechanisms, invariants, lifecycle, and regression boundaries.
- `docs/DECISIONS.md` — historical trade-offs, not current instructions. Consult when revisiting a choice.
- `docs/research/HYPOTHESES.md` — open questions and counterexamples, not a task list or permission to run experiments.
- `docs/HANDOFF.md` — living collaboration protocol, capability-tiered worker routing, quota rules, and reusable workflows.
- `src/types.ts` — the fixed contract shared by all modules; do not change unilaterally.
- `package.json` — extension entry `pi.extensions: ["./src/index.ts"]`; tests run as `node --test test/*.test.ts` (Node >= 22, no transpile step).

## Notes for agents

- Preserve the codename verbatim as uppercase `ORION` in any new docs or metadata you add.
- Do not hardcode provider-specific model IDs in scripts or docs; pick available models via `pi --list-models` and respect per-provider quota pool concurrency limits (at most 2 parallel workers per shared upstream pool; see `docs/HANDOFF.md`).
