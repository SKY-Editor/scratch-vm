/**
 * SKY 3D 空间扩展。
 *
 * 设计口径：
 *   - 项目的「是否 3D」由 project.json 顶层的 `sky3d` 字段决定，载入后落在
 *     `runtime.sky3d`（场景：网格、阴影、背景、雾、灯光、相机）。
 *   - 每个角色的 3D 姿态落在 `target.sky3d`（位置 z、yaw/pitch/roll、尺寸、颜色、
 *     形状、材质），与原有的 x / y / 方向 / 大小并存，因此 2D 积木与 3D 积木可以混用。
 *   - 渲染在 GUI 侧（scratch-gui/src/components/sky-3d，WebGL / three.js），本扩展只负责
 *     状态，这样 VM 不需要引入任何 3D 依赖，项目在普通 2D 环境下也能正常打开。
 *   - 所有积木都先过 `getSceneState`：2D 项目里一律空操作，不会把 2D 项目“升级”成 3D。
 */

const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');
const Cast = require('../../util/cast');
const MathUtil = require('../../util/math-util');

/** 角色 3D 状态的默认值 */
const TARGET_DEFAULTS = {
    z: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,
    scale: 100,
    color: '#4c97ff',
    shape: 'box',
    metalness: 15,
    roughness: 55,
    opacity: 100,
    wireframe: false,
    emissive: 0,
    texture: 'none',
    textureImage: '',
    uvRepeat: 1,
    uvOffsetX: 0,
    uvOffsetY: 0,
    uvSpeedX: 0,
    uvSpeedY: 0,
    // 导入模型：{type:'gltf'|'obj'|'stl', name:'xx.glb', data:'data:...'}
    model: null
};

/** 相机的默认值（角度制：yaw 绕 Y 轴、pitch 抬头俯角、distance 视距） */
const CAMERA_DEFAULTS = {
    yaw: -35,
    pitch: 22,
    distance: 520,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    follow: ''
};

/** 场景默认值（渲染侧同口径） */
const SCENE_DEFAULTS = {
    grid: true,
    shadows: true,
    background: '#0d1220',
    fov: 52,
    ambient: 0.35,
    fog: false,
    lightAzimuth: -120,
    lightElevation: 48,
    lightIntensity: 1.55,
    // SKY: 下面三项是“像个真引擎”的渲染项——物理天空、泛光、阴影精度
    sky: true,
    bloom: 22,
    shadowQuality: 'medium',
    exposure: 100
};

/** 动态光源槽位数：上限固定，序号即槽位，删掉也不会让别人跳号 */
const MAX_LIGHTS = 8;

/** 形状菜单值 → 渲染侧的几何体；渲染侧不认识的形状会退回立方体 */
const SHAPE_VALUES = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'plane', 'pyramid', 'capsule'];

/**
 * 角色可用的模型清单（只保留结构完整的条目）。
 * @param {object} target 角色
 * @returns {Array<object>} 模型清单
 */
const modelListOf = target => (
    target && Array.isArray(target.models) ?
        target.models.filter(model => model && typeof model === 'object' && model.id) :
        []
);

/**
 * 把积木里的“模型”参数解析成清单下标：先认 id，再认名字，最后认 1 起的编号。
 * @param {object} target 角色
 * @param {*} value 参数
 * @returns {number} 下标；找不到为 -1
 */
const modelIndexOf = (target, value) => {
    const models = modelListOf(target);
    if (!models.length) return -1;
    const text = Cast.toString(value).trim();
    if (!text) return 0;
    const byId = models.findIndex(model => model.id === text);
    if (byId !== -1) return byId;
    const byName = models.findIndex(model => String(model.name || '') === text);
    if (byName !== -1) return byName;
    const number = Math.round(Cast.toNumber(text));
    if (isFinite(number) && number >= 1 && number <= models.length) return number - 1;
    return -1;
};

/**
 * 当前生效的模型下标：modelId 找不到时按第一项算，和渲染侧口径一致。
 * @param {object} target 角色
 * @returns {number} 下标；没有模型为 -1
 */
const effectiveModelIndex = target => {
    const models = modelListOf(target);
    if (!models.length) return -1;
    const state = target && target.sky3d ? target.sky3d : {};
    const index = models.findIndex(model => model.id === state.modelId);
    return index === -1 ? 0 : index;
};


/** 20x20 的积木图标（立方体轮廓），编码为 data URI */
// eslint-disable-next-line max-len
const blockIconURI = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCIgdmlld0JveD0iMCAwIDQwIDQwIj48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTIwIDZMMzQgMTR2MTRMMjAgMzYgNiAyOFYxNHoiLz48cGF0aCBkPSJNMjAgNnYxNG0wIDBsMTQgOG0tMTQtOEw2IDE0Ii8+PC9nPjwvc3ZnPg==';

const num = (value, fallback) => {
    const parsed = Cast.toNumber(value);
    return typeof parsed === 'number' && isFinite(parsed) ? parsed : fallback;
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/**
 * 取（必要时创建）角色的 3D 状态。
 * 反序列化可能只写了部分字段，这里统一补齐默认值，避免渲染侧读到 undefined。
 * @param {object} target 角色
 * @returns {object|null} 3D 状态
 */
const getTargetState = target => {
    if (!target) return null;
    if (!target.sky3d || typeof target.sky3d !== 'object') {
        target.sky3d = Object.assign({}, TARGET_DEFAULTS);
        return target.sky3d;
    }
    const state = target.sky3d;
    Object.keys(TARGET_DEFAULTS).forEach(key => {
        if (typeof state[key] === 'undefined' || state[key] === null) {
            state[key] = TARGET_DEFAULTS[key];
        }
    });
    state.shape = SHAPE_VALUES.indexOf(state.shape) === -1 ? TARGET_DEFAULTS.shape : state.shape;
    state.metalness = clamp(num(state.metalness, TARGET_DEFAULTS.metalness), 0, 100);
    state.roughness = clamp(num(state.roughness, TARGET_DEFAULTS.roughness), 0, 100);
    state.opacity = clamp(num(state.opacity, TARGET_DEFAULTS.opacity), 0, 100);
    return state;
};

/**
 * 取（必要时补齐）场景状态。
 * 只有 3D 项目才有场景：`runtime.sky3d` 由项目顶层 `sky3d` 字段反序列化得到，
 * 2D 项目里它是 null。这里**不做惰性创建**——否则 2D 项目里只要混进一块 3D 积木，
 * 项目就会被“升级”成 3D，保存后连舞台都变了。
 * @param {Runtime} runtime 运行时
 * @returns {object|null} 场景状态，2D 项目返回 null
 */
const getSceneState = runtime => {
    if (!runtime.sky3d || typeof runtime.sky3d !== 'object') return null;
    const scene = runtime.sky3d;
    if (typeof scene.enabled === 'undefined') scene.enabled = true;
    Object.keys(SCENE_DEFAULTS).forEach(key => {
        if (typeof scene[key] === 'undefined' || scene[key] === null) {
            scene[key] = SCENE_DEFAULTS[key];
        }
    });
    if (!scene.camera || typeof scene.camera !== 'object') {
        scene.camera = Object.assign({}, CAMERA_DEFAULTS);
    }
    // SKY: 动态光源是数组，缺省时空数组，渲染侧按数组长度建灯
    if (!Array.isArray(scene.lights)) scene.lights = [];
    Object.keys(CAMERA_DEFAULTS).forEach(key => {
        const fallback = CAMERA_DEFAULTS[key];
        if (typeof fallback === 'number') {
            if (typeof scene.camera[key] !== 'number' || !isFinite(scene.camera[key])) {
                scene.camera[key] = fallback;
            }
        } else if (typeof scene.camera[key] === 'undefined' || scene.camera[key] === null) {
            scene.camera[key] = fallback;
        }
    });
    return scene;
};

class Sky3dExtension {
    /**
     * @param {Runtime} runtime - the runtime instantiating this extension.
     */
    constructor (runtime) {
        this.runtime = runtime;
    }

    getInfo () {
        return {
            id: 'sky3d',
            name: '3D 空间',
            // SKY: '3d' 表示这个分类只属于 3D 项目，2D 项目的积木栏不出现它。
            // 判定逻辑在 runtime._isCategoryVisible。
            requires: '3d',
            blockIconURI: blockIconURI,
            color1: '#2f6fd0',
            color2: '#2559a8',
            color3: '#1c4278',
            blocks: [
                {
                    opcode: 'setPosition',
                    blockType: BlockType.COMMAND,
                    text: '设置 3D 位置 [X] [Y] [Z]',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Z: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'changePosition',
                    blockType: BlockType.COMMAND,
                    text: '将 3D 位置增加 [X] [Y] [Z]',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: 10},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Z: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'moveForward',
                    blockType: BlockType.COMMAND,
                    text: '沿 3D 朝向移动 [STEPS] 步',
                    arguments: {
                        STEPS: {type: ArgumentType.NUMBER, defaultValue: 10}
                    }
                },
                {
                    opcode: 'setZ',
                    blockType: BlockType.COMMAND,
                    text: '设置 3D 的 z 为 [Z]',
                    arguments: {
                        Z: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'changeZ',
                    blockType: BlockType.COMMAND,
                    text: '将 3D 的 z 增加 [DZ]',
                    arguments: {
                        DZ: {type: ArgumentType.NUMBER, defaultValue: 10}
                    }
                },
                '---',
                {
                    opcode: 'setRotation',
                    blockType: BlockType.COMMAND,
                    text: '设置 3D 旋转 [YAW] [PITCH] [ROLL]',
                    arguments: {
                        YAW: {type: ArgumentType.NUMBER, defaultValue: 0},
                        PITCH: {type: ArgumentType.NUMBER, defaultValue: 0},
                        ROLL: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'changeRotation',
                    blockType: BlockType.COMMAND,
                    text: '将 3D 旋转增加 [YAW] [PITCH] [ROLL]',
                    arguments: {
                        YAW: {type: ArgumentType.NUMBER, defaultValue: 0},
                        PITCH: {type: ArgumentType.NUMBER, defaultValue: 0},
                        ROLL: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'setPitch',
                    blockType: BlockType.COMMAND,
                    text: '设置俯仰角为 [VALUE]',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'changePitch',
                    blockType: BlockType.COMMAND,
                    text: '将俯仰角增加 [VALUE]',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 15}
                    }
                },
                {
                    opcode: 'setRoll',
                    blockType: BlockType.COMMAND,
                    text: '设置翻滚角为 [VALUE]',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'changeRoll',
                    blockType: BlockType.COMMAND,
                    text: '将翻滚角增加 [VALUE]',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 15}
                    }
                },
                '---',
                {
                    opcode: 'setScale',
                    blockType: BlockType.COMMAND,
                    // 注意：text 结尾不能留半角 %，否则会与 Blockly 的 %N 占位符语法冲突；
                    // 文本也不能以数字紧接开场（会被拼成 %2 + 3 → %23）。下面用全角 ％。
                    text: '设置 3D 尺寸 [SCALE] ％',
                    arguments: {
                        SCALE: {type: ArgumentType.NUMBER, defaultValue: 100}
                    }
                },
                {
                    opcode: 'setColor',
                    blockType: BlockType.COMMAND,
                    text: '设置 3D 颜色 [COLOR]',
                    arguments: {
                        COLOR: {type: ArgumentType.COLOR, defaultValue: '#4c97ff'}
                    }
                },
                {
                    opcode: 'setShape',
                    blockType: BlockType.COMMAND,
                    text: '设置 3D 形状 [SHAPE]',
                    arguments: {
                        SHAPE: {
                            type: ArgumentType.STRING,
                            menu: 'shape',
                            defaultValue: 'box'
                        }
                    }
                },
                {
                    opcode: 'switchModel',
                    blockType: BlockType.COMMAND,
                    text: '换成模型 [MODEL]',
                    arguments: {
                        MODEL: {type: ArgumentType.STRING, defaultValue: '1'}
                    }
                },
                {
                    opcode: 'nextModel',
                    blockType: BlockType.COMMAND,
                    text: '下一个模型'
                },
                {
                    opcode: 'getModelNumber',
                    blockType: BlockType.REPORTER,
                    text: '模型编号'
                },
                '---',
                {
                    opcode: 'setMetalness',
                    blockType: BlockType.COMMAND,
                    text: '设置金属感 [VALUE] ％',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 30}
                    }
                },
                {
                    opcode: 'setRoughness',
                    blockType: BlockType.COMMAND,
                    text: '设置粗糙度 [VALUE] ％',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 45}
                    }
                },
                {
                    opcode: 'setOpacity',
                    blockType: BlockType.COMMAND,
                    text: '设置不透明度 [VALUE] ％',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 100}
                    }
                },
                {
                    opcode: 'setWireframe',
                    blockType: BlockType.COMMAND,
                    text: '线框显示 [STATE]',
                    arguments: {
                        STATE: {
                            type: ArgumentType.STRING,
                            menu: 'onOff',
                            defaultValue: 'off'
                        }
                    }
                },
                {
                    opcode: 'setTexture',
                    blockType: BlockType.COMMAND,
                    text: '贴图 [TEXTURE]',
                    arguments: {
                        TEXTURE: {
                            type: ArgumentType.STRING,
                            menu: 'texture',
                            defaultValue: 'costume'
                        }
                    }
                },
                {
                    opcode: 'setUvOffset',
                    blockType: BlockType.COMMAND,
                    text: '设置 UV 偏移 X [X] Y [Y]',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'changeUvOffset',
                    blockType: BlockType.COMMAND,
                    text: '将 UV 偏移增加 X [X] Y [Y]',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: 0.1},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'setUvSpeed',
                    blockType: BlockType.COMMAND,
                    text: '设置 UV 滚动速度 X [X] Y [Y]',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'setEmissive',
                    blockType: BlockType.COMMAND,
                    text: '自发光 [VALUE] ％',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                '---',
                {
                    opcode: 'setCamera',
                    blockType: BlockType.COMMAND,
                    text: '设置相机 [YAW] [PITCH] [DISTANCE]',
                    arguments: {
                        YAW: {type: ArgumentType.NUMBER, defaultValue: -35},
                        PITCH: {type: ArgumentType.NUMBER, defaultValue: 22},
                        DISTANCE: {type: ArgumentType.NUMBER, defaultValue: 520}
                    }
                },
                {
                    opcode: 'changeCameraYaw',
                    blockType: BlockType.COMMAND,
                    text: '将相机水平角增加 [DEG]',
                    arguments: {
                        DEG: {type: ArgumentType.NUMBER, defaultValue: 10}
                    }
                },
                {
                    opcode: 'changeCameraPitch',
                    blockType: BlockType.COMMAND,
                    text: '将相机俯仰角增加 [DEG]',
                    arguments: {
                        DEG: {type: ArgumentType.NUMBER, defaultValue: 5}
                    }
                },
                {
                    opcode: 'changeCameraDistance',
                    blockType: BlockType.COMMAND,
                    text: '将相机距离增加 [DELTA]',
                    arguments: {
                        DELTA: {type: ArgumentType.NUMBER, defaultValue: 20}
                    }
                },
                {
                    opcode: 'setCameraFov',
                    blockType: BlockType.COMMAND,
                    text: '设置相机视野角为 [FOV]',
                    arguments: {
                        FOV: {type: ArgumentType.NUMBER, defaultValue: 52}
                    }
                },
                {
                    opcode: 'setCameraTarget',
                    blockType: BlockType.COMMAND,
                    text: '设置相机焦点 [X] [Y] [Z]',
                    arguments: {
                        X: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 0},
                        Z: {type: ArgumentType.NUMBER, defaultValue: 0}
                    }
                },
                {
                    opcode: 'followTarget',
                    blockType: BlockType.COMMAND,
                    text: '相机跟随角色 [NAME]',
                    arguments: {
                        NAME: {type: ArgumentType.STRING, defaultValue: '角色1'}
                    }
                },
                {
                    opcode: 'stopFollow',
                    blockType: BlockType.COMMAND,
                    text: '相机停止跟随'
                },
                {
                    opcode: 'resetCamera',
                    blockType: BlockType.COMMAND,
                    text: '相机复位'
                },
                '---',
                {
                    opcode: 'setGrid',
                    blockType: BlockType.COMMAND,
                    text: '地面网格 [STATE]',
                    arguments: {
                        STATE: {
                            type: ArgumentType.STRING,
                            menu: 'onOff',
                            defaultValue: 'on'
                        }
                    }
                },
                {
                    opcode: 'setShadows',
                    blockType: BlockType.COMMAND,
                    text: '阴影 [STATE]',
                    arguments: {
                        STATE: {
                            type: ArgumentType.STRING,
                            menu: 'onOff',
                            defaultValue: 'on'
                        }
                    }
                },
                {
                    opcode: 'setBackground',
                    blockType: BlockType.COMMAND,
                    text: '设置背景颜色 [COLOR]',
                    arguments: {
                        COLOR: {type: ArgumentType.COLOR, defaultValue: '#0d1220'}
                    }
                },
                {
                    opcode: 'setAmbient',
                    blockType: BlockType.COMMAND,
                    text: '设置环境光强度 [VALUE]',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 55}
                    }
                },
                {
                    opcode: 'setLight',
                    blockType: BlockType.COMMAND,
                    text: '设置主光 方向 [AZIMUTH] [ELEVATION] 强度 [INTENSITY]',
                    arguments: {
                        AZIMUTH: {type: ArgumentType.NUMBER, defaultValue: -120},
                        ELEVATION: {type: ArgumentType.NUMBER, defaultValue: 48},
                        INTENSITY: {type: ArgumentType.NUMBER, defaultValue: 100}
                    }
                },
                {
                    opcode: 'setFog',
                    blockType: BlockType.COMMAND,
                    text: '雾气 [STATE]',
                    arguments: {
                        STATE: {
                            type: ArgumentType.STRING,
                            menu: 'onOff',
                            defaultValue: 'off'
                        }
                    }
                },
                '---',
                {
                    opcode: 'addLight',
                    blockType: BlockType.COMMAND,
                    text: '添加 [TYPE] 位置 X [X] Y [Y] Z [Z]',
                    arguments: {
                        TYPE: {
                            type: ArgumentType.STRING,
                            menu: 'lightType',
                            defaultValue: 'point'
                        },
                        X: {type: ArgumentType.NUMBER, defaultValue: 180},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 260},
                        Z: {type: ArgumentType.NUMBER, defaultValue: 180}
                    }
                },
                {
                    opcode: 'setLightPosition',
                    blockType: BlockType.COMMAND,
                    text: '设置光源 [INDEX] 位置 X [X] Y [Y] Z [Z]',
                    arguments: {
                        INDEX: {type: ArgumentType.NUMBER, defaultValue: 1},
                        X: {type: ArgumentType.NUMBER, defaultValue: 180},
                        Y: {type: ArgumentType.NUMBER, defaultValue: 260},
                        Z: {type: ArgumentType.NUMBER, defaultValue: 180}
                    }
                },
                {
                    opcode: 'setLightColor',
                    blockType: BlockType.COMMAND,
                    text: '设置光源 [INDEX] 颜色 [COLOR]',
                    arguments: {
                        INDEX: {type: ArgumentType.NUMBER, defaultValue: 1},
                        COLOR: {type: ArgumentType.COLOR, defaultValue: '#ff8a3d'}
                    }
                },
                {
                    opcode: 'setLightIntensity',
                    blockType: BlockType.COMMAND,
                    text: '设置光源 [INDEX] 强度 [VALUE] ％',
                    arguments: {
                        INDEX: {type: ArgumentType.NUMBER, defaultValue: 1},
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 60}
                    }
                },
                {
                    opcode: 'removeLight',
                    blockType: BlockType.COMMAND,
                    text: '删除光源 [INDEX]',
                    arguments: {
                        INDEX: {type: ArgumentType.NUMBER, defaultValue: 1}
                    }
                },
                {
                    opcode: 'clearLights',
                    blockType: BlockType.COMMAND,
                    text: '删除全部光源'
                },
                '---',
                {
                    opcode: 'setBloom',
                    blockType: BlockType.COMMAND,
                    text: '泛光 [VALUE] ％',
                    arguments: {
                        VALUE: {type: ArgumentType.NUMBER, defaultValue: 12}
                    }
                },
                {
                    opcode: 'setSky',
                    blockType: BlockType.COMMAND,
                    text: '天空 [MODE]',
                    arguments: {
                        MODE: {
                            type: ArgumentType.STRING,
                            menu: 'skyMode',
                            defaultValue: 'sky'
                        }
                    }
                },
                {
                    opcode: 'setShadowQuality',
                    blockType: BlockType.COMMAND,
                    text: '阴影质量 [LEVEL]',
                    arguments: {
                        LEVEL: {
                            type: ArgumentType.STRING,
                            menu: 'shadowQuality',
                            defaultValue: 'high'
                        }
                    }
                },
                '---',
                {
                    opcode: 'getZ',
                    blockType: BlockType.REPORTER,
                    text: 'z 坐标'
                },
                {
                    opcode: 'getPitch',
                    blockType: BlockType.REPORTER,
                    text: '俯仰角'
                },
                {
                    opcode: 'getRoll',
                    blockType: BlockType.REPORTER,
                    text: '翻滚角'
                },
                {
                    opcode: 'getShape',
                    blockType: BlockType.REPORTER,
                    text: '当前 3D 形状'
                },
                {
                    opcode: 'getUvOffsetX',
                    blockType: BlockType.REPORTER,
                    text: 'UV 偏移 X'
                },
                {
                    opcode: 'getUvOffsetY',
                    blockType: BlockType.REPORTER,
                    text: 'UV 偏移 Y'
                },
                {
                    opcode: 'getCameraYaw',
                    blockType: BlockType.REPORTER,
                    text: '相机水平角'
                },
                {
                    opcode: 'getCameraPitch',
                    blockType: BlockType.REPORTER,
                    text: '相机俯仰角'
                },
                {
                    opcode: 'getCameraDistance',
                    blockType: BlockType.REPORTER,
                    text: '相机距离'
                },
                {
                    opcode: 'getCameraFov',
                    blockType: BlockType.REPORTER,
                    text: '相机视野角'
                }
            ],
            menus: {
                shape: {
                    acceptReporters: true,
                    items: [
                        {text: '立方体', value: 'box'},
                        {text: '球体', value: 'sphere'},
                        {text: '圆柱', value: 'cylinder'},
                        {text: '圆锥', value: 'cone'},
                        {text: '圆环', value: 'torus'},
                        {text: '平板', value: 'plane'},
                        {text: '四棱锥', value: 'pyramid'},
                        {text: '胶囊', value: 'capsule'}
                    ]
                },
                onOff: {
                    acceptReporters: true,
                    items: [
                        {text: '开启', value: 'on'},
                        {text: '关闭', value: 'off'}
                    ]
                },
                texture: {
                    acceptReporters: true,
                    items: [
                        {text: '当前造型', value: 'costume'},
                        {text: '方格纹理', value: 'checker'},
                        {text: '无', value: 'none'}
                    ]
                },
                lightType: {
                    acceptReporters: true,
                    items: [
                        {text: '点光源', value: 'point'},
                        {text: '聚光灯', value: 'spot'}
                    ]
                },
                skyMode: {
                    acceptReporters: true,
                    items: [
                        {text: '物理天空', value: 'sky'},
                        {text: '渐变底色', value: 'gradient'}
                    ]
                },
                shadowQuality: {
                    acceptReporters: true,
                    items: [
                        {text: '低', value: 'low'},
                        {text: '中', value: 'medium'},
                        {text: '高', value: 'high'}
                    ]
                }
            }
        };
    }

    setPosition (args, util) {
        // 2D 项目里一律空操作：不写角色状态，也不创建场景。
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        util.target.setXY(num(args.X, 0), num(args.Y, 0));
        state.z = num(args.Z, 0);
    }

    changePosition (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        util.target.setXY(util.target.x + num(args.X, 0), util.target.y + num(args.Y, 0));
        state.z += num(args.Z, 0);
    }

    moveForward (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        const steps = num(args.STEPS, 0);
        const yaw = state.yaw * Math.PI / 180;
        const pitch = state.pitch * Math.PI / 180;
        util.target.setXY(
            util.target.x + steps * Math.sin(yaw) * Math.cos(pitch),
            util.target.y - steps * Math.sin(pitch)
        );
        state.z += steps * Math.cos(yaw) * Math.cos(pitch);
    }

    setZ (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.z = num(args.Z, 0);
    }

    changeZ (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.z += num(args.DZ, 0);
    }

    setRotation (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        state.yaw = MathUtil.wrapClamp(num(args.YAW, 0), -179, 180);
        state.pitch = MathUtil.wrapClamp(num(args.PITCH, 0), -179, 180);
        state.roll = MathUtil.wrapClamp(num(args.ROLL, 0), -179, 180);
    }

    changeRotation (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        state.yaw = MathUtil.wrapClamp(state.yaw + num(args.YAW, 0), -179, 180);
        state.pitch = MathUtil.wrapClamp(state.pitch + num(args.PITCH, 0), -179, 180);
        state.roll = MathUtil.wrapClamp(state.roll + num(args.ROLL, 0), -179, 180);
    }

    setPitch (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.pitch = MathUtil.wrapClamp(num(args.VALUE, 0), -179, 180);
    }

    changePitch (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.pitch = MathUtil.wrapClamp(state.pitch + num(args.VALUE, 0), -179, 180);
    }

    setRoll (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.roll = MathUtil.wrapClamp(num(args.VALUE, 0), -179, 180);
    }

    changeRoll (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.roll = MathUtil.wrapClamp(state.roll + num(args.VALUE, 0), -179, 180);
    }

    setScale (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        state.scale = Math.max(0, num(args.SCALE, 100));
    }

    setColor (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        const color = Cast.toString(args.COLOR).trim();
        if (/^#[0-9a-f]{6}$/i.test(color)) state.color = color;
    }

    setShape (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        const shape = Cast.toString(args.SHAPE).trim();
        if (SHAPE_VALUES.indexOf(shape) !== -1) state.shape = shape;
    }

    /**
     * 换成指定模型：支持模型 id、名字、1 起的编号。
     * 模型清单是角色级资产，只有自己导入过模型的角色才有可切换项。
     * @param {object} args 积木参数
     * @param {object} util 运行上下文
     * @returns {void}
     */
    switchModel (args, util) {
        if (!getSceneState(this.runtime)) return;
        const target = util.target;
        const state = getTargetState(target);
        const models = modelListOf(target);
        if (!state || !models.length) return;
        const index = modelIndexOf(target, args.MODEL);
        if (index === -1) return;
        state.modelId = models[index].id;
        delete state.model;
    }

    /**
     * 切到清单里的下一个模型，到末尾回到第一个。
     * @param {object} args 积木参数
     * @param {object} util 运行上下文
     * @returns {void}
     */
    nextModel (args, util) {
        if (!getSceneState(this.runtime)) return;
        const target = util.target;
        const state = getTargetState(target);
        const models = modelListOf(target);
        if (!state || !models.length) return;
        const current = effectiveModelIndex(target);
        const next = (current + 1) % models.length;
        state.modelId = models[next].id;
        delete state.model;
    }

    /**
     * 当前模型编号（1 起）。没有模型时返回 0，和 Scratch 造型编号的习惯一致。
     * @param {object} args 积木参数
     * @param {object} util 运行上下文
     * @returns {number} 编号
     */
    getModelNumber (args, util) {
        if (!getSceneState(this.runtime)) return 0;
        return effectiveModelIndex(util.target) + 1;
    }

    setMetalness (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.metalness = clamp(num(args.VALUE, 30), 0, 100);
    }

    setRoughness (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.roughness = clamp(num(args.VALUE, 45), 0, 100);
    }

    setOpacity (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.opacity = clamp(num(args.VALUE, 100), 0, 100);
    }

    setWireframe (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.wireframe = Cast.toString(args.STATE).trim() === 'on';
    }

    setTexture (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        const texture = Cast.toString(args.TEXTURE).trim();
        state.texture = texture === 'costume' || texture === 'checker' ? texture : 'none';
    }

    setUvOffset (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        state.uvOffsetX = clamp(num(args.X, 0), -1000, 1000);
        state.uvOffsetY = clamp(num(args.Y, 0), -1000, 1000);
    }

    changeUvOffset (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        state.uvOffsetX = clamp(num(state.uvOffsetX, 0) + num(args.X, 0), -1000, 1000);
        state.uvOffsetY = clamp(num(state.uvOffsetY, 0) + num(args.Y, 0), -1000, 1000);
    }

    setUvSpeed (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (!state) return;
        state.uvSpeedX = clamp(num(args.X, 0), -5, 5);
        state.uvSpeedY = clamp(num(args.Y, 0), -5, 5);
    }

    setEmissive (args, util) {
        if (!getSceneState(this.runtime)) return;
        const state = getTargetState(util.target);
        if (state) state.emissive = clamp(num(args.VALUE, 0), 0, 100);
    }

    /**
     * 取指定序号的动态光源（序号从 1 开始）。
     * @param {object} scene 场景状态
     * @param {object} args 积木参数
     * @returns {object|null} 光源
     */
    lightAt (scene, args) {
        if (!Array.isArray(scene.lights)) return null;
        const index = Math.round(num(args.INDEX, 1)) - 1;
        if (index < 0 || index >= scene.lights.length) return null;
        return scene.lights[index];
    }

    addLight (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        if (!Array.isArray(scene.lights)) scene.lights = [];
        if (scene.lights.length >= MAX_LIGHTS) return;
        scene.lights.push({
            type: Cast.toString(args.TYPE).trim() === 'spot' ? 'spot' : 'point',
            x: num(args.X, 180),
            y: num(args.Y, 260),
            z: num(args.Z, 180),
            color: '#ffb066',
            intensity: 60
        });
    }

    setLightPosition (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const light = this.lightAt(scene, args);
        if (!light) return;
        light.x = num(args.X, 0);
        light.y = num(args.Y, 200);
        light.z = num(args.Z, 0);
    }

    setLightColor (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const light = this.lightAt(scene, args);
        if (!light) return;
        const color = Cast.toString(args.COLOR).trim();
        if (/^#[0-9a-f]{6}$/i.test(color)) light.color = color;
    }

    setLightIntensity (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const light = this.lightAt(scene, args);
        if (light) light.intensity = clamp(num(args.VALUE, 60), 0, 100);
    }

    removeLight (args) {
        const scene = getSceneState(this.runtime);
        if (!scene || !Array.isArray(scene.lights)) return;
        const index = Math.round(num(args.INDEX, 1)) - 1;
        if (index < 0 || index >= scene.lights.length) return;
        scene.lights.splice(index, 1);
    }

    clearLights () {
        const scene = getSceneState(this.runtime);
        if (scene) scene.lights = [];
    }

    setBloom (args) {
        const scene = getSceneState(this.runtime);
        if (scene) scene.bloom = clamp(num(args.VALUE, 12), 0, 100);
    }

    setSky (args) {
        const scene = getSceneState(this.runtime);
        if (scene) scene.sky = Cast.toString(args.MODE).trim() !== 'gradient';
    }

    setShadowQuality (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const level = Cast.toString(args.LEVEL).trim();
        scene.shadowQuality = ['low', 'medium', 'high'].indexOf(level) === -1 ? 'high' : level;
    }

    setCamera (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const camera = scene.camera;
        camera.yaw = MathUtil.wrapClamp(num(args.YAW, -35), -179, 180);
        camera.pitch = clamp(num(args.PITCH, 22), -89, 89);
        camera.distance = Math.max(40, num(args.DISTANCE, 520));
    }

    changeCameraYaw (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const camera = scene.camera;
        camera.yaw = MathUtil.wrapClamp(camera.yaw + num(args.DEG, 10), -179, 180);
    }

    changeCameraPitch (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const camera = scene.camera;
        camera.pitch = clamp(camera.pitch + num(args.DEG, 5), -89, 89);
    }

    changeCameraDistance (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const camera = scene.camera;
        camera.distance = Math.max(40, camera.distance + num(args.DELTA, 20));
    }

    setCameraFov (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.fov = clamp(num(args.FOV, 52), 15, 140);
    }

    setCameraTarget (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const camera = scene.camera;
        camera.follow = '';
        camera.targetX = num(args.X, 0);
        camera.targetY = num(args.Y, 0);
        camera.targetZ = num(args.Z, 0);
    }

    followTarget (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const name = Cast.toString(args.NAME).trim();
        if (!name) {
            scene.camera.follow = '';
            return;
        }
        const match = this.runtime.targets.find(target =>
            !target.isStage && target.getName() === name);
        scene.camera.follow = match ? match.id : '';
    }

    stopFollow () {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const camera = scene.camera;
        if (camera.follow) {
            // 停在角色当前位置，避免停止跟随后视角跳回原点
            const target = this.runtime.targets.filter(item => item.id === camera.follow)[0];
            if (target) {
                camera.targetX = target.x;
                camera.targetY = target.y;
                camera.targetZ = target.sky3d ? target.sky3d.z : 0;
            }
        }
        camera.follow = '';
    }

    resetCamera () {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.camera = Object.assign({}, CAMERA_DEFAULTS);
    }

    setGrid (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.grid = Cast.toString(args.STATE).trim() !== 'off';
    }

    setShadows (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.shadows = Cast.toString(args.STATE).trim() !== 'off';
    }

    setBackground (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        const color = Cast.toString(args.COLOR).trim();
        if (/^#[0-9a-f]{6}$/i.test(color)) scene.background = color;
    }

    setAmbient (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.ambient = clamp(num(args.VALUE, 55), 0, 300) / 100;
    }

    setLight (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.lightAzimuth = MathUtil.wrapClamp(num(args.AZIMUTH, -120), -179, 180);
        scene.lightElevation = clamp(num(args.ELEVATION, 48), -89, 89);
        scene.lightIntensity = clamp(num(args.INTENSITY, 100), 0, 500) / 100;
    }

    setFog (args) {
        const scene = getSceneState(this.runtime);
        if (!scene) return;
        scene.fog = Cast.toString(args.STATE).trim() === 'on';
    }

    getZ (args, util) {
        // 2D 项目不读也不写角色状态，避免给普通角色凭空添一份 sky3d 数据。
        if (!getSceneState(this.runtime)) return 0;
        const state = getTargetState(util.target);
        return state ? Math.round(state.z * 100) / 100 : 0;
    }

    getPitch (args, util) {
        if (!getSceneState(this.runtime)) return 0;
        const state = getTargetState(util.target);
        return state ? Math.round(state.pitch * 10) / 10 : 0;
    }

    getRoll (args, util) {
        if (!getSceneState(this.runtime)) return 0;
        const state = getTargetState(util.target);
        return state ? Math.round(state.roll * 10) / 10 : 0;
    }

    getShape (args, util) {
        if (!getSceneState(this.runtime)) return 'box';
        const state = getTargetState(util.target);
        return state ? state.shape : 'box';
    }

    getUvOffsetX (args, util) {
        if (!getSceneState(this.runtime)) return 0;
        const state = getTargetState(util.target);
        return state ? Math.round(num(state.uvOffsetX, 0) * 100) / 100 : 0;
    }

    getUvOffsetY (args, util) {
        if (!getSceneState(this.runtime)) return 0;
        const state = getTargetState(util.target);
        return state ? Math.round(num(state.uvOffsetY, 0) * 100) / 100 : 0;
    }

    getCameraYaw () {
        const scene = getSceneState(this.runtime);
        return scene ? Math.round(scene.camera.yaw * 10) / 10 : 0;
    }

    getCameraPitch () {
        const scene = getSceneState(this.runtime);
        return scene ? Math.round(scene.camera.pitch * 10) / 10 : 0;
    }

    getCameraDistance () {
        const scene = getSceneState(this.runtime);
        return scene ? Math.round(scene.camera.distance) : 0;
    }

    getCameraFov () {
        const scene = getSceneState(this.runtime);
        return scene ? Math.round(scene.fov) : 0;
    }
}

module.exports = Sky3dExtension;
