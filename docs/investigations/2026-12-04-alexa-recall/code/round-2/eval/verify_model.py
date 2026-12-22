"""Verify candidate microWakeWord TFLite model + manifest deployability against stock.

The stock reference is the STOCK_TFLITE environment variable (default
models/stock/alexa.tflite, relative to the working directory), or --stock.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from ai_edge_litert import schema_py_generated as tflite_schema
from ai_edge_litert.interpreter import Interpreter
from ai_edge_litert.tools import flatbuffer_utils

STOCK_TFLITE = Path(os.environ.get("STOCK_TFLITE", "models/stock/alexa.tflite"))
EXPECTED_IN_SHAPE = (1, 3, 40)
EXPECTED_OUT_SHAPE = (1, 1)
EXPECTED_OUT_SCALE = 1.0 / 256.0
EXPECTED_OUT_ZP = 0

_BUILTIN_NAMES: dict[int, str] = {
    getattr(tflite_schema.BuiltinOperator, k): k
    for k in dir(tflite_schema.BuiltinOperator)
    if k.isupper()
}


def _opcode_id(oc: Any) -> int:
    return max(int(oc.builtinCode), int(oc.deprecatedBuiltinCode))


def _opcode_name(code: int) -> str:
    return _BUILTIN_NAMES.get(code, f"UNKNOWN_{code}")


def inspect_flatbuffer_ops(model_path: Path) -> dict[str, Any]:
    """Read operator_codes and subgraph operator counts from a TFLite FlatBuffer."""
    fb = flatbuffer_utils.read_model(str(model_path))
    opcodes: list[dict[str, Any]] = []
    max_versions: dict[int, int] = {}
    custom_ops: list[str] = []
    for oc in fb.operatorCodes:
        code = _opcode_id(oc)
        ver = int(oc.version)
        custom = oc.customCode.decode("utf-8", "replace") if isinstance(oc.customCode, (bytes, bytearray)) else oc.customCode
        name = _opcode_name(code)
        opcodes.append({"code": code, "name": name, "version": ver, "custom_code": custom})
        if custom:
            custom_ops.append(str(custom))
        else:
            max_versions[code] = max(max_versions.get(code, 0), ver)

    subgraph_op_names: list[list[str]] = []
    for sg in fb.subgraphs:
        names = []
        for op in sg.operators:
            oc = fb.operatorCodes[int(op.opcodeIndex)]
            names.append(_opcode_name(_opcode_id(oc)))
        subgraph_op_names.append(names)

    return {
        "opcodes": opcodes,
        "max_versions": max_versions,
        "custom_ops": custom_ops,
        "subgraph_op_names": subgraph_op_names,
        "n_subgraphs": len(fb.subgraphs),
        "sg0_n_ops": len(fb.subgraphs[0].operators) if fb.subgraphs else 0,
    }


def inspect_xnnpack_partition(model_path: Path, sg0_n_ops: int) -> dict[str, Any]:
    """Load model in LiteRT Interpreter and determine DELEGATE partitions and non-delegated ops."""
    it = Interpreter(model_path=str(model_path), num_threads=1)
    it.allocate_tensors()

    in_details = it.get_input_details()
    out_details = it.get_output_details()
    ops = it._get_ops_details()

    orig_ops = ops[:sg0_n_ops]
    tail_ops = ops[sg0_n_ops:]
    delegates = [op for op in tail_ops if op["op_name"] == "DELEGATE"]
    extra_tail = [op["op_name"] for op in tail_ops if op["op_name"] != "DELEGATE"]

    del_in = {int(x) for d in delegates for x in d["inputs"]}
    del_out = {int(x) for d in delegates for x in d["outputs"]}
    model_out = {int(d["index"]) for d in out_details}

    needed_outside = (model_out | del_in) - del_out
    non_delegated_indices: set[int] = set()
    changed = True
    while changed:
        changed = False
        for idx, op in enumerate(orig_ops):
            if idx in non_delegated_indices:
                continue
            outs = [int(x) for x in op["outputs"]]
            ins = [int(x) for x in op["inputs"]]
            if any(t in needed_outside for t in outs):
                non_delegated_indices.add(idx)
                for t in ins:
                    if t not in del_out:
                        needed_outside.add(t)
                changed = True
            elif op["op_name"] == "ASSIGN_VARIABLE" and any(t in del_out for t in ins):
                non_delegated_indices.add(idx)
                changed = True

    non_delegated_ops = [orig_ops[i]["op_name"] for i in sorted(non_delegated_indices)] + extra_tail

    # Smoke invoke on zeros
    in0 = in_details[0]
    shape = tuple(int(x) for x in in0["shape"])
    dtype = in0["dtype"]
    it.set_tensor(in0["index"], np.zeros(shape, dtype=dtype))
    it.invoke()
    y0 = it.get_tensor(out_details[0]["index"]).copy()

    return {
        "input_details": in_details,
        "output_details": out_details,
        "delegate_count": len(delegates),
        "non_delegated_ops": non_delegated_ops,
        "non_delegated_op_set": sorted(set(non_delegated_ops)),
        "all_sg0_ops": [op["op_name"] for op in orig_ops],
        "smoke_output_shape": tuple(int(x) for x in y0.shape),
        "smoke_output_dtype": str(y0.dtype),
    }


@dataclass
class VerificationResult:
    ok: bool
    model_path: str
    manifest_path: str | None
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def verify_model(
    tflite_path: Path | str,
    manifest_path: Path | str | None = None,
    *,
    stock_path: Path | str = STOCK_TFLITE,
    require_manifest: bool = True,
) -> VerificationResult:
    """Verify a candidate alexa.tflite (+ optional alexa.json) against stock parity checks."""
    tflite_p = Path(tflite_path)
    stock_p = Path(stock_path)
    man_p = Path(manifest_path) if manifest_path is not None else tflite_p.with_suffix(".json")

    errors: list[str] = []
    warnings: list[str] = []
    details: dict[str, Any] = {}

    if not tflite_p.exists():
        return VerificationResult(False, str(tflite_p), str(man_p), [f"tflite not found: {tflite_p}"])
    if not stock_p.exists():
        return VerificationResult(False, str(tflite_p), str(man_p), [f"stock reference not found: {stock_p}"])

    stock_fb = inspect_flatbuffer_ops(stock_p)
    stock_part = inspect_xnnpack_partition(stock_p, stock_fb["sg0_n_ops"])

    try:
        cand_fb = inspect_flatbuffer_ops(tflite_p)
    except Exception as exc:
        return VerificationResult(False, str(tflite_p), str(man_p), [f"failed to parse FlatBuffer: {exc}"])

    try:
        cand_part = inspect_xnnpack_partition(tflite_p, cand_fb["sg0_n_ops"])
    except Exception as exc:
        return VerificationResult(False, str(tflite_p), str(man_p), [f"failed to load/run in LiteRT: {exc}"])

    # 1. Input & output tensor contracts
    in_dets = cand_part["input_details"]
    out_dets = cand_part["output_details"]
    if len(in_dets) != 1:
        errors.append(f"expected 1 input tensor, got {len(in_dets)}")
    else:
        in0 = in_dets[0]
        in_shape = tuple(int(x) for x in in0["shape"])
        if in_shape != EXPECTED_IN_SHAPE:
            errors.append(f"input shape {in_shape} != {EXPECTED_IN_SHAPE}")
        if in0["dtype"] != np.int8:
            errors.append(f"input dtype {in0['dtype']} != int8")
        in_scale, in_zp = in0["quantization"]
        details["input_quantization"] = {"scale": float(in_scale), "zero_point": int(in_zp)}

    if len(out_dets) != 1:
        errors.append(f"expected 1 output tensor, got {len(out_dets)}")
    else:
        out0 = out_dets[0]
        out_shape = tuple(int(x) for x in out0["shape"])
        out_scale, out_zp = out0["quantization"]
        details["output_quantization"] = {"scale": float(out_scale), "zero_point": int(out_zp)}
        if out_shape != EXPECTED_OUT_SHAPE:
            errors.append(f"output shape {out_shape} != {EXPECTED_OUT_SHAPE}")
        if out0["dtype"] != np.uint8:
            errors.append(f"output dtype {out0['dtype']} != uint8")
        if not math.isclose(float(out_scale), EXPECTED_OUT_SCALE, rel_tol=0.0, abs_tol=1e-7):
            errors.append(f"output scale {out_scale} != {EXPECTED_OUT_SCALE} (1/256)")
        if int(out_zp) != EXPECTED_OUT_ZP:
            errors.append(f"output zero_point {out_zp} != {EXPECTED_OUT_ZP}")

    # 2. XNNPACK delegation parity
    del_cnt = cand_part["delegate_count"]
    non_del_set = cand_part["non_delegated_op_set"]
    stock_non_del_set = stock_part["non_delegated_op_set"]
    all_sg_ops = {op for ops in cand_fb["subgraph_op_names"] for op in ops}
    details["delegate_count"] = del_cnt
    details["non_delegated_ops"] = cand_part["non_delegated_ops"]
    details["non_delegated_op_set"] = non_del_set
    details["stock_non_delegated_op_set"] = stock_non_del_set

    if del_cnt != 1:
        errors.append(f"XNNPACK DELEGATE partition count {del_cnt} != 1")
    if non_del_set != stock_non_del_set:
        errors.append(f"non-delegated op set {non_del_set} != stock {stock_non_del_set}")
    if "SPLIT_V" in all_sg_ops:
        errors.append("forbidden op SPLIT_V present in model")

    # 3. FlatBuffer operator_codes version parity
    details["operator_codes"] = cand_fb["opcodes"]
    if cand_fb["custom_ops"] != stock_fb["custom_ops"]:
        errors.append(f"custom ops {cand_fb['custom_ops']} != stock {stock_fb['custom_ops']}")
    stock_max = stock_fb["max_versions"]
    for oc in cand_fb["opcodes"]:
        if oc["custom_code"]:
            continue
        code = oc["code"]
        ver = oc["version"]
        if code not in stock_max:
            errors.append(f"operator {oc['name']} (code={code}) not in stock operator_codes")
        elif ver > stock_max[code]:
            errors.append(f"operator {oc['name']} version {ver} > stock max version {stock_max[code]}")

    # 4. Manifest checks
    if man_p.exists():
        try:
            man = json.loads(man_p.read_text())
        except Exception as exc:
            errors.append(f"failed to parse manifest {man_p}: {exc}")
            man = None
        if isinstance(man, dict):
            if man.get("type") != "micro":
                errors.append(f"manifest type {man.get('type')!r} != 'micro'")
            if man.get("wake_word") != "Alexa":
                errors.append(f"manifest wake_word {man.get('wake_word')!r} != 'Alexa'")
            if "model" in man:
                details["manifest_model"] = man["model"]
                if man["model"] != tflite_p.name:
                    warnings.append(f"manifest model {man['model']!r} != tflite filename {tflite_p.name!r}")
            micro = man.get("micro")
            if not isinstance(micro, dict):
                errors.append("manifest missing 'micro' object")
            else:
                pc = micro.get("probability_cutoff")
                ws = micro.get("sliding_window_size")
                fss = micro.get("feature_step_size")
                if not isinstance(pc, (int, float)) or isinstance(pc, bool) or not math.isfinite(float(pc)) or float(pc) <= 0.0:
                    errors.append(f"invalid micro.probability_cutoff: {pc!r}")
                else:
                    pc_f = float(pc)
                    details["manifest_probability_cutoff"] = pc_f
                    if pc_f > 0.95:
                        warnings.append(f"manifest probability_cutoff {pc_f:.3f} > 0.95 (slider headroom compressed)")
                if not isinstance(ws, int) or isinstance(ws, bool) or ws <= 0:
                    errors.append(f"invalid micro.sliding_window_size: {ws!r}")
                else:
                    details["sliding_window_size"] = ws
                if fss is not None and fss != 10:
                    errors.append(f"micro.feature_step_size {fss!r} != 10")
        elif man is not None:
            errors.append("manifest root must be a JSON object")
    elif require_manifest:
        errors.append(f"manifest not found: {man_p}")
    else:
        man_p_str = None
        details["manifest_skipped"] = True
        return VerificationResult(len(errors) == 0, str(tflite_p), man_p_str, errors, warnings, details)

    return VerificationResult(len(errors) == 0, str(tflite_p), str(man_p), errors, warnings, details)


def main() -> None:
    ap = argparse.ArgumentParser(description="Verify candidate alexa.tflite + alexa.json deployability")
    ap.add_argument("tflite", type=Path)
    ap.add_argument("--json", type=Path, default=None, help="Manifest path (default: <tflite>.json)")
    ap.add_argument("--stock", type=Path, default=STOCK_TFLITE, help="Stock reference tflite")
    ap.add_argument("--no-manifest", action="store_true", help="Skip manifest check if missing")
    args = ap.parse_args()

    res = verify_model(args.tflite, args.json, stock_path=args.stock, require_manifest=not args.no_manifest)
    print(json.dumps(res.to_dict(), indent=2))
    sys.exit(0 if res.ok else 1)


if __name__ == "__main__":
    main()
