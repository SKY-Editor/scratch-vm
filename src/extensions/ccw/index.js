const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');

/**
 * SKYEditor: Gandi3 内置辅助扩展「ccw」（CCW / 可展开积木参数占位）。
 * Gandi3 会把 ccw_hat_parameter 作为影子参数积木存进项目；这里提供最小兼容定义，
 * 让这类项目可以正常加载 / 保存，不参与运行逻辑。
 */
class CcwBlocks {
    constructor (runtime) {
        this.runtime = runtime;
    }

    getInfo () {
        return {
            id: 'ccw',
            name: 'CCW',
            color1: '#7B61FF',
            color2: '#6A4FE0',
            color3: '#5B41C9',
            blocks: [
                {
                    opcode: 'hat_parameter',
                    blockType: BlockType.REPORTER,
                    text: '[VALUE]',
                    arguments: {
                        VALUE: {
                            type: ArgumentType.STRING,
                            defaultValue: 'DATA'
                        }
                    }
                }
            ]
        };
    }

    hat_parameter (args) {
        return args && args.VALUE !== undefined ? args.VALUE : '';
    }
}

module.exports = CcwBlocks;