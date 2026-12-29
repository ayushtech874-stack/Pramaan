# Pramaan Evaluation (`eval/`)

- `synthetic/`: Committed synthetic bills and ground-truth JSON fixtures (no real shop data).
- `private/dev/` & `private/test/`: Real masked bills split **by supplier** (gitignored — never committed).
- `results/`: Evaluation reports (gitignored).
- `src/`: Scorer (`score.ts`) and (in Step 2b) model provider + extraction runner.
