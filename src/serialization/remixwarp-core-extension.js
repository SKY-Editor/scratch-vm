'use strict';

/**
 * RemixWarp 核心特殊积木的“扩展形态”导出载荷。
 *
 * SKYEditor 原生使用 operator_pi 核心 opcode（π，返回 Math.PI 的 reporter）。
 * 导出到不支持该 opcode 的编辑器时，sb3 会把它改写成 remixWarpCore_pi 扩展积木，
 * 并在 extensionURLs 里附带下面这段自包含扩展脚本（data URL）。支持项目内嵌扩展
 * 的编辑器会按扩展加载；SKYEditor 重新导入时再把它还原成原生 operator_pi 积木。
 */

const REMIXWARP_CORE_EXTENSION_ID = 'remixWarpCore';

const REMIXWARP_CORE_EXTENSION_OPCODES = {
    operator_pi: 'remixWarpCore_pi'
};

const REMIXWARP_CORE_NATIVE_BY_EXTENSION_OPCODE = Object.create(null);
for (const nativeOpcode of Object.keys(REMIXWARP_CORE_EXTENSION_OPCODES)) {
    REMIXWARP_CORE_NATIVE_BY_EXTENSION_OPCODE[REMIXWARP_CORE_EXTENSION_OPCODES[nativeOpcode]] = nativeOpcode;
}

const REMIXWARP_CORE_EXTENSION_SOURCE = String.raw`(function () {
    'use strict';
    if (typeof Scratch === 'undefined' || !Scratch.extensions ||
        typeof Scratch.extensions.register !== 'function') {
        return;
    }
    class RemixWarpCoreExtension {
        getInfo() {
            return {
                id: 'remixWarpCore',
                name: 'RemixWarp 特殊积木',
                color1: '#59C059',
                color2: '#49B749',
                color3: '#389438',
                blocks: [
                    {
                        opcode: 'pi',
                        blockType: Scratch.BlockType.REPORTER,
                        text: 'π'
                    }
                ]
            };
        }

        pi() {
            return Math.PI;
        }
    }

    Scratch.extensions.register(new RemixWarpCoreExtension());
})();`;

let cachedDataURL = null;

const getRemixWarpCoreExtensionSource = () => REMIXWARP_CORE_EXTENSION_SOURCE;

const getRemixWarpCoreExtensionURL = () => {
    if (!cachedDataURL) {
        cachedDataURL = `data:text/javascript;charset=utf-8,${encodeURIComponent(REMIXWARP_CORE_EXTENSION_SOURCE)}`;
    }
    return cachedDataURL;
};

const getRemixWarpCoreExtensionOpcode = nativeOpcode => (
    REMIXWARP_CORE_EXTENSION_OPCODES[nativeOpcode] || null
);

const getNativeOpcodeForRemixWarpCoreExtension = extensionOpcode => (
    REMIXWARP_CORE_NATIVE_BY_EXTENSION_OPCODE[extensionOpcode] || null
);

const isRemixWarpCoreExtensionOpcode = extensionOpcode => (
    typeof extensionOpcode === 'string' &&
    extensionOpcode.startsWith(`${REMIXWARP_CORE_EXTENSION_ID}_`)
);

const isKnownRemixWarpCoreExtensionOpcode = extensionOpcode => (
    Object.prototype.hasOwnProperty.call(REMIXWARP_CORE_NATIVE_BY_EXTENSION_OPCODE, extensionOpcode)
);

module.exports = {
    REMIXWARP_CORE_EXTENSION_ID,
    REMIXWARP_CORE_EXTENSION_OPCODES,
    REMIXWARP_CORE_NATIVE_BY_EXTENSION_OPCODE,
    getRemixWarpCoreExtensionSource,
    getRemixWarpCoreExtensionURL,
    getRemixWarpCoreExtensionOpcode,
    getNativeOpcodeForRemixWarpCoreExtension,
    isRemixWarpCoreExtensionOpcode,
    isKnownRemixWarpCoreExtensionOpcode
};