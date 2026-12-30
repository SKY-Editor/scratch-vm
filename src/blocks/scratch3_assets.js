const EventEmitter = require('events');
const Cast = require('../util/cast.js');

const MIME_BY_FORMAT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    bmp: 'image/bmp',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    txt: 'text/plain',
    text: 'text/plain',
    json: 'application/json',
    csv: 'text/csv',
    html: 'text/html',
    md: 'text/markdown',
    xml: 'application/xml',
    js: 'text/javascript',
    css: 'text/css'
};

const encodeUtf8 = text => {
    const value = String(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value);
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(value, 'utf8'));
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) bytes[i] = value.charCodeAt(i) & 0xff;
    return bytes;
};

const decodeUtf8 = bytes => {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('utf8');
    let result = '';
    for (let i = 0; i < bytes.length; i++) result += String.fromCharCode(bytes[i]);
    return result;
};

const encodeBase64 = bytes => {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
};

const decodeBase64 = text => {
    const raw = String(text || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    try {
        if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(raw, 'base64'));
        const binary = atob(raw);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    } catch (e) {
        return new Uint8Array(0);
    }
};

const getFormatFromName = (name, fallback) => {
    const cleanName = String(name).split('?')[0];
    const dot = cleanName.lastIndexOf('.');
    if (dot > 0 && dot < cleanName.length - 1) {
        return cleanName.substring(dot + 1).toLowerCase();
    }
    return fallback;
};

const getFolder = name => {
    const slash = String(name).lastIndexOf('/');
    return slash === -1 ? '' : String(name).substring(0, slash);
};

const getBaseName = name => {
    const slash = String(name).lastIndexOf('/');
    return slash === -1 ? String(name) : String(name).substring(slash + 1);
};

const hashBytes = bytes => {
    // Short deterministic identifier for UI display; not used for asset loading.
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i];
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
};

class CustomAsset {
    constructor (name, bytes, dataFormat) {
        this.data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        this.dataFormat = dataFormat || 'bin';
        this.assetId = hashBytes(this.data);
    }

    get size () {
        return this.data.length;
    }

    getMimeType () {
        return MIME_BY_FORMAT[this.dataFormat] || 'application/octet-stream';
    }

    decodeText () {
        return decodeUtf8(this.data);
    }

    encodeBase64 () {
        return encodeBase64(this.data);
    }

    toDataURI () {
        return `data:${this.getMimeType()};base64,${this.encodeBase64()}`;
    }

    get md5ext () {
        return `${this.assetId}.${this.dataFormat}`;
    }
}

/**
 * Small in-memory project asset store backing the BilupBlocks "素材" category.
 * It intentionally mirrors the API used by the Bilup assets window
 * (assets list, add/rename/delete, object URLs).
 */
class AssetManager extends EventEmitter {
    constructor () {
        super();
        this.assets = [];
        this._objectURLs = new Map();
    }

    _emitChange () {
        this.emit('change');
    }

    find (name) {
        const targetName = String(name);
        for (const entry of this.assets) {
            if (entry.name === targetName) return entry;
        }
        return null;
    }

    getUnusedName (path) {
        let name = String(path || 'asset');
        if (!this.find(name)) return name;
        const folder = getFolder(name);
        const base = getBaseName(name);
        const dot = base.lastIndexOf('.');
        const stem = dot > 0 ? base.substring(0, dot) : base;
        const ext = dot > 0 ? base.substring(dot) : '';
        let index = 1;
        let candidate = name;
        while (this.find(candidate)) {
            const nextBase = `${stem} (${index})${ext}`;
            candidate = folder ? `${folder}/${nextBase}` : nextBase;
            index++;
        }
        name = candidate;
        return name;
    }

    addAsset (name, asset) {
        const existing = this.find(name);
        if (existing) {
            existing.asset = asset;
            existing.loaded = true;
            this._revokeObjectURL(existing.name);
        } else {
            this.assets.push({name, asset, loaded: true});
        }
        this._emitChange();
    }

    setAsset (name, asset) {
        this.addAsset(String(name), asset);
    }

    renameAsset (index, newName) {
        const entry = this.assets[index];
        if (!entry || !newName || entry.name === newName) return;
        this._revokeObjectURL(entry.name);
        entry.name = String(newName);
        this._emitChange();
    }

    deleteAsset (index) {
        const entry = this.assets[index];
        if (!entry) return;
        this._revokeObjectURL(entry.name);
        this.assets.splice(index, 1);
        this._emitChange();
    }

    deleteAssetByName (name) {
        const index = this.assets.findIndex(entry => entry.name === String(name));
        if (index !== -1) this.deleteAsset(index);
    }

    _revokeObjectURL (name) {
        const url = this._objectURLs.get(name);
        if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(url);
        }
        this._objectURLs.delete(name);
    }

    getObjectURL (name) {
        const entry = this.find(name);
        if (!entry) return '';
        if (this._objectURLs.has(entry.name)) return this._objectURLs.get(entry.name);
        const {asset} = entry;
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' &&
            typeof Blob !== 'undefined') {
            const url = URL.createObjectURL(new Blob([asset.data], {type: asset.getMimeType()}));
            this._objectURLs.set(entry.name, url);
            return url;
        }
        return asset.toDataURI();
    }
}

class Scratch3AssetsBlocks {
    constructor (runtime) {
        this.runtime = runtime;
        if (!this.runtime.assetManager) {
            this.runtime.assetManager = new AssetManager();
        }
    }

    get assetManager () {
        return this.runtime.assetManager;
    }

    getPrimitives () {
        return {
            assets_load: this.load,
            assets_unload: this.unload,
            assets_unloadall: this.unloadAll,
            assets_check: this.check,
            assets_get: this.get,
            assets_byte: this.byte,
            assets_set: this.set,
            assets_delete: this.remove,
            assets_allnames: this.allNames,
            assets_infolder: this.inFolder
        };
    }

    _name (args) {
        return Cast.toString(args.ASSET);
    }

    load (args) {
        const entry = this.assetManager.find(this._name(args));
        if (entry) entry.loaded = true;
    }

    unload (args) {
        const entry = this.assetManager.find(this._name(args));
        if (entry) entry.loaded = false;
    }

    unloadAll () {
        for (const entry of this.assetManager.assets) entry.loaded = false;
    }

    check (args) {
        const entry = this.assetManager.find(this._name(args));
        const state = Cast.toString(args.STATE);
        if (state === 'exists') return Boolean(entry);
        return Boolean(entry && entry.loaded);
    }

    get (args) {
        const entry = this.assetManager.find(this._name(args));
        const property = Cast.toString(args.PROPERTY);
        if (!entry) return property === 'size' ? 0 : '';
        const {asset} = entry;
        switch (property) {
        case 'text':
            return asset.decodeText();
        case 'data uri':
            return asset.toDataURI();
        case 'base64':
            return asset.encodeBase64();
        case 'url':
            return this.assetManager.getObjectURL(entry.name) || asset.toDataURI();
        case 'size':
            return asset.size;
        case 'format':
            return asset.dataFormat;
        case 'folder':
            return getFolder(entry.name);
        default:
            return '';
        }
    }

    byte (args) {
        const entry = this.assetManager.find(this._name(args));
        if (!entry) return 0;
        const index = Math.floor(Cast.toNumber(args.INDEX)) - 1;
        if (!Number.isFinite(index) || index < 0 || index >= entry.asset.data.length) return 0;
        return entry.asset.data[index];
    }

    set (args) {
        const name = this._name(args);
        if (!name) return;
        const format = Cast.toString(args.FORMAT);
        const value = Cast.toString(args.VALUE);
        const fallbackFormat = format === 'text' ? 'txt' : 'bin';
        const dataFormat = getFormatFromName(name, fallbackFormat);
        if (format === 'url') {
            const url = value.trim();
            if (url.startsWith('data:')) {
                const mime = url.substring(5, url.indexOf(';') === -1 ? url.indexOf(',') : url.indexOf(';'));
                const subtype = mime.split('/')[1];
                const dataFormatFromUri = getFormatFromName(name, getFormatFromName(`x.${subtype}`, 'bin'));
                this.assetManager.setAsset(name, new CustomAsset(name, decodeBase64(url), dataFormatFromUri));
                return;
            }
            if (typeof fetch !== 'function') return;
            return fetch(url)
                .then(response => {
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const contentType = response.headers.get('content-type') || '';
                    const mimeFormat = contentType.split('/')[1] ? contentType.split('/')[1].split(';')[0] : '';
                    return response.arrayBuffer().then(buffer => {
                        const fmt = getFormatFromName(name, mimeFormat || 'bin');
                        this.assetManager.setAsset(name, new CustomAsset(name, new Uint8Array(buffer), fmt));
                    });
                })
                .catch(() => {
                    // Keep a failed URL load as an empty asset instead of crashing the project.
                    this.assetManager.setAsset(name, new CustomAsset(name, new Uint8Array(0), dataFormat));
                });
        }
        if (format === 'base64') {
            let dataFormatFromUri = dataFormat;
            if (value.trim().startsWith('data:')) {
                const mime = value.trim().substring(5).split(';')[0];
                const subtype = mime.split('/')[1];
                dataFormatFromUri = getFormatFromName(name, subtype || dataFormat);
            }
            this.assetManager.setAsset(name, new CustomAsset(name, decodeBase64(value), dataFormatFromUri));
            return;
        }
        this.assetManager.setAsset(name, new CustomAsset(name, encodeUtf8(value), dataFormat));
    }

    remove (args) {
        this.assetManager.deleteAssetByName(this._name(args));
    }

    allNames () {
        return this.assetManager.assets.map(entry => entry.name).join('\n');
    }

    inFolder (args) {
        const folder = Cast.toString(args.FOLDER).replace(/^\/+|\/+$/g, '');
        return this.assetManager.assets
            .filter(entry => getFolder(entry.name).replace(/^\/+|\/+$/g, '') === folder)
            .map(entry => entry.name)
            .join('\n');
    }
}

Scratch3AssetsBlocks.AssetManager = AssetManager;

module.exports = Scratch3AssetsBlocks;