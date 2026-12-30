/**
 * OE（ObcEditor）兼容扩展。
 *
 * 只有 OCB 工程里出现 oecompat_* 积木时，这个分类才会在积木栏出现
 * （getInfo().requires = 'onDemand'，判定在 runtime._isCategoryVisible），
 * 因此普通 2D / 3D 编辑器不会被它污染。
 *
 * 已实现的语义：
 *   - 音频：从第 N 秒播放某个地址的音频 / 暂停 / 继续 / 结束所有音频
 *   - 广播表：新建消息 / 删除消息 / 消息数量 / 用分隔符拼出所有消息
 *   - 当条件成立（边沿触发的帽子积木，条件由布尔输入每帧求值）
 */

const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');
const Cast = require('../../util/cast');
const Variable = require('../../engine/variable');

// eslint-disable-next-line max-len
const blockIconURI = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCIgdmlld0JveD0iMCAwIDQwIDQwIj48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iMyIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIj48cGF0aCBkPSJNMTAgMTFoMjB2MTBIMjBsLTUgNWMwLTIgMC01IDAtNWgtNXYxMHoiLz48L2c+PC9zdmc+';

class OeCompatExtension {
    /**
     * @param {Runtime} runtime - the runtime instantiating this extension.
     */
    constructor (runtime) {
        this.runtime = runtime;
        /** 当前由本扩展启动的音频元素，用于暂停/继续/结束 */
        this.players = [];
        this.broadcastSeq = 0;
    }

    getInfo () {
        return {
            id: 'oecompat',
            name: 'OE 兼容',
            // 'onDemand'：只有工程里真的用了 oecompat 积木才显示这个分类
            requires: 'onDemand',
            blockIconURI: blockIconURI,
            color1: '#7a5ad6',
            color2: '#6547b8',
            color3: '#503596',
            blocks: [
                {
                    opcode: 'audioPlay',
                    blockType: BlockType.COMMAND,
                    text: '从 [SEC] 秒播放 [ADDR] 音频',
                    arguments: {
                        SEC: {type: ArgumentType.NUMBER, defaultValue: 0},
                        ADDR: {type: ArgumentType.STRING, defaultValue: ''}
                    }
                },
                {
                    opcode: 'audioPauseAll',
                    blockType: BlockType.COMMAND,
                    text: '暂停所有音频'
                },
                {
                    opcode: 'audioResumeAll',
                    blockType: BlockType.COMMAND,
                    text: '继续所有音频'
                },
                {
                    opcode: 'audioStopAll',
                    blockType: BlockType.COMMAND,
                    text: '结束所有音频'
                },
                '---',
                {
                    opcode: 'broadcastAdd',
                    blockType: BlockType.COMMAND,
                    text: '新建消息 [NAME]',
                    arguments: {
                        NAME: {type: ArgumentType.STRING, defaultValue: '消息1'}
                    }
                },
                {
                    opcode: 'broadcastRemove',
                    blockType: BlockType.COMMAND,
                    text: '删除消息 [NAME]',
                    arguments: {
                        NAME: {type: ArgumentType.STRING, defaultValue: '消息1'}
                    }
                },
                {
                    opcode: 'broadcastCount',
                    blockType: BlockType.REPORTER,
                    text: '消息数量'
                },
                {
                    opcode: 'broadcastNames',
                    blockType: BlockType.REPORTER,
                    text: '所有消息 用 [SEP] 连接',
                    arguments: {
                        SEP: {type: ArgumentType.STRING, defaultValue: ','}
                    }
                },
                '---',
                {
                    opcode: 'whenCondition',
                    blockType: BlockType.HAT,
                    // HAT 默认是边沿触发：条件由假变真时才启动脚本
                    text: '当 [CONDITION] 成立',
                    arguments: {
                        CONDITION: {type: ArgumentType.BOOLEAN}
                    }
                }
            ]
        };
    }

    /**
     * 取舞台上所有广播消息（广播在 VM 里是 type 为 broadcast_msg 的变量）。
     * @returns {Array} 广播消息变量列表
     */
    listMessages () {
        const stage = this.runtime.getTargetForStage && this.runtime.getTargetForStage();
        if (!stage || !stage.variables) return [];
        return Object.keys(stage.variables)
            .map(id => stage.variables[id])
            .filter(item => item && item.type === Variable.BROADCAST_MESSAGE_TYPE);
    }

    /**
     * 通知界面广播表变了（下拉框、序列化都靠这个刷新）。
     * @returns {void}
     */
    notifyBroadcastsChanged () {
        if (this.runtime.emit) this.runtime.emit('PROJECT_CHANGED');
    }

    /**
     * 从指定秒数播放一个音频地址。地址为空时直接忽略。
     * @param {object} args 参数
     * @param {object} util 积木工具
     * @returns {void}
     */
    audioPlay (args) {
        const address = Cast.toString(args.ADDR).trim();
        if (!address || typeof Audio === 'undefined') return;
        try {
            const audio = new Audio(address);
            const start = Math.max(0, Cast.toNumber(args.SEC));
            const applyStart = () => {
                try {
                    if (start > 0 && isFinite(audio.duration)) audio.currentTime = Math.min(start, audio.duration);
                } catch (e) {
                    // 少数浏览器在元数据未就绪时会抛错，忽略即可
                }
            };
            if (start > 0) audio.addEventListener('loadedmetadata', applyStart, {once: true});
            const promise = audio.play();
            if (promise && typeof promise.catch === 'function') promise.catch(() => {});
            audio.addEventListener('ended', () => {
                const index = this.players.indexOf(audio);
                if (index !== -1) this.players.splice(index, 1);
            });
            this.players.push(audio);
        } catch (e) {
            // 播放失败不应该中断脚本
        }
    }

    audioPauseAll () {
        this.players.forEach(audio => {
            try {
                audio.pause();
            } catch (e) {
                // 忽略
            }
        });
    }

    audioResumeAll () {
        this.players.forEach(audio => {
            try {
                const promise = audio.play();
                if (promise && typeof promise.catch === 'function') promise.catch(() => {});
            } catch (e) {
                // 忽略
            }
        });
    }

    audioStopAll () {
        this.players.forEach(audio => {
            try {
                audio.pause();
                audio.currentTime = 0;
            } catch (e) {
                // 忽略
            }
        });
        this.players = [];
    }

    /**
     * 新建一条广播消息（同名已存在则什么都不做）。
     * @param {object} args 参数
     * @returns {void}
     */
    broadcastAdd (args) {
        const stage = this.runtime.getTargetForStage && this.runtime.getTargetForStage();
        if (!stage || !stage.variables) return;
        const name = Cast.toString(args.NAME).trim();
        if (!name) return;
        const lower = name.toLowerCase();
        const exists = this.listMessages().some(item => item.name.toLowerCase() === lower);
        if (exists) return;
        this.broadcastSeq += 1;
        const id = `oe_msg_${Date.now()}_${this.broadcastSeq}`;
        stage.variables[id] = new Variable(id, name, Variable.BROADCAST_MESSAGE_TYPE, false);
        this.notifyBroadcastsChanged();
    }

    /**
     * 删除指定名字的广播消息。
     * @param {object} args 参数
     * @returns {void}
     */
    broadcastRemove (args) {
        const stage = this.runtime.getTargetForStage && this.runtime.getTargetForStage();
        if (!stage || !stage.variables) return;
        const name = Cast.toString(args.NAME).trim().toLowerCase();
        if (!name) return;
        let changed = false;
        this.listMessages().forEach(item => {
            if (item.name.toLowerCase() === name) {
                delete stage.variables[item.id];
                changed = true;
            }
        });
        if (changed) this.notifyBroadcastsChanged();
    }

    /**
     * @returns {number} 广播消息条数
     */
    broadcastCount () {
        return this.listMessages().length;
    }

    /**
     * @param {object} args 参数
     * @returns {string} 用分隔符连接的所有消息名
     */
    broadcastNames (args) {
        const separator = Cast.toString(args.SEP);
        return this.listMessages().map(item => item.name).join(separator);
    }

    /**
     * 边沿触发的「当条件成立」：返回布尔输入，由 runtime 判断上升沿。
     * @param {object} args 参数
     * @returns {boolean} 条件是否为真
     */
    whenCondition (args) {
        return Cast.toBoolean(args.CONDITION);
    }
}

module.exports = OeCompatExtension;
