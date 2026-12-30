const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');

/**
 * SKYEditor: Gandi3「场景」扩展（扩展 ID: gandiScene）。
 *
 * 这里按 Gandi3 官方扩展的 opcode / 参数名 / 菜单名提供积木定义与动态菜单，
 * 让带 gandiScene 积木的 Gandi3 项目能完整加载、显示与保存；运行期数据由
 * runtime.gandiScenes 提供（轻量兼容层，支持场景切换，复杂后台并存仅做安全占位）。
 */
class GandiSceneBlocks {
    constructor (runtime) {
        this.runtime = runtime;
        this._previousId = null;
        this._params = new Map();
        this._incomingParams = new Map();
    }

    get _scenes () {
        return this.runtime.gandiScenes;
    }

    getSceneMenuItems () {
        const manager = this._scenes;
        const scenes = manager && Array.isArray(manager.scenes) ? manager.scenes : [];
        if (!scenes.length) return [{text: '（没有场景）', value: ''}];
        return scenes.map(scene => ({
            text: scene.name,
            value: scene.id
        }));
    }

    getSceneOrAnyMenuItems () {
        return [{text: '任意场景', value: ''}].concat(this.getSceneMenuItems().filter(item => item.value));
    }

    getOnOffMenuItems () {
        return [
            {text: '开', value: 'on'},
            {text: '关', value: 'off'}
        ];
    }

    getSpriteOrMyselfMenuItems () {
        const items = [{text: '自己', value: '_myself_'}];
        const manager = this._scenes;
        for (const scene of (manager && manager.scenes) || []) {
            if (scene.id !== manager.activeId) continue;
            for (const target of this.runtime.targets) {
                if (target && !target.isStage && target.isOriginal) {
                    items.push({text: target.getName(), value: target.id});
                }
            }
        }
        return items;
    }

    getViewMaskMenuItems () {
        return [
            {text: '按造型裁切', value: 'mask'},
            {text: '不裁切', value: 'none'}
        ];
    }

    getViewInputMenuItems () {
        return [
            {text: '只看画面', value: 'view'},
            {text: '可以操作', value: 'play'}
        ];
    }

    getRunModeMenuItems () {
        return [
            {text: '保持进度', value: 'keep'},
            {text: '从头开始', value: 'restart'}
        ];
    }

    _resolveScene (idOrName) {
        const manager = this._scenes;
        if (!manager) return null;
        return manager.getScene(idOrName);
    }

    _scheduleSwitch (idOrName) {
        if (!idOrName) return;
        setTimeout(() => {
            const manager = this._scenes;
            if (!manager) return;
            manager.switchScene(idOrName);
        }, 0);
    }

    getInfo () {
        const sceneArg = {
            SCENE: {
                type: ArgumentType.STRING,
                menu: 'scenes'
            }
        };
        const sceneOrAnyArg = {
            SCENE: {
                type: ArgumentType.STRING,
                menu: 'scenesOrAny'
            }
        };
        const keyArg = {
            type: ArgumentType.STRING,
            defaultValue: '关卡'
        };
        const valueArg = {
            type: ArgumentType.STRING,
            defaultValue: '1'
        };
        const messageArg = {
            type: ArgumentType.STRING,
            defaultValue: '消息1'
        };
        return {
            id: 'gandiScene',
            name: '场景',
            color1: '#7B61FF',
            color2: '#6A4FE0',
            color3: '#5B41C9',
            blocks: [
                {
                    func: 'MANAGE_SCENES',
                    blockType: BlockType.BUTTON,
                    text: '管理场景…'
                },
                {
                    opcode: 'whenSceneStarts',
                    blockType: BlockType.EVENT,
                    isEdgeActivated: false,
                    text: '当场景开始'
                },
                {
                    opcode: 'whenSceneEnds',
                    blockType: BlockType.EVENT,
                    isEdgeActivated: false,
                    text: '当离开本场景'
                },
                {
                    opcode: 'switchTo',
                    blockType: BlockType.COMMAND,
                    text: '切换到场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'goBack',
                    blockType: BlockType.COMMAND,
                    text: '返回上一个场景'
                },
                {
                    opcode: 'restart',
                    blockType: BlockType.COMMAND,
                    text: '重新开始本场景'
                },
                {
                    opcode: 'currentScene',
                    blockType: BlockType.REPORTER,
                    text: '当前场景'
                },
                {
                    opcode: 'isCurrent',
                    blockType: BlockType.BOOLEAN,
                    text: '当前场景是 [SCENE]？',
                    arguments: sceneArg
                },
                {
                    opcode: 'whenEnteredFrom',
                    blockType: BlockType.HAT,
                    isEdgeActivated: false,
                    text: '当从场景 [SCENE] 进入本场景',
                    arguments: sceneOrAnyArg
                },
                {
                    opcode: 'switchToWithParams',
                    blockType: BlockType.COMMAND,
                    text: '切换到场景 [SCENE]，参数 [KEY1] = [VALUE1]',
                    arguments: {
                        SCENE: {
                            type: ArgumentType.STRING,
                            menu: 'scenes'
                        },
                        KEY1: keyArg,
                        VALUE1: valueArg
                    }
                },
                {
                    opcode: 'switchToWithParam',
                    blockType: BlockType.COMMAND,
                    text: '切换到场景 [SCENE]，参数 [KEY] = [VALUE]',
                    arguments: {
                        SCENE: {
                            type: ArgumentType.STRING,
                            menu: 'scenes'
                        },
                        KEY: keyArg,
                        VALUE: valueArg
                    }
                },
                {
                    opcode: 'getParam',
                    blockType: BlockType.REPORTER,
                    text: '场景参数 [KEY]',
                    arguments: {KEY: keyArg}
                },
                {
                    opcode: 'hasParam',
                    blockType: BlockType.BOOLEAN,
                    text: '有场景参数 [KEY]？',
                    arguments: {KEY: keyArg}
                },
                {
                    opcode: 'setParam',
                    blockType: BlockType.COMMAND,
                    text: '设置场景参数 [KEY] 为 [VALUE]',
                    arguments: {KEY: keyArg, VALUE: valueArg}
                },
                {
                    opcode: 'clearParams',
                    blockType: BlockType.COMMAND,
                    text: '清空场景参数'
                },
                {
                    opcode: 'whenSceneStartsWithParams',
                    blockType: BlockType.HAT,
                    isEdgeActivated: false,
                    text: '当场景开始'
                },
                {
                    opcode: 'whenSceneStartsWithParam',
                    blockType: BlockType.HAT,
                    isEdgeActivated: false,
                    text: '当场景开始，带参数 [PARAMS]',
                    arguments: {
                        PARAMS: {type: ArgumentType.STRING, defaultValue: '{}'}
                    }
                },
                {
                    opcode: 'getParamsJSON',
                    blockType: BlockType.REPORTER,
                    text: '全部场景参数 JSON'
                },
                {
                    opcode: 'broadcastTo',
                    blockType: BlockType.COMMAND,
                    text: '向场景 [SCENE] 广播 [MESSAGE]',
                    arguments: Object.assign({
                        MESSAGE: messageArg
                    }, sceneArg)
                },
                {
                    opcode: 'broadcastAll',
                    blockType: BlockType.COMMAND,
                    text: '向所有场景广播 [MESSAGE]',
                    arguments: {MESSAGE: messageArg}
                },
                {
                    opcode: 'sendToScene',
                    blockType: BlockType.COMMAND,
                    text: '向场景 [SCENE] 发送 [MESSAGE] 数据 [DATA]',
                    arguments: {
                        SCENE: {type: ArgumentType.STRING, menu: 'scenes'},
                        MESSAGE: messageArg,
                        DATA: {type: ArgumentType.STRING, defaultValue: '数据'}
                    }
                },
                {
                    opcode: 'whenSceneMessage',
                    blockType: BlockType.HAT,
                    isEdgeActivated: false,
                    text: '当收到场景消息 [MESSAGE]，数据 [DATA]',
                    arguments: {
                        MESSAGE: messageArg,
                        DATA: {type: ArgumentType.STRING, defaultValue: '数据'}
                    }
                },
                {
                    opcode: 'moveSpriteToScene',
                    blockType: BlockType.COMMAND,
                    text: '把 [SPRITE] 移到场景 [SCENE]',
                    arguments: {
                        SPRITE: {type: ArgumentType.STRING, menu: 'spritesOrMyself'},
                        SCENE: {type: ArgumentType.STRING, menu: 'scenes'}
                    }
                },
                {
                    opcode: 'runScene',
                    blockType: BlockType.COMMAND,
                    text: '在后台运行场景 [SCENE] [MODE]',
                    arguments: {
                        SCENE: {type: ArgumentType.STRING, menu: 'scenes'},
                        MODE: {type: ArgumentType.STRING, menu: 'runMode'}
                    }
                },
                {
                    opcode: 'runScenes',
                    blockType: BlockType.COMMAND,
                    text: '在后台运行场景 [SCENE1] [SCENE2]',
                    arguments: {
                        SCENE1: {type: ArgumentType.STRING, menu: 'scenes'},
                        SCENE2: {type: ArgumentType.STRING, menu: 'scenes'}
                    }
                },
                {
                    opcode: 'stopScene',
                    blockType: BlockType.COMMAND,
                    text: '停止场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'pauseScene',
                    blockType: BlockType.COMMAND,
                    text: '暂停场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'resumeScene',
                    blockType: BlockType.COMMAND,
                    text: '继续场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'showScene',
                    blockType: BlockType.COMMAND,
                    text: '显示场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'setSceneInput',
                    blockType: BlockType.COMMAND,
                    text: '场景 [SCENE] 响应按键 [ONOFF]',
                    arguments: {
                        SCENE: {type: ArgumentType.STRING, menu: 'scenes'},
                        ONOFF: {type: ArgumentType.STRING, menu: 'onOff'}
                    }
                },
                {
                    opcode: 'sceneIsRunning',
                    blockType: BlockType.BOOLEAN,
                    text: '场景 [SCENE] 正在运行？',
                    arguments: sceneArg
                },
                {
                    opcode: 'runningSceneCount',
                    blockType: BlockType.REPORTER,
                    text: '正在运行的场景数'
                },
                {
                    opcode: 'sceneState',
                    blockType: BlockType.REPORTER,
                    text: '场景 [SCENE] 的状态',
                    arguments: sceneArg
                },
                {
                    opcode: 'sceneThreadCount',
                    blockType: BlockType.REPORTER,
                    text: '场景 [SCENE] 的线程数',
                    arguments: sceneArg
                },
                {
                    opcode: 'loadSceneThen',
                    blockType: BlockType.COMMAND,
                    text: '加载场景 [SCENE] 完成后',
                    arguments: sceneArg
                },
                {
                    opcode: 'preload',
                    blockType: BlockType.COMMAND,
                    text: '预加载场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'preloadScenes',
                    blockType: BlockType.COMMAND,
                    text: '预加载场景 [SCENE1] [SCENE2]',
                    arguments: {
                        SCENE1: {type: ArgumentType.STRING, menu: 'scenes'},
                        SCENE2: {type: ArgumentType.STRING, menu: 'scenes'}
                    }
                },
                {
                    opcode: 'isSceneLoaded',
                    blockType: BlockType.BOOLEAN,
                    text: '场景 [SCENE] 已装入？',
                    arguments: sceneArg
                },
                {
                    opcode: 'isReady',
                    blockType: BlockType.BOOLEAN,
                    text: '场景 [SCENE] 的造型和声音已解码？',
                    arguments: sceneArg
                },
                {
                    opcode: 'unloadScene',
                    blockType: BlockType.COMMAND,
                    text: '卸载场景 [SCENE]',
                    arguments: sceneArg
                },
                {
                    opcode: 'unloadScenes',
                    blockType: BlockType.COMMAND,
                    text: '卸载场景 [SCENE1] [SCENE2]',
                    arguments: {
                        SCENE1: {type: ArgumentType.STRING, menu: 'scenes'},
                        SCENE2: {type: ArgumentType.STRING, menu: 'scenes'}
                    }
                },
                {
                    opcode: 'unloadIdleScenes',
                    blockType: BlockType.COMMAND,
                    text: '卸载闲置场景'
                },
                {
                    opcode: 'sceneCount',
                    blockType: BlockType.REPORTER,
                    text: '场景数量'
                },
                {
                    opcode: 'sceneNameAt',
                    blockType: BlockType.REPORTER,
                    text: '第 [INDEX] 个场景',
                    arguments: {
                        INDEX: {type: ArgumentType.NUMBER, defaultValue: '1'}
                    }
                },
                {
                    opcode: 'sceneExists',
                    blockType: BlockType.BOOLEAN,
                    text: '存在场景 [SCENE]？',
                    arguments: sceneArg
                },
                {
                    opcode: 'previousScene',
                    blockType: BlockType.REPORTER,
                    text: '上一个场景'
                },
                {
                    opcode: 'entryScene',
                    blockType: BlockType.REPORTER,
                    text: '入口场景'
                },
                {
                    opcode: 'sceneNamesJSON',
                    blockType: BlockType.REPORTER,
                    text: '所有场景名称 JSON'
                },
                {
                    opcode: 'showSceneAsCostume',
                    blockType: BlockType.COMMAND,
                    text: '把我的造型设为场景 [SCENE] 的画面 [MASK] [INPUT]',
                    arguments: {
                        SCENE: {type: ArgumentType.STRING, menu: 'scenes'},
                        MASK: {type: ArgumentType.STRING, menu: 'viewMask'},
                        INPUT: {type: ArgumentType.STRING, menu: 'viewInput'}
                    }
                },
                {
                    opcode: 'setSceneViewInput',
                    blockType: BlockType.COMMAND,
                    text: '让场景画面 [INPUT]',
                    arguments: {
                        INPUT: {type: ArgumentType.STRING, menu: 'viewInput'}
                    }
                },
                {
                    opcode: 'setSceneViewCamera',
                    blockType: BlockType.COMMAND,
                    text: '把场景画面的镜头设为 x: [X] y: [Y] 缩放: [ZOOM] %',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: '0'},
                        Y: {type: ArgumentType.NUMBER, defaultValue: '0'},
                        ZOOM: {type: ArgumentType.NUMBER, defaultValue: '100'}
                    }
                },
                {
                    opcode: 'restoreCostume',
                    blockType: BlockType.COMMAND,
                    text: '恢复我的造型'
                }
            ],
            menus: {
                scenes: {
                    acceptReporters: true,
                    items: 'getSceneMenuItems'
                },
                scenesOrAny: {
                    acceptReporters: true,
                    items: 'getSceneOrAnyMenuItems'
                },
                onOff: {
                    acceptReporters: true,
                    items: 'getOnOffMenuItems'
                },
                spritesOrMyself: {
                    acceptReporters: true,
                    items: 'getSpriteOrMyselfMenuItems'
                },
                viewMask: {
                    acceptReporters: false,
                    items: 'getViewMaskMenuItems'
                },
                viewInput: {
                    acceptReporters: true,
                    items: 'getViewInputMenuItems'
                },
                runMode: {
                    acceptReporters: false,
                    items: 'getRunModeMenuItems'
                }
            }
        };
    }

    MANAGE_SCENES () {
        this.runtime.emit('GANDI_SCENE_MANAGE');
    }

    // ---- 生命周期 / 切换（轻量兼容：支持切换与返回；其余未实现能力安全占位）----
    whenSceneStarts () {}
    whenSceneEnds () {}
    whenSceneEnteredFrom () {}
    whenEnteredFrom () {}
    whenSceneStartsWithParams () {}
    whenSceneStartsWithParam () {}
    whenSceneMessage () {}

    switchTo (args) {
        this._scheduleSwitch(args && args.SCENE);
    }

    switchToWithParams (args) {
        this._params.clear();
        if (args && args.KEY1 !== undefined) this._params.set(String(args.KEY1), args.VALUE1);
        this._scheduleSwitch(args && args.SCENE);
    }

    switchToWithParam (args) {
        this._params.clear();
        if (args && args.KEY !== undefined) this._params.set(String(args.KEY), args.VALUE);
        this._scheduleSwitch(args && args.SCENE);
    }

    goBack () {
        const manager = this._scenes;
        if (manager && manager.previousId) this._scheduleSwitch(manager.previousId);
    }

    restart () {
        this.runtime.stopAll();
    }

    currentScene () {
        const manager = this._scenes;
        return manager ? manager.getCurrentSceneName() : '';
    }

    isCurrent (args) {
        const scene = this._resolveScene(args && args.SCENE);
        const manager = this._scenes;
        return Boolean(scene && manager && scene.id === manager.activeId);
    }

    // ---- 参数 ----
    getParam (args) {
        const key = args && args.KEY !== undefined ? String(args.KEY) : '';
        return this._incomingParams.has(key) ? this._incomingParams.get(key) : '';
    }

    hasParam (args) {
        const key = args && args.KEY !== undefined ? String(args.KEY) : '';
        return this._incomingParams.has(key);
    }

    setParam (args) {
        if (!args) return;
        this._params.set(String(args.KEY), args.VALUE);
    }

    clearParams () {
        this._params.clear();
    }

    getParamsJSON () {
        const obj = {};
        for (const [key, value] of this._incomingParams.entries()) obj[key] = value;
        return JSON.stringify(obj);
    }

    // ---- 场景间通信 / 多场景并存（未实现的运行能力安全占位，保证积木可运行不报错）----
    broadcastTo () {}
    broadcastAll () {}
    sendToScene () {}
    moveSpriteToScene () {}
    runScene () {}
    runScenes () {}
    stopScene () {}
    pauseScene () {}
    resumeScene () {}
    showScene () {}
    setSceneInput () {}
    loadSceneThen () {}
    preload () {}
    preloadScenes () {}
    unloadScene () {}
    unloadScenes () {}
    unloadIdleScenes () {}

    // ---- 查询 ----
    sceneIsRunning (args) {
        return this.isCurrent(args);
    }

    runningSceneCount () {
        const manager = this._scenes;
        return manager && manager.activeId ? 1 : 0;
    }

    sceneState (args) {
        return this.isCurrent(args) ? '运行中' : '休眠';
    }

    sceneThreadCount () {
        return 0;
    }

    isSceneLoaded (args) {
        return Boolean(this._resolveScene(args && args.SCENE));
    }

    isReady (args) {
        return Boolean(this._resolveScene(args && args.SCENE));
    }

    sceneCount () {
        const manager = this._scenes;
        return manager ? manager.scenes.length : 0;
    }

    sceneNameAt (args) {
        const manager = this._scenes;
        if (!manager) return '';
        const index = Math.max(1, Math.floor(Number(args && args.INDEX) || 1));
        const scene = manager.scenes[index - 1];
        return scene ? scene.name : '';
    }

    sceneExists (args) {
        return Boolean(this._resolveScene(args && args.SCENE));
    }

    previousScene () {
        const manager = this._scenes;
        if (!manager || !manager.previousId) return '';
        const scene = manager.getScene(manager.previousId);
        return scene ? scene.name : '';
    }

    entryScene () {
        const manager = this._scenes;
        return manager ? manager.getEntrySceneName() : '';
    }

    sceneNamesJSON () {
        const manager = this._scenes;
        return JSON.stringify(manager ? manager.getSceneNames() : []);
    }

    showSceneAsCostume () {}
    setSceneViewInput () {}
    setSceneViewCamera () {}
    restoreCostume () {}
}

module.exports = GandiSceneBlocks;