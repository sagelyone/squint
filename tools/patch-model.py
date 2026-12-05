#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Rewrites BiRefNet-lite's ONNX graph so ONNX Runtime Web's WebGPU backend runs all of it.

Its deformable convolutions compute sampling indices in int64, which the WebGPU backend can't
Clip, so it runs those nodes on the CPU and copies between GPU and CPU about a hundred times a
pass. The indices are whole numbers well within float32's exact range, so this computes them in
float32 and casts them to int64 only where GatherND takes them. It also turns Sums of more than
two inputs into chains of Adds in the same order. Results on the CPU are unchanged.

Usage: python3 tools/patch-model.py IN.onnx OUT.onnx   (needs `pip install onnx numpy`)
"""

import sys
from collections import defaultdict

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

# Ops the indices pass through on their way to GatherND: these take them on their first input,
# the others as all their inputs, whose integer constants then become float32.
DATA_ONLY = {'Slice', 'Reshape'}
ALL_INPUTS = {'Add', 'Clip', 'Concat'}


def patch(graph):
    producer = {out: node for node in graph.node for out in node.output}
    consumers = defaultdict(list)
    for node in graph.node:
        for i, name in enumerate(node.input):
            consumers[name].append((node, i))

    # 1. Keep each floored index as float32: drop its Cast to int64.
    dropped, edges, floats = set(), [], set()
    for cast in graph.node:
        if cast.op_type != 'Cast' or cast.input[0] not in producer or producer[cast.input[0]].op_type != 'Floor':
            continue
        assert helper.get_attribute_value(cast.attribute[0]) == TensorProto.INT64, cast.name
        for node, i in consumers[cast.output[0]]:
            node.input[i] = cast.input[0]
            edges.append((node, i))
        dropped.add(id(cast))
        floats.add(cast.input[0])

    # 2. Follow the indices forward, making the integer constants they meet float32.
    operands, gathers = set(), set()
    while edges:
        node, i = edges.pop()
        if node.op_type == 'GatherND' and i == 1:
            gathers.add(id(node))
            continue
        assert node.op_type in ALL_INPUTS or (node.op_type in DATA_ONLY and i == 0), node.name
        if node.op_type in ALL_INPUTS:
            operands.update(name for name in node.input if name)
        for out in node.output:
            if out not in floats:
                floats.add(out)
                edges.extend(consumers[out])
    constants = operands - floats
    for name in constants:
        const = producer[name]
        assert const.op_type == 'Constant', name
        assert all(n.op_type in ALL_INPUTS for n, _ in consumers[name]), name
        tensor = const.attribute[0].t
        value = numpy_helper.to_array(tensor)
        assert value.dtype == np.int64, name
        tensor.CopyFrom(numpy_helper.from_array(value.astype(np.float32), tensor.name))

    nodes, sums = [], 0
    for node in graph.node:
        if id(node) in dropped:
            continue
        # 3. Cast the indices to int64 where GatherND takes them.
        if id(node) in gathers:
            indices = f'{node.input[1]}_int64_{node.name}'
            nodes.append(helper.make_node('Cast', [node.input[1]], [indices], f'{indices}_cast', to=TensorProto.INT64))
            node.input[1] = indices
        # 4. Sum many inputs as a chain of Adds.
        if node.op_type == 'Sum' and len(node.input) > 2:
            total = node.input[0]
            for k, name in enumerate(node.input[1:], 1):
                out = node.output[0] if k == len(node.input) - 1 else f'{node.output[0]}_{k}'
                nodes.append(helper.make_node('Add', [total, name], [out], f'{node.name}_add{k}'))
                total = out
            sums += 1
            continue
        nodes.append(node)
    graph.ClearField('node')
    graph.node.extend(nodes)
    # 5. Drop inferred types, which no longer hold.
    graph.ClearField('value_info')
    return len(dropped), len(constants), len(gathers), sums


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    model = onnx.load(sys.argv[1])
    casts, constants, gathers, sums = patch(model.graph)
    onnx.checker.check_model(model)
    onnx.save(model, sys.argv[2])
    print(f'{casts} Casts removed, {constants} constants converted, {gathers} index Casts added, {sums} Sums replaced')
