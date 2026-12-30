/**
 * @fileoverview
 * An SB3 serializer and deserializer. Parses provided
 * JSON and then generates all needed scratch-vm runtime structures.
 */

const Runtime = require('../engine/runtime');
const Blocks = require('../engine/blocks');
const Sprite = require('../sprites/sprite');
const Variable = require('../engine/variable');
const Comment = require('../engine/comment');
const MonitorRecord = require('../engine/monitor-record');
const StageLayering = require('../engine/stage-layering');
const log = require('../util/log');
const uid = require('../util/uid');
const MathUtil = require('../util/math-util');
const StringUtil = require('../util/string-util');
const VariableUtil = require('../util/variable-util');
const compress = require('./tw-compress-sb3');
const {prepareBlocksForExport, prepareMonitorForExport, restoreMonitorForImport, normalizeGandiImportBlocks} =
    require('./gandi-compat');
const {
    GANDI_CORE_EXTENSION_ID,
    getGandiCoreExtensionURL,
    isCoreExtensionOpcode,
    isKnownCoreExtensionOpcode
} = require('./gandi-core-extension');
const {
    REMIXWARP_CORE_EXTENSION_ID,
    getRemixWarpCoreExtensionURL,
    isRemixWarpCoreExtensionOpcode,
    isKnownRemixWarpCoreExtensionOpcode
} = require('./remixwarp-core-extension');

const {loadCostume} = require('../import/load-costume.js');
const {loadSound} = require('../import/load-sound.js');
const {deserializeCostume, deserializeSound, deserializeTexture} = require('./deserialize-assets.js');

const hasOwnProperty = Object.prototype.hasOwnProperty;

/**
 * @typedef {object} ImportedProject
 * @property {Array.<Target>} targets - the imported Scratch 3.0 target objects.
 * @property {ImportedExtensionsInfo} extensions - the ID of each extension actually used by this project.
 * @property {number[]} layerOrder the layer order of each target, in the same order as targets.
 */

/**
 * @typedef {object} ImportedExtensionsInfo
 * @property {Set.<string>} extensionIDs - the ID of each extension actually in use by blocks in this project.
 * @property {Map.<string, string>} extensionURLs - map of ID => URL from project metadata. May not match extensionIDs.
 */

// Constants used during serialization and deserialization
const INPUT_SAME_BLOCK_SHADOW = 1; // unobscured shadow
const INPUT_BLOCK_NO_SHADOW = 2; // no shadow
const INPUT_DIFF_BLOCK_SHADOW = 3; // obscured shadow
// There shouldn't be a case where block is null, but shadow is present...

// Constants used during deserialization of an SB3 file
const CORE_EXTENSIONS = [
    'argument',
    'assets',
    'colour',
    'control',
    'data',
    'event',
    'looks',
    'math',
    'motion',
    'operator',
    'procedures',
    'sensing',
    'sound'
];

// Constants referring to 'primitive' blocks that are usually shadows,
// or in the case of variables and lists, appear quite often in projects
// math_number
const MATH_NUM_PRIMITIVE = 4; // there's no reason these constants can't collide
// math_positive_number
const POSITIVE_NUM_PRIMITIVE = 5; // with the above, but removing duplication for clarity
// math_whole_number
const WHOLE_NUM_PRIMITIVE = 6;
// math_integer
const INTEGER_NUM_PRIMITIVE = 7;
// math_angle
const ANGLE_NUM_PRIMITIVE = 8;
// colour_picker
const COLOR_PICKER_PRIMITIVE = 9;
// text
const TEXT_PRIMITIVE = 10;
// event_broadcast_menu
const BROADCAST_PRIMITIVE = 11;
// data_variable
const VAR_PRIMITIVE = 12;
// data_listcontents
const LIST_PRIMITIVE = 13;

// Map block opcodes to the above primitives and the name of the field we can use
// to find the value of the field
const primitiveOpcodeInfoMap = {
    math_number: [MATH_NUM_PRIMITIVE, 'NUM'],
    math_positive_number: [POSITIVE_NUM_PRIMITIVE, 'NUM'],
    math_whole_number: [WHOLE_NUM_PRIMITIVE, 'NUM'],
    math_integer: [INTEGER_NUM_PRIMITIVE, 'NUM'],
    math_angle: [ANGLE_NUM_PRIMITIVE, 'NUM'],
    colour_picker: [COLOR_PICKER_PRIMITIVE, 'COLOUR'],
    text: [TEXT_PRIMITIVE, 'TEXT'],
    event_broadcast_menu: [BROADCAST_PRIMITIVE, 'BROADCAST_OPTION'],
    data_variable: [VAR_PRIMITIVE, 'VARIABLE'],
    data_listcontents: [LIST_PRIMITIVE, 'LIST']
};

// We don't enforce this limit, but Scratch does, so we need to handle it for compatibility.
const UPSTREAM_MAX_COMMENT_LENGTH = 8000;

/**
 * Serializes primitives described above into a more compact format
 * @param {object} block the block to serialize
 * @return {array} An array representing the information in the block,
 * or null if the given block is not one of the primitives described above.
 */
const serializePrimitiveBlock = function (block) {
    // Returns an array represeting a primitive block or null if not one of
    // the primitive types above
    if (hasOwnProperty.call(primitiveOpcodeInfoMap, block.opcode)) {
        const primitiveInfo = primitiveOpcodeInfoMap[block.opcode];
        const primitiveConstant = primitiveInfo[0];
        const fieldName = primitiveInfo[1];
        const field = block.fields[fieldName];
        const primitiveDesc = [primitiveConstant, field.value];
        if (block.opcode === 'event_broadcast_menu') {
            primitiveDesc.push(field.id);
        } else if (block.opcode === 'data_variable' || block.opcode === 'data_listcontents') {
            primitiveDesc.push(field.id);
            if (block.topLevel) {
                primitiveDesc.push(block.x ? Math.round(block.x) : 0);
                primitiveDesc.push(block.y ? Math.round(block.y) : 0);
            }
        }
        return primitiveDesc;
    }
    return null;
};

/**
 * Serializes the inputs field of a block in a compact form using
 * constants described above to represent the relationship between the
 * inputs of this block (e.g. if there is an unobscured shadow, an obscured shadow
 * -- a block plugged into a droppable input -- or, if there is just a block).
 * Based on this relationship, serializes the ids of the block and shadow (if present)
 *
 * @param {object} inputs The inputs to serialize
 * @return {object} An object representing the serialized inputs
 */
const serializeInputs = function (inputs) {
    const obj = Object.create(null);
    for (const inputName in inputs) {
        if (!hasOwnProperty.call(inputs, inputName)) continue;
        // if block and shadow refer to the same block, only serialize one
        if (inputs[inputName].block === inputs[inputName].shadow) {
            // has block and shadow, and they are the same
            obj[inputName] = [
                INPUT_SAME_BLOCK_SHADOW,
                inputs[inputName].block
            ];
        } else if (inputs[inputName].shadow === null) {
            // does not have shadow
            obj[inputName] = [
                INPUT_BLOCK_NO_SHADOW,
                inputs[inputName].block
            ];
        } else {
            // block and shadow are both present and are different
            obj[inputName] = [
                INPUT_DIFF_BLOCK_SHADOW,
                inputs[inputName].block,
                inputs[inputName].shadow
            ];
        }
    }
    return obj;
};

/**
 * Serialize the fields of a block in a more compact form.
 * @param {object} fields The fields object to serialize
 * @return {object} An object representing the serialized fields
 */
const serializeFields = function (fields) {
    const obj = Object.create(null);
    for (const fieldName in fields) {
        if (!hasOwnProperty.call(fields, fieldName)) continue;
        obj[fieldName] = [fields[fieldName].value];
        if (Object.prototype.hasOwnProperty.call(fields[fieldName], 'id')) {
            obj[fieldName].push(fields[fieldName].id);
        }
    }
    return obj;
};

/**
 * Serialize the given block in the SB3 format with some compression of inputs,
 * fields, and primitives.
 * @param {object} block The block to serialize
 * @return {object | array} A serialized representation of the block. This is an
 * array if the block is one of the primitive types described above or an object,
 * if not.
 */
const serializeBlock = function (block) {
    const serializedPrimitive = serializePrimitiveBlock(block);
    if (serializedPrimitive) return serializedPrimitive;
    // If serializedPrimitive is null, proceed with serializing a non-primitive block
    const obj = Object.create(null);
    obj.opcode = block.opcode;
    // NOTE: this is extremely important to serialize even if null;
    // not serializing `next: null` results in strange behavior with block
    // execution
    obj.next = block.next;
    obj.parent = block.parent;
    obj.inputs = serializeInputs(block.inputs);
    obj.fields = serializeFields(block.fields);
    obj.shadow = block.shadow;
    if (block.topLevel) {
        obj.topLevel = true;
        obj.x = block.x ? Math.round(block.x) : 0;
        obj.y = block.y ? Math.round(block.y) : 0;
    } else {
        obj.topLevel = false;
    }
    if (block.mutation) {
        obj.mutation = block.mutation;
    }
    if (block.comment) {
        obj.comment = block.comment;
    }
    return obj;
};

/**
 * Compresses the serialized inputs replacing block/shadow ids that refer to
 * one of the primitives with the primitive itself. E.g.
 *
 * blocks: {
 *      aUidForMyBlock: {
 *          inputs: {
 *               MYINPUT: [1, 'aUidForAnUnobscuredShadowPrimitive']
 *          }
 *      },
 *      aUidForAnUnobscuredShadowPrimitive: [4, 10]
 *      // the above is a primitive representing a 'math_number' with value 10
 * }
 *
 * becomes:
 *
 * blocks: {
 *      aUidForMyBlock: {
 *          inputs: {
 *               MYINPUT: [1, [4, 10]]
 *          }
 *      }
 * }
 * Note: this function modifies the given blocks object in place
 * @param {object} block The block with inputs to compress
 * @param {objec} blocks The object containing all the blocks currently getting serialized
 * @return {object} The serialized block with compressed inputs
 */
const compressInputTree = function (block, blocks) {
    // This is the second pass on the block
    // so the inputs field should be an object of key - array pairs
    const serializedInputs = block.inputs;
    for (const inputName in serializedInputs) {
        // don't need to check for hasOwnProperty because of how we constructed
        // inputs
        const currInput = serializedInputs[inputName];
        // traverse currInput skipping the first element, which describes whether the block
        // and shadow are the same
        for (let i = 1; i < currInput.length; i++) {
            if (!currInput[i]) continue; // need this check b/c block/shadow can be null
            const blockOrShadowID = currInput[i];
            // replace element of currInput directly
            // (modifying input block directly)
            const blockOrShadow = blocks[blockOrShadowID];
            if (Array.isArray(blockOrShadow)) {
                currInput[i] = blockOrShadow;
                // Modifying blocks in place!
                delete blocks[blockOrShadowID];
            }
        }
    }
    return block;
};

/**
 * Get sanitized non-core extension ID for a given sb3 opcode.
 * Note that this should never return a URL. If in the future the SB3 loader supports loading extensions by URL, this
 * ID should be used to (for example) look up the extension's full URL from a table in the SB3's JSON.
 * @param {!string} opcode The opcode to examine for extension.
 * @return {?string} The extension ID, if it exists and is not a core extension.
 */
const getExtensionIdForOpcode = function (opcode) {
    // Allowed ID characters are those matching the regular expression [\w-]: A-Z, a-z, 0-9, and hyphen ("-").
    const index = opcode.indexOf('_');
    const forbiddenSymbols = /[^\w-]/g;
    const prefix = opcode.substring(0, index).replace(forbiddenSymbols, '-');
    if (CORE_EXTENSIONS.indexOf(prefix) === -1) {
        if (prefix !== '') return prefix;
    }
};

/**
 * @param {Set<string>|string[]} extensionIDs Project extension IDs
 * @param {Runtime} runtime
 * @returns {Record<string, string>|null} extension ID -> URL map, or null if no custom extensions.
 */
const getExtensionURLsToSave = (extensionIDs, runtime) => {
    const toSave = {};
    for (const extension of extensionIDs) {
        if (extension === GANDI_CORE_EXTENSION_ID) {
            // 导出时 gandiCore_* 积木对应的自包含扩展脚本（无需联网加载）。
            toSave[extension] = getGandiCoreExtensionURL();
        } else if (extension === REMIXWARP_CORE_EXTENSION_ID) {
            // 导出时 remixWarpCore_pi（π）对应的自包含扩展脚本。
            toSave[extension] = getRemixWarpCoreExtensionURL();
        }
    }

    // Extension manager only exists when runtime is wrapped by a VirtualMachine
    if (runtime.extensionManager) {
        // We'll save the extensions in the format:
        // {
        //   "extensionid": "https://...",
        //   "otherid": "https://..."
        // }
        // Which lets the VM know which URLs correspond to which IDs, which is useful when the project
        // is being loaded. For example, if the extension is eventually converted to a builtin extension
        // or if it is already loaded, then it doesn't need to fetch the script again.
        const extensionURLs = runtime.extensionManager.getExtensionURLs();
        for (const extension of extensionIDs) {
            const url = extensionURLs[extension];
            if (typeof url === 'string') {
                toSave[extension] = url;
            }
        }
    }
    if (Object.keys(toSave).length === 0) {
        return null;
    }
    return toSave;
};

/**
 * Serialize the given blocks object (representing all the blocks for the target
 * currently being serialized.)
 * @param {object} blocks The blocks to be serialized
 * @return {Array} An array of the serialized blocks with compressed inputs and
 * compressed primitives and the list of all extension IDs present
 * in the serialized blocks.
 */
const serializeBlocks = function (blocks) {
    // SKY: Gandi3 新核心积木导出前回退为标准 Scratch 积木（不修改运行时原数据）。
    const preparedBlocks = prepareBlocksForExport(blocks);
    const obj = Object.create(null);
    const extensionIDs = new Set();
    for (const blockID in preparedBlocks) {
        if (!Object.prototype.hasOwnProperty.call(preparedBlocks, blockID)) continue;
        obj[blockID] = serializeBlock(preparedBlocks[blockID], preparedBlocks);
        const extensionID = getExtensionIdForOpcode(preparedBlocks[blockID].opcode);
        if (extensionID) {
            extensionIDs.add(extensionID);
        }
    }
    // once we have completed a first pass, do a second pass on block inputs
    for (const blockID in obj) {
        // don't need to do the hasOwnProperty check here since we
        // created an object that doesn't get extra properties/functions
        const serializedBlock = obj[blockID];
        // caution, this function deletes parts of this object in place as
        // it's traversing it
        obj[blockID] = compressInputTree(serializedBlock, obj);
        // second pass on connecting primitives to serialized inputs directly
    }
    // Do one last pass and remove any top level shadows (these are caused by
    // a bug: LLK/scratch-vm#1011, and this pass should be removed once that is
    // completely fixed)
    for (const blockID in obj) {
        const serializedBlock = obj[blockID];
        // If the current block is serialized as a primitive (e.g. it's an array
        // instead of an object), AND it is not one of the top level primitives
        // e.g. variable getter or list getter, then it should be deleted as it's
        // a shadow block, and there are no blocks that reference it, otherwise
        // they would have been compressed in the last pass)
        if (Array.isArray(serializedBlock) &&
            [VAR_PRIMITIVE, LIST_PRIMITIVE].indexOf(serializedBlock[0]) < 0) {
            log.warn(`Found an unexpected top level primitive with block ID: ${
                blockID}; deleting it from serialized blocks.`);
            delete obj[blockID];
        }
    }
    return [obj, Array.from(extensionIDs)];
};

/**
 * @param {unknown} blocks Output of serializeStandaloneBlocks
 * @returns {{blocks: Block[], extensionURLs: Map<string, string>}}
 */
const deserializeStandaloneBlocks = blocks => {
    // deep clone to ensure it's safe to modify later
    blocks = JSON.parse(JSON.stringify(blocks));

    if (blocks.extensionURLs) {
        const extensionURLs = new Map();
        for (const [id, url] of Object.entries(blocks.extensionURLs)) {
            extensionURLs.set(id, url);
        }
        return {
            blocks: blocks.blocks,
            extensionURLs
        };
    }

    // Vanilla Scratch format is just a list of block objects
    return {
        blocks,
        extensionURLs: new Map()
    };
};

/**
 * @param {Block[]} blocks List of block objects.
 * @param {Runtime} runtime Runtime
 * @returns {object} Something that can be understood by deserializeStandaloneBlocks
 */
const serializeStandaloneBlocks = (blocks, runtime) => {
    const extensionIDs = new Set();
    for (const block of blocks) {
        const extensionID = getExtensionIdForOpcode(block.opcode);
        if (extensionID) {
            extensionIDs.add(extensionID);
        }
    }
    const extensionURLs = getExtensionURLsToSave(extensionIDs, runtime);
    if (extensionURLs) {
        return {
            blocks,
            // same format as project.json
            extensionURLs: extensionURLs
        };
    }
    // Vanilla Scratch always just uses the block array as-is. To reduce compatibility concerns
    // we too will use that when possible.
    return blocks;
};

/**
 * Serialize the given costume.
 * @param {object} costume The costume to be serialized.
 * @return {object} A serialized representation of the costume.
 */
const serializeCostume = function (costume) {
    const obj = Object.create(null);
    obj.name = costume.name;

    const costumeToSerialize = costume.broken || costume;

    obj.bitmapResolution = costumeToSerialize.bitmapResolution;
    obj.dataFormat = costumeToSerialize.dataFormat.toLowerCase();

    obj.assetId = costumeToSerialize.assetId;

    // serialize this property with the name 'md5ext' because that's
    // what it's actually referring to. TODO runtime objects need to be
    // updated to actually refer to this as 'md5ext' instead of 'md5'
    // but that change should be made carefully since it is very
    // pervasive
    obj.md5ext = costumeToSerialize.md5;

    obj.rotationCenterX = costumeToSerialize.rotationCenterX;
    obj.rotationCenterY = costumeToSerialize.rotationCenterY;

    // SKY: 原生文件夹模式下造型所属文件夹，随 .sb3 / .sprite3 保存。
    if (typeof costume.skyFolder === 'string' && costume.skyFolder) {
        obj.skyFolder = costume.skyFolder;
    }

    return obj;
};

/**
 * Serialize the given sound.
 * @param {object} sound The sound to be serialized.
 * @return {object} A serialized representation of the sound.
 */
const serializeSound = function (sound) {
    const obj = Object.create(null);
    obj.name = sound.name;

    const soundToSerialize = sound.broken || sound;

    obj.assetId = soundToSerialize.assetId;
    obj.dataFormat = soundToSerialize.dataFormat.toLowerCase();
    obj.format = soundToSerialize.format;
    obj.rate = soundToSerialize.rate;
    obj.sampleCount = soundToSerialize.sampleCount;
    // serialize this property with the name 'md5ext' because that's
    // what it's actually referring to. TODO runtime objects need to be
    // updated to actually refer to this as 'md5ext' instead of 'md5'
    // but that change should be made carefully since it is very
    // pervasive
    obj.md5ext = soundToSerialize.md5;
    // SKY: 原生文件夹模式下声音所属文件夹，随 .sb3 / .sprite3 保存。
    if (typeof sound.skyFolder === 'string' && sound.skyFolder) {
        obj.skyFolder = sound.skyFolder;
    }
    return obj;
};

/**
 * Serialize the given variables object.
 * @param {object} variables The variables to be serialized.
 * @return {object} A serialized representation of the variables. They get
 * separated by type to compress the representation of each given variable and
 * reduce duplicate information.
 */
const serializeVariables = function (variables) {
    const obj = Object.create(null);
    // separate out variables into types at the top level so we don't have
    // keep track of a type for each
    obj.variables = Object.create(null);
    obj.lists = Object.create(null);
    obj.broadcasts = Object.create(null);
    for (const varId in variables) {
        const v = variables[varId];
        if (v.type === Variable.BROADCAST_MESSAGE_TYPE) {
            obj.broadcasts[varId] = v.value; // name and value is the same for broadcast msgs
            continue;
        }
        if (v.type === Variable.LIST_TYPE) {
            obj.lists[varId] = [v.name, v.value];
            continue;
        }

        // otherwise should be a scalar type
        obj.variables[varId] = [v.name, v.value];
        // only scalar vars have the potential to be cloud vars
        if (v.isCloud) obj.variables[varId].push(true);
    }
    return obj;
};

const serializeComments = function (comments) {
    const obj = Object.create(null);
    for (const commentId in comments) {
        if (!Object.prototype.hasOwnProperty.call(comments, commentId)) continue;
        const comment = comments[commentId];

        const serializedComment = Object.create(null);
        serializedComment.blockId = comment.blockId;
        serializedComment.x = comment.x;
        serializedComment.y = comment.y;
        serializedComment.width = comment.width;
        serializedComment.height = comment.height;
        serializedComment.minimized = comment.minimized;

        if (comment.text.length > UPSTREAM_MAX_COMMENT_LENGTH) {
            // Upstream's scratch-parser will refuse to load projects if the text is too long, so to maximize
            // compatibility and minimize redundancy we'll store a truncated version in .text and the rest in
            // another field
            serializedComment.text = comment.text.substring(0, UPSTREAM_MAX_COMMENT_LENGTH);
            serializedComment.extraText = comment.text.substring(UPSTREAM_MAX_COMMENT_LENGTH);
        } else {
            serializedComment.text = comment.text;
        }

        obj[commentId] = serializedComment;
    }
    return obj;
};

/**
 * Serialize the given target. Only serialize properties that are necessary
 * for saving and loading this target.
 * @param {object} target The target to be serialized.
 * @param {Set} extensions A set of extensions to add extension IDs to
 * @return {object} A serialized representation of the given target.
 */
const serializeTarget = function (target, extensions) {
    const obj = Object.create(null);
    let targetExtensions = [];
    obj.isStage = target.isStage;
    obj.name = obj.isStage ? 'Stage' : target.name;
    const vars = serializeVariables(target.variables);
    obj.variables = vars.variables;
    obj.lists = vars.lists;
    obj.broadcasts = vars.broadcasts;
    [obj.blocks, targetExtensions] = serializeBlocks(target.blocks);
    obj.comments = serializeComments(target.comments);

    // TODO remove this check/patch when (#1901) is fixed
    if (!target.costumes.length) {
        // SKY: 3D 角色可以没有 2D 造型，currentCostume 固定写 0，
        // 不能按「越界」去 clamp（0 到 -1 会 clamp 成 -1）。
        target.currentCostume = 0;
    } else if (target.currentCostume < 0 || target.currentCostume >= target.costumes.length) {
        log.warn(`currentCostume property for target ${target.name} is out of range`);
        target.currentCostume = MathUtil.clamp(target.currentCostume, 0, target.costumes.length - 1);
    }

    obj.currentCostume = target.currentCostume;
    obj.costumes = target.costumes.map(serializeCostume);
    obj.sounds = target.sounds.map(serializeSound);
    if (Object.prototype.hasOwnProperty.call(target, 'volume')) obj.volume = target.volume;
    if (Object.prototype.hasOwnProperty.call(target, 'layerOrder')) obj.layerOrder = target.layerOrder;
    if (obj.isStage) { // Only the stage should have these properties
        if (Object.prototype.hasOwnProperty.call(target, 'tempo')) {
            obj.tempo = target.tempo;
        }
        if (Object.prototype.hasOwnProperty.call(target, 'videoTransparency')) {
            obj.videoTransparency = target.videoTransparency;
        }
        if (Object.prototype.hasOwnProperty.call(target, 'videoState')) {
            obj.videoState = target.videoState;
        }
        if (Object.prototype.hasOwnProperty.call(target, 'textToSpeechLanguage')) {
            obj.textToSpeechLanguage = target.textToSpeechLanguage;
        }
    } else { // The stage does not need the following properties, but sprites should
        obj.visible = target.visible;
        obj.x = target.x;
        obj.y = target.y;
        obj.size = target.size;
        obj.direction = target.direction;
        obj.draggable = target.draggable;
        obj.rotationStyle = target.rotationStyle;
    }

    // SKY: 3D 姿态（z / 3D 旋转 / 3D 尺寸 / 颜色 / 形状）随角色一起存盘，
    // 标准 sb3 不认这个字段，但 scratch-vm 的解析会原样保留，互操作不受影响。
    if (target.sky3d && typeof target.sky3d === 'object') {
        obj.sky3d = Object.assign({}, target.sky3d);
    }

    // SKY: 角色空间（content = 3D 内容层，ui = 2D 界面层）。
    // 只在显式设置过时写盘——纯 2D 项目不写这个字段，保持 sb3 干净。
    if (target.space === 'content' || target.space === 'ui') {
        obj.space = target.space;
    }
    // SKY: 角色类型。3D 角色把 kind 写进存档，方便读盘时不再依赖「空间推断」；
    // 2D 角色不写，标准 sb3 保持原样。
    if (target.kind === '3d') {
        obj.kind = '3d';
    }
    // SKY: 3D 专属资产。只在 3D 角色上写，2D 项目/界面角色保持存档干净。
    if (target.space === 'content' || target.kind === '3d') {
        obj.models = Array.isArray(target.models) ? target.models : [];
        obj.textures = Array.isArray(target.textures) ? target.textures : [];
    }

    // SKY: 角色区/造型区文件夹清单。空文件夹没有资源名可挂靠，
    // 只能单独存一份清单；标准 sb3 不认识这个字段，会原样忽略。
    if (target.skyFolders && typeof target.skyFolders === 'object') {
        const folders = {};
        for (const key of ['sprites', 'costumes', 'sounds']) {
            if (!Array.isArray(target.skyFolders[key])) continue;
            const names = target.skyFolders[key]
                .filter(name => typeof name === 'string' && name && !name.includes('//'));
            if (names.length) folders[key] = Array.from(new Set(names));
        }
        if (Object.keys(folders).length) obj.skyFolders = folders;
    }
    // SKY: 原生文件夹模式下角色自身所属文件夹（不写进角色名）。
    if (typeof target.skyFolder === 'string' && target.skyFolder) {
        obj.skyFolder = target.skyFolder;
    }

    // SKY: Gandi3 代码框与代码文件分组（frames / gandi.codeFiles）。
    // 标准 sb3 会忽略这些自定义字段；带代码框的作品保存后 Gandi3 与 SKYEditor 都能继续读取。
    if (target.frames && typeof target.frames === 'object' && !Array.isArray(target.frames)) {
        const frames = {};
        for (const key of Object.keys(target.frames)) {
            const frame = target.frames[key];
            if (!frame || typeof frame !== 'object' || Array.isArray(frame)) continue;
            const id = typeof frame.id === 'string' && frame.id ? frame.id : key;
            frames[id] = Object.assign({}, frame, {
                id,
                blocks: Array.isArray(frame.blocks) ?
                    frame.blocks.filter(blockId => typeof blockId === 'string' && blockId) : []
            });
        }
        obj.frames = frames;
    }
    if (target.gandi && typeof target.gandi === 'object' && !Array.isArray(target.gandi)) {
        try {
            obj.gandi = JSON.parse(JSON.stringify(target.gandi));
        } catch (err) {
            obj.gandi = Object.assign({}, target.gandi);
        }
    }

    // Add found extensions to the extensions object
    targetExtensions.forEach(extensionId => {
        extensions.add(extensionId);
    });
    return obj;
};

/**
 * @param {Record<string, unknown>} extensionStorage extensionStorage object
 * @param {Set<string>} extensions extension IDs
 * @returns {Record<string, unknown>|null}
 */
const serializeExtensionStorage = (extensionStorage, extensions) => {
    const result = {};
    let isEmpty = true;
    for (const [key, value] of Object.entries(extensionStorage)) {
        if (extensions.has(key) && value !== null && typeof value !== 'undefined') {
            isEmpty = false;
            result[key] = extensionStorage[key];
        }
    }
    if (isEmpty) {
        return null;
    }
    return result;
};

const getSimplifiedLayerOrdering = function (targets) {
    const layerOrders = targets.map(t => t.getLayerOrder());
    return MathUtil.reducedSortOrdering(layerOrders);
};

const serializeMonitors = function (monitors, runtime, extensions) {
    // Monitors position is always stored as position from top-left corner in 480x360 stage.
    const xOffset = (runtime.stageWidth - 480) / 2;
    const yOffset = (runtime.stageHeight - 360) / 2;
    return monitors.valueSeq()
        // Don't include hidden monitors from extensions
        // https://github.com/LLK/scratch-vm/issues/2331
        .filter(monitorData => {
            const extensionID = getExtensionIdForOpcode(monitorData.opcode);
            if (!extensionID) {
                // Native block, always safe
                return true;
            }
            if (monitorData.visible) {
                extensions.add(extensionID);
                return true;
            }
            return false;
        })
        .map(monitorData => {
            const preparedMonitor = prepareMonitorForExport(monitorData);
            if (preparedMonitor !== monitorData) {
                // gandiCore / remixWarpCore 监控器按扩展积木导出，需要声明对应扩展。
                extensions.add(isRemixWarpCoreExtensionOpcode(preparedMonitor.opcode) ?
                    REMIXWARP_CORE_EXTENSION_ID : GANDI_CORE_EXTENSION_ID);
            }
            const serializedMonitor = {
                id: preparedMonitor.id,
                mode: preparedMonitor.mode,
                opcode: preparedMonitor.opcode,
                params: preparedMonitor.params,
                spriteName: preparedMonitor.spriteName,
                value: Array.isArray(preparedMonitor.value) ? [] : 0,
                width: preparedMonitor.width,
                height: preparedMonitor.height,
                x: preparedMonitor.x - xOffset,
                y: preparedMonitor.y - yOffset,
                visible: preparedMonitor.visible
            };
            if (preparedMonitor.mode !== 'list') {
                serializedMonitor.sliderMin = preparedMonitor.sliderMin;
                serializedMonitor.sliderMax = preparedMonitor.sliderMax;
                serializedMonitor.isDiscrete = preparedMonitor.isDiscrete;
            }
            return serializedMonitor;
        });
};

/**
 * Serializes the specified VM runtime.
 * @param {!Runtime} runtime VM runtime instance to be serialized.
 * @param {string=} targetId Optional target id if serializing only a single target
 * @return {object} Serialized runtime instance.
 */
const serialize = function (runtime, targetId, {allowOptimization = true} = {}) {
    // Fetch targets
    const obj = Object.create(null);
    // Create extension set to hold extension ids found while serializing targets
    const extensions = new Set();

    const originalTargetsToSerialize = targetId ?
        [runtime.getTargetById(targetId)] :
        runtime.targets.filter(target => target.isOriginal);

    const layerOrdering = getSimplifiedLayerOrdering(originalTargetsToSerialize);

    const flattenedOriginalTargets = originalTargetsToSerialize.map(t => t.toJSON());

    // If the renderer is attached, and we're serializing a whole project (not a sprite)
    // add a temporary layerOrder property to each target.
    if (runtime.renderer && !targetId) {
        flattenedOriginalTargets.forEach((t, index) => {
            t.layerOrder = layerOrdering[index];
        });
    }

    const serializedTargets = flattenedOriginalTargets.map(t => serializeTarget(t, extensions))
        .map((serialized, index) => {
            // can't serialize extensionStorage until the list of used extensions is fully known
            const target = originalTargetsToSerialize[index];
            const targetExtensionStorage = serializeExtensionStorage(target.extensionStorage, extensions);
            if (targetExtensionStorage) {
                serialized.extensionStorage = targetExtensionStorage;
            }
            return serialized;
        });

    const fonts = runtime.fontManager.serializeJSON();

    if (targetId) {
        const target = serializedTargets[0];
        if (extensions.size) {
            // Vanilla Scratch doesn't include extensions in sprites, so don't add this if it's not needed
            target.extensions = Array.from(extensions);
        }
        const extensionURLs = getExtensionURLsToSave(extensions, runtime);
        if (extensionURLs) {
            target.extensionURLs = extensionURLs;
        }
        if (fonts) {
            target.customFonts = fonts;
        }
        return serializedTargets[0];
    }

    const globalExtensionStorage = serializeExtensionStorage(runtime.extensionStorage, extensions);
    if (globalExtensionStorage) {
        obj.extensionStorage = globalExtensionStorage;
    }

    obj.targets = serializedTargets;

    // SKY: Gandi3 多场景写回。只有多场景项目（Gandi 多场景或用户在 SKYEditor 里
    // 导入过场景）才写入 scenes / entryScene / currentScene / meta.gandiScenes，
    // 普通 Scratch 项目保持原有格式不变。
    const sceneManager = runtime.gandiScenes;
    const isMultiSceneProject = (!targetId && sceneManager && typeof sceneManager.hasScenes === 'function' &&
        sceneManager.hasScenes());
    let multiScenePayload = null;
    if (isMultiSceneProject) {
        const activeId = sceneManager.activeId;
        const sceneEntries = sceneManager.scenes.map(scene => {
            if (scene.id === activeId) {
                return {
                    id: scene.id,
                    name: scene.name
                };
            }
            const dormantTargets = Array.isArray(scene.targets) ? scene.targets : [];
            const dormantLayerOrder = Array.isArray(scene.layerOrder) ?
                scene.layerOrder : dormantTargets.map((target, index) => index);
            const serializedDormantTargets = dormantTargets.map((target, index) => {
                const flattened = target.toJSON();
                flattened.layerOrder = dormantLayerOrder[index] !== undefined ?
                    dormantLayerOrder[index] : index;
                const serialized = serializeTarget(flattened, extensions);
                const targetExtensionStorage = serializeExtensionStorage(target.extensionStorage, extensions);
                if (targetExtensionStorage) serialized.extensionStorage = targetExtensionStorage;
                return serialized;
            });
            let monitors = [];
            if (Array.isArray(scene.monitors)) {
                try {
                    monitors = JSON.parse(JSON.stringify(scene.monitors));
                } catch (err) {
                    monitors = [];
                }
                monitors = monitors.map(monitor => {
                    const preparedMonitor = prepareMonitorForExport(monitor);
                    if (preparedMonitor !== monitor) {
                        extensions.add(isRemixWarpCoreExtensionOpcode(preparedMonitor.opcode) ?
                            REMIXWARP_CORE_EXTENSION_ID : GANDI_CORE_EXTENSION_ID);
                    }
                    return preparedMonitor;
                });
            }
            return {
                id: scene.id,
                name: scene.name,
                targets: serializedDormantTargets,
                monitors
            };
        });
        multiScenePayload = {
            scenes: sceneEntries,
            entryScene: sceneManager.entryId || activeId,
            currentScene: activeId
        };
        extensions.add('gandiScene');
    }

    // SKY: 3D 项目要把扩展与场景状态一起写回，否则重新打开会退回 2D 视图
    // （3D 项目允许一块积木都没有，此时扩展不会出现在 blocks 的 opcode 前缀里）。
    if (runtime.sky3d && typeof runtime.sky3d === 'object') {
        extensions.add('sky3d');
        obj.sky3d = Object.assign({}, runtime.sky3d);
    }

    obj.monitors = serializeMonitors(runtime.getMonitorState(), runtime, extensions);

    if (multiScenePayload) {
        obj.scenes = multiScenePayload.scenes;
        obj.entryScene = multiScenePayload.entryScene;
        obj.currentScene = multiScenePayload.currentScene;
        if (sceneManager.gandiTop && typeof sceneManager.gandiTop === 'object') {
            try {
                obj.gandi = JSON.parse(JSON.stringify(sceneManager.gandiTop));
            } catch (err) {
                obj.gandi = Object.assign({}, sceneManager.gandiTop);
            }
        } else {
            obj.gandi = {
                stage: {
                    width: runtime.stageWidth,
                    height: runtime.stageHeight
                }
            };
        }
    }

    obj.extensions = Array.from(extensions);
    const extensionURLs = getExtensionURLsToSave(extensions, runtime);
    if (extensionURLs) {
        obj.extensionURLs = extensionURLs;
    }

    if (fonts) {
        obj.customFonts = fonts;
    }

    // Assemble metadata
    const meta = Object.create(null);
    meta.semver = '3.0.0';
    // TW: There isn't a good reason to put the full version number in the json, so we don't.
    meta.vm = '0.2.0';
    if (runtime.origin) {
        meta.origin = runtime.origin;
    }

    // Attach full user agent string to metadata if available
    // SKYEditor: 项目文件中写入自有项目标识，便于对外识别来源。
    meta.agent = 'SKYEditor';
    // TW: Never include full user agent to slightly improve user privacy
    // if (typeof navigator !== 'undefined') meta.agent = navigator.userAgent;

    // TW: Attach copy of platform information
    meta.platform = Object.assign({}, runtime.platform);
    if (multiScenePayload) {
        meta.gandiScenes = 1;
    }

    // Assemble payload and return
    obj.meta = meta;

    if (allowOptimization) {
        const blockIdMaps = compress(obj);
        if (Array.isArray(blockIdMaps)) {
            for (let i = 0; i < obj.targets.length; i++) {
                const serializedTarget = obj.targets[i];
                const idMap = blockIdMaps[i];
                if (!serializedTarget || !idMap || !idMap.size) continue;
                if (serializedTarget.frames && typeof serializedTarget.frames === 'object' &&
                    !Array.isArray(serializedTarget.frames)) {
                    const knownBlocks = new Set(Object.keys(serializedTarget.blocks || {}));
                    for (const frameId of Object.keys(serializedTarget.frames)) {
                        const frame = serializedTarget.frames[frameId];
                        if (!frame || !Array.isArray(frame.blocks)) continue;
                        frame.blocks = frame.blocks
                            .map(blockId => idMap.get(blockId) || blockId)
                            .filter(blockId => knownBlocks.has(blockId));
                    }
                }
                const codeFiles = serializedTarget.gandi && serializedTarget.gandi.codeFiles;
                if (codeFiles && codeFiles.assign && typeof codeFiles.assign === 'object' &&
                    !Array.isArray(codeFiles.assign)) {
                    const nextAssign = {};
                    for (const key of Object.keys(codeFiles.assign)) {
                        nextAssign[idMap.get(key) || key] = codeFiles.assign[key];
                    }
                    codeFiles.assign = nextAssign;
                }
            }
        }
    }

    return obj;
};

/**
 * Deserialize a block input descriptors. This is either a
 * block id or a serialized primitive, e.g. an array
 * (see serializePrimitiveBlock function).
 * @param {string | array} inputDescOrId The block input descriptor to be serialized.
 * @param {string} parentId The id of the parent block for this input block.
 * @param {boolean} isShadow Whether or not this input block is a shadow.
 * @param {object} blocks The entire blocks object currently in the process of getting serialized.
 * @return {object} The deserialized input descriptor.
 */
const deserializeInputDesc = function (inputDescOrId, parentId, isShadow, blocks) {
    if (!Array.isArray(inputDescOrId)) return inputDescOrId;
    const primitiveObj = Object.create(null);
    const newId = uid();
    primitiveObj.id = newId;
    primitiveObj.next = null;
    primitiveObj.parent = parentId;
    primitiveObj.shadow = isShadow;
    primitiveObj.inputs = Object.create(null);
    // need a reference to parent id
    switch (inputDescOrId[0]) {
    case MATH_NUM_PRIMITIVE: {
        primitiveObj.opcode = 'math_number';
        primitiveObj.fields = {
            NUM: {
                name: 'NUM',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case POSITIVE_NUM_PRIMITIVE: {
        primitiveObj.opcode = 'math_positive_number';
        primitiveObj.fields = {
            NUM: {
                name: 'NUM',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case WHOLE_NUM_PRIMITIVE: {
        primitiveObj.opcode = 'math_whole_number';
        primitiveObj.fields = {
            NUM: {
                name: 'NUM',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case INTEGER_NUM_PRIMITIVE: {
        primitiveObj.opcode = 'math_integer';
        primitiveObj.fields = {
            NUM: {
                name: 'NUM',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case ANGLE_NUM_PRIMITIVE: {
        primitiveObj.opcode = 'math_angle';
        primitiveObj.fields = {
            NUM: {
                name: 'NUM',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case COLOR_PICKER_PRIMITIVE: {
        primitiveObj.opcode = 'colour_picker';
        primitiveObj.fields = {
            COLOUR: {
                name: 'COLOUR',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case TEXT_PRIMITIVE: {
        primitiveObj.opcode = 'text';
        primitiveObj.fields = {
            TEXT: {
                name: 'TEXT',
                value: inputDescOrId[1]
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case BROADCAST_PRIMITIVE: {
        primitiveObj.opcode = 'event_broadcast_menu';
        primitiveObj.fields = {
            BROADCAST_OPTION: {
                name: 'BROADCAST_OPTION',
                value: inputDescOrId[1],
                id: inputDescOrId[2],
                variableType: Variable.BROADCAST_MESSAGE_TYPE
            }
        };
        primitiveObj.topLevel = false;
        break;
    }
    case VAR_PRIMITIVE: {
        primitiveObj.opcode = 'data_variable';
        primitiveObj.fields = {
            VARIABLE: {
                name: 'VARIABLE',
                value: inputDescOrId[1],
                id: inputDescOrId[2],
                variableType: Variable.SCALAR_TYPE
            }
        };
        if (inputDescOrId.length > 3) {
            primitiveObj.topLevel = true;
            primitiveObj.x = inputDescOrId[3];
            primitiveObj.y = inputDescOrId[4];
        }
        break;
    }
    case LIST_PRIMITIVE: {
        primitiveObj.opcode = 'data_listcontents';
        primitiveObj.fields = {
            LIST: {
                name: 'LIST',
                value: inputDescOrId[1],
                id: inputDescOrId[2],
                variableType: Variable.LIST_TYPE
            }
        };
        if (inputDescOrId.length > 3) {
            primitiveObj.topLevel = true;
            primitiveObj.x = inputDescOrId[3];
            primitiveObj.y = inputDescOrId[4];
        }
        break;
    }
    default: {
        log.error(`Found unknown primitive type during deserialization: ${JSON.stringify(inputDescOrId)}`);
        return null;
    }
    }
    blocks[newId] = primitiveObj;
    return newId;
};

/**
 * Deserialize the given block inputs.
 * @param {object} inputs The inputs to deserialize.
 * @param {string} parentId The block id of the parent block
 * @param {object} blocks The object representing the entire set of blocks currently
 * in the process of getting deserialized.
 * @return {object} The deserialized and uncompressed inputs.
 */
const deserializeInputs = function (inputs, parentId, blocks) {
    // Explicitly not using Object.create(null) here
    // because we call prototype functions later in the vm
    const obj = {};
    for (const inputName in inputs) {
        if (!hasOwnProperty.call(inputs, inputName)) continue;
        const inputDescArr = inputs[inputName];
        // If this block has already been deserialized (it's not an array) skip it
        if (!Array.isArray(inputDescArr)) continue;
        let block = null;
        let shadow = null;
        const blockShadowInfo = inputDescArr[0];
        if (blockShadowInfo === INPUT_SAME_BLOCK_SHADOW) {
            // block and shadow are the same id, and only one is provided
            block = shadow = deserializeInputDesc(inputDescArr[1], parentId, true, blocks);
        } else if (blockShadowInfo === INPUT_BLOCK_NO_SHADOW) {
            block = deserializeInputDesc(inputDescArr[1], parentId, false, blocks);
        } else { // assume INPUT_DIFF_BLOCK_SHADOW
            block = deserializeInputDesc(inputDescArr[1], parentId, false, blocks);
            shadow = deserializeInputDesc(inputDescArr[2], parentId, true, blocks);
        }
        obj[inputName] = {
            name: inputName,
            block: block,
            shadow: shadow
        };
    }
    return obj;
};

/**
 * Deserialize the given block fields.
 * @param {object} fields The fields to be deserialized
 * @return {object} The deserialized and uncompressed block fields.
 */
const deserializeFields = function (fields) {
    // Explicitly not using Object.create(null) here
    // because we call prototype functions later in the vm
    const obj = {};
    for (const fieldName in fields) {
        if (!hasOwnProperty.call(fields, fieldName)) continue;
        const fieldDescArr = fields[fieldName];
        // If this block has already been deserialized (it's not an array) skip it
        if (!Array.isArray(fieldDescArr)) continue;
        obj[fieldName] = {
            name: fieldName,
            value: fieldDescArr[0]
        };
        if (fieldDescArr.length > 1) {
            obj[fieldName].id = fieldDescArr[1];
        }
        if (fieldName === 'BROADCAST_OPTION') {
            obj[fieldName].variableType = Variable.BROADCAST_MESSAGE_TYPE;
        } else if (fieldName === 'VARIABLE') {
            obj[fieldName].variableType = Variable.SCALAR_TYPE;
        } else if (fieldName === 'LIST') {
            obj[fieldName].variableType = Variable.LIST_TYPE;
        }
    }
    return obj;
};

/**
 * Covnert serialized INPUT and FIELD primitives back to hydrated block templates.
 * Should be able to deserialize a format that has already been deserialized.  The only
 * "east" path to adding new targets/code requires going through deserialize, so it should
 * work with pre-parsed deserialized blocks.
 *
 * @param {object} blocks Serialized SB3 "blocks" property of a target. Will be mutated.
 * @return {object} input is modified and returned
 */
const deserializeBlocks = function (blocks) {
    for (const blockId in blocks) {
        if (!Object.prototype.hasOwnProperty.call(blocks, blockId)) {
            continue;
        }
        const block = blocks[blockId];
        if (Array.isArray(block)) {
            // this is one of the primitives
            // delete the old entry in object.blocks and replace it w/the
            // deserialized object
            delete blocks[blockId];
            deserializeInputDesc(block, null, false, blocks);
            continue;
        }
        block.id = blockId; // add id back to block since it wasn't serialized
        block.inputs = deserializeInputs(block.inputs, blockId, blocks);
        block.fields = deserializeFields(block.fields);
    }
    // SKY: 还原/规范化 Gandi3 扩展积木，确保标准 Scratch 编辑器也能加载与执行。
    normalizeGandiImportBlocks(blocks);
    return blocks;
};


/**
 * Parse the assets of a single "Scratch object" and load them. This
 * preprocesses objects to support loading the data for those assets over a
 * network while the objects are further processed into Blocks, Sprites, and a
 * list of needed Extensions.
 * @param {!object} object From-JSON "Scratch object:" sprite, stage, watcher.
 * @param {!Runtime} runtime Runtime object to load all structures into.
 * @param {JSZip} zip Sb3 file describing this project (to load assets from)
 * @return {?{costumePromises:Array.<Promise>,soundPromises:Array.<Promise>,texturePromises:Array.<Promise>,soundBank:SoundBank}}
 * Object of arrays of promises for asset objects used in Sprites. As well as a
 * SoundBank for the sound assets. null for unsupported objects.
 */
const parseScratchAssets = function (object, runtime, zip) {
    if (!Object.prototype.hasOwnProperty.call(object, 'name')) {
        // Watcher/monitor - skip this object until those are implemented in VM.
        // @todo
        return Promise.resolve(null);
    }

    const assets = {
        costumePromises: null,
        soundPromises: null,
        texturePromises: null,
        soundBank: runtime.audioEngine && runtime.audioEngine.createBank()
    };

    // Costumes from JSON.
    assets.costumePromises = (object.costumes || []).map(costumeSource => {
        // @todo: Make sure all the relevant metadata is being pulled out.
        const costume = {
            // costumeSource only has an asset if an image is being uploaded as
            // a sprite
            asset: costumeSource.asset,
            assetId: costumeSource.assetId,
            skinId: null,
            name: costumeSource.name,
            bitmapResolution: costumeSource.bitmapResolution,
            rotationCenterX: costumeSource.rotationCenterX,
            rotationCenterY: costumeSource.rotationCenterY
        };
        // SKY: 原生文件夹模式下的造型文件夹归属。
        if (typeof costumeSource.skyFolder === 'string' && costumeSource.skyFolder) {
            costume.skyFolder = costumeSource.skyFolder;
        }
        const dataFormat =
            costumeSource.dataFormat ||
            (costumeSource.assetType && costumeSource.assetType.runtimeFormat) || // older format
            'png'; // if all else fails, guess that it might be a PNG
        const costumeMd5Ext = Object.prototype.hasOwnProperty.call(costumeSource, 'md5ext') ?
            costumeSource.md5ext : `${costumeSource.assetId}.${dataFormat}`;
        costume.md5 = costumeMd5Ext;
        costume.dataFormat = dataFormat;
        // deserializeCostume should be called on the costume object we're
        // creating above instead of the source costume object, because this way
        // we're always loading the 'sb3' representation of the costume
        // any translation that needs to happen will happen in the process
        // of building up the costume object into an sb3 format
        return runtime.wrapAssetRequest(() => deserializeCostume(costume, runtime, zip)
            .then(() => loadCostume(costumeMd5Ext, costume, runtime)));
        // Only attempt to load the costume after the deserialization
        // process has been completed
    });
    // Sounds from JSON
    assets.soundPromises = (object.sounds || []).map(soundSource => {
        const sound = {
            assetId: soundSource.assetId,
            format: soundSource.format,
            rate: soundSource.rate,
            sampleCount: soundSource.sampleCount,
            name: soundSource.name,
            // TODO we eventually want this property to be called md5ext,
            // but there are many things relying on this particular name at the
            // moment, so this translation is very important
            md5: soundSource.md5ext,
            dataFormat: soundSource.dataFormat,
            data: null
        };
        // SKY: 原生文件夹模式下的声音文件夹归属。
        if (typeof soundSource.skyFolder === 'string' && soundSource.skyFolder) {
            sound.skyFolder = soundSource.skyFolder;
        }
        // deserializeSound should be called on the sound object we're
        // creating above instead of the source sound object, because this way
        // we're always loading the 'sb3' representation of the costume
        // any translation that needs to happen will happen in the process
        // of building up the costume object into an sb3 format
        return runtime.wrapAssetRequest(() => deserializeSound(sound, runtime, zip)
            .then(() => loadSound(sound, runtime, assets.soundBank)));
        // Only attempt to load the sound after the deserialization
        // process has been completed.
    });

    // 3D textures from JSON（textures[] 只记 assetId，二进制在 zip 里）
    assets.texturePromises = (object.textures || []).map(textureSource =>
        runtime.wrapAssetRequest(() => deserializeTexture(textureSource, runtime, zip))
    );

    return assets;
};

/**
 * Fix various backwards-incompatible changes that Scratch made in the spork migration.
 * @param {object} blocks Blocks, mutated in-place.
 */
const fixSporkCompatibility = function (blocks) {
    for (const blockId in blocks) {
        if (!Object.prototype.hasOwnProperty.call(blocks, blockId)) continue;

        const block = blocks[blockId];
        const opcode = block.opcode;

        switch (opcode) {
        // Custom block definition prototype blocks used to be marked as shadow: true, but spork marks as shadow: false.
        // Our scratch-blocks relies on it being shadow: true to prevent moving, so we'll force it to be that way.
        case 'procedures_prototype':
            block.shadow = true;
            break;

        // For completeness with the above, set the argument reporter generators to be shadow: true as well.
        case 'argument_reporter_string_number':
        case 'argument_reporter_boolean': {
            const parent = blocks[block.parent];
            if (parent && parent.opcode === 'procedures_prototype') {
                block.shadow = true;
            }
            break;
        }

        // control_stop used to define a mutation for whether it has a connection below, which is what old
        // scratch-blocks relies on to determine if there is another conneciton below or not. Spork does not define
        // this mutation and relies only on the STOP_OPTION field. We will generate the mutation if it's missing so
        // that a "stop other scripts in sprite" block doesn't cause the workspace to fail to load.
        case 'control_stop': {
            if (!block.mutation) {
                const stopOption = block.fields?.STOP_OPTION?.value;
                const hasNext = stopOption === 'other scripts in sprite' || stopOption === 'other scripts in stage';
                block.mutation = {
                    tagName: 'mutation',
                    hasnext: hasNext ? 'true' : 'false',
                    children: []
                };
            }
            break;
        }
        }
    }
};

/**
 * Parse a single "Scratch object" and create all its in-memory VM objects.
 * @param {!object} object From-JSON "Scratch object:" sprite, stage, watcher.
 * @param {!Runtime} runtime Runtime object to load all structures into.
 * @param {ImportedExtensionsInfo} extensions - (in/out) parsed extension information will be stored here.
 * @param {JSZip} zip Sb3 file describing this project (to load assets from)
 * @param {object} assets - Promises for assets of this scratch object grouped
 *   into costumes and sounds
 * @return {!Promise.<Target>} Promise for the target created (stage or sprite), or null for unsupported objects.
 */
const parseScratchObject = function (object, runtime, extensions, zip, assets) {
    if (!Object.prototype.hasOwnProperty.call(object, 'name')) {
        // Watcher/monitor - skip this object until those are implemented in VM.
        // @todo
        return Promise.resolve(null);
    }
    // Blocks container for this object.
    const blocks = new Blocks(runtime);

    // @todo: For now, load all Scratch objects (stage/sprites) as a Sprite.
    const sprite = new Sprite(blocks, runtime);

    // Sprite/stage name from JSON.
    if (Object.prototype.hasOwnProperty.call(object, 'name')) {
        sprite.name = object.name;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'blocks')) {
        deserializeBlocks(object.blocks);
        // Take a second pass to create objects and add extensions
        for (const blockId in object.blocks) {
            if (!Object.prototype.hasOwnProperty.call(object.blocks, blockId)) continue;
            const blockJSON = object.blocks[blockId];
            blocks.createBlock(blockJSON);

            // If the block is from an extension, record it.
            const extensionID = getExtensionIdForOpcode(blockJSON.opcode);
            if (extensionID) {
                extensions.extensionIDs.add(extensionID);
            }
        }
        // Take a third pass to fix various things that spork broke.
        fixSporkCompatibility(object.blocks);
    }
    // Costumes from JSON.
    const {costumePromises} = assets;
    // Sounds from JSON
    const {soundBank, soundPromises} = assets;
    // 3D textures from JSON
    const {texturePromises} = assets;
    // Create the first clone, and load its run-state from JSON.
    const target = sprite.createClone(object.isStage ? StageLayering.BACKGROUND_LAYER : StageLayering.SPRITE_LAYER);
    // Load target properties from JSON.
    if (Object.prototype.hasOwnProperty.call(object, 'tempo')) {
        target.tempo = object.tempo;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'volume')) {
        target.volume = object.volume;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'videoTransparency')) {
        target.videoTransparency = object.videoTransparency;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'videoState')) {
        target.videoState = object.videoState;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'textToSpeechLanguage')) {
        target.textToSpeechLanguage = object.textToSpeechLanguage;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'variables')) {
        for (const varId in object.variables) {
            const variable = object.variables[varId];
            // A variable is a cloud variable if:
            // - the project says it's a cloud variable, and
            // - it's a stage variable, and
            // - the runtime can support another cloud variable
            const isCloud = (variable.length === 3) && variable[2] &&
                object.isStage && runtime.canAddCloudVariable();
            const newVariable = Variable.create(
                varId, // var id is the index of the variable desc array in the variables obj
                variable[0], // name of the variable
                Variable.SCALAR_TYPE, // type of the variable
                isCloud
            );
            if (isCloud) runtime.addCloudVariable();
            newVariable.value = variable[1];
            target.variables[newVariable.id] = newVariable;
        }
    }
    if (Object.prototype.hasOwnProperty.call(object, 'lists')) {
        for (const listId in object.lists) {
            const list = object.lists[listId];
            const newList = Variable.create(
                listId,
                list[0],
                Variable.LIST_TYPE,
                false
            );
            newList.value = list[1];
            target.variables[newList.id] = newList;
        }
    }
    if (Object.prototype.hasOwnProperty.call(object, 'broadcasts')) {
        for (const broadcastId in object.broadcasts) {
            const broadcast = object.broadcasts[broadcastId];
            const newBroadcast = Variable.create(
                broadcastId,
                broadcast,
                Variable.BROADCAST_MESSAGE_TYPE,
                false
            );
            // no need to explicitly set the value, variable constructor
            // sets the value to the same as the name for broadcast msgs
            target.variables[newBroadcast.id] = newBroadcast;
        }
    }
    if (Object.prototype.hasOwnProperty.call(object, 'comments')) {
        for (const commentId in object.comments) {
            const comment = object.comments[commentId];
            const newComment = new Comment(
                commentId,
                // text has a length limit, so anything extra got saved in extraText
                comment.text + (typeof comment.extraText === 'string' ? comment.extraText : ''),
                comment.x,
                comment.y,
                comment.width,
                comment.height,
                comment.minimized
            );
            if (comment.blockId) {
                newComment.blockId = comment.blockId;
            }
            target.comments[newComment.id] = newComment;
        }
    }
    if (Object.prototype.hasOwnProperty.call(object, 'x')) {
        target.x = object.x;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'y')) {
        target.y = object.y;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'direction')) {
        // Sometimes the direction can be outside of the range: LLK/scratch-gui#5806
        // wrapClamp it (like we do on RenderedTarget.setDirection)
        target.direction = MathUtil.wrapClamp(object.direction, -179, 180);
    }
    if (Object.prototype.hasOwnProperty.call(object, 'size')) {
        target.size = object.size;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'visible')) {
        target.visible = object.visible;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'currentCostume')) {
        // SKY: 3D 角色可以没有造型，空列表下 clamp 的区间是 [0, -1]，会得到 -1。
        target.currentCostume = Array.isArray(object.costumes) && object.costumes.length ?
            MathUtil.clamp(object.currentCostume, 0, object.costumes.length - 1) : 0;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'rotationStyle')) {
        target.rotationStyle = object.rotationStyle;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'isStage')) {
        target.isStage = object.isStage;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'draggable')) {
        target.draggable = object.draggable;
    }
    if (Object.prototype.hasOwnProperty.call(object, 'extensionStorage')) {
        target.extensionStorage = object.extensionStorage;
    }
    // SKY: 角色的 3D 姿态（缺省时按 2D 角色处理，渲染侧会补默认值）
    if (object.sky3d && typeof object.sky3d === 'object') {
        target.sky3d = object.sky3d;
    }
    // SKY: 角色空间。老包没有这个字段，按"带 sky3d 就是 3D 内容层"推断；
    // 纯 2D 角色不写这个属性，避免把 2D 项目污染成带 space 的存档。
    if (object.space === 'content' || object.space === 'ui') {
        target.space = object.space;
    } else if (object.sky3d && typeof object.sky3d === 'object') {
        target.space = 'content';
    }
    // SKY: 角色类型。显式写了就按显式值；没写的交给 applySpaceToDrawable 按空间补齐。
    if (object.kind === '3d' || object.kind === '2d') {
        target.kind = object.kind;
    }
    // 3D 类型必须落在内容层，否则下面的模型 / 贴图会被当成 2D 数据丢掉
    if (target.kind === '3d' && !target.space) {
        target.space = 'content';
    }
    // SKY: 3D 专属资产（模型 / 贴图）。2D 角色不允许有这两项，读盘时直接丢掉，
    // 免得手改过的存档把 3D 资产塞进 2D 角色里。
    if (target.space === 'content' || target.kind === '3d') {
        // 3D 角色的资产清单永远是数组（空数组代表还没导入模型 / 贴图）
        if (!Array.isArray(target.models)) target.models = [];
        if (!Array.isArray(target.textures)) target.textures = [];
        if (Array.isArray(object.models)) {
            target.models = object.models.filter(item => item && typeof item === 'object');
        }
        if (Array.isArray(object.textures)) {
            target.textures = object.textures.filter(item => item && typeof item === 'object');
        }
        // SKY: 老项目的资产迁移（幂等）。
        // 存量 3D 角色是"用造型当贴图"的，这里把它搬进 textures[]：
        // 造型本身不动（渲染侧还有造型兜底），只是多出一份 3D 自己的贴图清单。
        // 贴图条目只记 md5ext，二进制仍在项目包里，不复制一份数据。
        if (!Array.isArray(target.textures) || !target.textures.length) {
            const legacyCostumes = Array.isArray(object.costumes) ? object.costumes : [];
            const textures = legacyCostumes
                .filter(costume => costume && costume.md5ext)
                .map(costume => ({
                    id: costume.md5ext,
                    name: costume.name,
                    // assetId 是 md5（不带扩展名），回 storage 取素材时要用它
                    assetId: costume.assetId,
                    md5ext: costume.md5ext,
                    dataFormat: costume.dataFormat,
                    source: 'costume'
                }));
            if (textures.length) target.textures = textures;
        }
        // 老项目的内嵌模型（sky3d.model 是单模型且带 base64）搬进 models[]
        if ((!Array.isArray(target.models) || !target.models.length) &&
            target.sky3d && target.sky3d.model && target.sky3d.model.data) {
            const legacy = target.sky3d.model;
            target.models = [{
                id: 'model-1',
                name: legacy.name || '模型',
                type: legacy.type || 'gltf',
                data: legacy.data
            }];
        }
    }
    // 空间到这里才算确定（drawable 是建角色时就创建的），对一次账：
    // 内容层角色不能留 2D 绘制对象，否则它的造型会被 scratch-render 画到 2D 舞台上。
    if (target.applySpaceToDrawable) target.applySpaceToDrawable();

    // SKY: 读取角色区/造型区文件夹清单（含空文件夹）。
    // 这是 SKYEditor 的扩展字段，标准 sb3 会忽略；读盘时做一次清洗，
    // 避免手改存档塞进非法名称或嵌套分隔符。
    if (object.skyFolders && typeof object.skyFolders === 'object') {
        const folders = {};
        for (const key of ['sprites', 'costumes', 'sounds']) {
            if (!Array.isArray(object.skyFolders[key])) continue;
            const names = object.skyFolders[key]
                .filter(name => typeof name === 'string' && name.trim() && !name.includes('//'))
                .map(name => name.trim());
            if (names.length) folders[key] = Array.from(new Set(names));
        }
        if (Object.keys(folders).length) target.skyFolders = folders;
    }
    // SKY: 原生文件夹模式下角色自身所属文件夹。
    if (typeof object.skyFolder === 'string' && object.skyFolder.trim() &&
        !object.skyFolder.includes('//')) {
        target.skyFolder = object.skyFolder.trim();
    }

    // SKY: Gandi3 代码框兼容。读取 frames（清洗字段并保留扩展属性）以及 gandi（含 codeFiles 分页信息）。
    if (object.frames && typeof object.frames === 'object' && !Array.isArray(object.frames)) {
        const frames = {};
        for (const key of Object.keys(object.frames)) {
            const raw = object.frames[key];
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const id = typeof raw.id === 'string' && raw.id ? raw.id : key;
            if (!id) continue;
            const x = Number(raw.x);
            const y = Number(raw.y);
            const width = Number(raw.width);
            const height = Number(raw.height);
            const frame = Object.assign({}, raw, {
                id,
                title: typeof raw.title === 'string' ? raw.title : '代码框',
                color: typeof raw.color === 'string' && raw.color.trim() ? raw.color : '45, 140, 255',
                locked: Boolean(raw.locked),
                collapsed: Boolean(raw.collapsed),
                blocks: Array.isArray(raw.blocks) ?
                    raw.blocks.filter(blockId => typeof blockId === 'string' && blockId) : [],
                x: Number.isFinite(x) ? x : 0,
                y: Number.isFinite(y) ? y : 0,
                width: Number.isFinite(width) && width > 0 ? width : 320,
                height: Number.isFinite(height) && height > 0 ? height : 200
            });
            frames[id] = frame;
        }
        target.frames = frames;
    }
    if (object.gandi && typeof object.gandi === 'object' && !Array.isArray(object.gandi)) {
        try {
            target.gandi = JSON.parse(JSON.stringify(object.gandi));
        } catch (err) {
            target.gandi = Object.assign({}, object.gandi);
        }
    }

    Promise.all(costumePromises).then(costumes => {
        sprite.costumes = costumes;
    });
    Promise.all(soundPromises).then(sounds => {
        sprite.sounds = sounds;
        // Make sure if soundBank is undefined, sprite.soundBank is then null.
        sprite.soundBank = soundBank || null;
    });
    return Promise.all(costumePromises.concat(soundPromises, texturePromises || [])).then(() => target);
};

// SKY: Gandi3 多场景 —— 休眠场景的 target 不参与渲染，解析后立即销毁其 2D drawable，
// 切换回该场景时再按原层级重建（见 engine/gandi-scenes.js）。
const destroyTargetDrawable = function (target) {
    if (!target || !target.renderer || target.drawableID === null || typeof target.drawableID === 'undefined') {
        return;
    }
    const layer = target.layerGroup ||
        (target.isStage ? StageLayering.BACKGROUND_LAYER : StageLayering.SPRITE_LAYER);
    try {
        target.renderer.destroyDrawable(target.drawableID, layer);
    } catch (err) {
        // drawable 可能已经不存在
    }
    target.drawableID = null;
};

const parseSceneTargetObjects = async function (sceneEntry, runtime, extensions, zip) {
    const targetObjects = (Array.isArray(sceneEntry.targets) ? sceneEntry.targets : [])
        .filter(target => target && typeof target === 'object')
        .map((target, index) => Object.assign(target, {targetPaneOrder: index}))
        .sort((a, b) => (a.layerOrder || 0) - (b.layerOrder || 0));
    const assets = targetObjects.map(target => parseScratchAssets(target, runtime, zip));
    await Promise.resolve(assets);
    const parsedTargets = await Promise.all(targetObjects.map((target, index) =>
        parseScratchObject(target, runtime, extensions, zip, assets[index])));
    const reordered = parsedTargets
        .map((target, index) => ({
            target,
            layerOrder: index,
            targetPaneOrder: targetObjects[index].targetPaneOrder
        }))
        .filter(item => !!item.target)
        .sort((a, b) => a.targetPaneOrder - b.targetPaneOrder);
    const targets = reordered.map(item => item.target);
    const layerOrder = reordered.map(item => item.layerOrder);
    replaceUnsafeCharsInVariableIds(targets);
    return {targets, layerOrder};
};

const deserializeMonitor = function (monitorData, runtime, targets, extensions) {
    // SKY: gandiCore / remixWarpCore 扩展形态的监控器还原成原生核心积木 opcode。
    restoreMonitorForImport(monitorData);
    // Monitors position is always stored as position from top-left corner in 480x360 stage.
    const xOffset = (runtime.stageWidth - 480) / 2;
    const yOffset = (runtime.stageHeight - 360) / 2;
    monitorData.x += xOffset;
    monitorData.y += yOffset;
    monitorData.x = MathUtil.clamp(monitorData.x, 0, runtime.stageWidth);
    monitorData.y = MathUtil.clamp(monitorData.y, 0, runtime.stageHeight);

    // If the serialized monitor has spriteName defined, look up the sprite
    // by name in the given list of targets and update the monitor's targetId
    // to match the sprite's id.
    if (monitorData.spriteName) {
        const filteredTargets = targets.filter(t => t.sprite.name === monitorData.spriteName);
        if (filteredTargets && filteredTargets.length > 0) {
            monitorData.targetId = filteredTargets[0].id;
        } else {
            log.warn(`Tried to deserialize sprite specific monitor ${
                monitorData.opcode} but could not find sprite ${monitorData.spriteName}.`);
        }
    }

    // Get information about this monitor, if it exists, given the monitor's opcode.
    // This will be undefined for extension blocks
    const monitorBlockInfo = runtime.monitorBlockInfo[monitorData.opcode];

    // Due to a bug (see https://github.com/scratchfoundation/scratch-vm/pull/2322), renamed list monitors may have been serialized
    // with an outdated/incorrect LIST parameter. Fix it up to use the current name of the actual corresponding list.
    if (monitorData.opcode === 'data_listcontents') {
        const listTarget = monitorData.targetId ?
            targets.find(t => t.id === monitorData.targetId) :
            targets.find(t => t.isStage);
        if (
            listTarget &&
            Object.prototype.hasOwnProperty.call(listTarget.variables, monitorData.id)
        ) {
            monitorData.params.LIST = listTarget.variables[monitorData.id].name;
        }
    }

    // Convert the serialized monitorData params into the block fields structure
    const fields = {};
    for (const paramKey in monitorData.params) {
        const field = {
            name: paramKey,
            value: monitorData.params[paramKey]
        };
        fields[paramKey] = field;
    }

    // Variables, lists, and non-sprite-specific monitors, including any extension
    // monitors should already have the correct monitor ID serialized in the monitorData,
    // find the correct id for all other monitors.
    if (monitorData.opcode !== 'data_variable' && monitorData.opcode !== 'data_listcontents' &&
        monitorBlockInfo && monitorBlockInfo.isSpriteSpecific) {
        monitorData.id = monitorBlockInfo.getId(
            monitorData.targetId, fields);
    } else {
        // Replace unsafe characters in monitor ID, if there are any.
        // These would have come from projects that were originally 2.0 projects
        // that had unsafe characters in the variable name (and then the name was
        // used as part of the variable ID when importing the project).
        monitorData.id = StringUtil.replaceUnsafeChars(monitorData.id);
    }

    // If the runtime already has a monitor block for this monitor's id,
    // update the existing block with the relevant monitor information.
    const existingMonitorBlock = hasOwnProperty.call(runtime.monitorBlocks._blocks, monitorData.id) ?
        runtime.monitorBlocks._blocks[monitorData.id] :
        null;
    if (existingMonitorBlock) {
        // A monitor block already exists if the toolbox has been loaded and
        // the monitor block is not target specific (because the block gets recycled).
        existingMonitorBlock.isMonitored = monitorData.visible;
        existingMonitorBlock.targetId = monitorData.targetId;
    } else {
        // If a monitor block doesn't already exist for this monitor,
        // construct a monitor block to add to the monitor blocks container
        const monitorBlock = {
            id: monitorData.id,
            opcode: monitorData.opcode,
            inputs: {}, // Assuming that monitor blocks don't have droppable fields
            fields: fields,
            topLevel: true,
            next: null,
            parent: null,
            shadow: false,
            x: 0,
            y: 0,
            isMonitored: monitorData.visible,
            targetId: monitorData.targetId
        };

        // Variables and lists have additional properties
        // stored in their fields, update this info in the
        // monitor block fields
        if (monitorData.opcode === 'data_variable') {
            const field = monitorBlock.fields.VARIABLE;
            field.id = monitorData.id;
            field.variableType = Variable.SCALAR_TYPE;
        } else if (monitorData.opcode === 'data_listcontents') {
            const field = monitorBlock.fields.LIST;
            field.id = monitorData.id;
            field.variableType = Variable.LIST_TYPE;
        }

        runtime.monitorBlocks.createBlock(monitorBlock);

        // If the block is from an extension, record it.
        const extensionID = getExtensionIdForOpcode(monitorBlock.opcode);
        if (extensionID) {
            extensions.extensionIDs.add(extensionID);
        }
    }

    runtime.requestAddMonitor(new MonitorRecord(monitorData));
};

// Replace variable IDs throughout the project with
// xml-safe versions.
// This is to fix up projects imported from 2.0 where xml-unsafe names
// were getting added to the variable ids.
const replaceUnsafeCharsInVariableIds = function (targets) {
    const allVarRefs = VariableUtil.getAllVarRefsForTargets(targets, true);
    // Re-id the variables in the actual targets
    targets.forEach(t => {
        Object.keys(t.variables).forEach(id => {
            const newId = StringUtil.replaceUnsafeChars(id);
            if (newId === id) return;
            t.variables[id].id = newId;
            t.variables[newId] = t.variables[id];
            delete t.variables[id];
        });
    });

    // Replace the IDs in the blocks refrencing variables or lists
    for (const id in allVarRefs) {
        const newId = StringUtil.replaceUnsafeChars(id);
        if (id === newId) continue; // ID was already safe, skip
        // We're calling this on the stage target because we need a
        // target to call on but this shouldn't matter because we're passing
        // in all the varRefs we want to operate on
        VariableUtil.updateVariableIdentifiers(allVarRefs[id], newId);
    }
    return targets;
};

/**
 * @param {object} json
 * @param {Runtime} runtime
 * @returns {void|Promise<void>} Resolves when the user has acknowledged any compatibilities, if any exist.
 */
const checkPlatformCompatibility = (json, runtime) => {
    if (!json.meta || !json.meta.platform) {
        return;
    }

    const projectPlatform = json.meta.platform.name;
    // SKYEditor: 平台名不同但属于同一兼容家族（如 TurboWarp 旧项目）时不提示。
    const compatibleNames = runtime.platform.compatibleNames;
    if (projectPlatform === runtime.platform.name ||
        (Array.isArray(compatibleNames) &&
            compatibleNames.indexOf(projectPlatform) !== -1 &&
            compatibleNames.indexOf(runtime.platform.name) !== -1)) {
        return;
    }

    let pending = runtime.listenerCount(Runtime.PLATFORM_MISMATCH);
    if (pending === 0) {
        return;
    }

    return new Promise(resolve => {
        runtime.emit(Runtime.PLATFORM_MISMATCH, json.meta.platform, () => {
            pending--;
            if (pending === 0) {
                resolve();
            }
        });
    });
};

/**
 * Check whether a raw project.json still contains unknown gandiCore_* /
 * remixWarpCore_* opcodes after SKYEditor restores the known compatibility
 * blocks. Known ones are always converted back to native opcodes, so only such
 * leftovers need the embedded extension.
 * @param {object} json Raw project JSON
 * @returns {boolean}
 */
const projectHasUnrecognizedCoreExtensionOpcode = json => {
    if (!json || typeof json !== 'object') return false;
    const isUnrecognized = opcode => (
        typeof opcode === 'string' && (
            (isCoreExtensionOpcode(opcode) && !isKnownCoreExtensionOpcode(opcode)) ||
            (isRemixWarpCoreExtensionOpcode(opcode) && !isKnownRemixWarpCoreExtensionOpcode(opcode))
        )
    );
    const blocksContainUnrecognized = blocks => {
        if (!blocks || typeof blocks !== 'object') return false;
        for (const block of Object.values(blocks)) {
            if (block && !Array.isArray(block) && isUnrecognized(block.opcode)) return true;
        }
        return false;
    };
    const monitorsContainUnrecognized = monitors => (
        Array.isArray(monitors) &&
        monitors.some(monitor => monitor && isUnrecognized(monitor.opcode))
    );
    const targetsContainUnrecognized = targets => (
        Array.isArray(targets) &&
        targets.some(target => target && (
            blocksContainUnrecognized(target.blocks) ||
            monitorsContainUnrecognized(target.monitors)
        ))
    );
    if (targetsContainUnrecognized(json.targets)) return true;
    if (monitorsContainUnrecognized(json.monitors)) return true;
    if (Array.isArray(json.scenes) && json.scenes.some(scene => scene && (
        targetsContainUnrecognized(scene.targets) ||
        monitorsContainUnrecognized(scene.monitors)
    ))) return true;
    return false;
};

/**
 * Deserialize the specified representation of a VM runtime and loads it into the provided runtime instance.
 * @param  {object} json - JSON representation of a VM runtime.
 * @param  {Runtime} runtime - Runtime instance
 * @param {JSZip} zip - Sb3 file describing this project (to load assets from)
 * @param {boolean} isSingleSprite - If true treat as single sprite, else treat as whole project
 * @returns {Promise.<ImportedProject>} Promise that resolves to the list of targets after the project is deserialized
 */
const deserialize = async function (json, runtime, zip, isSingleSprite) {
    await checkPlatformCompatibility(json, runtime);

    const extensions = {
        extensionIDs: new Set(),
        extensionURLs: new Map()
    };
    // SKY: 已知的 gandiCore_* 积木/监控器会还原成原生核心积木，不需要再加载扩展。
    const keepCoreExtension = projectHasUnrecognizedCoreExtensionOpcode(json);

    // Store the origin field (e.g. project originated at CSFirst) so that we can save it again.
    if (json.meta && json.meta.origin) {
        // eslint-disable-next-line require-atomic-updates
        runtime.origin = json.meta.origin;
    } else {
        // eslint-disable-next-line require-atomic-updates
        runtime.origin = null;
    }

    // Extract custom extension IDs, if they exist.
    if (json.extensionURLs) {
        for (const [id, url] of Object.entries(json.extensionURLs)) {
            if ((id === GANDI_CORE_EXTENSION_ID || id === REMIXWARP_CORE_EXTENSION_ID) &&
                !keepCoreExtension) continue;
            extensions.extensionURLs.set(id, url);
        }
    }

    // SKY: 顶层 extensions 也要参与加载。3D 项目可能一块积木都没有，
    // 扩展 ID 只写在 project.json 的 extensions 数组里（如 sky3d），
    // 只按积木 opcode 前缀收集会漏掉它，载入后就没有 3D 分类可用。
    if (!isSingleSprite && Array.isArray(json.extensions)) {
        for (const extensionID of json.extensions) {
            if ((extensionID === GANDI_CORE_EXTENSION_ID || extensionID === REMIXWARP_CORE_EXTENSION_ID) &&
                !keepCoreExtension) continue;
            extensions.extensionIDs.add(extensionID);
        }
    }

    // Extract any custom fonts before loading costumes.
    let fontPromise;
    if (json.customFonts) {
        fontPromise = runtime.fontManager.deserialize(json.customFonts, zip, isSingleSprite);
    } else {
        fontPromise = Promise.resolve();
    }

    // SKY: Gandi3 多场景识别。顶层 targets 对应 scenes 里“没有 targets 字段”的那个场景，
    // 其余场景在 scenes[].targets 中保存完整快照；entryScene / currentScene 记录入口与当前场景。
    const sceneEntries = (!isSingleSprite && Array.isArray(json.scenes)) ?
        json.scenes.filter(scene => scene && typeof scene === 'object' && !Array.isArray(scene)) : [];
    const hasGandiScenes = !isSingleSprite && sceneEntries.length > 0 &&
        (sceneEntries.length > 1 || Boolean(json.meta && json.meta.gandiScenes) ||
            Boolean(json.entryScene) || Boolean(json.currentScene));
    let topLevelSceneEntry = null;
    let entrySceneId = null;
    let currentSceneId = null;
    let dormantSceneEntries = [];
    if (hasGandiScenes) {
        const usedSceneIds = new Set();
        sceneEntries.forEach((sceneEntry, index) => {
            let sceneId = typeof sceneEntry.id === 'string' && sceneEntry.id ? sceneEntry.id : uid();
            if (usedSceneIds.has(sceneId)) sceneId = `${sceneId}_${index}`;
            sceneEntry.id = sceneId;
            usedSceneIds.add(sceneId);
            if (typeof sceneEntry.name !== 'string' || !sceneEntry.name.trim()) {
                sceneEntry.name = index === 0 ? '主场景' : `场景${index + 1}`;
            }
        });
        topLevelSceneEntry = sceneEntries.find(scene => !Array.isArray(scene.targets)) ||
            sceneEntries.find(scene => scene.id === json.entryScene) ||
            sceneEntries[0];
        entrySceneId = (typeof json.entryScene === 'string' &&
            sceneEntries.some(scene => scene.id === json.entryScene)) ?
            json.entryScene : topLevelSceneEntry.id;
        currentSceneId = (typeof json.currentScene === 'string' &&
            sceneEntries.some(scene => scene.id === json.currentScene)) ?
            json.currentScene : topLevelSceneEntry.id;
        dormantSceneEntries = sceneEntries.filter(scene =>
            scene !== topLevelSceneEntry && Array.isArray(scene.targets));
    }

    // First keep track of the current target order in the json,
    // then sort by the layer order property before parsing the targets
    // so that their corresponding render drawables can be created in
    // their layer order (e.g. back to front)
    const targetObjects = ((isSingleSprite ? [json] : json.targets) || [])
        .map((t, i) => Object.assign(t, {targetPaneOrder: i}))
        .sort((a, b) => a.layerOrder - b.layerOrder);

    const monitorObjects = json.monitors || [];

    let layerOrder;

    return fontPromise.then(() => targetObjects.map(target => parseScratchAssets(target, runtime, zip)))
        // Force this promise to wait for the next loop in the js tick. Let
        // storage have some time to send off asset requests.
        .then(assets => Promise.resolve(assets))
        .then(assets => Promise.all(targetObjects
            .map((target, index) =>
                parseScratchObject(target, runtime, extensions, zip, assets[index]))))
        .then(targets => {
            // Re-sort targets back into original sprite-pane ordering.
            const reordered = targets
                .map((target, index) => ({
                    target,
                    layerOrder: index,
                    targetPaneOrder: targetObjects[index].targetPaneOrder
                }))
                .sort((a, b) => a.targetPaneOrder - b.targetPaneOrder);
            layerOrder = reordered.map(i => i.layerOrder);
            return reordered.map(i => i.target);
        })
        .then(targets => replaceUnsafeCharsInVariableIds(targets))
        .then(async targets => {
            monitorObjects.map(monitorDesc => deserializeMonitor(monitorDesc, runtime, targets, extensions));
            if (Object.prototype.hasOwnProperty.call(json, 'extensionStorage')) {
                runtime.extensionStorage = json.extensionStorage;
            }
            // SKY: 3D 场景状态（相机 / 网格 / 是否启用）由项目顶层 sky3d 决定；
            // 单角色载入不动整体场景，普通 2D 项目则清空，避免视图状态串项目。
            if (!isSingleSprite) {
                runtime.sky3d = (json.sky3d && typeof json.sky3d === 'object') ? json.sky3d : null;
            }

            // SKY: 解析休眠场景（不挂入 runtime.targets，也不注册其 monitors）。
            const dormantScenes = new Map();
            if (hasGandiScenes && dormantSceneEntries.length) {
                const parsedDormant = await Promise.all(dormantSceneEntries.map(async sceneEntry => {
                    const parsed = await parseSceneTargetObjects(sceneEntry, runtime, extensions, zip);
                    parsed.targets.forEach(destroyTargetDrawable);
                    return {
                        id: sceneEntry.id,
                        name: sceneEntry.name,
                        targets: parsed.targets,
                        layerOrder: parsed.layerOrder,
                        monitors: Array.isArray(sceneEntry.monitors) ?
                            JSON.parse(JSON.stringify(sceneEntry.monitors)) : []
                    };
                }));
                for (const scene of parsedDormant) dormantScenes.set(scene.id, scene);
            }

            let gandiScenesDescriptor = null;
            if (hasGandiScenes) {
                gandiScenesDescriptor = {
                    scenes: sceneEntries.map(sceneEntry => {
                        if (sceneEntry === topLevelSceneEntry) {
                            return {
                                id: sceneEntry.id,
                                name: sceneEntry.name,
                                targets: null,
                                layerOrder: null,
                                monitors: []
                            };
                        }
                        if (dormantScenes.has(sceneEntry.id)) return dormantScenes.get(sceneEntry.id);
                        return {
                            id: sceneEntry.id,
                            name: sceneEntry.name,
                            targets: [],
                            layerOrder: [],
                            monitors: Array.isArray(sceneEntry.monitors) ?
                                JSON.parse(JSON.stringify(sceneEntry.monitors)) : []
                        };
                    }),
                    topLevelId: topLevelSceneEntry.id,
                    entryId: entrySceneId,
                    currentId: currentSceneId,
                    isGandiProject: true,
                    gandiTop: (json.gandi && typeof json.gandi === 'object' && !Array.isArray(json.gandi)) ?
                        JSON.parse(JSON.stringify(json.gandi)) : null
                };
            }

            return {
                targets,
                extensions,
                layerOrder,
                gandiScenes: gandiScenesDescriptor
            };
        });
};

/**
 * SKY: Gandi3 多场景「导入场景」解析。
 * 把一个外部 sb3 项目（可含多个场景）解析成休眠场景记录，供当前 Runtime 追加场景；
 * 不改动当前 runtime.targets / extensions 状态，也不注册外部场景的 monitors。
 * @param {object} projectJSON 已验证的 project.json 对象
 * @param {JSZip} zip 对应 sb3 压缩包
 * @param {Runtime} runtime 当前运行时（素材写入它的 storage）
 * @param {{fallbackName?: string}} [options]
 * @returns {Promise<{records: Array<object>, extensionIDs: Array<string>}>}
 */
const parseScenesForImport = async function (projectJSON, zip, runtime, options) {
    const json = projectJSON;
    const extensions = {
        extensionIDs: new Set(),
        extensionURLs: new Map()
    };
    const keepCoreExtension = projectHasUnrecognizedCoreExtensionOpcode(json);
    if (json.extensionURLs && typeof json.extensionURLs === 'object') {
        for (const [id, url] of Object.entries(json.extensionURLs)) {
            if ((id === GANDI_CORE_EXTENSION_ID || id === REMIXWARP_CORE_EXTENSION_ID) &&
                !keepCoreExtension) continue;
            extensions.extensionURLs.set(id, url);
        }
    }
    if (Array.isArray(json.extensions)) {
        for (const extensionID of json.extensions) {
            if ((extensionID === GANDI_CORE_EXTENSION_ID || extensionID === REMIXWARP_CORE_EXTENSION_ID) &&
                !keepCoreExtension) continue;
            extensions.extensionIDs.add(extensionID);
        }
    }
    const rawScenes = Array.isArray(json.scenes) ?
        json.scenes.filter(scene => scene && typeof scene === 'object' && !Array.isArray(scene)) : [];
    const hasGandiScenes = rawScenes.length > 0 &&
        (rawScenes.length > 1 || Boolean(json.meta && json.meta.gandiScenes) ||
            Boolean(json.entryScene) || Boolean(json.currentScene));
    const normalizedScenes = rawScenes.map((sceneEntry, index) => {
        let sceneId = typeof sceneEntry.id === 'string' && sceneEntry.id ? sceneEntry.id : uid();
        if (typeof sceneEntry.name !== 'string' || !sceneEntry.name.trim()) {
            sceneEntry.name = index === 0 ? '主场景' : `场景${index + 1}`;
        }
        return {sceneEntry, sceneId};
    });
    const usedSceneIds = new Set();
    normalizedScenes.forEach((item, index) => {
        let sceneId = item.sceneId;
        if (usedSceneIds.has(sceneId)) sceneId = `${sceneId}_${index}`;
        item.sceneId = sceneId;
        usedSceneIds.add(sceneId);
    });

    const topTargets = Array.isArray(json.targets) ? json.targets : [];
    const topScene = hasGandiScenes ?
        (normalizedScenes.find(item => !Array.isArray(item.sceneEntry.targets)) ||
            normalizedScenes.find(item => item.sceneId === json.entryScene) ||
            normalizedScenes[0]) : null;

    const specs = [];
    if (hasGandiScenes && topScene) {
        normalizedScenes.forEach(item => {
            const entry = item.sceneEntry;
            const targets = item === topScene ?
                topTargets : (Array.isArray(entry.targets) ? entry.targets : []);
            specs.push({
                id: item.sceneId,
                name: entry.name,
                targets,
                monitors: Array.isArray(entry.monitors) ? entry.monitors : []
            });
        });
    } else {
        const fallbackName = (options && typeof options.fallbackName === 'string' && options.fallbackName.trim()) ?
            options.fallbackName.trim() : '导入场景';
        specs.push({
            id: uid(),
            name: fallbackName,
            targets: topTargets,
            monitors: Array.isArray(json.monitors) ? json.monitors : []
        });
    }

    const records = [];
    for (const spec of specs) {
        if (!Array.isArray(spec.targets) || !spec.targets.length) continue;
        const parsed = await parseSceneTargetObjects(
            {targets: spec.targets},
            runtime,
            extensions,
            zip
        );
        if (!parsed.targets.length) continue;
        parsed.targets.forEach(destroyTargetDrawable);
        records.push({
            id: spec.id,
            name: spec.name,
            targets: parsed.targets,
            layerOrder: parsed.layerOrder,
            monitors: JSON.parse(JSON.stringify(spec.monitors))
        });
    }
    return {
        records,
        extensionIDs: Array.from(extensions.extensionIDs)
    };
};

module.exports = {
    serialize: serialize,
    deserialize: deserialize,
    deserializeBlocks: deserializeBlocks,
    serializeBlocks: serializeBlocks,
    deserializeStandaloneBlocks: deserializeStandaloneBlocks,
    serializeStandaloneBlocks: serializeStandaloneBlocks,
    parseScenesForImport: parseScenesForImport,
    getExtensionIdForOpcode: getExtensionIdForOpcode
};
