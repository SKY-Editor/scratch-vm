/**
 * OE（ObcEditor）通用积木扩展。
 *
 * 这一层解决的是「完全兼容加载」：OE 的积木一共有 400 多块，SKYEditor 只对运动 /
 * 3D / 音频 / 广播这些做了真实语义，其余（联网、云变量、键值对、窗口、局域网、
 * 管理员权限等）如果直接丢弃，用户工程打开后就是一串黄色注释。
 *
 * 这里用 oe_blocks.json 生成的 spec.json，把每一块 OE 积木都注册成真正的积木：
 * 文案、参数名、默认值照抄 OE，行为先做安全的空实现（命令不动、报告返回空串、
 * 布尔返回假、帽子不触发）。工程能完整打开、能看到、能编辑、能继续保存，
 * 后续再逐类补真实语义。
 *
 * 分类用 requires:'onDemand' 门控：只有当前角色里真的存在 oespec_ 积木时，积木栏
 * 才会出现「OE 积木」，普通 2D / 3D 工程完全看不到它。
 */

const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');
const spec = require('./spec.json');

const NOOP = () => {};
const EMPTY_STRING = () => '';
const FALSE = () => false;

const SHAPE_TO_BLOCK_TYPE = {
    stack: BlockType.COMMAND,
    reporter: BlockType.REPORTER,
    boolean: BlockType.BOOLEAN,
    hat: BlockType.HAT,
    c: BlockType.CONDITIONAL
};

const SHAPE_TO_IMPL = {
    stack: NOOP,
    reporter: EMPTY_STRING,
    boolean: FALSE,
    hat: FALSE,
    c: NOOP
};

class OeSpecExtension {
    constructor (runtime) {
        this.runtime = runtime;
        // 扩展块的实现函数按 opcode 从实例上取，这里一次性挂好
        spec.forEach(entry => {
            this[entry.opcode] = SHAPE_TO_IMPL[entry.shape] || NOOP;
        });
    }

    getInfo () {
        const blocks = spec.map(entry => {
            const blockType = SHAPE_TO_BLOCK_TYPE[entry.shape] || BlockType.COMMAND;
            const args = {};
            (entry.args || []).forEach(arg => {
                args[arg.name] = {type: ArgumentType.STRING, defaultValue: String(arg.default || '')};
            });
            const block = {
                opcode: entry.opcode,
                blockType: blockType,
                text: entry.text,
                arguments: args
            };
            if (blockType === BlockType.CONDITIONAL) block.branchCount = 1;
            if (blockType === BlockType.HAT) {
                // 未确认语义的帽子：非边沿触发，且永远返回假，不会误触脚本
                block.isEdgeActivated = false;
            }
            return block;
        });
        return {
            id: 'oespec',
            name: 'OE 积木',
            requires: 'onDemand',
            color1: '#5c6bc0',
            color2: '#4a58a8',
            color3: '#38448f',
            blocks: blocks
        };
    }
}

module.exports = OeSpecExtension;
