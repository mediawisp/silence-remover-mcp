#!/usr/bin/env python3
"""
Extracts the 16 kHz weights of Silero VAD from the official ONNX file and writes the reference outputs that the
TypeScript implementation (src/core/vad/silero.ts) is tested against.

This is a development tool, not part of the build: the result is committed (assets/silero-vad-16k.bin and
tests/fixtures/vad/silero-reference.json), so nobody needs Python or onnxruntime to build or test this package.

    python3 -m venv .local/vad/venv && .local/vad/venv/bin/pip install onnx onnxruntime numpy
    curl -L -o .local/vad/silero_vad.onnx \
      https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx
    .local/vad/venv/bin/python scripts/vad/extract_silero.py .local/vad/silero_vad.onnx

Silero VAD is MIT licensed (c) 2020-present Silero Team: https://github.com/snakers4/silero-vad

File layout of silero-vad-16k.bin (all little endian):
    bytes 0..3    magic "ASRV"
    bytes 4..7    format version (u32, 1)
    bytes 8..11   number of float32 values that follow (u32)
    bytes 12..15  reserved (0)
    then          float32 arrays in the order of TENSORS below, each stored as the ONNX file stores it
                  (convolution weights are [out][in][kernel]; recurrent weights are [4 * hidden][input]).
"""
import hashlib
import json
import struct
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import numpy_helper

ROOT = Path(__file__).resolve().parents[2]
MODEL_OUT = ROOT / "assets" / "silero-vad-16k.bin"
REFERENCE_OUT = ROOT / "tests" / "fixtures" / "vad" / "silero-reference.json"

TENSORS = [
    ("16k/stft.forward_basis_buffer", (258, 1, 256)),
    ("16k/encoder.0.reparam_conv.weight", (128, 129, 3)),
    ("16k/encoder.0.reparam_conv.bias", (128,)),
    ("16k/encoder.1.reparam_conv.weight", (64, 128, 3)),
    ("16k/encoder.1.reparam_conv.bias", (64,)),
    ("16k/encoder.2.reparam_conv.weight", (64, 64, 3)),
    ("16k/encoder.2.reparam_conv.bias", (64,)),
    ("16k/encoder.3.reparam_conv.weight", (128, 64, 3)),
    ("16k/encoder.3.reparam_conv.bias", (128,)),
    ("16k/decoder.rnn.weight_ih", (512, 128)),
    ("16k/decoder.rnn.weight_hh", (512, 128)),
    ("16k/decoder.rnn.bias_ih", (512,)),
    ("16k/decoder.rnn.bias_hh", (512,)),
    ("16k/decoder.decoder.2.weight", (1, 128, 1)),
    ("16k/decoder.decoder.2.bias", (1,)),
]

WINDOW = 512
CONTEXT = 64
SAMPLE_RATE = 16000


def test_signal(windows: int) -> np.ndarray:
    """Deterministic, speech-like test input. The same formula is implemented in tests/unit/vad."""
    n = windows * WINDOW
    out = np.zeros(n, dtype=np.float64)
    seed = 12345
    phase = 0.0
    for i in range(n):
        seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
        noise = (seed / 4294967296.0 - 0.5) * 2.0
        t = i / SAMPLE_RATE
        # Pitch glides between 110 and 190 Hz; a harmonic stack with a falling spectrum stands in for a voice.
        f0 = 150.0 + 40.0 * np.sin(2 * np.pi * 0.7 * t)
        phase += 2 * np.pi * f0 / SAMPLE_RATE
        voiced = 0.0
        for h in range(1, 13):
            voiced += np.sin(h * phase) / (h ** 1.2)
        # Syllable-like amplitude envelope: 0.45 s on, 0.25 s off.
        cycle = t % 0.7
        env = 0.0 if cycle >= 0.45 else np.sin(np.pi * cycle / 0.45) ** 0.5
        out[i] = 0.35 * env * voiced + 0.004 * noise
    return out.astype(np.float32)


def load_16k_branch(model: onnx.ModelProto):
    iff = [n for n in model.graph.node if n.op_type == "If"][0]
    then = [a.g for a in iff.attribute if a.name == "then_branch"][0]
    # The graph tests `sr == 16000` and runs `then_branch` when it holds.
    compare = [n for n in model.graph.node if n.op_type == "Equal"][0]
    const = [n for n in model.graph.node if n.op_type == "Constant"][0]
    assert numpy_helper.to_array(const.attribute[0].t).item() == 16000, "unexpected sample rate constant"
    assert list(compare.input) == ["sr", const.output[0]] and iff.input[0] == compare.output[0]
    return {t.name: numpy_helper.to_array(t) for t in then.initializer}


def main(onnx_path: str) -> None:
    raw = Path(onnx_path).read_bytes()
    model = onnx.load_from_string(raw)
    tensors = load_16k_branch(model)

    chunks = []
    for name, shape in TENSORS:
        arr = tensors[name]
        assert arr.shape == shape and arr.dtype == np.float32, (name, arr.shape, arr.dtype)
        chunks.append(np.ascontiguousarray(arr, dtype="<f4").ravel())
    flat = np.concatenate(chunks)
    header = b"ASRV" + struct.pack("<III", 1, flat.size, 0)
    MODEL_OUT.parent.mkdir(parents=True, exist_ok=True)
    MODEL_OUT.write_bytes(header + flat.astype("<f4").tobytes())
    weights_sha = hashlib.sha256(MODEL_OUT.read_bytes()).hexdigest()
    print(f"wrote {MODEL_OUT} ({MODEL_OUT.stat().st_size} bytes, {flat.size} floats)")

    # Reference run with the real onnxruntime, exactly as Silero's own wrapper drives the model.
    windows = 96
    signal = test_signal(windows)
    session = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
    state = np.zeros((2, 1, 128), dtype=np.float32)
    context = np.zeros((1, CONTEXT), dtype=np.float32)
    probs = []
    checkpoints = {}
    for w in range(windows):
        chunk = signal[w * WINDOW:(w + 1) * WINDOW][None, :]
        x = np.concatenate([context, chunk], axis=1)
        out, state = session.run(None, {"input": x, "state": state, "sr": np.array(SAMPLE_RATE, dtype=np.int64)})
        context = x[:, -CONTEXT:]
        probs.append(float(out[0, 0]))
        if w in (11, 47, windows - 1):
            checkpoints[str(w)] = {"h": [float(v) for v in state[0, 0]], "c": [float(v) for v in state[1, 0]]}

    # A second, harsher input: digital silence, full-scale uniform noise, digital silence. The noise comes from the
    # same integer generator as the first signal, so the TypeScript test can rebuild it exactly.
    seed = 987654321
    noise = np.zeros(8 * WINDOW)
    for i in range(noise.size):
        seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
        noise[i] = (seed / 4294967296.0 - 0.5) * 2.0
    harsh = np.concatenate([np.zeros(8 * WINDOW), noise, np.zeros(4 * WINDOW)]).astype(np.float32)
    state = np.zeros((2, 1, 128), dtype=np.float32)
    context = np.zeros((1, CONTEXT), dtype=np.float32)
    harsh_probs = []
    for w in range(len(harsh) // WINDOW):
        chunk = harsh[w * WINDOW:(w + 1) * WINDOW][None, :]
        x = np.concatenate([context, chunk], axis=1)
        out, state = session.run(None, {"input": x, "state": state, "sr": np.array(SAMPLE_RATE, dtype=np.int64)})
        context = x[:, -CONTEXT:]
        harsh_probs.append(float(out[0, 0]))

    REFERENCE_OUT.parent.mkdir(parents=True, exist_ok=True)
    REFERENCE_OUT.write_text(
        json.dumps(
            {
                "model": {
                    "name": "silero_vad.onnx",
                    "sha256": hashlib.sha256(raw).hexdigest(),
                    "weightsFileSha256": weights_sha,
                    "onnxruntime": ort.__version__,
                    "note": "16 kHz branch, window 512 + context 64, as driven by silero-vad's OnnxWrapper",
                },
                "speechLike": {"windows": windows, "probabilities": probs, "checkpoints": checkpoints},
                "harsh": {"probabilities": harsh_probs},
            },
            indent=1,
        )
        + "\n"
    )
    print(f"wrote {REFERENCE_OUT}")
    print("probability range on the speech-like signal:", min(probs), max(probs))
    print("share above 0.5:", sum(p > 0.5 for p in probs) / len(probs))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
