# Pramaan — Project Rules (`AGENTS.md`)

Follow these rules in every task without being reminded.

## PROJECT
- The product and website name is always **Pramaan**, spelled exactly like this.
- `docs/spec.md` (or `docs/Pramaan PRD, SRS, tech spec and build plan.pdf`) is the source of truth. If something is missing, unclear, or wrong, ask the user. Never invent requirements, APIs, or results.
- Ask before changing the stack, database schema, or scope.
- Keep the frontend simple for now.

## WORKING METHOD
- Work one phase at a time. Show a plan and wait for user approval before coding.
- Make small changes. Write tests, run them, and report the real output. Never say something works if you have not run it.
- Scope every database query by shop. Never commit secrets or real bills.
- `.env.example` holds placeholders only (never real keys, tokens, or passwords).
- Never enable billing or call a paid model or service.
- Free tier: send **synthetic** bills only. Code must refuse any file in `eval/private` or any ground truth with `source: "real"`.
- Skip `gpt-6-luna` for now; keep its adapter in code but disabled.
- After a phase is committed, never edit an applied migration; add a new numbered one instead. Never reset a database without asking the user first.
- Stop at the end of each phase and wait for the user.

## JOURNAL (mandatory: a task is not done until it is updated)
- Keep `docs/journal/` with an index (`docs/journal/index.md`) and one Markdown file per phase (`phase-0.md`, `phase-1.md`, etc.).
- Write in simple English for a student. For each change, explain:
  1. What was built and why
  2. The intuition
  3. How data and code flow (include a Mermaid diagram)
  4. Every new file and function, with important code explained block by block
  5. Why this tool or database, what the alternatives were, and when they would be better
  6. Errors we hit and how we fixed them
  7. Security and scaling points
  8. The full-stack concepts used
  9. Interview questions with answers
  10. 3 questions for the user to answer themselves
- Keep `docs/PROGRESS.md`: current phase, done, pending, decisions, and known problems. Read it at the start of every task and update it at the end.
- Keep `docs/CHECKLIST.md` with a checkbox for each phase and step, including user tasks (shop visits, sample bills, journal questions). Tick an item only when its tests or evidence exist, and update it at the end of every task.

## PHASES
0. Rules, journal, progress file
1. Repository, database, authentication, shop isolation
2. Extraction script and evaluation
3. Upload, storage, background jobs
4. Consistency checks, duplicates, review screen
5. Product matching and categories
6. History, spend reports, CSV export
7. Kirana pilot and fixes
8. Pharmacy
9. Hardware
10. Security review, deployment, demo, README

Items marked "do later" (including "Not in version 1" and "Part 6. After version 1" in the spec) are out of scope until the user asks.
