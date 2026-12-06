"""Export a trained head as a single self-contained openWakeWord classifier ONNX for Kiosk Satellite.

Graph (same shape and ops as the bundled alexa.onnx): input "input" float [1,16,96] -> Reshape
[1,1536] -> Gemm/Relu -> Gemm/Relu -> Gemm -> Sigmoid -> output "output" [1,1].
The temperature tau and calibration shift b are folded into the last Gemm: output = sigmoid(z / tau + b).
Scratch-trained heads have logits ~2.5-3x wider than the stock head; tau=3 restores a usable
response to the tablet cutoff (0.30-0.40) and its 75% near-miss band.
Opset 12, IR version 7 (Kiosk Satellite bundles ONNX Runtime 1.15.1 and patches IR > 9 down to
9; opset 12 / IR 7 is what the bundled models use). Weights are embedded initializers (no
external data file).

Checks after writing: onnxruntime loads it, input/output shapes, no external data, the output
matches the PyTorch model (+ shift) on real windows, and the file is named alexa.onnx.

Usage: python export.py <model.pt> <shift> <out_dir> [--name alexa] [--tau T]
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnx import TensorProto, helper, numpy_helper

from train import Head, Seqs


def build(state: dict, shift: float, tau: float = 1.0) -> onnx.ModelProto:
    W = {k: v.detach().cpu().numpy().astype(np.float32) for k, v in state.items()}
    W["l2.weight"] = W["l2.weight"] / np.float32(tau)  # temperature: output = sigmoid(z / tau + shift)
    b2 = W["l2.bias"] / np.float32(tau) + np.float32(shift)
    inits = [
        numpy_helper.from_array(np.array([1, 1536], np.int64), "shape"),
        numpy_helper.from_array(W["l0.weight"], "w0"), numpy_helper.from_array(W["l0.bias"], "b0"),
        numpy_helper.from_array(W["l1.weight"], "w1"), numpy_helper.from_array(W["l1.bias"], "b1"),
        numpy_helper.from_array(W["l2.weight"], "w2"), numpy_helper.from_array(b2.astype(np.float32), "b2"),
    ]
    nodes = [
        helper.make_node("Reshape", ["input", "shape"], ["flat"]),
        helper.make_node("Gemm", ["flat", "w0", "b0"], ["h0"], transB=1),
        helper.make_node("Relu", ["h0"], ["r0"]),
        helper.make_node("Gemm", ["r0", "w1", "b1"], ["h1"], transB=1),
        helper.make_node("Relu", ["h1"], ["r1"]),
        helper.make_node("Gemm", ["r1", "w2", "b2"], ["logit"], transB=1),
        helper.make_node("Sigmoid", ["logit"], ["output"]),
    ]
    g = helper.make_graph(nodes, "alexa", [helper.make_tensor_value_info("input", TensorProto.FLOAT, [1, 16, 96])],
                          [helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 1])], inits)
    m = helper.make_model(g, opset_imports=[helper.make_opsetid("", 12)], producer_name="wakeword-lab trackB")
    m.ir_version = 7
    onnx.checker.check_model(m, full_check=True)
    return m


def verify(path: Path, model: Head, shift: float, tau: float = 1.0) -> dict:
    raw = path.read_bytes()
    assert raw[0] == 0x08 and raw[1] == 7, "IR version byte"
    m = onnx.load(str(path))
    assert not any(t.data_location == TensorProto.EXTERNAL for t in m.graph.initializer), "external data"
    assert [o.version for o in m.opset_import] == [12]
    s = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    assert [i.shape for i in s.get_inputs()] == [[1, 16, 96]]
    ev = Seqs("eval")
    x, mask = ev.batch(list(range(0, len(ev), max(1, len(ev) // 40))))
    with torch.no_grad():
        ref = torch.sigmoid(model.seq(x) / tau + shift)[mask].numpy()
    got = []
    for j in range(len(x)):
        S = x[j].numpy()
        W = np.stack([S[t : t + 16] for t in np.flatnonzero(mask[j].numpy())])
        got += [s.run(None, {s.get_inputs()[0].name: w[None]})[0].item() for w in W]
    err = float(np.abs(np.array(got) - ref).max())
    assert err < 1e-4, err
    return {"max_abs_diff_vs_torch": err, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
            "ir_version": 7, "opset": 12}


def export(pt: Path, shift: float, out_dir: Path, name: str = "alexa", meta: dict | None = None, tau: float = 1.0) -> Path:
    state = torch.load(pt, map_location="cpu")
    model = Head(state["l0.weight"].shape[0])
    model.load_state_dict(state)
    model.eval()
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{name}.onnx"
    onnx.save_model(build(state, shift, tau), str(path), save_as_external_data=False)
    info = verify(path, model, shift, tau)
    (out_dir / "export.json").write_text(json.dumps({"source": str(pt), "shift": shift, "temperature": tau, **info, **(meta or {})}, indent=1))
    return path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pt")
    ap.add_argument("shift", type=float)
    ap.add_argument("out_dir")
    ap.add_argument("--name", default="alexa")
    ap.add_argument("--tau", type=float, default=1.0)
    a = ap.parse_args()
    p = export(Path(a.pt), a.shift, Path(a.out_dir), a.name, tau=a.tau)
    print(p, (Path(a.out_dir) / "export.json").read_text())


if __name__ == "__main__":
    main()
