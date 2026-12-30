'use strict';

/**
 * @fileoverview Helpers shared by the Gandi3-compatible extensible blocks:
 * variadic operators (operator_arithmetic / operator_compare / operator_logic),
 * variadic operator_join and multi-branch control_if / control_if_else.
 *
 * The serialized representation follows Gandi3 (desktop-v0.1.3):
 *  - variadic reporters keep the slot count in mutation.items and operators in
 *    OP1..OP(n-1) fields;
 *  - operator_join keeps the count in mutation.items;
 *  - control_if / control_if_else keep extra elif count in mutation.elif and the
 *    trailing else flag in mutation.else; branch inputs are named CONDITION,
 *    CONDITION2..., SUBSTACK, SUBSTACK3..., with SUBSTACK2 reserved for else.
 */

const MAX_ITEMS = 64;
const MAX_CONDITIONS = MAX_ITEMS + 1;

const ARITH_OPCODE = 'operator_arithmetic';
const COMPARE_OPCODE = 'operator_compare';
const LOGIC_OPCODE = 'operator_logic';
const JOIN_OPCODE = 'operator_join';
const IF_OPCODE = 'control_if';
const IF_ELSE_OPCODE = 'control_if_else';

const VARIADIC_PREFIX = {
    [ARITH_OPCODE]: 'NUM',
    [COMPARE_OPCODE]: 'OPERAND',
    [LOGIC_OPCODE]: 'OPERAND'
};

const ARITH_DEFAULT_OP = '+';
const COMPARE_DEFAULT_OP = '>';
const LOGIC_DEFAULT_OP = '&';

const ARITH_BY_OP = {
    '+': 'operator_add',
    '-': 'operator_subtract',
    '*': 'operator_multiply',
    '/': 'operator_divide',
    '^': 'operator_power'
};

const COMPARE_BY_OP = {
    '>': 'operator_gt',
    '<': 'operator_lt',
    '=': 'operator_equals',
    '≥': 'operator_lt',
    '≤': 'operator_gt',
    '≠': 'operator_equals',
    '≡': 'operator_strictequals'
};

const COMPARE_NEGATED = {
    '≥': true,
    '≤': true,
    '≠': true
};

const LOGIC_BY_OP = {
    '&': 'operator_and',
    '|': 'operator_or'
};

const HAS_OPERATOR_FIELDS = [ARITH_OPCODE, COMPARE_OPCODE, LOGIC_OPCODE];
const IF_OPCODES = [IF_OPCODE, IF_ELSE_OPCODE];

const clampInt = (value, min, max, fallback) => {
    const number = parseInt(value, 10);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(min, Math.min(max, number));
};

/**
 * Read a count attribute from a mutation object.
 * @param {object|undefined} mutation VM mutation object.
 * @param {string} key Attribute name (usually items / elif).
 * @param {number} min Minimum allowed value.
 * @param {number} fallback Value when the attribute is missing/invalid.
 * @returns {number} Clamped count.
 */
const readCount = (mutation, key, min, fallback) => {
    if (!mutation || typeof mutation !== 'object') return fallback;
    const raw = mutation[key];
    if (raw === undefined || raw === null || raw === '') return fallback;
    return clampInt(raw, min, MAX_ITEMS, fallback);
};

const variadicInputName = (opcode, index) => `${VARIADIC_PREFIX[opcode]}${index}`;
const operatorFieldName = index => `OP${index}`;
const joinInputName = index => `STRING${index}`;
const joinInputCount = mutation => readCount(mutation, 'items', 2, 2);

const variadicCount = (opcode, mutation) => {
    if (!VARIADIC_PREFIX[opcode]) return 2;
    return readCount(mutation, 'items', 2, 2);
};

const ifConditionCount = mutation => {
    if (!mutation || typeof mutation !== 'object') return 1;
    const elif = clampInt(mutation.elif, 0, MAX_ITEMS, 0);
    return Math.min(MAX_CONDITIONS, elif + 1);
};

const ifConditionName = index => (index <= 1 ? 'CONDITION' : `CONDITION${index}`);
const ifBranchName = index => (index <= 1 ? 'SUBSTACK' : `SUBSTACK${index + 1}`);
const ifBranchNumber = index => (index <= 1 ? 1 : index + 1);

/**
 * Whether a control_if / control_if_else has a trailing else branch.
 * Must match the editor's ifHasElse rule.
 * @param {string} opcode Block opcode.
 * @param {object|undefined} mutation Block mutation.
 * @returns {boolean} True when the else branch is present.
 */
const ifHasElse = (opcode, mutation) => {
    if (mutation && typeof mutation === 'object' &&
        mutation.else !== undefined && mutation.else !== null) {
        return String(mutation.else) === 'true';
    }
    const elif = mutation && typeof mutation === 'object' ?
        clampInt(mutation.elif, 0, MAX_ITEMS, 0) : 0;
    return opcode === IF_ELSE_OPCODE || elif > 0;
};

const isIndexedName = (inputName, prefix) => {
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(inputName);
    return match ? Number(match[1]) : 0;
};

/**
 * Whether an input name is a leftover input of an extensible block and must
 * be pruned based on the current mutation/opcode shape.
 * @param {object} block VM block record.
 * @param {string} inputName Input name.
 * @returns {boolean} True when the input is stale.
 */
const isStaleInput = (block, inputName) => {
    if (!block) return false;
    switch (block.opcode) {
    case ARITH_OPCODE:
    case COMPARE_OPCODE:
    case LOGIC_OPCODE: {
        const prefix = VARIADIC_PREFIX[block.opcode];
        const index = isIndexedName(inputName, prefix);
        if (!index) return false;
        return index > variadicCount(block.opcode, block.mutation);
    }
    case JOIN_OPCODE: {
        const index = isIndexedName(inputName, 'STRING');
        if (!index) return false;
        return index > joinInputCount(block.mutation);
    }
    case IF_OPCODE:
    case IF_ELSE_OPCODE: {
        if (inputName === 'CONDITION' || inputName === 'SUBSTACK') return false;
        if (inputName === 'SUBSTACK2') return !ifHasElse(block.opcode, block.mutation);
        const count = ifConditionCount(block.mutation);
        const conditionIndex = isIndexedName(inputName, 'CONDITION');
        if (conditionIndex >= 2) return conditionIndex > count;
        const branchMatch = /^SUBSTACK(\d+)$/.exec(inputName);
        if (branchMatch) {
            const branchIndex = Number(branchMatch[1]);
            // Branch 2 is the else input, handled separately above. The nth
            // extra condition uses SUBSTACK(n + 1) for n >= 2.
            if (branchIndex === 2) return false;
            const conditionSlot = branchIndex - 1;
            return conditionSlot < 2 || conditionSlot > count;
        }
        return false;
    }
    default:
        return false;
    }
};

const isOperatorField = (block, fieldName) => {
    if (!block || !HAS_OPERATOR_FIELDS.includes(block.opcode)) return false;
    const match = /^OP(\d+)$/.exec(fieldName);
    if (!match) return false;
    const index = Number(match[1]);
    const count = variadicCount(block.opcode, block.mutation);
    return index >= 1 && index <= count - 1;
};

const isStaleField = (block, fieldName) => {
    if (!block || !HAS_OPERATOR_FIELDS.includes(block.opcode)) return false;
    if (!/^OP\d+$/.test(fieldName)) return true;
    return !isOperatorField(block, fieldName);
};

const readOperator = (fields, index, fallback) => {
    const field = fields && fields[operatorFieldName(index)];
    const value = field && field.value !== undefined ? field.value : undefined;
    return typeof value === 'string' && value.length > 0 ? value : fallback;
};

module.exports = {
    MAX_ITEMS,
    MAX_CONDITIONS,
    ARITH_OPCODE,
    COMPARE_OPCODE,
    LOGIC_OPCODE,
    JOIN_OPCODE,
    IF_OPCODE,
    IF_ELSE_OPCODE,
    ARITH_BY_OP,
    COMPARE_BY_OP,
    COMPARE_NEGATED,
    LOGIC_BY_OP,
    ARITH_DEFAULT_OP,
    COMPARE_DEFAULT_OP,
    LOGIC_DEFAULT_OP,
    HAS_OPERATOR_FIELDS,
    IF_OPCODES,
    readCount,
    variadicInputName,
    operatorFieldName,
    joinInputName,
    joinInputCount,
    variadicCount,
    ifConditionCount,
    ifConditionName,
    ifBranchName,
    ifBranchNumber,
    ifHasElse,
    isStaleInput,
    isStaleField,
    isOperatorField,
    readOperator
};