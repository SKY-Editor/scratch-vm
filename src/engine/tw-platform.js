// Forks should change this.
// This can be accessed externally on `vm.runtime.platform`

// SKYEditor: 对外平台标识为 SKYEditor。
// compatibleNames 列出被视为"同一平台"的历史名称，读取这些平台保存的项目时
// 不会弹出"未知平台"提示，保持对 TurboWarp / Scratch 项目的向后兼容。
module.exports = {
    name: 'SKYEditor',
    url: 'https://sky-editor.github.io/',
    compatibleNames: ['SKYEditor', 'TurboWarp', 'Scratch', 'TurboWarp Desktop', 'Gandi']
};
