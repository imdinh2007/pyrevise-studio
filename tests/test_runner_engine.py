"""Seed integrity, anti-hardcoding, AST constraint, timeout, and 4-runner verification tests."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.test_runner import analyze_ast, run_full_evaluation, run_sample_tests

SEED = json.loads((ROOT / "backend" / "data" / "ueh_seed.json").read_text(encoding="utf-8"))
PROBLEMS_BY_ID = {p["id"]: p for p in SEED["coding_problems"]}

# File I/O is no longer a study chapter, but the File/CSV runner stays supported,
# so exercise it with a standalone problem fixture instead of seed content.
FILE_CSV_PROBLEM = json.loads(
    (ROOT / "tests" / "fixtures" / "file_csv_problem.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("problem", SEED["coding_problems"], ids=lambda p: p["id"])
def test_every_seed_reference_solution_passes(problem):
    res = run_full_evaluation(problem, problem["reference_solution"], random_count=3)
    assert res["ast_passed"] is True, f"AST failed for {problem['id']}: {res['ast']}"
    assert res["visible"]["passed"] is True, f"Visible failed for {problem['id']}: {res['visible']}"
    assert res["hidden"]["passed"] is True, f"Hidden failed for {problem['id']}: {res['hidden']}"
    assert res["random"]["passed"] is True, f"Random failed for {problem['id']}: {res['random']}"
    assert res["local_passed"] is True


def test_hardcoded_cheat_fails_hidden_and_random():
    prob = PROBLEMS_BY_ID["code_ch01_ball_motion"]
    cheat_code = (
        "def ball_motion(h0, v0, t):\n"
        "    if t == 0.5:\n"
        "        return (7.475, 9.3)\n"
        "    if t == 2.0:\n"
        "        return (10.4, -5.4)\n"
        "    return (0, 0)\n"
    )
    res = run_full_evaluation(prob, cheat_code, random_count=4)
    assert res["visible"]["passed"] is True
    assert res["hidden"]["passed"] is False
    assert res["random"]["passed"] is False
    assert res["local_passed"] is False
    assert len(res["ast"]["warnings"]) >= 1


def test_ast_blocks_forbidden_max_and_alias():
    prob = PROBLEMS_BY_ID["code_ch08_my_max"]
    direct_call = "def my_max(x):\n    for _ in [0]: pass\n    return max(x)\n"
    res1 = analyze_ast(direct_call, prob["constraints"], prob["visible_tests"], "my_max")
    assert res1["passed"] is False
    assert any("max" in v for v in res1["violations"])

    alias_call = "def my_max(x):\n    f = max\n    for _ in [0]: pass\n    return f(x)\n"
    res2 = analyze_ast(alias_call, prob["constraints"], prob["visible_tests"], "my_max")
    assert res2["passed"] is False
    assert any("max" in v for v in res2["violations"])


def test_snt_rejects_boolean_true_instead_of_int_one():
    prob = PROBLEMS_BY_ID["code_ch08_snt_prime"]
    bool_code = (
        "def snt(n):\n"
        "    if n < 2: return False\n"
        "    for d in range(2, n):\n"
        "        if n % d == 0: return False\n"
        "    return True\n"
    )
    res = run_sample_tests(prob, bool_code)
    assert res["passed"] is False


def test_infinite_loop_terminates_via_timeout():
    prob = PROBLEMS_BY_ID["code_ch08_mult_table"]
    inf_code = "while True:\n    pass\n"
    res = run_sample_tests(prob, inf_code)
    assert res["passed"] is False
    assert "timed out" in (res.get("error") or "").lower()


def test_numpy_non_mutation_and_file_csv_isolation():
    np_prob = PROBLEMS_BY_ID["code_ch05_negate_non_mult3"]
    assert run_full_evaluation(np_prob, np_prob["reference_solution"], random_count=3)["local_passed"] is True

    csv_prob = FILE_CSV_PROBLEM
    res = run_full_evaluation(csv_prob, csv_prob["reference_solution"], random_count=3)
    assert res["local_passed"] is True
    assert res["random"]["passed_count"] == 3


def test_edge_case_mcq_python_truths():
    a = "hi"
    assert a[0:100] == "hi"
    assert a[100:200] == ""
    with pytest.raises(IndexError):
        _ = a[100]
    assert -5 // 2 == -3
    assert 6 / 2 == 3.0
    assert (2 ** 3 ** 2) == 512
    assert (0.1 + 0.2 == 0.3) is False
    assert (False and (1 / 0)) is False
    assert round(2.5) == 2
    assert type((5)) is int and type((5,)) is tuple and type({}) is dict
    assert list(range(5, 1)) == [] and list(range(5, 1, -1)) == [5, 4, 3, 2]
    assert (-1 % 2 == 1) is True
    assert len("kiem tra") == 8
    # UEH Q48/Q49
    def A(x, y=1):
        return x ** y if x == y else y ** x
    c = A(1, 2)
    d = A(c)
    assert c == 2 and d == 1
