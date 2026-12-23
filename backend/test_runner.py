"""Cross-platform isolated Python test runner with AST checks and randomized testing."""

from __future__ import annotations

import ast
import json
import os
import random
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path
from typing import Any

from .config import load_config

MAX_OUTPUT_BYTES = 65536
SUBPROCESS_TIMEOUT_SEC = 3.0


def _resolve_worker_cmd(script_path: str) -> list[str]:
    """Build subprocess command safe for both source runs and frozen PyInstaller .exe."""
    cfg = load_config()
    custom_py = (cfg.get("python_executable") or "").strip()
    if custom_py and Path(custom_py).exists():
        return [custom_py, "-I", script_path]
    if getattr(sys, "frozen", False):
        return [sys.executable, "--exec-worker", script_path]
    return [sys.executable, "-I", script_path]


def _truncate_text(text: str, limit: int = MAX_OUTPUT_BYTES) -> str:
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= limit:
        return text
    return raw[:limit].decode("utf-8", errors="ignore") + "\n... [output truncated]"


def _literal_value(node: ast.AST) -> tuple[bool, Any]:
    try:
        return True, ast.literal_eval(node)
    except Exception:
        return False, None


def analyze_ast(
    code: str,
    constraints: dict[str, Any] | None = None,
    visible_tests: list[dict[str, Any]] | None = None,
    entry_point: str = "",
) -> dict[str, Any]:
    """Parse student code and detect syntax errors, forbidden calls/imports, and hardcoding signals."""
    constraints = constraints or {}
    visible_tests = visible_tests or []
    violations: list[str] = []
    warnings: list[str] = []

    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        line_info = f"line {exc.lineno}" if exc.lineno else "unknown line"
        col_info = f", col {exc.offset}" if exc.offset else ""
        return {
            "passed": False,
            "syntax_error": f"{exc.msg} ({line_info}{col_info})",
            "violations": [f"SyntaxError: {exc.msg} ({line_info}{col_info})"],
            "warnings": [],
        }

    forbidden_calls = {str(x) for x in constraints.get("forbidden_calls", [])}
    forbidden_imports = {str(x) for x in constraints.get("forbidden_imports", [])}
    required_constructs = [str(x) for x in constraints.get("required_constructs", [])]

    # Track aliases like `f = max` or `m = builtins.max`
    aliases: dict[str, str] = {}
    has_try = False
    has_loop = False
    has_if_exp = False
    func_node: ast.FunctionDef | None = None

    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and entry_point and node.name == entry_point:
            func_node = node
        if isinstance(node, ast.Try):
            has_try = True
        if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
            has_loop = True
        if isinstance(node, ast.IfExp):
            has_if_exp = True

        # Imports
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in forbidden_imports or alias.name in forbidden_imports:
                    violations.append(f"Forbidden import: '{alias.name}'")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            root = mod.split(".")[0]
            if root in forbidden_imports or mod in forbidden_imports:
                violations.append(f"Forbidden import from: '{mod}'")
            for alias in node.names:
                if alias.name in forbidden_calls:
                    violations.append(f"Forbidden import of '{alias.name}' from '{mod}'")
                    aliases[alias.asname or alias.name] = alias.name

        # Simple aliasing assignments: `f = max` or `f = builtins.max`
        if isinstance(node, ast.Assign):
            target_name = None
            if isinstance(node.value, ast.Name):
                target_name = aliases.get(node.value.id, node.value.id)
            elif isinstance(node.value, ast.Attribute) and isinstance(node.value.value, ast.Name):
                if node.value.value.id in ("builtins", "__builtins__"):
                    target_name = node.value.attr
            if target_name in forbidden_calls or target_name in ("eval", "exec"):
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name):
                        aliases[tgt.id] = target_name

        # Function calls
        if isinstance(node, ast.Call):
            fn = node.func
            call_name = None
            if isinstance(fn, ast.Name):
                resolved = aliases.get(fn.id, fn.id)
                call_name = resolved
            elif isinstance(fn, ast.Attribute):
                attr = fn.attr
                if isinstance(fn.value, ast.Name) and fn.value.id in ("builtins", "__builtins__"):
                    call_name = attr
                elif attr in forbidden_calls:
                    call_name = attr
                # Catch getattr(__builtins__, "max")
                if attr == "getattr" and len(node.args) >= 2:
                    ok, val = _literal_value(node.args[1])
                    if ok and isinstance(val, str) and val in forbidden_calls:
                        violations.append(f"Forbidden dynamic lookup of '{val}'")
            if call_name in ("eval", "exec"):
                violations.append(f"Dynamic execution '{call_name}()' is not allowed.")
            elif call_name == "getattr" and len(node.args) >= 2:
                ok, val = _literal_value(node.args[1])
                if ok and isinstance(val, str) and val in forbidden_calls:
                    violations.append(f"Forbidden dynamic lookup of '{val}'")
            elif call_name and call_name in forbidden_calls:
                violations.append(f"Forbidden call: '{call_name}()' is disallowed for this exercise.")

    # Required constructs
    for req in required_constructs:
        if req == "try" and not has_try:
            violations.append("Constraint: your solution must use a try/except block.")
        elif req == "loop" and not has_loop:
            violations.append("Constraint: your solution must use a for or while loop.")
        elif req == "if_exp" and not has_if_exp:
            violations.append("Constraint: your solution must use a ternary conditional expression (a if cond else b).")

    # Anti-hardcoding heuristic warnings (passed to OpenCode Go AI Reviewer)
    if func_node is not None:
        param_names = {a.arg for a in func_node.args.args}
        body_nodes = list(ast.walk(ast.Module(body=func_node.body, type_ignores=[])))
        param_refs = [
            n for n in body_nodes if isinstance(n, ast.Name) and n.id in param_names and isinstance(n.ctx, ast.Load)
        ]
        if param_names and not param_refs:
            warnings.append("Function does not read its input parameters — possible hardcoded return value.")

        # Check literal equality checks against visible test inputs
        visible_literals: set[str] = set()
        for vt in visible_tests:
            for arg in vt.get("args", []):
                if not isinstance(arg, dict) or "__ndarray__" not in arg:
                    visible_literals.add(repr(arg))
        matched_branches = 0
        for n in body_nodes:
            if isinstance(n, ast.Compare):
                for comp in n.comparators:
                    ok, val = _literal_value(comp)
                    if ok and repr(val) in visible_literals:
                        matched_branches += 1
        if matched_branches >= 2:
            warnings.append(
                f"Detected {matched_branches} literal comparisons matching visible example inputs — verify against hardcoding."
            )

        # Pure constant return with only Return stmt
        if len(func_node.body) == 1 and isinstance(func_node.body[0], ast.Return):
            ret_val = func_node.body[0].value
            if ret_val is not None:
                ok, _ = _literal_value(ret_val)
                if ok:
                    warnings.append("Function returns a single literal constant.")

    # Check stdin/stdout script hardcoding hints
    elif visible_tests:
        stdin_vals = {
            t.get("stdin", "").strip() for t in visible_tests if isinstance(t.get("stdin"), str) and t.get("stdin", "").strip()
        }
        hits = 0
        for n in ast.walk(tree):
            if isinstance(n, ast.Compare):
                for comp in n.comparators:
                    ok, val = _literal_value(comp)
                    if ok and str(val).strip() in stdin_vals:
                        hits += 1
        if hits >= 2:
            warnings.append(f"Detected {hits} literal checks matching sample stdin inputs.")

    # Deduplicate violations
    seen: set[str] = set()
    uniq_violations = []
    for v in violations:
        if v not in seen:
            seen.add(v)
            uniq_violations.append(v)

    return {
        "passed": len(uniq_violations) == 0,
        "syntax_error": None,
        "violations": uniq_violations,
        "warnings": warnings,
    }


# Harness executed inside isolated subprocess
WORKER_HARNESS = textwrap.dedent(
    r'''
    import copy
    import csv
    import io
    import json
    import math
    import os
    import random
    import sys
    import tempfile
    import traceback
    from pathlib import Path

    try:
        import numpy as np
        HAS_NUMPY = True
    except Exception:
        np = None
        HAS_NUMPY = False


    def decode_value(val):
        if isinstance(val, dict) and "__ndarray__" in val and HAS_NUMPY:
            dtype = val.get("dtype")
            return np.array(val["__ndarray__"], dtype=dtype) if dtype else np.array(val["__ndarray__"])
        if isinstance(val, list):
            return [decode_value(x) for x in val]
        if isinstance(val, dict):
            return {k: decode_value(v) for k, v in val.items()}
        return val


    def encode_value(val):
        if HAS_NUMPY and isinstance(val, np.ndarray):
            return {"__ndarray__": val.tolist(), "dtype": str(val.dtype)}
        if HAS_NUMPY and isinstance(val, (np.integer, np.floating, np.bool_)):
            return val.item()
        if isinstance(val, tuple):
            return [encode_value(x) for x in val]
        if isinstance(val, list):
            return [encode_value(x) for x in val]
        if isinstance(val, dict):
            return {str(k): encode_value(v) for k, v in val.items()}
        if isinstance(val, complex):
            return {"__complex__": [val.real, val.imag]}
        if isinstance(val, set):
            return sorted([encode_value(x) for x in val], key=lambda x: repr(x))
        return val


    def values_equal(actual, expected, numpy_mode=False):
        # Decode expected numpy specs if present
        exp = decode_value(expected)
        # Strict bool vs int distinction (so True != 1 for snt(n))
        if isinstance(exp, bool) or isinstance(actual, bool):
            return type(actual) is type(exp) and actual == exp
        if HAS_NUMPY and isinstance(exp, np.ndarray):
            if numpy_mode and not isinstance(actual, np.ndarray):
                # Allow list only if explicitly comparable? For my_within_tolerance PDF allows list or array
                try:
                    actual_arr = np.asarray(actual)
                except Exception:
                    return False
                if actual_arr.shape != exp.shape:
                    return False
                return bool(np.allclose(actual_arr, exp, rtol=1e-5, atol=1e-6, equal_nan=True))
            if not isinstance(actual, np.ndarray):
                return False
            if actual.shape != exp.shape:
                return False
            if np.issubdtype(exp.dtype, np.number) and np.issubdtype(actual.dtype, np.number):
                return bool(np.allclose(actual, exp, rtol=1e-5, atol=1e-6, equal_nan=True))
            return bool(np.array_equal(actual, exp))
        if HAS_NUMPY and isinstance(actual, np.ndarray):
            try:
                actual_list = actual.tolist()
                return values_equal(actual_list, exp, numpy_mode=False)
            except Exception:
                return False
        if HAS_NUMPY and isinstance(actual, (np.integer, np.floating, np.bool_)):
            return values_equal(actual.item(), exp, numpy_mode=numpy_mode)
        if isinstance(exp, (int, float)) and isinstance(actual, (int, float)):
            if isinstance(actual, bool) or isinstance(exp, bool):
                return False
            return math.isclose(float(actual), float(exp), rel_tol=1e-5, abs_tol=1e-6)
        if isinstance(actual, (list, tuple)) and isinstance(exp, (list, tuple)):
            if len(actual) != len(exp):
                return False
            return all(values_equal(a, b, numpy_mode=numpy_mode) for a, b in zip(actual, exp))
        if isinstance(actual, dict) and isinstance(exp, dict):
            if set(actual.keys()) != set(exp.keys()):
                return False
            return all(values_equal(actual[k], exp[k], numpy_mode=numpy_mode) for k in exp)
        if isinstance(actual, complex) and isinstance(exp, dict) and "__complex__" in exp:
            er, ei = exp["__complex__"]
            return math.isclose(actual.real, er, rel_tol=1e-5, abs_tol=1e-6) and math.isclose(actual.imag, ei, rel_tol=1e-5, abs_tol=1e-6)
        return actual == exp


    def stdout_matches(actual, expected):
        a_lines = [ln.rstrip() for ln in actual.replace("\r\n", "\n").strip().split("\n")] if actual.strip() else []
        e_lines = [ln.rstrip() for ln in expected.replace("\r\n", "\n").strip().split("\n")] if expected.strip() else []
        if len(a_lines) != len(e_lines):
            return False
        for al, el in zip(a_lines, e_lines):
            if al == el:
                continue
            # Float-tolerant single-token line fallback
            try:
                if math.isclose(float(al), float(el), rel_tol=1e-5, abs_tol=1e-6):
                    continue
            except ValueError:
                pass
            return False
        return True


    def files_match(actual_text, expected_text, is_csv=False):
        a_norm = actual_text.replace("\r\n", "\n").strip()
        e_norm = expected_text.replace("\r\n", "\n").strip()
        if a_norm == e_norm:
            return True
        if is_csv:
            try:
                a_rows = list(csv.reader(io.StringIO(a_norm)))
                e_rows = list(csv.reader(io.StringIO(e_norm)))
                return a_rows == e_rows
            except Exception:
                return False
        return False


    def short_repr(val, max_len=140):
        try:
            if HAS_NUMPY and isinstance(val, np.ndarray):
                s = f"ndarray(shape={val.shape}, data={val.tolist()})"
            else:
                s = repr(val)
        except Exception:
            s = str(val)
        return s if len(s) <= max_len else s[:max_len] + "..."


    def main():
        job = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
        action = job["action"]
        runner_type = job["runner_type"]
        entry_point = job.get("entry_point", "")
        code = job.get("code", "")
        cases = job.get("cases", [])

        if action == "generate_random":
            ns = {}
            exec(compile(job["random_generator_code"], "<random_gen>", "exec"), ns)
            gen_fn = ns["generate_cases"]
            rng = random.Random()  # freshly unseeded on every submission
            generated = gen_fn(rng, int(job.get("count", 6)))
            print(json.dumps({"ok": True, "cases": generated}, ensure_ascii=False))
            return

        results = []
        base_temp = Path(tempfile.mkdtemp(prefix="pyrev_case_"))

        if runner_type in ("function", "numpy_function", "file_csv") and entry_point:
            # Compile once; re-exec per test case for clean global state & mutation safety
            compiled = compile(code, "<student_code>", "exec")
            for idx, case in enumerate(cases):
                case_dir = base_temp / f"c{idx}"
                case_dir.mkdir(parents=True, exist_ok=True)
                old_cwd = os.getcwd()
                stdout_buf = io.StringIO()
                try:
                    os.chdir(str(case_dir))
                    for fname, fcontent in (case.get("setup_files") or {}).items():
                        fpath = case_dir / fname
                        fpath.parent.mkdir(parents=True, exist_ok=True)
                        fpath.write_text(str(fcontent), encoding="utf-8")

                    ns = {"__name__": "__student__"}
                    old_stdout = sys.stdout
                    sys.stdout = stdout_buf
                    try:
                        exec(compiled, ns)
                        if entry_point not in ns or not callable(ns[entry_point]):
                            raise NameError(f"Function '{entry_point}' is not defined.")
                        raw_args = copy.deepcopy(case.get("args", []))
                        raw_kwargs = copy.deepcopy(case.get("kwargs", {}))
                        decoded_args = [decode_value(a) for a in raw_args]
                        decoded_kwargs = {k: decode_value(v) for k, v in raw_kwargs.items()}
                        actual = ns[entry_point](*decoded_args, **decoded_kwargs)
                    finally:
                        sys.stdout = old_stdout

                    out_text = stdout_buf.getvalue()
                    if action == "capture_expected":
                        captured_files = {}
                        for fname in (case.get("check_files") or []):
                            fp = case_dir / fname
                            if fp.exists():
                                captured_files[fname] = fp.read_text(encoding="utf-8")
                        results.append({
                            "ok": True,
                            "expected": encode_value(actual),
                            "expected_files": captured_files,
                        })
                    elif action == "custom_input":
                        results.append({
                            "ok": True,
                            "actual": short_repr(actual, 400),
                            "stdout": out_text[:4000],
                        })
                    else:
                        passed = values_equal(actual, case.get("expected"), numpy_mode=(runner_type == "numpy_function"))
                        file_mismatch = None
                        if passed and case.get("expected_files"):
                            for fname, exp_content in case["expected_files"].items():
                                fp = case_dir / fname
                                if not fp.exists():
                                    passed = False
                                    file_mismatch = f"Expected output file '{fname}' was not created."
                                    break
                                got_text = fp.read_text(encoding="utf-8")
                                if not files_match(got_text, exp_content, is_csv=fname.lower().endswith(".csv")):
                                    passed = False
                                    file_mismatch = f"File '{fname}' contents did not match expected output."
                                    break
                        results.append({
                            "label": case.get("label", f"Case {idx + 1}"),
                            "passed": bool(passed),
                            "actual": short_repr(actual),
                            "expected": short_repr(decode_value(case.get("expected"))),
                            "stdout": out_text[:500],
                            "error": file_mismatch,
                        })
                except Exception as exc:
                    if action == "capture_expected":
                        results.append({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
                    elif action == "custom_input":
                        results.append({
                            "ok": False,
                            "error": f"{type(exc).__name__}: {exc}",
                            "stdout": stdout_buf.getvalue()[:4000],
                        })
                    else:
                        results.append({
                            "label": case.get("label", f"Case {idx + 1}"),
                            "passed": False,
                            "actual": "",
                            "expected": short_repr(decode_value(case.get("expected"))) if "expected" in case else "",
                            "stdout": stdout_buf.getvalue()[:500],
                            "error": f"{type(exc).__name__}: {exc}",
                        })
                finally:
                    os.chdir(old_cwd)
        else:
            # stdin_stdout script (or file_csv script without entry_point)
            compiled = compile(code, "<student_script>", "exec")
            for idx, case in enumerate(cases):
                case_dir = base_temp / f"s{idx}"
                case_dir.mkdir(parents=True, exist_ok=True)
                old_cwd = os.getcwd()
                stdout_buf = io.StringIO()
                old_stdout = sys.stdout
                old_stdin = sys.stdin
                try:
                    os.chdir(str(case_dir))
                    for fname, fcontent in (case.get("setup_files") or {}).items():
                        fp = case_dir / fname
                        fp.parent.mkdir(parents=True, exist_ok=True)
                        fp.write_text(str(fcontent), encoding="utf-8")

                    sys.stdin = io.StringIO(str(case.get("stdin", "")))
                    sys.stdout = stdout_buf
                    ns = {"__name__": "__main__"}
                    exec(compiled, ns)
                    sys.stdout = old_stdout
                    sys.stdin = old_stdin
                    out_text = stdout_buf.getvalue()

                    if action == "capture_expected":
                        captured_files = {}
                        for fname in (case.get("check_files") or []):
                            fp = case_dir / fname
                            if fp.exists():
                                captured_files[fname] = fp.read_text(encoding="utf-8")
                        results.append({
                            "ok": True,
                            "expected_stdout": out_text,
                            "expected_files": captured_files,
                        })
                    elif action == "custom_input":
                        results.append({"ok": True, "stdout": out_text[:4000], "actual": ""})
                    else:
                        passed = stdout_matches(out_text, str(case.get("expected_stdout", "")))
                        file_mismatch = None
                        if passed and case.get("expected_files"):
                            for fname, exp_content in case["expected_files"].items():
                                fp = case_dir / fname
                                if not fp.exists():
                                    passed = False
                                    file_mismatch = f"Expected output file '{fname}' was not created."
                                    break
                                got_text = fp.read_text(encoding="utf-8")
                                if not files_match(got_text, exp_content, is_csv=fname.lower().endswith(".csv")):
                                    passed = False
                                    file_mismatch = f"File '{fname}' contents did not match expected output."
                                    break
                        results.append({
                            "label": case.get("label", f"Case {idx + 1}"),
                            "passed": bool(passed),
                            "actual": out_text.strip()[:200],
                            "expected": str(case.get("expected_stdout", "")).strip()[:200],
                            "stdout": out_text[:500],
                            "error": file_mismatch,
                        })
                except Exception as exc:
                    sys.stdout = old_stdout
                    sys.stdin = old_stdin
                    err = f"{type(exc).__name__}: {exc}"
                    if action == "capture_expected":
                        results.append({"ok": False, "error": err})
                    elif action == "custom_input":
                        results.append({"ok": False, "error": err, "stdout": stdout_buf.getvalue()[:4000]})
                    else:
                        results.append({
                            "label": case.get("label", f"Case {idx + 1}"),
                            "passed": False,
                            "actual": stdout_buf.getvalue().strip()[:200],
                            "expected": str(case.get("expected_stdout", "")).strip()[:200],
                            "stdout": stdout_buf.getvalue()[:500],
                            "error": err,
                        })
                finally:
                    sys.stdout = old_stdout
                    sys.stdin = old_stdin
                    os.chdir(old_cwd)

        print(json.dumps({"ok": True, "results": results}, ensure_ascii=False))


    if __name__ == "__main__":
        main()
    '''
)


def _exec_job(job: dict[str, Any], timeout: float = SUBPROCESS_TIMEOUT_SEC) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="pyrev_job_") as tmp:
        tmp_path = Path(tmp)
        harness_path = tmp_path / "harness.py"
        job_path = tmp_path / "job.json"
        harness_path.write_text(WORKER_HARNESS, encoding="utf-8")
        job_path.write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")

        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        cmd = _resolve_worker_cmd(str(harness_path)) + [str(job_path)]

        try:
            proc = subprocess.run(
                cmd,
                cwd=tmp,
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            return {"ok": False, "timeout": True, "error": f"Execution timed out after {timeout:.1f}s (possible infinite loop)."}
        except OSError as exc:
            return {"ok": False, "error": f"Failed to launch Python worker: {exc}"}

        stdout = _truncate_text(proc.stdout or "")
        stderr = _truncate_text(proc.stderr or "")
        if proc.returncode != 0:
            err_msg = stderr.strip() or stdout.strip() or f"Worker exited with code {proc.returncode}"
            return {"ok": False, "error": err_msg[:1000]}
        try:
            return json.loads(stdout)
        except json.JSONDecodeError:
            return {"ok": False, "error": f"Unexpected worker output: {stdout[:500]}"}


def run_sample_tests(
    problem: dict[str, Any],
    student_code: str,
    custom_input: str | None = None,
) -> dict[str, Any]:
    """Run visible sample tests (or a custom scratchpad input) without touching hidden/random suites."""
    ast_res = analyze_ast(
        student_code,
        constraints=problem.get("constraints"),
        visible_tests=problem.get("visible_tests"),
        entry_point=problem.get("entry_point", ""),
    )
    if ast_res.get("syntax_error"):
        return {
            "mode": "custom" if custom_input is not None else "sample",
            "ast": ast_res,
            "passed": False,
            "total": 0,
            "passed_count": 0,
            "cases": [],
            "custom_result": {"ok": False, "error": ast_res["syntax_error"], "stdout": ""} if custom_input is not None else None,
        }

    if custom_input is not None:
        runner_type = problem.get("runner_type", "function")
        entry_point = problem.get("entry_point", "")
        if runner_type in ("function", "numpy_function") and entry_point:
            try:
                parsed_args = json.loads(custom_input) if custom_input.strip() else []
                if not isinstance(parsed_args, list):
                    parsed_args = [parsed_args]
            except json.JSONDecodeError as exc:
                return {
                    "mode": "custom",
                    "ast": ast_res,
                    "passed": False,
                    "total": 0,
                    "passed_count": 0,
                    "cases": [],
                    "custom_result": {
                        "ok": False,
                        "error": f"For function problems, enter a JSON array of arguments (e.g. [1, 2]). Parse error: {exc.msg}",
                        "stdout": "",
                    },
                }
            case = {"args": parsed_args}
        else:
            case = {"stdin": custom_input}
        job_res = _exec_job(
            {
                "action": "custom_input",
                "runner_type": runner_type,
                "entry_point": entry_point,
                "code": student_code,
                "cases": [case],
            }
        )
        if not job_res.get("ok"):
            c_res = {"ok": False, "error": job_res.get("error", "Execution failed"), "stdout": ""}
        else:
            c_res = job_res["results"][0]
        return {
            "mode": "custom",
            "ast": ast_res,
            "passed": bool(c_res.get("ok")),
            "total": 1,
            "passed_count": 1 if c_res.get("ok") else 0,
            "cases": [],
            "custom_result": c_res,
        }

    visible_tests = problem.get("visible_tests") or []
    job_res = _exec_job(
        {
            "action": "run_tests",
            "runner_type": problem.get("runner_type", "function"),
            "entry_point": problem.get("entry_point", ""),
            "code": student_code,
            "cases": visible_tests,
        }
    )
    if not job_res.get("ok"):
        return {
            "mode": "sample",
            "ast": ast_res,
            "passed": False,
            "total": len(visible_tests),
            "passed_count": 0,
            "error": job_res.get("error", "Execution error"),
            "cases": [],
            "custom_result": None,
        }
    cases = job_res.get("results", [])
    passed_count = sum(1 for c in cases if c.get("passed"))
    return {
        "mode": "sample",
        "ast": ast_res,
        "passed": passed_count == len(cases) and ast_res["passed"],
        "total": len(cases),
        "passed_count": passed_count,
        "cases": cases,
        "custom_result": None,
    }


def _summarize_hidden_or_random(
    cases: list[dict[str, Any]],
    layer_name: str,
    expose_details: bool = False,
) -> dict[str, Any]:
    total = len(cases)
    passed_count = sum(1 for c in cases if c.get("passed"))
    failed_items = []
    for idx, c in enumerate(cases, start=1):
        if not c.get("passed"):
            item: dict[str, Any] = {
                "case_number": idx,
                "label": c.get("label") or f"{layer_name} Case {idx}",
            }
            if c.get("error"):
                item["error"] = c["error"]
            elif expose_details:
                item["actual"] = c.get("actual", "")
                item["expected"] = c.get("expected", "")
            else:
                item["hint"] = f"Output did not match expected result for {item['label']}."
            failed_items.append(item)
    return {
        "layer": layer_name,
        "total": total,
        "passed_count": passed_count,
        "passed": passed_count == total,
        "failures": failed_items[:3],
    }


def run_full_evaluation(
    problem: dict[str, Any],
    student_code: str,
    random_count: int = 6,
) -> dict[str, Any]:
    """Run all 4 layers: AST constraints -> visible -> hidden -> freshly randomized (vs reference)."""
    visible_tests = problem.get("visible_tests") or []
    hidden_tests = problem.get("hidden_tests") or []
    random_gen_code = (problem.get("random_generator_code") or "").strip()
    ref_solution = (problem.get("reference_solution") or "").strip()
    runner_type = problem.get("runner_type", "function")
    entry_point = problem.get("entry_point", "")

    ast_res = analyze_ast(
        student_code,
        constraints=problem.get("constraints"),
        visible_tests=visible_tests,
        entry_point=entry_point,
    )

    if ast_res.get("syntax_error"):
        empty_layer = {"total": 0, "passed_count": 0, "passed": False, "failures": []}
        return {
            "ast": ast_res,
            "ast_passed": False,
            "local_passed": False,
            "visible": {
                "layer": "visible",
                "total": len(visible_tests),
                "passed_count": 0,
                "passed": False,
                "cases": [],
                "error": ast_res["syntax_error"],
            },
            "hidden": {**empty_layer, "layer": "hidden", "total": len(hidden_tests)},
            "random": {**empty_layer, "layer": "random", "total": random_count if (random_gen_code and ref_solution) else 0},
        }

    # Layer 1: Visible tests
    vis_job = _exec_job(
        {
            "action": "run_tests",
            "runner_type": runner_type,
            "entry_point": entry_point,
            "code": student_code,
            "cases": visible_tests,
        }
    )
    if not vis_job.get("ok"):
        vis_summary = {
            "layer": "visible",
            "total": len(visible_tests),
            "passed_count": 0,
            "passed": False,
            "cases": [],
            "error": vis_job.get("error", "Visible tests failed to execute."),
        }
        return {
            "ast": ast_res,
            "ast_passed": ast_res["passed"],
            "local_passed": False,
            "visible": vis_summary,
            "hidden": {"layer": "hidden", "total": len(hidden_tests), "passed_count": 0, "passed": False, "failures": []},
            "random": {"layer": "random", "total": 0, "passed_count": 0, "passed": False, "failures": []},
        }
    vis_cases = vis_job.get("results", [])
    vis_passed_count = sum(1 for c in vis_cases if c.get("passed"))
    vis_summary = {
        "layer": "visible",
        "total": len(vis_cases),
        "passed_count": vis_passed_count,
        "passed": vis_passed_count == len(vis_cases),
        "cases": vis_cases,
    }

    # Layer 2: Hidden static edge-case tests
    if hidden_tests:
        hid_job = _exec_job(
            {
                "action": "run_tests",
                "runner_type": runner_type,
                "entry_point": entry_point,
                "code": student_code,
                "cases": hidden_tests,
            }
        )
        if not hid_job.get("ok"):
            hid_summary = {
                "layer": "hidden",
                "total": len(hidden_tests),
                "passed_count": 0,
                "passed": False,
                "failures": [{"case_number": 0, "label": "Execution", "error": hid_job.get("error", "Timeout or error")}],
            }
        else:
            hid_summary = _summarize_hidden_or_random(hid_job.get("results", []), "hidden", expose_details=False)
    else:
        hid_summary = {"layer": "hidden", "total": 0, "passed_count": 0, "passed": True, "failures": []}

    # Layer 3: Freshly randomized cases verified against reference_solution
    if random_gen_code and ref_solution and random_count > 0:
        gen_job = _exec_job(
            {
                "action": "generate_random",
                "runner_type": runner_type,
                "random_generator_code": random_gen_code,
                "count": random_count,
            }
        )
        if not gen_job.get("ok"):
            rand_summary = {
                "layer": "random",
                "total": random_count,
                "passed_count": 0,
                "passed": False,
                "failures": [{"case_number": 0, "label": "Generator", "error": gen_job.get("error", "Failed to generate random cases")}],
            }
        else:
            raw_rand_cases = gen_job.get("cases", [])
            ref_job = _exec_job(
                {
                    "action": "capture_expected",
                    "runner_type": runner_type,
                    "entry_point": entry_point,
                    "code": ref_solution,
                    "cases": raw_rand_cases,
                }
            )
            if not ref_job.get("ok"):
                rand_summary = {
                    "layer": "random",
                    "total": len(raw_rand_cases),
                    "passed_count": 0,
                    "passed": False,
                    "failures": [{"case_number": 0, "label": "Reference", "error": ref_job.get("error", "Reference solution error")}],
                }
            else:
                eval_cases = []
                for idx, (rc, exp_res) in enumerate(zip(raw_rand_cases, ref_job.get("results", [])), start=1):
                    if not exp_res.get("ok"):
                        continue
                    c_copy = dict(rc)
                    c_copy["label"] = f"Random #{idx}"
                    if runner_type in ("function", "numpy_function") or (runner_type == "file_csv" and entry_point):
                        c_copy["expected"] = exp_res.get("expected")
                    else:
                        c_copy["expected_stdout"] = exp_res.get("expected_stdout", "")
                    if exp_res.get("expected_files"):
                        c_copy["expected_files"] = exp_res["expected_files"]
                    eval_cases.append(c_copy)
                stu_rand_job = _exec_job(
                    {
                        "action": "run_tests",
                        "runner_type": runner_type,
                        "entry_point": entry_point,
                        "code": student_code,
                        "cases": eval_cases,
                    }
                )
                if not stu_rand_job.get("ok"):
                    rand_summary = {
                        "layer": "random",
                        "total": len(eval_cases),
                        "passed_count": 0,
                        "passed": False,
                        "failures": [{"case_number": 0, "label": "Execution", "error": stu_rand_job.get("error", "Timeout or error")}],
                    }
                else:
                    rand_summary = _summarize_hidden_or_random(stu_rand_job.get("results", []), "random", expose_details=False)
    else:
        rand_summary = {"layer": "random", "total": 0, "passed_count": 0, "passed": True, "failures": []}

    local_passed = bool(
        ast_res["passed"] and vis_summary["passed"] and hid_summary["passed"] and rand_summary["passed"]
    )
    return {
        "ast": ast_res,
        "ast_passed": bool(ast_res["passed"]),
        "local_passed": local_passed,
        "visible": vis_summary,
        "hidden": hid_summary,
        "random": rand_summary,
    }
