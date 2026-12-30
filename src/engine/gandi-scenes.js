const StageLayering = require('./stage-layering');
const Blocks = require('./blocks');
const Sprite = require('../sprites/sprite');
const RenderedTarget = require('../sprites/rendered-target');
const {loadCostumeFromAsset} = require('../import/load-costume');

const BLANK_BACKDROP_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"></svg>';

const cloneJSON = value => {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch (err) {
        return null;
    }
};

const makeSceneId = () => `scene_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const unusedSceneName = (baseName, usedNames) => {
    const base = String(baseName || '场景').trim() || '场景';
    if (!usedNames.has(base)) return base;
    let index = 2;
    while (usedNames.has(`${base} ${index}`)) index++;
    return `${base} ${index}`;
};

/**
 * SKYEditor: Gandi3 多场景兼容管理层。
 *
 * 同一时间只有“当前编辑场景”的 target 真正挂在 runtime.targets 上（保持现有
 * Scratch 运行时、舞台、角色区、积木区逻辑不变）；其他场景的 target 以休眠态
 * 保存在这里：保留积木、造型、声音、代码框、角色变量等全部数据，但销毁 2D
 * drawable，不参与运行与渲染。切换场景时只做 target 的摘挂与 drawable 重建。
 */
class GandiScenes {
    constructor (runtime) {
        this.runtime = runtime;
        this.vm = null;

        this.scenes = [];
        this.activeId = null;
        this.entryId = null;
        this.isGandiProject = false;
        this.gandiTop = null;
        this.pendingCurrentId = null;
        this.previousId = null;
    }

    resetState () {
        this.scenes = [];
        this.activeId = null;
        this.entryId = null;
        this.isGandiProject = false;
        this.gandiTop = null;
        this.pendingCurrentId = null;
        this.previousId = null;
    }

    /**
     * 销毁休眠场景的 target（当前活动场景的 target 由 Runtime.dispose 负责）。
     */
    _disposeDormant () {
        for (const scene of this.scenes) {
            if (!scene || !Array.isArray(scene.targets)) continue;
            for (const target of scene.targets) {
                if (target && target.isOriginal && typeof target.dispose === 'function') {
                    try {
                        target.dispose();
                    } catch (err) {
                        // ignore dispose errors from already-detached drawables
                    }
                }
            }
        }
    }

    dispose () {
        this._disposeDormant();
        this.resetState();
    }

    /**
     * 标准（非多场景）项目载入完成后，建立一个隐式主场景，不改变存档格式。
     */
    resetForCurrentTargets () {
        this._disposeDormant();
        const id = makeSceneId();
        this.scenes = [{
            id,
            name: '主场景',
            targets: null,
            layerOrder: null,
            monitors: []
        }];
        this.activeId = id;
        this.entryId = id;
        this.isGandiProject = false;
        this.gandiTop = null;
        this.emitUpdate();
    }

    /**
     * 在安装 target / 加载扩展之前先写入场景表，保证 gandiScene 扩展的动态菜单
     * （场景下拉）在第一次刷新工作区之前就能拿到全部场景名称与 id。
     * @param {object} descriptor sb3.deserialize 解析出的场景描述
     */
    prepareProject (descriptor) {
        this._disposeDormant();
        const scenes = Array.isArray(descriptor.scenes) ? descriptor.scenes : [];
        this.scenes = scenes.map(scene => ({
            id: scene.id,
            name: scene.name,
            // 顶层 targets 对应的场景使用 null，表示直接读取 runtime.targets
            targets: scene.id === descriptor.topLevelId ? null : (scene.targets || []),
            layerOrder: scene.id === descriptor.topLevelId ? null : (scene.layerOrder || null),
            monitors: Array.isArray(scene.monitors) ? scene.monitors : []
        }));
        if (!this.scenes.length) {
            this.resetForCurrentTargets();
            this.pendingCurrentId = null;
            return;
        }
        this.activeId = descriptor.topLevelId || this.scenes[0].id;
        this.entryId = descriptor.entryId || this.activeId;
        this.isGandiProject = Boolean(descriptor.isGandiProject);
        this.gandiTop = descriptor.gandiTop ? cloneJSON(descriptor.gandiTop) : null;
        const hasEntry = this.scenes.some(scene => scene.id === this.entryId);
        if (!hasEntry) this.entryId = this.activeId;
        this.pendingCurrentId = (descriptor.currentId && descriptor.currentId !== this.activeId &&
            this.scenes.some(scene => scene.id === descriptor.currentId)) ? descriptor.currentId : null;
    }

    /**
     * target 与扩展安装完成后再处理“上次停留在非顶层场景”的情况并广播 UI 更新。
     */
    finishProjectLoad () {
        const pendingId = this.pendingCurrentId;
        this.pendingCurrentId = null;
        if (pendingId && this.switchScene(pendingId)) return;
        this.emitUpdate();
    }

    getScene (idOrName) {
        if (!idOrName) return null;
        return this.scenes.find(scene => scene.id === idOrName) ||
            this.scenes.find(scene => scene.name === idOrName) ||
            null;
    }

    getActiveScene () {
        return this.scenes.find(scene => scene.id === this.activeId) || null;
    }

    getSceneInfos () {
        return this.scenes.map(scene => ({
            id: scene.id,
            name: scene.name,
            active: scene.id === this.activeId,
            entry: scene.id === this.entryId
        }));
    }

    hasScenes () {
        return this.isGandiProject || this.scenes.length > 1;
    }

    /**
     * 当前项目的所有原始 target（活动场景 + 各休眠场景），用于素材序列化 / 资源清单。
     */
    getAllTargets () {
        const result = [];
        const seen = new Set();
        const add = target => {
            if (!target || !target.isOriginal || seen.has(target)) return;
            seen.add(target);
            result.push(target);
        };
        for (const target of this.runtime.targets) add(target);
        for (const scene of this.scenes) {
            if (!scene || !Array.isArray(scene.targets)) continue;
            for (const target of scene.targets) add(target);
        }
        return result;
    }

    emitUpdate () {
        this.runtime.emit('GANDI_SCENES_UPDATE', this.getSceneInfos());
    }

    _normalizeLayerOrder (targets) {
        if (!targets.length) return [];
        const entries = targets.map((target, index) => {
            const order = typeof target.getLayerOrder === 'function' ? target.getLayerOrder() : null;
            return {
                index,
                order: typeof order === 'number' ? order : index
            };
        });
        entries.sort((a, b) => a.order - b.order);
        const reduced = new Array(targets.length);
        entries.forEach((entry, orderIndex) => {
            reduced[entry.index] = orderIndex;
        });
        return reduced;
    }

    _destroyDrawable (target) {
        if (!target) return;
        if (target.renderer && target.drawableID !== null && typeof target.drawableID !== 'undefined') {
            const layer = target.isStage ? StageLayering.BACKGROUND_LAYER : StageLayering.SPRITE_LAYER;
            try {
                target.renderer.destroyDrawable(target.drawableID, layer);
            } catch (err) {
                // drawable may already be gone
            }
        }
        target.drawableID = null;
    }

    _createDrawables (targets, layerOrder) {
        const entries = targets.map((target, index) => ({
            target,
            order: layerOrder[index] !== undefined ? layerOrder[index] : index
        }));
        entries.sort((a, b) => a.order - b.order);
        for (const entry of entries) {
            const target = entry.target;
            if (!target) continue;
            if (target.drawableID === null || typeof target.drawableID === 'undefined') {
                if (typeof target.initDrawable === 'function') {
                    target.initDrawable(target.layerGroup ||
                        (target.isStage ? StageLayering.BACKGROUND_LAYER : StageLayering.SPRITE_LAYER));
                }
            }
            if (typeof target.updateAllDrawableProperties === 'function') {
                target.updateAllDrawableProperties();
            }
        }
    }

    _sortExecutableTargets (targets, layerOrder) {
        const orderMap = new Map();
        targets.forEach((target, index) => {
            orderMap.set(target, layerOrder[index] !== undefined ? layerOrder[index] : index);
        });
        this.runtime.executableTargets.sort((a, b) => {
            const av = orderMap.has(a) ? orderMap.get(a) : 0;
            const bv = orderMap.has(b) ? orderMap.get(b) : 0;
            return av - bv;
        });
    }

    /**
     * 切换当前编辑场景。
     * @param {string} idOrName 目标场景 id 或名称
     * @returns {boolean} 是否发生切换
     */
    switchScene (idOrName) {
        const targetScene = this.getScene(idOrName);
        if (!targetScene || targetScene.id === this.activeId) return false;
        const from = this.getActiveScene();
        if (!from) return false;
        const runtime = this.runtime;
        const vm = this.vm;

        // 先结束当前场景的运行线程与克隆体
        runtime.stopAll();

        const liveTargets = runtime.targets.filter(target => target && target.isOriginal);
        from.targets = liveTargets;
        from.layerOrder = this._normalizeLayerOrder(liveTargets);

        const liveSet = new Set(liveTargets);
        for (const target of liveTargets) this._destroyDrawable(target);
        runtime.targets = runtime.targets.filter(target => !liveSet.has(target));
        runtime.executableTargets = runtime.executableTargets.filter(target => !liveSet.has(target));
        if (runtime._stageTarget && liveSet.has(runtime._stageTarget)) {
            runtime._stageTarget = null;
        }

        const activatingTargets = Array.isArray(targetScene.targets) ? targetScene.targets : [];
        const activatingOrder = Array.isArray(targetScene.layerOrder) ?
            targetScene.layerOrder : activatingTargets.map((target, index) => index);

        this._createDrawables(activatingTargets, activatingOrder);
        for (const target of activatingTargets) runtime.addTarget(target);
        this._sortExecutableTargets(activatingTargets, activatingOrder);

        targetScene.targets = null;
        targetScene.layerOrder = null;
        this.previousId = this.activeId;
        this.activeId = targetScene.id;

        const editTarget = activatingTargets.find(target => !target.isStage) || activatingTargets[0] || null;
        if (vm && editTarget) {
            // 强制走一次 setEditingTarget：刷新角色区、工作区积木与工具栏
            vm.editingTarget = null;
            vm.setEditingTarget(editTarget.id);
        } else if (editTarget) {
            runtime.setEditingTarget(editTarget);
        }

        this.emitUpdate();
        return true;
    }

    /**
     * 生成默认场景名：「场景2」「场景3」…（主场景视为第 1 个场景）。
     */
    _nextSceneName () {
        const usedNames = new Set(this.scenes.map(scene => scene.name));
        let index = 2;
        while (usedNames.has(`场景${index}`)) index++;
        return `场景${index}`;
    }

    /**
     * 为一个空白新场景建立自带的舞台（含空白矢量背景）。
     * 新场景以休眠态保存，切换过去时再创建 drawable。
     * @returns {Promise<RenderedTarget>} 新场景的舞台 target
     */
    async _createBlankSceneStage () {
        const runtime = this.runtime;
        const storage = runtime.storage;
        const asset = storage && storage.AssetType && storage.DataFormat ?
            storage.createAsset(
                storage.AssetType.ImageVector,
                storage.DataFormat.SVG,
                new TextEncoder().encode(BLANK_BACKDROP_SVG),
                null,
                true
            ) : null;
        const costume = {
            name: '背景',
            bitmapResolution: 1,
            dataFormat: 'svg',
            assetId: asset ? asset.assetId : '',
            md5: asset ? `${asset.assetId}.svg` : '',
            rotationCenterX: 240,
            rotationCenterY: 180,
            asset
        };
        if (asset && runtime.renderer) {
            await loadCostumeFromAsset(costume, runtime);
        }
        const sprite = new Sprite(new Blocks(runtime), runtime);
        sprite.name = 'Stage';
        sprite.costumes = [costume];
        const stageTarget = new RenderedTarget(sprite, runtime);
        stageTarget.isOriginal = true;
        stageTarget.isStage = true;
        sprite.clones.push(stageTarget);
        return stageTarget;
    }

    /**
     * 新建一个空白场景（默认功能，不再只用于 Gandi 多场景项目）。
     * 名字默认按「场景2」「场景3」编号；调用方可通过 switchScene 切到新场景。
     * @param {{name?: string}} [options]
     * @returns {Promise<{id: string, name: string, active: boolean, entry: boolean}>}
     */
    async createScene (options) {
        const opts = options && typeof options === 'object' ? options : {};
        const usedNames = new Set(this.scenes.map(scene => scene.name));
        let name = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : this._nextSceneName();
        if (usedNames.has(name)) {
            let index = 2;
            while (usedNames.has(`${name} ${index}`)) index++;
            name = `${name} ${index}`;
        }
        const stageTarget = await this._createBlankSceneStage();
        let id = makeSceneId();
        const usedIds = new Set(this.scenes.map(scene => scene.id));
        while (usedIds.has(id)) id = makeSceneId();
        const scene = {
            id,
            name,
            targets: [stageTarget],
            layerOrder: [0],
            monitors: []
        };
        this.scenes.push(scene);
        if (this.scenes.length > 1) this.isGandiProject = true;
        this.emitUpdate();
        return this.getSceneInfos().find(info => info.id === id) || null;
    }

    /**
     * 把外部解析得到的场景记录追加到当前项目（导入场景）。
     * @param {Array<object>} sceneRecords 每个记录含 name/targets/layerOrder/monitors
     * @returns {number} 成功导入的场景数量
     */
    addSceneRecords (sceneRecords) {
        if (!Array.isArray(sceneRecords) || !sceneRecords.length) return 0;
        const usedIds = new Set(this.scenes.map(scene => scene.id));
        const usedNames = new Set(this.scenes.map(scene => scene.name));
        let added = 0;
        for (const record of sceneRecords) {
            if (!record || !Array.isArray(record.targets) || !record.targets.length) continue;
            let id = record.id && !usedIds.has(record.id) ? String(record.id) : makeSceneId();
            while (usedIds.has(id)) id = makeSceneId();
            usedIds.add(id);
            const name = unusedSceneName(record.name, usedNames);
            usedNames.add(name);
            this.scenes.push({
                id,
                name,
                targets: record.targets,
                layerOrder: Array.isArray(record.layerOrder) ?
                    record.layerOrder : record.targets.map((target, index) => index),
                monitors: Array.isArray(record.monitors) ? record.monitors : []
            });
            added++;
        }
        if (added) {
            this.isGandiProject = true;
            this.emitUpdate();
        }
        return added;
    }

    /**
     * 供扩展积木查询的简单数据方法。
     */
    getSceneNames () {
        return this.scenes.map(scene => scene.name);
    }

    getCurrentSceneName () {
        const current = this.getActiveScene();
        return current ? current.name : '';
    }

    getEntrySceneName () {
        const entry = this.scenes.find(scene => scene.id === this.entryId);
        return entry ? entry.name : this.getCurrentSceneName();
    }
}

module.exports = GandiScenes;