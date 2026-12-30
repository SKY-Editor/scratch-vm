const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');

/**
 * SKYEditor R74：内置 TurboWarp 官方「注释积木」扩展（LilyMakesThings / Comment Blocks）。
 *
 * 与 https://extensions.turbowarp.org/Lily/CommentBlocks.js 保持同一扩展 ID
 * （lmscomments）、积木 opcode、参数名、积木形状与配色，让使用该扩展的项目
 * 可以在离线 / 未显式声明扩展 URL 时直接加载，同时所有 SKYEditor 项目默认预载。
 */
class CommentBlocks {
    constructor (runtime) {
        this.runtime = runtime;
    }

    getInfo () {
        const defaultValue = '注释';
        return {
            id: 'lmscomments',
            name: '注释积木',
            color1: '#e4db8c',
            color2: '#c6be79',
            color3: '#a8a167',
            externalCommunication: false,
            blocks: [
                {
                    opcode: 'commentHat',
                    blockType: BlockType.HAT,
                    text: '// [COMMENT]',
                    isEdgeActivated: false,
                    arguments: {
                        COMMENT: {
                            type: ArgumentType.STRING,
                            defaultValue
                        }
                    }
                },
                {
                    opcode: 'commentCommand',
                    blockType: BlockType.COMMAND,
                    text: '// [COMMENT]',
                    arguments: {
                        COMMENT: {
                            type: ArgumentType.STRING,
                            defaultValue
                        }
                    }
                },
                {
                    opcode: 'commentC',
                    blockType: BlockType.CONDITIONAL,
                    text: '// [COMMENT]',
                    arguments: {
                        COMMENT: {
                            type: ArgumentType.STRING,
                            defaultValue
                        }
                    }
                },
                {
                    opcode: 'commentReporter',
                    blockType: BlockType.REPORTER,
                    text: '[INPUT] // [COMMENT]',
                    allowDropAnywhere: true,
                    arguments: {
                        COMMENT: {
                            type: ArgumentType.STRING,
                            defaultValue
                        },
                        INPUT: {
                            type: ArgumentType.STRING,
                            defaultValue: ''
                        }
                    }
                },
                {
                    opcode: 'commentBoolean',
                    blockType: BlockType.BOOLEAN,
                    text: '[INPUT] // [COMMENT]',
                    arguments: {
                        COMMENT: {
                            type: ArgumentType.STRING,
                            defaultValue
                        },
                        INPUT: {
                            type: ArgumentType.BOOLEAN
                        }
                    }
                }
            ]
        };
    }

    commentHat () {
        // no-op
    }

    commentCommand () {
        // no-op
    }

    commentC () {
        return true;
    }

    commentReporter (args) {
        return args.INPUT;
    }

    commentBoolean (args) {
        return args.INPUT || false;
    }
}

module.exports = CommentBlocks;