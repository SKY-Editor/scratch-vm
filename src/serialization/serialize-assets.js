/**
 * Serialize all the assets of the given type ('sounds' or 'costumes')
 * in the provided runtime into an array of file descriptors.
 * A file descriptor is an object containing the name of the file
 * to be written and the contents of the file, the serialized asset.
 * @param {Runtime} runtime The runtime with the assets to be serialized
 * @param {string} assetType The type of assets to be serialized: 'sounds' | 'costumes'
 * @param {string=} optTargetId Optional target id to serialize assets for
 * @returns {Array<object>} An array of file descriptors for each asset
 */
const getSerializeTargets = function (runtime, optTargetId) {
    if (optTargetId) return [runtime.getTargetById(optTargetId)];
    const targets = runtime.targets.slice();
    const sceneManager = runtime.gandiScenes;
    if (sceneManager && typeof sceneManager.getAllTargets === 'function') {
        for (const target of sceneManager.getAllTargets()) {
            if (target && targets.indexOf(target) === -1) targets.push(target);
        }
    }
    return targets;
};

const serializeAssets = function (runtime, assetType, optTargetId) {
    const targets = getSerializeTargets(runtime, optTargetId);
    const assetDescs = [];
    for (let i = 0; i < targets.length; i++) {
        const currTarget = targets[i];
        const currAssets = currTarget.sprite[assetType];
        for (let j = 0; j < currAssets.length; j++) {
            const currAsset = currAssets[j];
            const asset = currAsset.broken ? currAsset.broken.asset : currAsset.asset;
            if (asset) {
                // Serialize asset if it exists, otherwise skip
                assetDescs.push({
                    fileName: `${asset.assetId}.${asset.dataFormat}`,
                    fileContent: asset.data
                });
            }
        }
    }
    return assetDescs;
};

/**
 * Serialize all the 3D textures in the provided runtime into an array of file
 * descriptors. Textures are referenced by assetId in target.textures; the binary
 * itself lives in storage, so resolve it there when the entry has no direct asset.
 * @param {Runtime} runtime The runtime with the assets to be serialized
 * @param {string=} optTargetId Optional target id to serialize assets for
 * @returns {Array<object>} An array of file descriptors for each texture asset
 */
const serializeTextures = function (runtime, optTargetId) {
    const targets = getSerializeTargets(runtime, optTargetId);
    const assetDescs = [];
    for (let i = 0; i < targets.length; i++) {
        const currTarget = targets[i];
        if (!currTarget) continue;
        const textures = Array.isArray(currTarget.textures) ? currTarget.textures : [];
        for (let j = 0; j < textures.length; j++) {
            const texture = textures[j];
            if (!texture) continue;
            let asset = texture.asset;
            if (!asset && texture.assetId && runtime.storage && typeof runtime.storage.get === 'function') {
                asset = runtime.storage.get(texture.assetId);
            }
            if (asset && asset.data) {
                assetDescs.push({
                    fileName: `${asset.assetId}.${asset.dataFormat}`,
                    fileContent: asset.data
                });
            }
        }
    }
    return assetDescs;
};

/**
 * Serialize all the sounds in the provided runtime or, if a target id is provided,
 * in the specified target into an array of file descriptors.
 * A file descriptor is an object containing the name of the file
 * to be written and the contents of the file, the serialized sound.
 * @param {Runtime} runtime The runtime with the sounds to be serialized
 * @param {string=} optTargetId Optional targetid for serializing sounds of a single target
 * @returns {Array<object>} An array of file descriptors for each sound
 */
const serializeSounds = function (runtime, optTargetId) {
    return serializeAssets(runtime, 'sounds', optTargetId);
};

/**
 * Serialize all the costumes in the provided runtime into an array of file
 * descriptors. A file descriptor is an object containing the name of the file
 * to be written and the contents of the file, the serialized costume.
 * @param {Runtime} runtime The runtime with the costumes to be serialized
 * @param {string} optTargetId Optional targetid for serializing costumes of a single target
 * @returns {Array<object>} An array of file descriptors for each costume
 */
const serializeCostumes = function (runtime, optTargetId) {
    return serializeAssets(runtime, 'costumes', optTargetId);
};

module.exports = {
    serializeSounds,
    serializeCostumes,
    serializeTextures
};
