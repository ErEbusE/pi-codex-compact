# AGENTS.md

Project codename: **ORION**

"ORION" is the codename of this repository, `pi-codex-compact`.

## Where to look

- `docs/DESIGN.md` — technical design (in Chinese): cache-friendly same-prefix summarization, async/boundary compaction, triggers, hybrid retention.
- `docs/HANDOFF.md` — role split and worker dispatch order for the main session and executor models.
- `src/types.ts` — the fixed contract shared by all modules; do not change unilaterally.
- `package.json` — extension entry `pi.extensions: ["./src/index.ts"]`; tests run as `node --test test/*.test.ts` (Node >= 22, no transpile step).

## Notes for agents

- Preserve the codename verbatim as uppercase `ORION` in any new docs or metadata you add.
- Never parallelize the Google-backed workers (`neon`, `hydrogen`) — they share quota with the main session.
