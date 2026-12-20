# Skill Evaluation & Benchmarking Guide

This guide details the evaluation process for universal skills, inspired by Claude Code's iterative evaluation methodology.

---

## 1. Why Evaluate Skills?

A skill's instructions might seem clear to a human author, but LLMs can:
- **Under-trigger**: The skill never loads because the description misses common user keywords.
- **Over-trigger**: The skill loads on unrelated queries, polluting context.
- **Fail Determinism**: The LLM deviates from instructions or misses subtle format constraints.

Use `evals/evals.json` and `eval.py` to screen trigger wording and verify observable task outputs. The trigger checker uses lexical overlap and skill-name checks; it does not invoke an agent or measure real activation rates. Interpret reported trigger and avoidance percentages as heuristic screening metrics, not empirical activation rates. For activation, compare baseline and revised instructions using the same model, harness, prompts, and starting state; include intended tasks, adjacent negative cases, and scenarios where complementary optional skills are absent.

---

## 2. Schema of `evals/evals.json`

```json
{
  "skill_name": "example-skill",
  "triggers": {
    "positive": [
      "Help me export this dashboard to a PDF",
      "Run the pdf export workflow"
    ],
    "negative": [
      "Help me build a React component",
      "How do I sort a list in Python?"
    ]
  },
  "evals": [
    {
      "id": "eval-1",
      "name": "basic-export-pdf",
      "prompt": "Convert the current quarterly report into a PDF report at ./dist/report.pdf",
      "expected_output": "PDF file generated with all headers intact",
      "assertions": [
        {
          "id": "pdf-exists",
          "type": "file_exists",
          "path": "dist/report.pdf",
          "description": "Output PDF file must exist"
        },
        {
          "id": "valid-header",
          "type": "file_contains",
          "path": "dist/report.pdf",
          "pattern": "%PDF-1.",
          "description": "File must be a valid PDF binary"
        }
      ]
    }
  ]
}
```

---

## 3. Supported Assertion Types

| Assertion Type | Parameters | Description |
| :--- | :--- | :--- |
| `file_exists` | `path: string` | Checks if the specified file or directory was generated. |
| `file_not_exists` | `path: string` | Asserts that a temporary or prohibited file was cleaned up. |
| `file_contains` | `path: string, pattern: string, regex?: bool` | Asserts that the file contains expected text or matches a regex pattern. |
| `json_valid` | `path: string, required_keys?: list` | Asserts that a generated file parses as valid JSON with required keys. |
| `command_exit_code` | `command: string, expected_code?: int` | Executes a shell verification script and checks the exit code. |

---

## 4. The 3-Step Iterative Eval Workflow

### Step 1: Draft Test Prompts
Come up with 2–3 realistic user prompts representing common tasks the skill is meant to solve.

### Step 2: Run Baseline vs. With-Skill Execution
- Run the prompt **Without Skill** (or with old version) and save output to `workspace/without_skill/`.
- Run the prompt **With Skill** and save output to `workspace/with_skill/`.

### Step 3: Run `eval.py` & Refine
```bash
python3 scripts/eval.py /path/to/skill --target-dir workspace/with_skill/
```
If assertions fail:
- Update instructions in `SKILL.md` to clarify ambiguous edge cases.
- Offload tricky commands to deterministic helper scripts in `scripts/`.
- Re-run `eval.py` until all assertions pass.
