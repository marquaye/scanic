# Converts the DocCornerNet LEAN ONNX model into the weight blob the wasm_nn
# engine loads and the layer table it is compiled with.
#
#   python wasm_nn/tools/convert.py
#
# Reads  scripts/ml-spike/model/doccornernet_lean.onnx
# Writes scanic-ml/dist/doccornernet_lean.bin  (little endian f32)
#        wasm_nn/src/layers.rs                 (offsets and shapes)
#
# Batch norm (the Mul and Add after a conv) is folded into the conv weights and
# bias. Weight layouts are the ones the Rust kernels expect:
#   pointwise 1x1 : panels [N/8][K][8]   (an N % 8 == 4 tail gets a [K][4] panel)
#   depthwise 3x3 : [9][C]
#   first conv    : [27 = ky,kx,ci][16]
#   1d conv k     : [k][Cin][Cout], in panels of 8 output columns
#   gemm          : [in][out]
#   bins          : the 224 SimCC bin centers
import os
import numpy as np
import onnx
from onnx import numpy_helper

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
MODEL = os.path.join(ROOT, 'scripts', 'ml-spike', 'model', 'doccornernet_lean.onnx')
WEIGHTS_OUT = os.path.join(ROOT, 'scanic-ml', 'dist', 'doccornernet_lean.bin')
LAYERS_OUT = os.path.join(ROOT, 'wasm_nn', 'src', 'layers.rs')

m = onnx.load(MODEL)
g = m.graph
init = {}
for i in g.initializer:
    init[i.name] = numpy_helper.to_array(i)
consumers = {}
for n in g.node:
    for x in n.input:
        consumers.setdefault(x, []).append(n)


def only_consumer(name):
    c = consumers.get(name, [])
    return c[0] if len(c) == 1 else None


def follow_affine(out, channels):
    """Folds Squeeze, Mul(const) and Add(const) chains after a conv.
    Returns (scale, shift) with y = conv * scale + shift, per output channel."""
    scale, shift = None, None
    cur = out
    while True:
        n = only_consumer(cur)
        if n is None:
            break
        if n.op_type == 'Squeeze':
            cur = n.output[0]
            continue
        if n.op_type in ('Mul', 'Add') and len(n.input) == 2 and n.input[1] in init and init[n.input[1]].size > 1:
            v = init[n.input[1]].reshape(-1)
            assert v.size == channels, f'{n.name}: constant is not per output channel'
            if scale is None:
                scale = np.ones_like(v)
                shift = np.zeros_like(v)
            if n.op_type == 'Mul':
                scale = scale * v
                shift = shift * v
            else:
                shift = shift + v
            cur = n.output[0]
            continue
        break
    return scale, shift


layers = []
blob = []
offset = 0


def emit(arr):
    global offset
    a = np.ascontiguousarray(arr, dtype=np.float32).reshape(-1)
    o = offset
    blob.append(a)
    offset += a.size
    return o


for n in g.node:
    if n.op_type == 'Conv':
        W = init[n.input[1]]
        b = init[n.input[2]] if len(n.input) > 2 else np.zeros(W.shape[0], np.float32)
        scale, shift = follow_affine(n.output[0], W.shape[0])
        if scale is not None:
            W = W * scale[:, None, None, None]
            b = b * scale + shift
        co, ci, kh, kw = W.shape
        group = [a.i for a in n.attribute if a.name == 'group'][0]
        if group > 1:
            assert kh == 3 and kw == 3 and ci == 1, f'{n.name}: only 3x3 depthwise is supported'
            kind = 'dw'
            w = W.reshape(co, 9).T
        elif kh == 3 and kw == 3:
            kind = 'conv3'
            w = W.transpose(2, 3, 1, 0).reshape(27, co)
        elif kh == 1 and kw == 1:
            kind = 'pw'
            wt = W.reshape(co, ci).T
            panels = []
            j = 0
            while j < co:
                nr = 8 if co - j >= 8 else 4
                assert co - j >= nr
                panels.append(wt[:, j:j + nr].reshape(-1))
                j += nr
            w = np.concatenate(panels)
        else:
            assert kh == 1, f'{n.name}: only 1 x k (1d) convolutions are supported'
            kind = 'c1d'
            wt = W[:, :, 0, :].transpose(2, 1, 0).reshape(kw * ci, co)
            w = np.concatenate([wt[:, j:j + 8].reshape(-1) for j in range(0, co, 8)])
        layers.append((kind, emit(w), emit(b), ci, co, kh * kw if kind == 'c1d' else 0, n.output[0]))
    elif n.op_type == 'Gemm':
        attrs = {a.name: onnx.helper.get_attribute_value(a) for a in n.attribute}
        assert attrs.get('transB', 0) == 0 and attrs.get('transA', 0) == 0, f'{n.name}: transposed Gemm'
        assert attrs.get('alpha', 1.0) == 1.0 and attrs.get('beta', 1.0) == 1.0, f'{n.name}: scaled Gemm'
        W = init[n.input[1]]
        b = init[n.input[2]]
        layers.append(('gemm', emit(W), emit(b), W.shape[0], W.shape[1], 0, n.output[0]))
    elif n.op_type == 'MatMul' and n.input[1] in init:
        bins = init[n.input[1]].reshape(-1)
        known = [l for l in layers if l[0] == 'bins']
        if known:
            # The engine stores one bin table and uses it for both axes.
            assert np.array_equal(bins, known[0][7]), f'{n.name}: a second, different bin table'
            continue
        layers.append(('bins', emit(bins), 0, bins.size, 1, 0, n.output[0], bins))

weights = np.concatenate(blob)
os.makedirs(os.path.dirname(WEIGHTS_OUT), exist_ok=True)
weights.astype('<f4').tofile(WEIGHTS_OUT)
with open(LAYERS_OUT, 'w', newline='\n') as f:
    f.write('// Generated by convert.py. (weight offset, bias offset, cin, cout, k) in graph order.\n')
    f.write(f'pub const WEIGHT_FLOATS: usize = {weights.size};\n')
    f.write(f'pub const LAYERS: [(usize, usize, usize, usize, usize); {len(layers)}] = [\n')
    for i, (kind, wo, bo, ci, co, k, name, *_) in enumerate(layers):
        f.write(f'    ({wo}, {bo}, {ci}, {co}, {k}), // {i} {kind} {name}\n')
    f.write('];\n')
print(f'{len(layers)} layers, {weights.size} floats, {weights.size * 4} bytes')
print(f'wrote {os.path.relpath(WEIGHTS_OUT, ROOT)} and {os.path.relpath(LAYERS_OUT, ROOT)}')
