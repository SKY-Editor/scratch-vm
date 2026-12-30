'use strict';

/**
 * Gandi3 核心特殊积木的“扩展形态”导出载荷。
 *
 * SKYEditor 原生使用 motion_movegrids / sensing_deltatime / sensing_persecond /
 * sensing_framerate 四个核心 opcode；导出到不支持它们的编辑器时，sb3 会把这四块
 * 改写成 gandiCore_* 扩展积木，并在 extensionURLs 里附带下面这段自包含扩展脚本
 * （data URL）。支持项目内嵌扩展的编辑器（TurboWarp / Gandi3 / SKYEditor 等）
 * 会按扩展加载；SKYEditor 重新导入时再把它们还原成原生核心积木。
 *
 * 本文件只依赖标准 Scratch 扩展 API：在未沙箱环境里通过 Scratch.vm 读取运行时
 * 的原生帧计时（Gandi3 / SKYEditor）或挂接步进事件（TurboWarp）；沙箱环境退化为
 * 按调用间隔估算，保证不抛异常。
 */

const GANDI_CORE_EXTENSION_ID = 'gandiCore';

const CORE_EXTENSION_OPCODES = {
    motion_movegrids: 'gandiCore_moveGrids',
    sensing_deltatime: 'gandiCore_deltaTime',
    sensing_persecond: 'gandiCore_perSecond',
    sensing_framerate: 'gandiCore_frameRate'
};

const CORE_NATIVE_BY_EXTENSION_OPCODE = Object.create(null);
for (const nativeOpcode of Object.keys(CORE_EXTENSION_OPCODES)) {
    CORE_NATIVE_BY_EXTENSION_OPCODE[CORE_EXTENSION_OPCODES[nativeOpcode]] = nativeOpcode;
}

const GANDI_CORE_EXTENSION_SOURCE = String.raw`(function () {
    'use strict';
    if (typeof Scratch === 'undefined' || !Scratch.extensions ||
        typeof Scratch.extensions.register !== 'function') {
        return;
    }
    var DEFAULT_FRAMERATE = 60;
    var timing = {
        currentRuntime: null,
        hookedRuntimes: typeof WeakSet === 'function' ? new WeakSet() : null,
        hooked: false,
        deltaTime: 1 / DEFAULT_FRAMERATE,
        measuredFramerate: DEFAULT_FRAMERATE,
        lastRoundTime: null,
        needsReset: true,
        lastStepTime: null,
        intervals: []
    };

    function getRuntime() {
        try {
            if (typeof Scratch !== 'undefined' && Scratch.vm && Scratch.vm.runtime) {
                return Scratch.vm.runtime;
            }
        } catch (e) {
            // 沙箱扩展没有 Scratch.vm，走时间估算。
        }
        return null;
    }

    function now() {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
            return performance.now();
        }
        return Date.now();
    }

    function targetFramerate(runtime) {
        if (runtime && typeof runtime.currentStepTime === 'number' && runtime.currentStepTime > 0) {
            return 1000 / runtime.currentStepTime;
        }
        return DEFAULT_FRAMERATE;
    }

    function hasNativeTiming(runtime) {
        return !!(runtime && typeof runtime.deltaTime === 'number' && isFinite(runtime.deltaTime));
    }

    function resetClock(runtime) {
        var fps = targetFramerate(runtime);
        timing.deltaTime = 1 / fps;
        timing.measuredFramerate = fps;
        timing.lastRoundTime = null;
        timing.needsReset = true;
        timing.lastStepTime = null;
        timing.intervals = [];
    }

    function tick(runtime) {
        var current = now();
        var elapsed;
        if (timing.needsReset || timing.lastRoundTime === null) {
            timing.needsReset = false;
            elapsed = 1 / targetFramerate(runtime);
        } else {
            elapsed = (current - timing.lastRoundTime) / 1000;
        }
        timing.lastRoundTime = current;
        if (!isFinite(elapsed) || elapsed < 0) elapsed = 0;
        timing.deltaTime = Math.min(0.1, elapsed);

        if (timing.lastStepTime === null) {
            timing.lastStepTime = current;
            return;
        }
        var interval = current - timing.lastStepTime;
        timing.lastStepTime = current;
        if (!(interval > 0)) return;
        var samples = timing.intervals;
        samples.push({time: current, interval: Math.min(interval, 1000)});
        var cutoff = current - 1000;
        while (samples.length > 0 && samples[0].time < cutoff) samples.shift();
        var total = 0;
        for (var i = 0; i < samples.length; i++) total += samples[i].interval;
        if (total > 0) timing.measuredFramerate = 1000 * samples.length / total;
    }

    function hookRuntime(runtime) {
        if (!runtime || timing.hooked || typeof runtime.on !== 'function') return;
        if (timing.hookedRuntimes) {
            if (timing.hookedRuntimes.has(runtime)) return;
            timing.hookedRuntimes.add(runtime);
        }
        timing.hooked = true;
        try {
            runtime.on('BEFORE_EXECUTE', function () { tick(runtime); });
            runtime.on('PROJECT_START', function () { resetClock(runtime); });
            runtime.on('PROJECT_STOP_ALL', function () { resetClock(runtime); });
        } catch (e) {
            timing.hooked = false;
        }
    }

    function prepareFallback(runtime) {
        if (!runtime) {
            tick(null);
            return;
        }
        if (timing.currentRuntime !== runtime) {
            timing.currentRuntime = runtime;
            resetClock(runtime);
        }
        hookRuntime(runtime);
        if (!timing.hooked) tick(runtime);
    }

    function readDeltaTime() {
        var runtime = getRuntime();
        if (hasNativeTiming(runtime)) return runtime.deltaTime;
        prepareFallback(runtime);
        return timing.deltaTime;
    }

    function roundOne(value) {
        return Math.round(value * 10) / 10;
    }

    function toNumber(value) {
        var number = Number(value);
        return isFinite(number) ? number : 0;
    }

    class GandiCoreExtension {
        getInfo() {
            return {
                id: 'gandiCore',
                name: 'Gandi3 特殊积木',
                color1: '#4C97FF',
                color2: '#4280D7',
                color3: '#3373CC',
                blocks: [
                    {
                        opcode: 'moveGrids',
                        blockType: Scratch.BlockType.COMMAND,
                        text: '移动 [GRIDS] 格(40步)',
                        arguments: {
                            GRIDS: {
                                type: Scratch.ArgumentType.NUMBER,
                                defaultValue: 1
                            }
                        }
                    },
                    {
                        opcode: 'deltaTime',
                        blockType: Scratch.BlockType.REPORTER,
                        text: '帧间隔（秒）',
                        color1: '#5CB1D6',
                        color2: '#4A9FBC',
                        color3: '#3B839C'
                    },
                    {
                        opcode: 'perSecond',
                        blockType: Scratch.BlockType.REPORTER,
                        text: '每秒 [VALUE]',
                        color1: '#5CB1D6',
                        color2: '#4A9FBC',
                        color3: '#3B839C',
                        arguments: {
                            VALUE: {
                                type: Scratch.ArgumentType.NUMBER,
                                defaultValue: 100
                            }
                        }
                    },
                    {
                        opcode: 'frameRate',
                        blockType: Scratch.BlockType.REPORTER,
                        text: '实际帧率',
                        color1: '#5CB1D6',
                        color2: '#4A9FBC',
                        color3: '#3B839C'
                    }
                ]
            };
        }

        moveGrids(args, util) {
            var grids = toNumber(args.GRIDS);
            var steps = grids * 40;
            var target = util && util.target;
            if (!target) return;
            var x = target.x;
            var y = target.y;
            if ((typeof x !== 'number' || typeof y !== 'number') &&
                typeof target.getXY === 'function') {
                var xy = target.getXY();
                if (xy && xy.length >= 2) {
                    x = xy[0];
                    y = xy[1];
                }
            }
            if (typeof x !== 'number' || typeof y !== 'number' ||
                typeof target.setXY !== 'function') return;
            var direction = typeof target.direction === 'number' ? target.direction : 90;
            var radians = (90 - direction) * Math.PI / 180;
            target.setXY(x + steps * Math.cos(radians), y + steps * Math.sin(radians));
        }

        deltaTime() {
            return readDeltaTime();
        }

        perSecond(args) {
            return toNumber(args.VALUE) * readDeltaTime();
        }

        frameRate() {
            var runtime = getRuntime();
            if (hasNativeTiming(runtime) &&
                typeof runtime.measuredFramerate === 'number' &&
                isFinite(runtime.measuredFramerate)) {
                return roundOne(runtime.measuredFramerate);
            }
            prepareFallback(runtime);
            return roundOne(timing.measuredFramerate);
        }
    }

    Scratch.extensions.register(new GandiCoreExtension());
})();`;

let cachedDataURL = null;

const getGandiCoreExtensionSource = () => GANDI_CORE_EXTENSION_SOURCE;

const getGandiCoreExtensionURL = () => {
    if (!cachedDataURL) {
        cachedDataURL = `data:text/javascript;charset=utf-8,${encodeURIComponent(GANDI_CORE_EXTENSION_SOURCE)}`;
    }
    return cachedDataURL;
};

const getCoreExtensionOpcode = nativeOpcode => (
    CORE_EXTENSION_OPCODES[nativeOpcode] || null
);

const getNativeOpcodeForCoreExtension = extensionOpcode => (
    CORE_NATIVE_BY_EXTENSION_OPCODE[extensionOpcode] || null
);

const isCoreExtensionOpcode = extensionOpcode => (
    extensionOpcode.startsWith(`${GANDI_CORE_EXTENSION_ID}_`)
);

const isKnownCoreExtensionOpcode = extensionOpcode => (
    Object.prototype.hasOwnProperty.call(CORE_NATIVE_BY_EXTENSION_OPCODE, extensionOpcode)
);

module.exports = {
    GANDI_CORE_EXTENSION_ID,
    CORE_EXTENSION_OPCODES,
    CORE_NATIVE_BY_EXTENSION_OPCODE,
    getGandiCoreExtensionSource,
    getGandiCoreExtensionURL,
    getCoreExtensionOpcode,
    getNativeOpcodeForCoreExtension,
    isCoreExtensionOpcode,
    isKnownCoreExtensionOpcode
};