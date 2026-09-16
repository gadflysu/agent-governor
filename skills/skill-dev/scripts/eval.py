#!/usr/bin/env python3
"""
Zero-dependency Evaluation and Benchmark Engine for Universal Agent Skills.
Supports trigger accuracy testing, automated assertion verification, and A/B benchmark reporting.
Inspired by Claude Code's skill evaluation workflows.
"""

import os
import re
import sys
import json
import time
import argparse
import subprocess
from pathlib import Path

# Import frontmatter parser from validate.py
SCRIPT_DIR = Path(__file__).parent.resolve()
sys.path.insert(0, str(SCRIPT_DIR))
try:
    from validate import parse_frontmatter
except ImportError:
    parse_frontmatter = None


def evaluate_triggers(skill_path: Path, evals_data: dict, verbose: bool = False):
    """
    Evaluate trigger accuracy by testing positive and negative queries
    against the skill description using keyword and intent boundary analysis.
    """
    skill_md = skill_path / "SKILL.md"
    if not skill_md.exists():
        return False, {"error": "SKILL.md not found"}

    content = skill_md.read_text(encoding="utf-8")
    fm, _ = parse_frontmatter(content) if parse_frontmatter else ({}, 0)
    description = (fm.get("description") or "").lower()

    triggers = evals_data.get("triggers", {})
    positives = triggers.get("positive", [])
    negatives = triggers.get("negative", [])

    if not positives and not negatives:
        return True, {"message": "No trigger test queries defined in evals.json"}

    # Extract salient tokens/keywords from description (words with length >= 4)
    tokens = set(re.findall(r"\b[a-z0-9_-]{4,}\b", description))
    # Exclude common meta words
    meta_stop = {"skill", "when", "user", "this", "should", "with", "from", "that", "what", "which", "make", "sure"}
    salient_tokens = tokens - meta_stop

    def stem(w: str) -> str:
        for suffix in ["ing", "tion", "ment", "ies", "es", "ed", "s"]:
            if w.endswith(suffix) and len(w) - len(suffix) >= 4:
                return w[:-len(suffix)]
        return w

    salient_stems = {stem(t) for t in salient_tokens} | salient_tokens

    pos_results = []
    for query in positives:
        q_lower = query.lower()
        q_words = set(re.findall(r"\b[a-z0-9_-]{3,}\b", q_lower))
        q_stems = {stem(w) for w in q_words} | q_words
        overlap = (q_words & salient_tokens) | (q_stems & salient_stems)
        # Triggered if query overlaps with salient description tokens or mentions skill name
        triggered = len(overlap) > 0 or fm.get("name", "").lower() in q_lower
        pos_results.append({"query": query, "triggered": triggered, "overlap": list(overlap)})

    neg_results = []
    for query in negatives:
        q_lower = query.lower()
        q_words = set(re.findall(r"\b[a-z0-9_-]{3,}\b", q_lower))
        q_stems = {stem(w) for w in q_words} | q_words
        overlap = (q_words & salient_tokens) | (q_stems & salient_stems)
        triggered = len(overlap) > 0 and fm.get("name", "").lower() in q_lower
        neg_results.append({"query": query, "triggered": triggered, "overlap": list(overlap)})

    pos_pass = sum(1 for r in pos_results if r["triggered"])
    neg_pass = sum(1 for r in neg_results if not r["triggered"])

    pos_rate = (pos_pass / len(positives)) * 100 if positives else 100.0
    neg_rate = (neg_pass / len(negatives)) * 100 if negatives else 100.0

    return True, {
        "positive_queries": len(positives),
        "positive_triggered": pos_pass,
        "positive_rate_percent": round(pos_rate, 1),
        "negative_queries": len(negatives),
        "negative_avoided": neg_pass,
        "negative_accuracy_percent": round(neg_rate, 1),
        "details": {"positive": pos_results, "negative": neg_results}
    }


def run_assertion(assertion: dict, target_dir: Path) -> tuple:
    """Run an individual assertion check."""
    a_type = assertion.get("type")
    a_id = assertion.get("id", "unnamed-assertion")
    a_desc = assertion.get("description", a_type)

    if a_type == "file_exists":
        f_path = target_dir / assertion.get("path", "")
        passed = f_path.exists()
        msg = f"File exists: {assertion.get('path')}" if passed else f"File NOT found: {assertion.get('path')}"
        return passed, a_id, a_desc, msg

    elif a_type == "file_not_exists":
        f_path = target_dir / assertion.get("path", "")
        passed = not f_path.exists()
        msg = f"File absent as expected: {assertion.get('path')}" if passed else f"File unexpectedly exists: {assertion.get('path')}"
        return passed, a_id, a_desc, msg

    elif a_type == "file_contains":
        f_path = target_dir / assertion.get("path", "")
        pattern = assertion.get("pattern", "")
        if not f_path.exists():
            return False, a_id, a_desc, f"Target file does not exist: {assertion.get('path')}"
        try:
            content = f_path.read_text(encoding="utf-8", errors="ignore")
            if assertion.get("regex", False):
                passed = bool(re.search(pattern, content))
            else:
                passed = pattern in content
            msg = f"Pattern found in {assertion.get('path')}" if passed else f"Pattern '{pattern}' NOT found in {assertion.get('path')}"
            return passed, a_id, a_desc, msg
        except Exception as e:
            return False, a_id, a_desc, f"Read error on {assertion.get('path')}: {e}"

    elif a_type == "json_valid":
        f_path = target_dir / assertion.get("path", "")
        if not f_path.exists():
            return False, a_id, a_desc, f"Target JSON file does not exist: {assertion.get('path')}"
        try:
            data = json.loads(f_path.read_text(encoding="utf-8"))
            required_keys = assertion.get("required_keys", [])
            missing_keys = [k for k in required_keys if k not in data]
            if missing_keys:
                return False, a_id, a_desc, f"JSON missing required key(s): {missing_keys}"
            return True, a_id, a_desc, f"Valid JSON in {assertion.get('path')}"
        except Exception as e:
            return False, a_id, a_desc, f"Invalid JSON syntax in {assertion.get('path')}: {e}"

    elif a_type == "command_exit_code":
        cmd = assertion.get("command", "")
        expected_code = assertion.get("expected_code", 0)
        try:
            res = subprocess.run(
                cmd,
                shell=True,
                cwd=str(target_dir),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=assertion.get("timeout_sec", 30)
            )
            passed = res.returncode == expected_code
            msg = f"Command exited with code {res.returncode}" if passed else f"Command exited with {res.returncode}, expected {expected_code}\nOutput: {res.stderr[:200]}"
            return passed, a_id, a_desc, msg
        except Exception as e:
            return False, a_id, a_desc, f"Command execution error: {e}"

    return False, a_id, a_desc, f"Unknown assertion type: {a_type}"


def evaluate_task_evals(evals_data: dict, target_dir: Path, eval_id_filter: str = None):
    """Run all task assertions defined in evals.json."""
    evals = evals_data.get("evals", [])
    results = []

    for ev in evals:
        e_id = ev.get("id")
        if eval_id_filter and e_id != eval_id_filter:
            continue

        e_name = ev.get("name", e_id)
        assertions = ev.get("assertions", [])
        assertion_results = []

        for assertion in assertions:
            passed, a_id, a_desc, msg = run_assertion(assertion, target_dir)
            assertion_results.append({
                "id": a_id,
                "description": a_desc,
                "passed": passed,
                "message": msg
            })

        passed_count = sum(1 for a in assertion_results if a["passed"])
        total_count = len(assertion_results)
        e_passed = passed_count == total_count if total_count > 0 else True

        results.append({
            "id": e_id,
            "name": e_name,
            "passed": e_passed,
            "passed_assertions": passed_count,
            "total_assertions": total_count,
            "assertions": assertion_results
        })

    return results


def generate_markdown_report(skill_name: str, trigger_results: dict, task_results: list) -> str:
    """Generate a clean Markdown evaluation summary."""
    lines = [
        f"# Evaluation Report: `{skill_name}`",
        f"\nGenerated: {time.strftime('%Y-%m-%d %H:%M:%S')}\n",
        "## 1. Trigger Accuracy Summary\n"
    ]

    if "error" in trigger_results:
        lines.append(f"> [!WARNING] {trigger_results['error']}\n")
    elif "message" in trigger_results:
        lines.append(f"> [!NOTE] {trigger_results['message']}\n")
    else:
        lines.extend([
            f"- **Positive Queries Trigger Rate**: `{trigger_results['positive_rate_percent']}%` ({trigger_results['positive_triggered']}/{trigger_results['positive_queries']})",
            f"- **Negative Queries Avoidance Rate**: `{trigger_results['negative_accuracy_percent']}%` ({trigger_results['negative_avoided']}/{trigger_results['negative_queries']})\n"
        ])

    lines.append("## 2. Task Assertion Results\n")
    if not task_results:
        lines.append("No task assertions evaluated.\n")
    else:
        lines.extend([
            "| Eval ID | Name | Status | Assertions Passed |",
            "| :--- | :--- | :---: | :---: |"
        ])
        for t in task_results:
            status = "PASS" if t["passed"] else "FAIL"
            lines.append(f"| `{t['id']}` | {t['name']} | **{status}** | {t['passed_assertions']}/{t['total_assertions']} |")

        lines.append("\n### Detailed Assertion Breakdown\n")
        for t in task_results:
            lines.append(f"#### Test Case: `{t['id']}` - {t['name']}")
            for a in t["assertions"]:
                badge = "[x]" if a["passed"] else "[ ]"
                lines.append(f"- {badge} **{a['description']}**: {a['message']}")
            lines.append("")

    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="Zero-dependency Universal Skill Evaluation Engine")
    parser.add_argument("skill_path", help="Path to skill directory")
    parser.add_argument("--evals-file", default="", help="Path to custom evals.json (defaults to <skill>/evals/evals.json)")
    parser.add_argument("--target-dir", default=".", help="Directory where task outputs are located (default: .)")
    parser.add_argument("--eval-id", default="", help="Run only a specific eval ID")
    parser.add_argument("--triggers-only", action="store_true", help="Run only trigger accuracy tests")
    parser.add_argument("--report", default="", help="Path to write Markdown evaluation report")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")

    args = parser.parse_args()
    skill_dir = Path(args.skill_path).resolve()
    target_dir = Path(args.target_dir).resolve()

    evals_path = Path(args.evals_file).resolve() if args.evals_file else skill_dir / "evals" / "evals.json"

    if not evals_path.exists():
        print(f"Error: evals.json not found at {evals_path}")
        print("Tip: Run 'init_skill.py <name> --evals' to generate a starter evals.json.")
        sys.exit(1)

    try:
        evals_data = json.loads(evals_path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"Error parsing {evals_path}: {e}")
        sys.exit(1)

    # 1. Trigger evaluation
    _, trigger_res = evaluate_triggers(skill_dir, evals_data)

    # 2. Task assertions
    task_res = []
    if not args.triggers_only:
        task_res = evaluate_task_evals(evals_data, target_dir, eval_id_filter=args.eval_id or None)

    # Output formatting
    all_passed = True
    if task_res:
        all_passed = all(t["passed"] for t in task_res)
    if "positive_rate_percent" in trigger_res:
        if trigger_res["positive_rate_percent"] < 80.0:
            all_passed = False

    if args.json:
        output = {
            "skill": skill_dir.name,
            "all_passed": all_passed,
            "triggers": trigger_res,
            "evals": task_res
        }
        print(json.dumps(output, indent=2))
    else:
        report_md = generate_markdown_report(skill_dir.name, trigger_res, task_res)
        print(report_md)
        if args.report:
            out_file = Path(args.report).resolve()
            out_file.write_text(report_md, encoding="utf-8")
            print(f"\nReport written to: {out_file}")

    sys.exit(0 if all_passed else 1)


if __name__ == "__main__":
    main()
