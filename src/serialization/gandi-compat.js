'use strict';

/**
 * @fileoverview Gandi3 compatibility layer (R78).
 *
 * Native representation inside SKYEditor:
 *  - operator_arithmetic / operator_compare / operator_logic keep their
 *    Gandi3 compact form (NUM1..NUMn or OPERAND1..OPERANDn + OP1..OPn-1 fields,
 *    mutation.items = slot count).
 *  - operator_join keeps STRING1..STRINGn + mutation.items for n > 2.
 *  - control_if / control_if_else keep CONDITION / CONDITION2.., SUBSTACK /
 *    SUBSTACK3.., SUBSTACK2 (else) and mutation.elif / mutation.else / base.
 *
 * Import:
 *  - restore SKYEditor fallback markers (mutation.skyGandi) of R75 blocks;
 *  - restore Gandi3 downgraded nested fallback trees back into the native
 *    special shapes listed above (losslessly, without leaving the fallback
 *    tree behind);
 *  - normalize native compact blocks (pruning stale inputs, rebuilding fields,
 *    canonical singleton mutations).
 *
 * Export:
 *  - only when needed, deep-clone and downgrade the special shapes into
 *    standard Scratch nested block trees with Gandi3-readable mutation
 *    breadcrumbs (items/ops/cmps/lops/elif/else/base); standard Scratch editors
 *    can open the result and SKYEditor can restore native shapes on re-import;
 *  - rewrite SKYEditor's extra runtime core blocks (movegrids / delta time /
 *    per second / framerate) into gandiCore_* extension blocks and attach the
 *    self-contained gandiCore extension (extensionURLs data URL). Editors that
 *    support project-embedded extensions load them as extension blocks;
 *    SKYEditor restores the native core opcodes on re-import. RemixWarp's
 *    operator_pi (π) is likewise exported as a remixWarpCore_pi extension block
 *    with its own embedded extension, and restored natively on re-import.
 *    operator_power / operator_strictequals keep their standard Scratch
 *    fallback + skyGandi marker so older exported projects remain readable.
 */

const {
    MAX_ITEMS,
    ARITH_OPCODE,
    COMPARE_OPCODE,
    LOGIC_OPCODE,
    JOIN_OPCODE,
    IF_OPCODE,
    IF_ELSE_OPCODE,
    ARITH_BY_OP,
    COMPARE_BY_OP,
    COMPARE_NEGATED,
    LOGIC_BY_OP
} = require('../util/gandi-extensible');
const {
    getCoreExtensionOpcode,
    getNativeOpcodeForCoreExtension
} = require('./gandi-core-extension');
const {
    getRemixWarpCoreExtensionOpcode,
    getNativeOpcodeForRemixWarpCoreExtension
} = require('./remixwarp-core-extension');

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

const CORE_EXTENSION_NATIVE_OPCODES = new Set([
    'motion_movegrids',
    'sensing_deltatime',
    'sensing_persecond',
    'sensing_framerate'
]);

const REMIXWARP_CORE_NATIVE_OPCODES = new Set([
    'operator_pi'
]);

const NATIVE_OPCODES = new Set([
    'motion_movegrids',
    'sensing_deltatime',
    'sensing_persecond',
    'sensing_framerate',
    'operator_pi',
    'operator_power',
    'operator_strictequals'
]);

const NUMERIC_PRIMITIVES = new Set([
    'math_number',
    'math_positive_number',
    'math_whole_number',
    'math_integer',
    'math_angle'
]);

const GANDI_MARKER_KEY = 'skyGandi';

const ARITH_DEFAULT_OP = '+';
const COMPARE_DEFAULT_OP = '>';
const LOGIC_DEFAULT_OP = '&';

const VARIADIC_SPECS = {
    [ARITH_OPCODE]: {
        kind: 'arithmetic',
        prefix: 'NUM',
        mutationKey: 'ops',
        defaultOp: ARITH_DEFAULT_OP,
        opcodeBy: ARITH_BY_OP,
        shadowKind: 'number'
    },
    [COMPARE_OPCODE]: {
        kind: 'compare',
        prefix: 'OPERAND',
        mutationKey: 'cmps',
        defaultOp: COMPARE_DEFAULT_OP,
        opcodeBy: COMPARE_BY_OP,
        shadowKind: 'text'
    },
    [LOGIC_OPCODE]: {
        kind: 'logic',
        prefix: 'OPERAND',
        mutationKey: 'lops',
        defaultOp: LOGIC_DEFAULT_OP,
        opcodeBy: LOGIC_BY_OP,
        shadowKind: null
    }
};

const KIND_SPECS = {
    arithmetic: VARIADIC_SPECS[ARITH_OPCODE],
    compare: VARIADIC_SPECS[COMPARE_OPCODE],
    logic: VARIADIC_SPECS[LOGIC_OPCODE]
};

const nextGeneratedId = (blocks, hint) => {
    let index = 0;
    let id = '';
    do {
        id = `skyGandi_${hint}_${index++}`;
    } while (hasOwn(blocks, id));
    return id;
};

const createRawBlock = (id, opcode, parent) => ({
    id,
    opcode,
    next: null,
    parent: parent || null,
    shadow: false,
    topLevel: false,
    inputs: {},
    fields: {}
});

const cloneDescriptor = descriptor => {
    if (!descriptor) return null;
    const block = descriptor.block || null;
    const shadow = descriptor.shadow || null;
    if (!block && !shadow) return null;
    return {block, shadow};
};

const makeDescriptor = (name, source) => {
    const copy = cloneDescriptor(source);
    if (!copy) return null;
    return {name, block: copy.block, shadow: copy.shadow};
};

const reparentDescriptor = (blocks, descriptor, parentId) => {
    if (!descriptor) return;
    for (const key of ['block', 'shadow']) {
        const childId = descriptor[key];
        if (childId && blocks[childId]) {
            blocks[childId].parent = parentId;
        }
    }
};

const attachInput = (blocks, targetId, inputName, source) => {
    if (!source) return null;
    const sourceDescriptor = typeof source === 'string' ? {block: source, shadow: null} : source;
    const descriptor = makeDescriptor(inputName, sourceDescriptor);
    if (!descriptor) return null;
    blocks[targetId].inputs[inputName] = descriptor;
    reparentDescriptor(blocks, descriptor, targetId);
    return descriptor;
};

const cloneBlockTree = (blocks, sourceId, newParentId) => {
    if (!sourceId) return null;
    const source = blocks[sourceId];
    if (!source) return null;

    const newId = nextGeneratedId(blocks, 'copy');
    const copy = JSON.parse(JSON.stringify(source));
    copy.id = newId;
    copy.parent = newParentId;
    copy.next = null;
    copy.topLevel = false;
    delete copy.x;
    delete copy.y;
    if (!copy.inputs) copy.inputs = {};
    if (!copy.fields) copy.fields = {};
    blocks[newId] = copy;

    const sourceInputs = source.inputs || {};
    for (const inputName of Object.keys(sourceInputs)) {
        const sourceDescriptor = sourceInputs[inputName];
        if (!sourceDescriptor) continue;
        const newBlock = cloneBlockTree(blocks, sourceDescriptor.block, newId);
        let newShadow = null;
        if (sourceDescriptor.shadow === sourceDescriptor.block) {
            newShadow = newBlock;
        } else {
            newShadow = cloneBlockTree(blocks, sourceDescriptor.shadow, newId);
        }
        copy.inputs[inputName] = {
            name: inputName,
            block: newBlock,
            shadow: newShadow
        };
    }
    return newId;
};

const cloneDescriptorTree = (blocks, source, newParentId, inputName) => {
    const copy = cloneDescriptor(source);
    if (!copy) return null;
    const newBlock = cloneBlockTree(blocks, copy.block, newParentId);
    let newShadow = null;
    if (copy.shadow === copy.block) {
        newShadow = newBlock;
    } else {
        newShadow = cloneBlockTree(blocks, copy.shadow, newParentId);
    }
    return {name: inputName, block: newBlock, shadow: newShadow};
};

const describeDescriptor = (blocks, descriptor, seen = new Set(), depth = 0) => {
    if (!descriptor || depth > 256) return 'null';
    const blockId = descriptor.block || null;
    const shadowId = descriptor.shadow || null;
    if (!blockId && !shadowId) return 'null';
    return JSON.stringify({
        block: describeBlockTree(blocks, blockId, seen, depth + 1),
        shadow: describeBlockTree(blocks, shadowId, seen, depth + 1)
    });
};

const describeBlockTree = (blocks, blockId, seen, depth) => {
    if (!blockId || depth > 256) return null;
    if (seen.has(blockId)) return {cycle: true};
    const block = blocks[blockId];
    if (!block) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(blockId);

    const fields = {};
    if (block.fields) {
        for (const fieldName of Object.keys(block.fields).sort()) {
            const field = block.fields[fieldName];
            fields[fieldName] = field ? field.value : null;
        }
    }
    const mutation = {};
    if (block.mutation && typeof block.mutation === 'object') {
        for (const key of Object.keys(block.mutation).sort()) {
            if (key === 'tagName' || key === 'children') continue;
            if (block.mutation[key] === undefined) continue;
            mutation[key] = block.mutation[key];
        }
    }
    const inputs = {};
    if (block.inputs) {
        for (const inputName of Object.keys(block.inputs).sort()) {
            inputs[inputName] = {
                block: describeBlockTree(blocks, block.inputs[inputName].block, nextSeen, depth + 1),
                shadow: describeBlockTree(blocks, block.inputs[inputName].shadow, nextSeen, depth + 1)
            };
        }
    }
    return {
        opcode: block.opcode,
        shadow: !!block.shadow,
        fields,
        mutation,
        inputs
    };
};

const collectDescriptorIds = (blocks, descriptor, target, depth = 0) => {
    if (!descriptor || depth > 256) return;
    for (const id of [descriptor.block, descriptor.shadow]) {
        if (!id || target.has(id) || !blocks[id]) continue;
        target.add(id);
        const block = blocks[id];
        if (!block.inputs) continue;
        for (const inputName of Object.keys(block.inputs)) {
            collectDescriptorIds(blocks, block.inputs[inputName], target, depth + 1);
        }
    }
};

const deleteSubtree = (blocks, blockId, protectedIds, depth = 0) => {
    if (!blockId || depth > 256 || !blocks[blockId] || protectedIds.has(blockId)) return;
    const block = blocks[blockId];
    delete blocks[blockId];
    if (!block.inputs) return;
    for (const inputName of Object.keys(block.inputs)) {
        const descriptor = block.inputs[inputName];
        if (!descriptor) continue;
        deleteSubtree(blocks, descriptor.block, protectedIds, depth + 1);
        deleteSubtree(blocks, descriptor.shadow, protectedIds, depth + 1);
    }
};

const makeNumberShadow = (blocks, parentId, value) => {
    const id = nextGeneratedId(blocks, 'number');
    const block = createRawBlock(id, 'math_number', parentId);
    block.shadow = true;
    block.fields = {
        NUM: {
            name: 'NUM',
            value: String(value)
        }
    };
    blocks[id] = block;
    return id;
};

const makeTextShadow = (blocks, parentId, value) => {
    const id = nextGeneratedId(blocks, 'text');
    const block = createRawBlock(id, 'text', parentId);
    block.shadow = true;
    block.fields = {
        TEXT: {
            name: 'TEXT',
            value: String(value)
        }
    };
    blocks[id] = block;
    return id;
};

const ensureSlot = (blocks, parentId, inputName, descriptor, shadowKind) => {
    const clone = cloneDescriptor(descriptor);
    if (clone) return clone;
    if (!shadowKind) return null;
    const shadowId = shadowKind === 'number' ?
        makeNumberShadow(blocks, parentId, '') : makeTextShadow(blocks, parentId, '');
    return {name: inputName, block: shadowId, shadow: shadowId};
};

const removeMarker = block => {
    if (!block.mutation || !hasOwn(block.mutation, GANDI_MARKER_KEY)) return;
    const remainingKeys = Object.keys(block.mutation).filter(key => (
        key !== 'tagName' && key !== 'children' && key !== GANDI_MARKER_KEY &&
        block.mutation[key] !== undefined
    ));
    if (remainingKeys.length === 0) {
        delete block.mutation;
    } else {
        delete block.mutation[GANDI_MARKER_KEY];
    }
};

const markMutation = (block, marker) => {
    if (!block.mutation || typeof block.mutation !== 'object') {
        block.mutation = {
            tagName: 'mutation',
            children: [],
            [GANDI_MARKER_KEY]: marker
        };
        return;
    }
    block.mutation[GANDI_MARKER_KEY] = marker;
};

const ensureMutation = (block, extra, dropKeys) => {
    const base = block.mutation && typeof block.mutation === 'object' ? block.mutation : {};
    const next = {tagName: 'mutation', children: []};
    for (const key of Object.keys(base)) {
        if (key === 'tagName' || key === 'children') continue;
        if (dropKeys && dropKeys.includes(key)) continue;
        next[key] = base[key];
    }
    if (extra) Object.assign(next, extra);
    block.mutation = next;
    return next;
};

const meaningfulMutationKeys = block => {
    if (!block || !block.mutation || typeof block.mutation !== 'object') return [];
    return Object.keys(block.mutation).filter(key => {
        if (key === 'tagName' || key === 'children') return false;
        const value = block.mutation[key];
        return value !== undefined && value !== null && value !== '';
    });
};

const isCleanMutation = block => meaningfulMutationKeys(block).length === 0;

const normalizeOpSymbol = (kind, raw) => {
    if (raw === undefined || raw === null) return null;
    const token = String(raw).trim();
    if (!token) return null;
    if (kind === 'arithmetic') {
        if (token === '+' || token === '-' || token === '*' || token === '/' || token === '^') {
            return token;
        }
        if (token === '×') return '*';
        if (token === '÷') return '/';
        return null;
    }
    if (kind === 'compare') {
        if (token === '>' || token === '<' || token === '=' ||
            token === '≠' || token === '≥' || token === '≤' || token === '≡') {
            return token;
        }
        return null;
    }
    if (kind === 'logic') {
        if (token === '&' || token === '|') return token;
        const lower = token.toLowerCase();
        if (lower === 'and' || token === '与' || token === '∧') return '&';
        if (lower === 'or' || token === '或' || token === '∨') return '|';
        return null;
    }
    return null;
};

const parseMutationOps = (raw, kind) => {
    if (raw === undefined || raw === null) return null;
    let tokens;
    if (Array.isArray(raw)) {
        tokens = raw.map(value => String(value));
    } else if (typeof raw === 'string') {
        tokens = Array.from(raw);
    } else {
        return null;
    }
    if (tokens.length === 0) return null;
    const result = [];
    for (const token of tokens) {
        const normalized = normalizeOpSymbol(kind, token);
        if (!normalized) return null;
        result.push(normalized);
    }
    return result;
};

const inferVariadicCountFromShape = (root, spec) => {
    let max = 2;
    if (root.inputs) {
        const regexp = new RegExp(`^${spec.prefix}(\\d+)$`);
        for (const inputName of Object.keys(root.inputs)) {
            const match = regexp.exec(inputName);
            if (match) max = Math.max(max, Number(match[1]));
        }
    }
    if (root.fields) {
        const regexp = /^OP(\d+)$/;
        for (const fieldName of Object.keys(root.fields)) {
            const match = regexp.exec(fieldName);
            if (match) max = Math.max(max, Number(match[1]) + 1);
        }
    }
    return Math.max(2, Math.min(MAX_ITEMS, max));
};

const resolveExportVariadicCount = (root, spec) => {
    const rawItems = root.mutation && root.mutation.items;
    if (rawItems !== undefined && rawItems !== null && rawItems !== '') {
        const parsed = parseInt(rawItems, 10);
        if (Number.isFinite(parsed) && parsed >= 2) {
            return Math.max(2, Math.min(MAX_ITEMS, parsed));
        }
    }
    return inferVariadicCountFromShape(root, spec);
};

const readNativeOps = (block, spec, count) => {
    const mutationOpsRaw = block.mutation ? block.mutation[spec.mutationKey] : undefined;
    const mutationOps = parseMutationOps(mutationOpsRaw, spec.kind) || [];
    const ops = [];
    for (let index = 1; index <= count - 1; index++) {
        const field = block.fields && block.fields[`OP${index}`];
        const fromField = field ? normalizeOpSymbol(spec.kind, field.value) : null;
        ops.push(fromField || mutationOps[index - 1] || spec.defaultOp);
    }
    return ops;
};

const readFallbackOpsInfo = (root, spec) => {
    if (!root || !root.mutation || typeof root.mutation !== 'object') return null;
    if (!hasOwn(root.mutation, spec.mutationKey)) return null;
    const ops = parseMutationOps(root.mutation[spec.mutationKey], spec.kind);
    if (!ops) return null;
    let count;
    const rawItems = root.mutation.items;
    if (rawItems !== undefined && rawItems !== null && rawItems !== '') {
        const parsed = parseInt(rawItems, 10);
        if (!Number.isFinite(parsed) || parsed < 2 || parsed > MAX_ITEMS) return null;
        count = parsed;
        if (ops.length !== count - 1) return null;
    } else {
        count = ops.length + 1;
        if (count < 2 || count > MAX_ITEMS) return null;
    }
    return {ops, count};
};

const isValidFallbackSpineMutation = (block, spec, rootOps, prefixOperands) => {
    if (!block.mutation || typeof block.mutation !== 'object') return true;
    const keys = meaningfulMutationKeys(block);
    if (keys.length === 0) return true;
    const allowed = new Set(['items', spec.mutationKey]);
    if (keys.some(key => !allowed.has(key))) return false;
    if (hasOwn(block.mutation, 'items')) {
        if (String(block.mutation.items) !== String(prefixOperands)) return false;
    }
    if (hasOwn(block.mutation, spec.mutationKey)) {
        const prefixOps = parseMutationOps(block.mutation[spec.mutationKey], spec.kind);
        if (!prefixOps || prefixOps.length !== prefixOperands - 1) return false;
        for (let index = 0; index < prefixOps.length; index++) {
            if (prefixOps[index] !== rootOps[index]) return false;
        }
    }
    return true;
};

/* -------------------------------------------------------------------------- */
/* Export helpers                                                             */
/* -------------------------------------------------------------------------- */

// 四个 Gandi3 运行时核心积木无法用标准 Scratch 积木等价表达（帧间隔、实际帧率、
// 每秒换算和按格移动都依赖运行时计时/状态），因此导出时保留为扩展积木：
// opcode 改为 gandiCore_*，扩展本身的声明与内嵌脚本由 sb3.js 写入 project.json。
const convertCoreBlockToExtension = block => {
    const extensionOpcode = getCoreExtensionOpcode(block.opcode);
    if (!extensionOpcode) return;
    block.opcode = extensionOpcode;
    // 这四个积木原生没有 mutation；如果历史上被旧版标记过，顺手清掉。
    if (block.mutation) {
        const marker = block.mutation[GANDI_MARKER_KEY];
        if (marker === 'movegrids' || marker === 'deltatime' ||
            marker === 'persecond' || marker === 'framerate') {
            delete block.mutation;
        }
    }
};

// RemixWarp 的 operator_pi（π）同样保留为扩展积木导出：opcode 改为
// remixWarpCore_pi，扩展声明与内嵌脚本由 sb3.js 写入 project.json。
const convertRemixWarpCoreBlockToExtension = block => {
    const extensionOpcode = getRemixWarpCoreExtensionOpcode(block.opcode);
    if (!extensionOpcode) return;
    block.opcode = extensionOpcode;
    if (block.mutation) {
        delete block.mutation;
    }
};

const prepareMonitorForExport = monitor => {
    if (!monitor || typeof monitor !== 'object') return monitor;
    const extensionOpcode = getCoreExtensionOpcode(monitor.opcode) ||
        getRemixWarpCoreExtensionOpcode(monitor.opcode);
    if (!extensionOpcode) return monitor;
    return Object.assign({}, monitor, {opcode: extensionOpcode});
};

const restoreMonitorForImport = monitor => {
    if (!monitor || typeof monitor !== 'object') return monitor;
    const nativeOpcode = getNativeOpcodeForCoreExtension(monitor.opcode) ||
        getNativeOpcodeForRemixWarpCoreExtension(monitor.opcode);
    if (nativeOpcode) monitor.opcode = nativeOpcode;
    return monitor;
};

// `^` and `≡` have no native standard Scratch blocks. Fall back to
// e ^ (exponent * ln(base)) and the standard equals block; SKYEditor restores
// the exact Gandi blocks on re-import through the skyGandi marker. Keep any
// Gandi metadata already present (for variadic arithmetic/compare chains).
const exportPower = (blocks, blockId, block) => {
    const baseSource = cloneDescriptor(block.inputs && block.inputs.NUM1);
    const exponentSource = cloneDescriptor(block.inputs && block.inputs.NUM2);
    const multiplyId = nextGeneratedId(blocks, 'power_mul');
    const lnId = nextGeneratedId(blocks, 'power_ln');
    const multiply = createRawBlock(multiplyId, 'operator_multiply', blockId);
    const ln = createRawBlock(lnId, 'operator_mathop', multiplyId);
    ln.fields = {
        OPERATOR: {
            name: 'OPERATOR',
            value: 'ln'
        }
    };
    blocks[multiplyId] = multiply;
    blocks[lnId] = ln;
    if (baseSource) attachInput(blocks, lnId, 'NUM', baseSource);
    if (exponentSource) attachInput(blocks, multiplyId, 'NUM1', exponentSource);
    attachInput(blocks, multiplyId, 'NUM2', lnId);

    block.opcode = 'operator_mathop';
    block.fields = {
        OPERATOR: {
            name: 'OPERATOR',
            value: 'e ^'
        }
    };
    block.inputs = {};
    attachInput(blocks, blockId, 'NUM', multiplyId);
    markMutation(block, 'power');
};

const exportStrictEquals = (blocks, blockId, block) => {
    const firstSource = cloneDescriptor(block.inputs && block.inputs.OPERAND1);
    const secondSource = cloneDescriptor(block.inputs && block.inputs.OPERAND2);
    block.opcode = 'operator_equals';
    block.fields = {};
    block.inputs = {};
    if (firstSource) attachInput(blocks, blockId, 'OPERAND1', firstSource);
    if (secondSource) attachInput(blocks, blockId, 'OPERAND2', secondSource);
    markMutation(block, 'strictequals');
};

const downgradeLeftFold = (blocks, rootId, root, spec) => {
    const count = resolveExportVariadicCount(root, spec);
    const ops = readNativeOps(root, spec, count);
    const slots = [];
    for (let index = 1; index <= count; index++) {
        const inputName = `${spec.prefix}${index}`;
        slots.push(ensureSlot(
            blocks,
            rootId,
            inputName,
            root.inputs && root.inputs[inputName],
            spec.shadowKind
        ));
    }

    root.inputs = {};
    root.fields = {};

    const opcodeAt = index => spec.opcodeBy[ops[index - 1]] || null;
    let innerId = null;
    const nodeOpcodeAt = k => opcodeAt(k) || spec.opcodeBy[spec.defaultOp];

    for (let k = 1; k <= count - 2; k++) {
        const nodeId = nextGeneratedId(blocks, spec.kind === 'arithmetic' ? 'arith' : spec.kind);
        const node = createRawBlock(nodeId, nodeOpcodeAt(k), rootId);
        blocks[nodeId] = node;
        if (innerId === null) {
            if (slots[0]) attachInput(blocks, nodeId, `${spec.prefix}1`, slots[0]);
            if (slots[1]) attachInput(blocks, nodeId, `${spec.prefix}2`, slots[1]);
        } else {
            attachInput(blocks, nodeId, `${spec.prefix}1`, {block: innerId, shadow: null});
            if (slots[k]) attachInput(blocks, nodeId, `${spec.prefix}2`, slots[k]);
        }
        innerId = nodeId;
    }

    if (innerId === null) {
        if (slots[0]) attachInput(blocks, rootId, `${spec.prefix}1`, slots[0]);
        if (slots[1]) attachInput(blocks, rootId, `${spec.prefix}2`, slots[1]);
    } else {
        attachInput(blocks, rootId, `${spec.prefix}1`, {block: innerId, shadow: null});
        if (slots[count - 1]) attachInput(blocks, rootId, `${spec.prefix}2`, slots[count - 1]);
    }

    root.opcode = nodeOpcodeAt(count - 1);
    root.fields = {};
    ensureMutation(root, {
        items: String(count),
        [spec.mutationKey]: ops.join('')
    }, [spec.mutationKey, 'items']);
};

const downgradeCompare = (blocks, rootId, root) => {
    const spec = KIND_SPECS.compare;
    const count = resolveExportVariadicCount(root, spec);
    const ops = readNativeOps(root, spec, count);
    const slots = [];
    for (let index = 1; index <= count; index++) {
        const inputName = `OPERAND${index}`;
        slots.push(ensureSlot(
            blocks,
            rootId,
            inputName,
            root.inputs && root.inputs[inputName],
            spec.shadowKind
        ));
    }

    root.inputs = {};
    root.fields = {};

    if (count === 2) {
        const op = ops[0];
        const negated = !!COMPARE_NEGATED[op];
        const cmpOpcode = COMPARE_BY_OP[op] || 'operator_gt';
        if (negated) {
            root.opcode = 'operator_not';
            const innerId = nextGeneratedId(blocks, 'cmp_inner');
            const inner = createRawBlock(innerId, cmpOpcode, rootId);
            blocks[innerId] = inner;
            if (slots[0]) attachInput(blocks, innerId, 'OPERAND1', slots[0]);
            if (slots[1]) attachInput(blocks, innerId, 'OPERAND2', slots[1]);
            attachInput(blocks, rootId, 'OPERAND', {block: innerId, shadow: null});
        } else {
            root.opcode = cmpOpcode;
            if (slots[0]) attachInput(blocks, rootId, 'OPERAND1', slots[0]);
            if (slots[1]) attachInput(blocks, rootId, 'OPERAND2', slots[1]);
        }
        ensureMutation(root, {items: '2', cmps: op}, ['items', 'cmps']);
        return;
    }

    const comparisonOuterIds = [];
    for (let index = 1; index <= count - 1; index++) {
        const op = ops[index - 1];
        const negated = !!COMPARE_NEGATED[op];
        const cmpOpcode = COMPARE_BY_OP[op] || 'operator_gt';
        const outerId = nextGeneratedId(blocks, 'cmp');
        const outer = createRawBlock(outerId, negated ? 'operator_not' : cmpOpcode, rootId);
        blocks[outerId] = outer;
        let cmpId = outerId;
        if (negated) {
            cmpId = nextGeneratedId(blocks, 'cmp_inner');
            const inner = createRawBlock(cmpId, cmpOpcode, outerId);
            blocks[cmpId] = inner;
            attachInput(blocks, outerId, 'OPERAND', {block: cmpId, shadow: null});
        }
        const cmpBlock = blocks[cmpId];
        if (cmpBlock) {
            cmpBlock.fields = {};
            cmpBlock.inputs = {};
            let leftDescriptor = null;
            if (index === 1) {
                leftDescriptor = slots[0];
            } else if (slots[index - 1]) {
                leftDescriptor = cloneDescriptorTree(blocks, slots[index - 1], cmpId, 'OPERAND1');
            }
            if (leftDescriptor) attachInput(blocks, cmpId, 'OPERAND1', leftDescriptor);
            if (slots[index]) attachInput(blocks, cmpId, 'OPERAND2', slots[index]);
        }
        comparisonOuterIds.push(outerId);
    }

    let accumulatorId = comparisonOuterIds[0];
    for (let index = 1; index < comparisonOuterIds.length; index++) {
        const isLast = index === comparisonOuterIds.length - 1;
        let andId;
        if (isLast) {
            andId = rootId;
            root.opcode = 'operator_and';
            root.fields = {};
            root.inputs = {};
        } else {
            andId = nextGeneratedId(blocks, 'cmp_and');
            blocks[andId] = createRawBlock(andId, 'operator_and', rootId);
        }
        const andBlock = blocks[andId];
        andBlock.opcode = 'operator_and';
        andBlock.fields = {};
        andBlock.inputs = {};
        attachInput(blocks, andId, 'OPERAND1', {block: accumulatorId, shadow: null});
        attachInput(blocks, andId, 'OPERAND2', {block: comparisonOuterIds[index], shadow: null});
        accumulatorId = andId;
    }

    ensureMutation(root, {items: String(count), cmps: ops.join('')}, ['items', 'cmps']);
};

const directIndexedInputCount = (block, prefix) => {
    const regexp = new RegExp(`^${prefix}(\\d+)$`);
    let count = 0;
    if (!block.inputs) return 0;
    for (const inputName of Object.keys(block.inputs)) {
        if (regexp.test(inputName)) count++;
    }
    return count;
};

const isFallbackJoinRoot = (blocks, rootId, root) => {
    if (!root || root.opcode !== JOIN_OPCODE || !root.mutation) return false;
    const parsed = parseInt(root.mutation.items, 10);
    if (!Number.isFinite(parsed) || parsed <= 2) return false;
    if (directIndexedInputCount(root, 'STRING') !== 2) return false;
    const childDesc = root.inputs && root.inputs.STRING2;
    const childId = childDesc && childDesc.block;
    const child = childId && blocks[childId];
    if (!child || child.opcode !== JOIN_OPCODE || child.shadow || child.next) return false;
    if (!isCleanMutation(child)) return false;
    if (child.parent && child.parent !== rootId) return false;
    return true;
};

const downgradeJoin = (blocks, rootId, root) => {
    const rawItems = root.mutation && root.mutation.items;
    let count;
    if (rawItems !== undefined && rawItems !== null && rawItems !== '') {
        const parsed = parseInt(rawItems, 10);
        count = Number.isFinite(parsed) && parsed >= 2 ? Math.min(MAX_ITEMS, parsed) : 2;
    } else {
        let max = 2;
        if (root.inputs) {
            for (const inputName of Object.keys(root.inputs)) {
                const match = /^STRING(\d+)$/.exec(inputName);
                if (match) max = Math.max(max, Number(match[1]));
            }
        }
        count = Math.max(2, Math.min(MAX_ITEMS, max));
    }

    if (count <= 2) {
        root.fields = {};
        if (root.inputs) {
            for (const inputName of Object.keys(root.inputs)) {
                const match = /^STRING(\d+)$/.exec(inputName);
                if (match && Number(match[1]) > 2) delete root.inputs[inputName];
            }
        }
        if (root.mutation) delete root.mutation;
        return;
    }

    if (isFallbackJoinRoot(blocks, rootId, root)) return;

    const slots = [];
    for (let index = 1; index <= count; index++) {
        const inputName = `STRING${index}`;
        slots.push(ensureSlot(
            blocks,
            rootId,
            inputName,
            root.inputs && root.inputs[inputName],
            'text'
        ));
    }

    root.inputs = {};
    root.fields = {};

    let chainId = null;
    for (let index = count - 2; index >= 1; index--) {
        const nodeId = nextGeneratedId(blocks, 'join');
        const node = createRawBlock(nodeId, JOIN_OPCODE, rootId);
        blocks[nodeId] = node;
        if (slots[index]) attachInput(blocks, nodeId, 'STRING1', slots[index]);
        if (chainId === null) {
            if (slots[index + 1]) attachInput(blocks, nodeId, 'STRING2', slots[index + 1]);
        } else {
            attachInput(blocks, nodeId, 'STRING2', {block: chainId, shadow: null});
        }
        chainId = nodeId;
    }
    if (slots[0]) attachInput(blocks, rootId, 'STRING1', slots[0]);
    if (chainId) attachInput(blocks, rootId, 'STRING2', {block: chainId, shadow: null});
    else if (slots[1]) attachInput(blocks, rootId, 'STRING2', slots[1]);
    root.opcode = JOIN_OPCODE;
    root.fields = {};
    ensureMutation(root, {items: String(count)}, ['ops', 'cmps', 'lops', 'else', 'elif', 'base']);
};

const isFallbackIfRoot = (blocks, root, count) => {
    if (root.opcode !== IF_ELSE_OPCODE) return false;
    if (count <= 1) return false;
    let current = root;
    for (let step = 1; step <= count - 1; step++) {
        const link = current.inputs && current.inputs.SUBSTACK2;
        const nextId = link && link.block;
        const next = nextId && blocks[nextId];
        if (!next || next.opcode !== IF_ELSE_OPCODE || next.shadow || next.next) return false;
        if (!isCleanMutation(next)) return false;
        current = next;
    }
    return true;
};

const downgradeIf = (blocks, rootId, root) => {
    const count = Math.max(1, Math.min(65, parseInt(root.mutation && root.mutation.elif, 10) + 1 || 1));
    const hasElse = (() => {
        if (root.mutation && typeof root.mutation === 'object' &&
            root.mutation.else !== undefined && root.mutation.else !== null) {
            return String(root.mutation.else) === 'true';
        }
        const elif = root.mutation && typeof root.mutation === 'object' ?
            Math.max(0, parseInt(root.mutation.elif, 10) || 0) : 0;
        return root.opcode === IF_ELSE_OPCODE || elif > 0;
    })();

    if (count <= 1) {
        const mutation = root.mutation && typeof root.mutation === 'object' ? root.mutation : {};
        const base = mutation.base;
        const elifValue = Math.max(0, parseInt(mutation.elif, 10) || 0);
        const baseStandard = base === undefined || base === null || base === '';
        const shapeMatchesOpcode = hasElse === (root.opcode === IF_ELSE_OPCODE);
        if (baseStandard && shapeMatchesOpcode && elifValue === 0) {
            delete root.mutation;
            return;
        }
        const actual = hasElse ? IF_ELSE_OPCODE : IF_OPCODE;
        if (root.opcode !== actual) {
            const originalOpcode = root.opcode;
            root.opcode = actual;
            ensureMutation(root, {
                base: originalOpcode,
                else: hasElse ? 'true' : 'false'
            });
        }
        return;
    }

    if (isFallbackIfRoot(blocks, root, count)) return;

    const originalOpcode = root.opcode;
    const originalInputs = root.inputs || {};
    const cond1 = cloneDescriptor(originalInputs.CONDITION);
    const branch1 = cloneDescriptor(originalInputs.SUBSTACK);
    const elseDescriptor = cloneDescriptor(originalInputs.SUBSTACK2);
    const extraConditions = [];
    const extraBranches = [];
    for (let index = 2; index <= count; index++) {
        extraConditions.push(cloneDescriptor(originalInputs[`CONDITION${index}`]));
        extraBranches.push(cloneDescriptor(originalInputs[`SUBSTACK${index + 1}`]));
    }

    root.inputs = {};
    if (cond1) attachInput(blocks, rootId, 'CONDITION', cond1);
    if (branch1) attachInput(blocks, rootId, 'SUBSTACK', branch1);

    let previousId = rootId;
    for (let idx = 0; idx < extraConditions.length; idx++) {
        const sectionId = nextGeneratedId(blocks, 'if_section');
        const section = createRawBlock(sectionId, IF_ELSE_OPCODE, previousId);
        blocks[sectionId] = section;
        if (extraConditions[idx]) attachInput(blocks, sectionId, 'CONDITION', extraConditions[idx]);
        if (extraBranches[idx]) attachInput(blocks, sectionId, 'SUBSTACK', extraBranches[idx]);
        attachInput(blocks, previousId, 'SUBSTACK2', {block: sectionId, shadow: null});
        previousId = sectionId;
    }
    if (elseDescriptor) attachInput(blocks, previousId, 'SUBSTACK2', elseDescriptor);

    root.opcode = IF_ELSE_OPCODE;
    const nextMutation = {
        tagName: 'mutation',
        children: [],
        elif: String(count - 1),
        else: hasElse ? 'true' : 'false'
    };
    if (originalOpcode === IF_OPCODE) nextMutation.base = 'control_if';
    root.mutation = nextMutation;
};

const blockNeedsExportConversion = (blocks, block) => {
    if (!block || Array.isArray(block)) return false;
    if (NATIVE_OPCODES.has(block.opcode)) return true;
    if (block.opcode === ARITH_OPCODE || block.opcode === COMPARE_OPCODE ||
        block.opcode === LOGIC_OPCODE) {
        return true;
    }
    if (block.opcode === JOIN_OPCODE) {
        if (block.mutation && typeof block.mutation === 'object' &&
            meaningfulMutationKeys(block).length > 0) {
            return true;
        }
        if (block.inputs) {
            for (const inputName of Object.keys(block.inputs)) {
                const match = /^STRING(\d+)$/.exec(inputName);
                if (match && Number(match[1]) > 2) return true;
            }
        }
        return false;
    }
    if (block.opcode === IF_OPCODE || block.opcode === IF_ELSE_OPCODE) {
        return meaningfulMutationKeys(block).length > 0;
    }
    return false;
};

/**
 * Convert Gandi3 special blocks in a hydrated VM blocks map into standard
 * Scratch blocks. Returns the original map when nothing needs converting.
 * @param {object} blocks Hydrated VM blocks map (block.block / block.shadow descriptors).
 * @returns {object} Blocks map ready for standard sb3 serialization.
 */
const prepareBlocksForExport = blocks => {
    if (!blocks) return blocks;

    let needsConversion = false;
    for (const blockId of Object.keys(blocks)) {
        if (blockNeedsExportConversion(blocks, blocks[blockId])) {
            needsConversion = true;
            break;
        }
    }
    if (!needsConversion) return blocks;

    const cloned = JSON.parse(JSON.stringify(blocks));

    // Pass 1: downgrade native special forms into Gandi3's nested fallback trees.
    for (const blockId of Object.keys(cloned)) {
        const block = cloned[blockId];
        if (!block || Array.isArray(block)) continue;
        switch (block.opcode) {
        case ARITH_OPCODE:
            downgradeLeftFold(cloned, blockId, block, KIND_SPECS.arithmetic);
            break;
        case LOGIC_OPCODE:
            downgradeLeftFold(cloned, blockId, block, KIND_SPECS.logic);
            break;
        case COMPARE_OPCODE:
            downgradeCompare(cloned, blockId, block);
            break;
        case JOIN_OPCODE:
            downgradeJoin(cloned, blockId, block);
            break;
        case IF_OPCODE:
        case IF_ELSE_OPCODE:
            downgradeIf(cloned, blockId, block);
            break;
        }
    }

    // Pass 2: convert SKYEditor's extra core blocks. The four Gandi runtime core
    // blocks become gandiCore_* extension blocks, RemixWarp's π becomes a
    // remixWarpCore_pi extension block; power / strictequals (including
    // any nodes produced by pass 1) keep their standard Scratch fallback markers.
    for (const blockId of Object.keys(cloned)) {
        const block = cloned[blockId];
        if (!block || Array.isArray(block)) continue;
        if (CORE_EXTENSION_NATIVE_OPCODES.has(block.opcode)) {
            convertCoreBlockToExtension(block);
            continue;
        }
        if (REMIXWARP_CORE_NATIVE_OPCODES.has(block.opcode)) {
            convertRemixWarpCoreBlockToExtension(block);
            continue;
        }
        switch (block.opcode) {
        case 'operator_power':
            exportPower(cloned, blockId, block);
            break;
        case 'operator_strictequals':
            exportStrictEquals(cloned, blockId, block);
            break;
        }
    }
    return cloned;
};

/* -------------------------------------------------------------------------- */
/* Import: restore SKYEditor fallback markers                                  */
/* -------------------------------------------------------------------------- */

const isShadowLiteral = (blocks, descriptor, expected, parentId) => {
    if (!descriptor || !descriptor.block || descriptor.block !== descriptor.shadow) return false;
    const child = blocks[descriptor.block];
    if (!child || child.parent !== parentId || !NUMERIC_PRIMITIVES.has(child.opcode)) return false;
    const numField = child.fields && child.fields.NUM;
    if (!numField) return false;
    const value = Number(numField.value);
    return Number.isFinite(value) && value === expected;
};

const isNumberLiteral = (blocks, descriptor, expected) => {
    if (!descriptor || !descriptor.block || descriptor.block !== descriptor.shadow) return false;
    const child = blocks[descriptor.block];
    if (!child || !NUMERIC_PRIMITIVES.has(child.opcode)) return false;
    const numField = child.fields && child.fields.NUM;
    if (!numField) return false;
    const value = Number(numField.value);
    return Number.isFinite(value) && value === expected;
};

const restoreMoveGrids = (blocks, block) => {
    const steps = block.inputs && block.inputs.STEPS;
    const multiplyId = steps && steps.block;
    const multiply = multiplyId && blocks[multiplyId];
    if (!multiply || multiply.opcode !== 'operator_multiply' || multiply.parent !== block.id) {
        removeMarker(block);
        return;
    }

    const num1 = multiply.inputs && multiply.inputs.NUM1;
    const num2 = multiply.inputs && multiply.inputs.NUM2;
    let fortyId = null;
    let gridDescriptor = null;

    if (isNumberLiteral(blocks, num2, 40)) {
        fortyId = num2.block;
        gridDescriptor = cloneDescriptor(num1);
    } else if (isNumberLiteral(blocks, num1, 40)) {
        fortyId = num1.block;
        gridDescriptor = cloneDescriptor(num2);
    } else {
        removeMarker(block);
        return;
    }

    delete blocks[multiplyId];
    if (fortyId && blocks[fortyId]) delete blocks[fortyId];
    if (steps.shadow && steps.shadow !== multiplyId && blocks[steps.shadow]) {
        delete blocks[steps.shadow];
    }

    block.opcode = 'motion_movegrids';
    block.fields = {};
    block.inputs = {};
    if (gridDescriptor) {
        const gridInput = makeDescriptor('GRIDS', gridDescriptor);
        if (gridInput) {
            block.inputs.GRIDS = gridInput;
            reparentDescriptor(blocks, gridInput, block.id);
        }
    }
    delete block.mutation;
};

const restorePerSecond = (blocks, block) => {
    const inputs = block.inputs || {};
    const num1 = inputs.NUM1;
    const num2 = inputs.NUM2;
    if (!isShadowLiteral(blocks, num2, 30, block.id)) {
        removeMarker(block);
        return;
    }
    const valueDescriptor = cloneDescriptor(num1);
    const thirtyId = num2.block;

    delete blocks[thirtyId];
    block.opcode = 'sensing_persecond';
    block.fields = {};
    block.inputs = {};
    if (valueDescriptor) {
        const valueInput = makeDescriptor('VALUE', valueDescriptor);
        if (valueInput) {
            block.inputs.VALUE = valueInput;
            reparentDescriptor(blocks, valueInput, block.id);
        }
    }
    delete block.mutation;
};

const restoreDeltaTime = (blocks, block) => {
    const inputs = block.inputs || {};
    const num1 = inputs.NUM1;
    const num2 = inputs.NUM2;
    if (!isShadowLiteral(blocks, num1, 1, block.id) ||
        !isShadowLiteral(blocks, num2, 30, block.id)) {
        removeMarker(block);
        return;
    }
    delete blocks[num1.block];
    delete blocks[num2.block];
    block.opcode = 'sensing_deltatime';
    block.fields = {};
    block.inputs = {};
    delete block.mutation;
};

const restoreFramerate = (blocks, block) => {
    const inputs = block.inputs || {};
    const num1 = inputs.NUM1;
    const num2 = inputs.NUM2;
    if (!isShadowLiteral(blocks, num1, 30, block.id) ||
        !isShadowLiteral(blocks, num2, 1, block.id)) {
        removeMarker(block);
        return;
    }
    delete blocks[num1.block];
    delete blocks[num2.block];
    block.opcode = 'sensing_framerate';
    block.fields = {};
    block.inputs = {};
    delete block.mutation;
};

const restorePower = (blocks, block) => {
    const num = block.inputs && block.inputs.NUM;
    const multiplyId = num && num.block;
    const multiply = multiplyId && blocks[multiplyId];
    const operatorField = block.fields && block.fields.OPERATOR;
    if (!multiply || multiply.opcode !== 'operator_multiply' || multiply.parent !== block.id ||
        !operatorField || operatorField.value !== 'e ^') {
        removeMarker(block);
        return;
    }

    const exponentSource = cloneDescriptor(multiply.inputs && multiply.inputs.NUM1);
    const lnDescriptor = multiply.inputs && multiply.inputs.NUM2;
    const lnId = lnDescriptor && lnDescriptor.block;
    const ln = lnId && blocks[lnId];
    const lnOperatorField = ln && ln.fields && ln.fields.OPERATOR;
    if (!exponentSource || !ln || ln.opcode !== 'operator_mathop' || ln.parent !== multiplyId ||
        ln.shadow || !lnOperatorField || lnOperatorField.value !== 'ln') {
        removeMarker(block);
        return;
    }
    const baseSource = cloneDescriptor(ln.inputs && ln.inputs.NUM);
    if (!baseSource) {
        removeMarker(block);
        return;
    }

    delete blocks[multiplyId];
    delete blocks[lnId];
    if (num.shadow && num.shadow !== multiplyId && blocks[num.shadow]) {
        delete blocks[num.shadow];
    }
    if (lnDescriptor.shadow && lnDescriptor.shadow !== lnId && blocks[lnDescriptor.shadow]) {
        delete blocks[lnDescriptor.shadow];
    }

    block.opcode = 'operator_power';
    block.fields = {};
    block.inputs = {};
    attachInput(blocks, block.id, 'NUM1', baseSource);
    attachInput(blocks, block.id, 'NUM2', exponentSource);
    // Preserve any Gandi metadata (items/ops) needed by variadic restore.
    removeMarker(block);
};

const restoreMarkedBlocks = blocks => {
    for (const blockId of Object.keys(blocks)) {
        const block = blocks[blockId];
        if (!block || Array.isArray(block) || !block.mutation) continue;
        const marker = block.mutation[GANDI_MARKER_KEY];
        if (!marker) continue;

        switch (marker) {
        case 'movegrids':
            if (block.opcode === 'motion_movesteps') {
                restoreMoveGrids(blocks, block);
            } else {
                removeMarker(block);
            }
            break;
        case 'persecond':
            if (block.opcode === 'operator_divide') {
                restorePerSecond(blocks, block);
            } else {
                removeMarker(block);
            }
            break;
        case 'deltatime':
            if (block.opcode === 'operator_divide') {
                restoreDeltaTime(blocks, block);
            } else {
                removeMarker(block);
            }
            break;
        case 'framerate':
            if (block.opcode === 'operator_divide') {
                restoreFramerate(blocks, block);
            } else {
                removeMarker(block);
            }
            break;
        case 'power':
            if (block.opcode === 'operator_mathop') {
                restorePower(blocks, block);
            } else {
                removeMarker(block);
            }
            break;
        case 'strictequals':
            if (block.opcode === 'operator_equals') {
                block.opcode = 'operator_strictequals';
                block.fields = {};
                // Preserve Gandi compare metadata (items/cmps) if present.
                removeMarker(block);
            } else {
                removeMarker(block);
            }
            break;
        default:
            removeMarker(block);
        }
    }
};

/* -------------------------------------------------------------------------- */
/* Import: restore Gandi3 downgraded nested fallback trees                    */
/* -------------------------------------------------------------------------- */

const depthOfBlock = (blocks, blockId) => {
    let depth = 0;
    let current = blockId;
    const seen = new Set();
    while (current && blocks[current] && blocks[current].parent && !seen.has(current)) {
        seen.add(current);
        current = blocks[current].parent;
        depth++;
    }
    return depth;
};

const restoreLeftFold = (blocks, rootId, root, spec) => {
    const info = readFallbackOpsInfo(root, spec);
    if (!info) return false;
    const {ops, count} = info;
    if (count < 2 || count > MAX_ITEMS || ops.length !== count - 1) return false;

    const opcodeAt = index => spec.opcodeBy[ops[index - 1]] || null;
    if (!opcodeAt(count - 1)) return false;
    if (root.opcode !== opcodeAt(count - 1)) return false;

    const nodes = [rootId];
    let currentId = rootId;
    for (let step = 1; step <= count - 2; step++) {
        const current = blocks[currentId];
        if (!current) return false;
        const descriptor = current.inputs && current.inputs[`${spec.prefix}1`];
        const nextId = descriptor && descriptor.block;
        const next = nextId && blocks[nextId];
        if (!next || next.shadow || next.next) return false;
        const prefixOperands = count - step;
        const expectedOpcode = opcodeAt(prefixOperands - 1);
        if (!expectedOpcode || next.opcode !== expectedOpcode) return false;
        if (!isValidFallbackSpineMutation(next, spec, ops, prefixOperands)) return false;
        nodes.push(nextId);
        currentId = nextId;
    }

    const slots = [];
    if (count === 2) {
        slots.push(cloneDescriptor(root.inputs && root.inputs[`${spec.prefix}1`]));
        slots.push(cloneDescriptor(root.inputs && root.inputs[`${spec.prefix}2`]));
    } else {
        const innermost = blocks[nodes[nodes.length - 1]];
        slots.push(cloneDescriptor(innermost.inputs && innermost.inputs[`${spec.prefix}1`]));
        for (let index = nodes.length - 1; index >= 0; index--) {
            const node = blocks[nodes[index]];
            slots.push(cloneDescriptor(node.inputs && node.inputs[`${spec.prefix}2`]));
        }
    }
    if (slots.length !== count) return false;

    root.inputs = {};
    root.fields = {};
    for (let index = 1; index <= count; index++) {
        if (slots[index - 1]) {
            attachInput(blocks, rootId, `${spec.prefix}${index}`, slots[index - 1]);
        }
    }
    for (let index = 1; index <= ops.length; index++) {
        root.fields[`OP${index}`] = {
            name: `OP${index}`,
            value: ops[index - 1]
        };
    }
    root.opcode = spec.kind === 'arithmetic' ? ARITH_OPCODE : LOGIC_OPCODE;
    root.mutation = {
        tagName: 'mutation',
        children: [],
        items: String(count)
    };

    for (let index = 1; index < nodes.length; index++) {
        delete blocks[nodes[index]];
    }
    return true;
};

const restoreArithmetic = (blocks, rootId, root) => (
    restoreLeftFold(blocks, rootId, root, KIND_SPECS.arithmetic)
);

const restoreLogic = (blocks, rootId, root) => (
    restoreLeftFold(blocks, rootId, root, KIND_SPECS.logic)
);

const restoreCompare = (blocks, rootId, root) => {
    const spec = KIND_SPECS.compare;
    const info = readFallbackOpsInfo(root, spec);
    if (!info) return false;
    const {ops, count} = info;
    if (count < 2 || count > MAX_ITEMS || ops.length !== count - 1) return false;

    if (count === 2) {
        const op = ops[0];
        const expectedOpcode = COMPARE_BY_OP[op];
        if (!expectedOpcode) return false;
        const negated = !!COMPARE_NEGATED[op];
        let leftDescriptor;
        let rightDescriptor;
        let innerIdToDelete = null;

        if (negated) {
            if (root.opcode !== 'operator_not' || !isCleanMutation(root)) return false;
            const operandDescriptor = root.inputs && root.inputs.OPERAND;
            const innerId = operandDescriptor && operandDescriptor.block;
            const inner = innerId && blocks[innerId];
            if (!inner || inner.opcode !== expectedOpcode || inner.shadow || inner.next ||
                !isCleanMutation(inner)) {
                return false;
            }
            leftDescriptor = cloneDescriptor(inner.inputs && inner.inputs.OPERAND1);
            rightDescriptor = cloneDescriptor(inner.inputs && inner.inputs.OPERAND2);
            innerIdToDelete = innerId;
        } else {
            if (root.opcode !== expectedOpcode) return false;
            leftDescriptor = cloneDescriptor(root.inputs && root.inputs.OPERAND1);
            rightDescriptor = cloneDescriptor(root.inputs && root.inputs.OPERAND2);
        }

        if (innerIdToDelete) delete blocks[innerIdToDelete];
        root.inputs = {};
        root.fields = {};
        if (leftDescriptor) attachInput(blocks, rootId, 'OPERAND1', leftDescriptor);
        if (rightDescriptor) attachInput(blocks, rootId, 'OPERAND2', rightDescriptor);
        root.fields.OP1 = {name: 'OP1', value: op};
        root.opcode = COMPARE_OPCODE;
        root.mutation = {
            tagName: 'mutation',
            children: [],
            items: '2'
        };
        return true;
    }

    if (root.opcode !== 'operator_and') return false;
    if (!isCleanMutation(root) && !root.mutation) return false; // root has cmps metadata

    const andSpine = [rootId];
    let currentId = rootId;
    for (let step = 1; step <= count - 3; step++) {
        const current = blocks[currentId];
        const descriptor = current.inputs && current.inputs.OPERAND1;
        const nextId = descriptor && descriptor.block;
        const next = nextId && blocks[nextId];
        if (!next || next.opcode !== 'operator_and' || next.shadow || next.next) return false;
        if (!isValidFallbackSpineMutation(next, spec, ops, count - step)) return false;
        andSpine.push(nextId);
        currentId = nextId;
    }

    const innerAnd = blocks[andSpine[andSpine.length - 1]];
    const cmpReferenceDescriptors = [
        cloneDescriptor(innerAnd.inputs && innerAnd.inputs.OPERAND1),
        cloneDescriptor(innerAnd.inputs && innerAnd.inputs.OPERAND2)
    ];
    for (let index = andSpine.length - 2; index >= 0; index--) {
        const node = blocks[andSpine[index]];
        cmpReferenceDescriptors.push(cloneDescriptor(node.inputs && node.inputs.OPERAND2));
    }

    if (cmpReferenceDescriptors.length !== ops.length) return false;

    const comparisons = [];
    for (let index = 0; index < ops.length; index++) {
        const op = ops[index];
        const expectedOpcode = COMPARE_BY_OP[op];
        if (!expectedOpcode) return false;
        const refDescriptor = cmpReferenceDescriptors[index];
        if (!refDescriptor || !refDescriptor.block) return false;
        const nodeId = refDescriptor.block;
        const node = blocks[nodeId];
        if (!node || node.shadow || node.next) return false;

        let wrapperId = null;
        let cmpId = nodeId;
        let cmpBlock = node;

        if (COMPARE_NEGATED[op]) {
            if (node.opcode !== 'operator_not' || !isCleanMutation(node)) return false;
            const wrapperDescriptor = node.inputs && node.inputs.OPERAND;
            const innerId = wrapperDescriptor && wrapperDescriptor.block;
            const innerBlock = innerId && blocks[innerId];
            if (!innerBlock || innerBlock.opcode !== expectedOpcode || innerBlock.shadow ||
                innerBlock.next || !isCleanMutation(innerBlock)) {
                return false;
            }
            wrapperId = nodeId;
            cmpId = innerId;
            cmpBlock = innerBlock;
        } else {
            if (node.opcode !== expectedOpcode || !isCleanMutation(node)) return false;
        }

        comparisons.push({
            wrapperId,
            cmpId,
            left: cloneDescriptor(cmpBlock.inputs && cmpBlock.inputs.OPERAND1),
            right: cloneDescriptor(cmpBlock.inputs && cmpBlock.inputs.OPERAND2),
            leftSignature: null,
            rightSignature: null
        });
    }

    for (const comparison of comparisons) {
        comparison.leftSignature = describeDescriptor(blocks, comparison.left);
        comparison.rightSignature = describeDescriptor(blocks, comparison.right);
    }
    for (let index = 0; index < comparisons.length - 1; index++) {
        if (comparisons[index].rightSignature !== comparisons[index + 1].leftSignature) {
            return false;
        }
    }

    const slots = [cloneDescriptor(comparisons[0].left)];
    for (const comparison of comparisons) {
        slots.push(cloneDescriptor(comparison.right));
    }
    if (slots.length !== count) return false;

    const protectedIds = new Set();
    for (const slot of slots) {
        collectDescriptorIds(blocks, slot, protectedIds);
    }

    // Delete duplicate left operand trees of comparisons 2..n.
    for (let index = 1; index < comparisons.length; index++) {
        const left = comparisons[index].left;
        if (!left) continue;
        deleteSubtree(blocks, left.block, protectedIds);
        deleteSubtree(blocks, left.shadow, protectedIds);
    }

    // Delete comparisons (wrappers + comparison nodes) and extra AND spine nodes.
    const deletedIds = new Set();
    for (const comparison of comparisons) {
        for (const id of [comparison.wrapperId, comparison.cmpId]) {
            if (!id || deletedIds.has(id) || id === rootId) continue;
            deletedIds.add(id);
            delete blocks[id];
        }
    }
    for (let index = 1; index < andSpine.length; index++) {
        const id = andSpine[index];
        if (!deletedIds.has(id) && id !== rootId) {
            deletedIds.add(id);
            delete blocks[id];
        }
    }

    root.inputs = {};
    root.fields = {};
    for (let index = 1; index <= count; index++) {
        if (slots[index - 1]) {
            attachInput(blocks, rootId, `OPERAND${index}`, slots[index - 1]);
        }
    }
    for (let index = 1; index <= ops.length; index++) {
        root.fields[`OP${index}`] = {
            name: `OP${index}`,
            value: ops[index - 1]
        };
    }
    root.opcode = COMPARE_OPCODE;
    root.mutation = {
        tagName: 'mutation',
        children: [],
        items: String(count)
    };
    return true;
};

const restoreJoin = (blocks, rootId, root) => {
    if (!root.mutation || typeof root.mutation !== 'object') return false;
    if (!hasOwn(root.mutation, 'items')) return false;
    const parsed = parseInt(root.mutation.items, 10);
    if (!Number.isFinite(parsed) || parsed <= 2 || parsed > MAX_ITEMS) return false;
    const count = parsed;

    const nodes = [rootId];
    const spineIds = [];
    let currentId = rootId;
    for (let step = 1; step <= count - 2; step++) {
        const current = blocks[currentId];
        if (!current) return false;
        const descriptor = current.inputs && current.inputs.STRING2;
        const nextId = descriptor && descriptor.block;
        const next = nextId && blocks[nextId];
        if (!next || next.opcode !== JOIN_OPCODE || next.shadow || next.next) return false;
        if (!isCleanMutation(next)) return false;
        if (next.parent && next.parent !== currentId) return false;
        spineIds.push(nextId);
        nodes.push(nextId);
        currentId = nextId;
    }

    const slots = [];
    for (let index = 0; index < nodes.length; index++) {
        const node = blocks[nodes[index]];
        slots.push(cloneDescriptor(node.inputs && node.inputs.STRING1));
    }
    const innermost = blocks[nodes[nodes.length - 1]];
    slots.push(cloneDescriptor(innermost.inputs && innermost.inputs.STRING2));
    if (slots.length !== count) return false;

    root.inputs = {};
    root.fields = {};
    for (let index = 1; index <= count; index++) {
        if (slots[index - 1]) {
            attachInput(blocks, rootId, `STRING${index}`, slots[index - 1]);
        }
    }
    for (const id of spineIds) {
        delete blocks[id];
    }
    root.opcode = JOIN_OPCODE;
    root.mutation = {
        tagName: 'mutation',
        children: [],
        items: String(count)
    };
    return true;
};

const restoreIf = (blocks, rootId, root) => {
    if (!root.mutation || typeof root.mutation !== 'object') return false;
    if (root.opcode !== IF_OPCODE && root.opcode !== IF_ELSE_OPCODE) return false;

    const rawElif = parseInt(root.mutation.elif, 10);
    const count = Math.max(1, Math.min(65, (Number.isFinite(rawElif) ? rawElif : 0) + 1));

    if (count <= 1) {
        const elseAttr = root.mutation.else;
        const base = root.mutation.base;
        const hasElseString = elseAttr === 'true' || elseAttr === 'false';
        const hasBase = base === IF_OPCODE || base === IF_ELSE_OPCODE;
        if (!hasElseString || !hasBase) return false;
        const original = base;
        const changed = root.opcode !== original;
        root.opcode = original;
        return changed;
    }

    if (root.opcode !== IF_ELSE_OPCODE) return false;
    const sections = [];
    let currentId = rootId;
    for (let step = 1; step <= count - 1; step++) {
        const current = blocks[currentId];
        const descriptor = current.inputs && current.inputs.SUBSTACK2;
        const nextId = descriptor && descriptor.block;
        const next = nextId && blocks[nextId];
        if (!next || next.opcode !== IF_ELSE_OPCODE || next.shadow || next.next) return false;
        if (!isCleanMutation(next)) return false;
        if (next.parent && next.parent !== currentId) return false;
        sections.push(nextId);
        currentId = nextId;
    }

    const rootInputs = root.inputs || {};
    const condition1 = cloneDescriptor(rootInputs.CONDITION);
    const branch1 = cloneDescriptor(rootInputs.SUBSTACK);
    const tailSection = blocks[sections[sections.length - 1]];
    const tailElse = cloneDescriptor(tailSection.inputs && tailSection.inputs.SUBSTACK2);

    const newInputs = {};
    root.inputs = newInputs;
    if (condition1) attachInput(blocks, rootId, 'CONDITION', condition1);
    if (branch1) attachInput(blocks, rootId, 'SUBSTACK', branch1);

    for (let idx = 0; idx < sections.length; idx++) {
        const section = blocks[sections[idx]];
        const conditionIndex = idx + 2;
        const condition = cloneDescriptor(section.inputs && section.inputs.CONDITION);
        const branch = cloneDescriptor(section.inputs && section.inputs.SUBSTACK);
        if (condition) {
            attachInput(blocks, rootId, conditionIndex === 1 ? 'CONDITION' :
                `CONDITION${conditionIndex}`, condition);
        }
        if (branch) {
            const branchIndex = conditionIndex;
            attachInput(blocks, rootId, branchIndex === 1 ? 'SUBSTACK' :
                `SUBSTACK${branchIndex + 1}`, branch);
        }
    }
    if (tailElse) attachInput(blocks, rootId, 'SUBSTACK2', tailElse);

    for (const id of sections) {
        delete blocks[id];
    }

    const base = root.mutation.base;
    root.opcode = base === IF_OPCODE ? IF_OPCODE : IF_ELSE_OPCODE;
    return true;
};

const restoreFallbackCompacts = blocks => {
    const compareRoots = [];
    for (const blockId of Object.keys(blocks)) {
        const block = blocks[blockId];
        if (!block || Array.isArray(block)) continue;
        if (block.mutation && typeof block.mutation === 'object' &&
            hasOwn(block.mutation, 'cmps')) {
            compareRoots.push({id: blockId, depth: depthOfBlock(blocks, blockId)});
        }
    }
    compareRoots.sort((a, b) => a.depth - b.depth);
    for (const entry of compareRoots) {
        const block = blocks[entry.id];
        if (block && block.mutation && hasOwn(block.mutation, 'cmps')) {
            restoreCompare(blocks, entry.id, block);
        }
    }

    for (const blockId of Object.keys(blocks)) {
        const block = blocks[blockId];
        if (!block || Array.isArray(block) || !block.mutation ||
            typeof block.mutation !== 'object') {
            continue;
        }
        if (hasOwn(block.mutation, 'cmps')) continue;

        if (typeof block.mutation.ops === 'string') {
            if (restoreArithmetic(blocks, blockId, block)) continue;
        }
        if (typeof block.mutation.lops === 'string') {
            if (restoreLogic(blocks, blockId, block)) continue;
        }
        if (block.opcode === JOIN_OPCODE && hasOwn(block.mutation, 'items')) {
            restoreJoin(blocks, blockId, block);
            continue;
        }
        if ((block.opcode === IF_OPCODE || block.opcode === IF_ELSE_OPCODE) &&
            (hasOwn(block.mutation, 'elif') || hasOwn(block.mutation, 'else') ||
                hasOwn(block.mutation, 'base'))) {
            restoreIf(blocks, blockId, block);
        }
    }
};

/* -------------------------------------------------------------------------- */
/* Import: normalize native compact shapes                                    */
/* -------------------------------------------------------------------------- */

const normalizeNativeVariadic = (blocks, blockId, block, spec) => {
    const rootId = block.id || blockId;
    let count;
    const rawItems = block.mutation && block.mutation.items;
    if (rawItems !== undefined && rawItems !== null && rawItems !== '') {
        const parsed = parseInt(rawItems, 10);
        if (Number.isFinite(parsed) && parsed >= 2) {
            count = Math.max(2, Math.min(MAX_ITEMS, parsed));
        } else {
            count = inferVariadicCountFromShape(block, spec);
        }
    } else {
        count = inferVariadicCountFromShape(block, spec);
    }
    const ops = readNativeOps(block, spec, count);

    const existingInputs = block.inputs || {};
    const slots = [];
    for (let index = 1; index <= count; index++) {
        const inputName = `${spec.prefix}${index}`;
        slots.push(ensureSlot(
            blocks,
            rootId,
            inputName,
            existingInputs[inputName],
            spec.shadowKind
        ));
    }
    block.inputs = {};
    for (let index = 1; index <= count; index++) {
        if (slots[index - 1]) {
            attachInput(blocks, rootId, `${spec.prefix}${index}`, slots[index - 1]);
        }
    }

    block.fields = {};
    for (let index = 1; index <= count - 1; index++) {
        block.fields[`OP${index}`] = {
            name: `OP${index}`,
            value: ops[index - 1]
        };
    }
    block.mutation = {
        tagName: 'mutation',
        children: [],
        items: String(count)
    };
};

const normalizeNativeJoin = (blocks, blockId, block) => {
    const rootId = block.id || blockId;
    let count;
    const rawItems = block.mutation && block.mutation.items;
    if (rawItems !== undefined && rawItems !== null && rawItems !== '') {
        const parsed = parseInt(rawItems, 10);
        count = Number.isFinite(parsed) && parsed >= 2 ? Math.min(MAX_ITEMS, parsed) : 2;
    } else {
        let max = 2;
        if (block.inputs) {
            for (const inputName of Object.keys(block.inputs)) {
                const match = /^STRING(\d+)$/.exec(inputName);
                if (match) max = Math.max(max, Number(match[1]));
            }
        }
        count = Math.max(2, Math.min(MAX_ITEMS, max));
    }

    const existingInputs = block.inputs || {};
    const slots = [];
    for (let index = 1; index <= count; index++) {
        const inputName = `STRING${index}`;
        slots.push(ensureSlot(blocks, rootId, inputName, existingInputs[inputName], 'text'));
    }
    block.inputs = {};
    for (let index = 1; index <= count; index++) {
        if (slots[index - 1]) {
            attachInput(blocks, rootId, `STRING${index}`, slots[index - 1]);
        }
    }
    block.fields = {};
    if (count <= 2) {
        if (block.mutation) delete block.mutation;
    } else {
        block.mutation = {
            tagName: 'mutation',
            children: [],
            items: String(count)
        };
    }
};

const normalizeNativeIf = block => {
    if (!block.mutation || typeof block.mutation !== 'object') return;
    const keys = meaningfulMutationKeys(block);
    if (keys.length === 1 && keys[0] === 'elif') {
        const elif = parseInt(block.mutation.elif, 10);
        if (!Number.isFinite(elif) || elif <= 0) {
            delete block.mutation;
        }
    }
};

const normalizeNativeCompactBlocks = blocks => {
    for (const blockId of Object.keys(blocks)) {
        const block = blocks[blockId];
        if (!block || Array.isArray(block)) continue;
        const spec = VARIADIC_SPECS[block.opcode];
        if (spec) {
            normalizeNativeVariadic(blocks, blockId, block, spec);
            continue;
        }
        if (block.opcode === JOIN_OPCODE) {
            normalizeNativeJoin(blocks, blockId, block);
            continue;
        }
        if (block.opcode === IF_OPCODE || block.opcode === IF_ELSE_OPCODE) {
            normalizeNativeIf(block);
        }
    }
};

const restoreCoreExtensionBlocks = blocks => {
    for (const blockId of Object.keys(blocks)) {
        const block = blocks[blockId];
        if (!block || Array.isArray(block) || typeof block.opcode !== 'string') continue;
        const nativeOpcode = getNativeOpcodeForCoreExtension(block.opcode) ||
            getNativeOpcodeForRemixWarpCoreExtension(block.opcode);
        if (nativeOpcode) block.opcode = nativeOpcode;
    }
};

/**
 * Normalize Gandi3 blocks after sb3 deserialization.
 * @param {object} blocks VM blocks map after deserializeBlocks (hydrated).
 * @returns {object} The same blocks map, mutated in place.
 */
const normalizeGandiImportBlocks = blocks => {
    if (!blocks) return blocks;
    restoreCoreExtensionBlocks(blocks);
    restoreMarkedBlocks(blocks);
    restoreFallbackCompacts(blocks);
    normalizeNativeCompactBlocks(blocks);
    return blocks;
};

module.exports = {
    prepareBlocksForExport,
    prepareMonitorForExport,
    restoreMonitorForImport,
    normalizeGandiImportBlocks
};