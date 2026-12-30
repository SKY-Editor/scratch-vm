/**
 * SKY Editor: Gandi3 官方扩展服务接入。
 *
 * Gandi3 的官方扩展库不是静态 JSON，而是一个 webpack 远程入口脚本：
 *   https://static.xiguacity.cn/.../static/js/main.js
 * 脚本执行后把 `window.scratchExtensions.default` 暴露出来，调用后返回扩展注册表，
 * 每个条目形如 `{Extension: () => import(chunk), info, l10n}`。
 * 本模块负责：
 *   1. 在页面中按需加载该入口脚本，并缓存解析后的扩展注册表；
 *   2. 把注册表翻译成 SKYEditor 扩展库卡片所需的元数据（名称/简介/图标/作者/文档）；
 *   3. 按扩展 ID 懒加载对应 chunk，实例化扩展并返回给 ExtensionManager 注册；
 *   4. 补上 Gandi 扩展依赖、但 TurboWarp 系 VM 没有的两个轻量运行时方法：
 *      `runtime.getFormatMessage` 与 `runtime.getOriginalFormatMessage`。
 *
 * 注意：依赖 Gandi 专属渲染器（getSkinClass / layerManager / Spine 等）或 Gandi 宿主
 * 私有接口的扩展仍会在加载时抛出明确错误，由界面提示用户，不会伪造加载成功。
 */

const log = require('../util/log');

// Gandi3 线上编辑器内置的官方扩展服务入口（来自线上部署配置 VITE_GANDI_EXTENSION_SERVICES）。
const DEFAULT_GANDI_SERVICE_URL =
    'https://static.xiguacity.cn/h1t86b7fg6c7k36wnt0cb30m/static/js/main.js';

const SCRIPT_LOAD_TIMEOUT = 15000;
const CHUNK_LOAD_TIMEOUT = 20000;

/** @type {Map<string, Promise<object>>} */
const serviceCache = new Map();

const withTimeout = (promise, ms, message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    Promise.resolve(promise).then(value => {
        clearTimeout(timer);
        resolve(value);
    }, error => {
        clearTimeout(timer);
        reject(error);
    });
});

const loadScriptOnce = url => new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
        reject(new Error('Gandi 扩展服务只能在浏览器环境中加载'));
        return;
    }
    const existing = Array.from(document.querySelectorAll('script[data-sky-gandi-service]'))
        .find(script => script.getAttribute('data-sky-gandi-service') === url);
    if (existing && existing.dataset.skyGandiLoaded === '1') {
        resolve();
        return;
    }
    // 上一次加载失败/超时留下的 script 节点不会再次触发 onload，移除后重新创建
    if (existing) existing.remove();
    const script = document.createElement('script');
    let settled = false;
    const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        script.remove();
        reject(new Error('加载 Gandi 扩展服务超时'));
    }, SCRIPT_LOAD_TIMEOUT);
    const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
            script.remove();
            reject(error);
        } else {
            script.dataset.skyGandiLoaded = '1';
            resolve();
        }
    };
    script.onload = () => finish();
    script.onerror = () => finish(new Error('无法加载 Gandi 扩展服务脚本'));
    script.src = url;
    script.async = true;
    script.setAttribute('data-sky-gandi-service', url);
    document.head.appendChild(script);
});

const unwrapRegistry = value => {
    let current = value;
    for (let i = 0; i < 3 && current && typeof current === 'object'; i++) {
        if (current.Extension || current.info) return current;
        if (!Object.prototype.hasOwnProperty.call(current, 'default')) return current;
        current = current.default;
    }
    return current || {};
};

const loadRegistry = url => {
    if (serviceCache.has(url)) return serviceCache.get(url);
    const pending = (async () => {
        await loadScriptOnce(url);
        const service = global.scratchExtensions;
        if (!service || typeof service.default !== 'function') {
            throw new Error('Gandi 扩展服务未提供扩展注册表');
        }
        const raw = await withTimeout(
            Promise.resolve(service.default()),
            CHUNK_LOAD_TIMEOUT,
            '读取 Gandi 扩展注册表超时'
        );
        return unwrapRegistry(raw);
    })().catch(error => {
        serviceCache.delete(url);
        throw error;
    });
    serviceCache.set(url, pending);
    return pending;
};

const translateValue = (entry, value) => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') {
        if (typeof value.default === 'string') return value.default;
        return '';
    }
    if (typeof value !== 'string') return String(value);
    const l10n = (entry && entry.l10n) || {};
    const candidates = [];
    for (const locale of ['zh-cn', 'en']) {
        const dict = l10n[locale];
        if (dict && typeof dict === 'object' && typeof dict[value] === 'string') {
            candidates.push(dict[value]);
        }
    }
    if (candidates.length) return candidates[0];
    // 形如 "xxx.description" 的 key 没有对应翻译时不要把原始 key 显示给用户
    if (/^[\w-]+(\.[\w-]+)+$/.test(value)) return '';
    return value;
};

const resolveURL = (value, serviceUrl) => {
    if (!value || typeof value !== 'string') return null;
    if (/^(https?:|data:|blob:)/i.test(value)) return value;
    try {
        return new URL(value, serviceUrl || DEFAULT_GANDI_SERVICE_URL).href;
    } catch (error) {
        return null;
    }
};

const extractCredits = (entry, info) => {
    const credits = [];
    const pushName = candidate => {
        const text = translateValue(entry, candidate);
        if (text && !credits.includes(text)) credits.push(text);
    };
    const list = info && info.collaboratorList;
    if (Array.isArray(list)) {
        for (const item of list) {
            if (typeof item === 'string') pushName(item);
            else if (item && typeof item === 'object') {
                pushName(item.name || item.nickname || item.username || item.title);
            }
        }
    } else if (list && typeof list === 'object') {
        for (const item of Object.values(list)) {
            if (typeof item === 'string') pushName(item);
            else if (item && typeof item === 'object') {
                pushName(item.name || item.nickname || item.username || item.title);
            }
        }
    }
    if (credits.length === 0) pushName(info && info.collaborator);
    return credits;
};

const extractDocs = (entry, info) => {
    const raw = info && info.doc;
    if (!raw) return null;
    const resolved = translateValue(entry, raw);
    if (resolved && /^https?:\/\//i.test(resolved)) return resolved;
    if (typeof raw === 'string' && /^https?:\/\//i.test(raw)) return raw;
    return null;
};

const registryEntries = registry => {
    const result = [];
    for (const key of Object.keys(registry || {})) {
        const entry = registry[key];
        if (!entry || !entry.info || typeof entry.Extension !== 'function') continue;
        if (entry.onlyVisibleOnShortcut) continue;
        result.push({key, entry, info: entry.info});
    }
    return result;
};

const findEntry = (registry, extensionId) => {
    if (!registry || !extensionId) return null;
    if (registry[extensionId] && typeof registry[extensionId].Extension === 'function') {
        return {key: extensionId, entry: registry[extensionId], info: registry[extensionId].info || {}};
    }
    const all = registryEntries(registry);
    // 优先匹配扩展声明的 extensionId（例如注册表 key 是 SimpleUtils，但真实扩展 ID 是 YUEN.SimpleUtils）
    const byDeclaredId = all.find(item => item.info.extensionId === extensionId);
    if (byDeclaredId) return byDeclaredId;
    // 大小写不敏感兜底（例如 Cappu.Panel / Cappu.panel）
    const lower = String(extensionId).toLowerCase();
    const byCaseInsensitive = all.find(item => (
        item.key.toLowerCase() === lower ||
        String(item.info.extensionId || '').toLowerCase() === lower
    ));
    if (byCaseInsensitive) return byCaseInsensitive;
    return null;
};

/**
 * 获取 Gandi 官方扩展库的卡片元数据列表（供 GUI 扩展库聚合）。
 * @param {string} [serviceUrl]
 * @returns {Promise<Array<object>>}
 */
const translationsFor = (entry, key) => {
    const translations = {};
    if (typeof key !== 'string' || !key) return translations;
    const l10n = (entry && entry.l10n) || {};
    for (const locale of Object.keys(l10n)) {
        const dict = l10n[locale];
        if (dict && typeof dict === 'object' && typeof dict[key] === 'string') {
            translations[locale] = dict[key];
        }
    }
    return translations;
};

const getCatalog = async (serviceUrl = DEFAULT_GANDI_SERVICE_URL) => {
    const registry = await loadRegistry(serviceUrl);
    return registryEntries(registry).map(({key, entry, info}) => {
        const name = translateValue(entry, info.name) || key;
        const description = translateValue(entry, info.description);
        const iconURL = resolveURL(info.iconURL || info.insetIconURL, serviceUrl);
        return {
            name,
            nameTranslations: translationsFor(entry, info.name),
            description,
            descriptionTranslations: translationsFor(entry, info.description),
            extensionId: info.extensionId || key,
            // 不填 extensionURL：UI 会把 extensionId 交给 ExtensionManager，由本模块解析并懒加载
            iconURL,
            tags: ['gandi', ...(Array.isArray(info.tags) ? info.tags : [])],
            credits: extractCredits(entry, info),
            docsURI: extractDocs(entry, info),
            samples: null,
            incompatibleWithScratch: false,
            featured: Boolean(info.featured),
            disabled: Boolean(info.disabled),
            gandiRegistryKey: key
        };
    });
};

/**
 * 查询某个 ID 是否是 Gandi 官方扩展库中的扩展。
 * @param {string} extensionId
 * @param {string} [serviceUrl]
 * @returns {Promise<object|null>}
 */
const getExtensionInfo = async (extensionId, serviceUrl = DEFAULT_GANDI_SERVICE_URL) => {
    if (typeof extensionId !== 'string' || !extensionId) return null;
    // 带协议/路径的地址交给原有 URL 加载逻辑，不当成 Gandi 扩展 ID
    if (/^(https?:|data:|file:|blob:)/i.test(extensionId)) return null;
    const registry = await loadRegistry(serviceUrl);
    return findEntry(registry, extensionId);
};

/**
 * 补上 Gandi 扩展依赖的轻量运行时方法。
 * 这些方法只做本地化文本格式化，不改变任何 Scratch 原有行为。
 * @param {object} runtime
 */
const installRuntimeCompat = runtime => {
    if (!runtime) return;
    if (typeof runtime.getFormatMessage !== 'function') {
        runtime.getFormatMessage = translations => {
            const all = translations && typeof translations === 'object' ? translations : {};
            let locale = typeof runtime.getLocale === 'function' ? runtime.getLocale() : null;
            if (locale && !all[locale]) {
                const base = String(locale).toLowerCase().split(/[-_]/)[0];
                locale = Object.keys(all).find(key => key.toLowerCase().split(/[-_]/)[0] === base) || null;
            }
            if (!locale) {
                if (Object.prototype.hasOwnProperty.call(all, 'zh-cn')) locale = 'zh-cn';
                else locale = Object.keys(all)[0] || 'en';
            }
            const dict = all[locale] || {};
            return (descriptor, values) => {
                let id = null;
                let fallback = '';
                if (typeof descriptor === 'string') {
                    id = descriptor;
                    fallback = descriptor;
                } else if (descriptor && typeof descriptor === 'object') {
                    id = descriptor.id;
                    fallback = descriptor.default !== undefined ? descriptor.default : (id || '');
                }
                let message;
                if (id !== null && Object.prototype.hasOwnProperty.call(dict, id)) {
                    message = dict[id];
                } else {
                    message = fallback;
                }
                if (typeof message !== 'string') message = message === undefined || message === null ? '' : String(message);
                if (values && typeof values === 'object') {
                    message = message.replace(/\{(\w+)\}/g, (match, key) => (
                        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
                    ));
                }
                return message;
            };
        };
    }
    if (typeof runtime.getOriginalFormatMessage !== 'function') {
        runtime.getOriginalFormatMessage = () => {
            try {
                return require('format-message');
            } catch (error) {
                const fallback = descriptor => {
                    if (typeof descriptor === 'string') return descriptor;
                    if (descriptor && typeof descriptor === 'object') {
                        return descriptor.default !== undefined ? descriptor.default : (descriptor.id || '');
                    }
                    return '';
                };
                fallback.namespace = () => fallback;
                fallback.setup = () => {};
                return fallback;
            }
        };
    }
};

const isConstructor = value => {
    if (typeof value !== 'function') return false;
    try {
        // 箭头函数没有 prototype，不能 new
        return Boolean(value.prototype);
    } catch (error) {
        return false;
    }
};

/**
 * 加载并实例化一个 Gandi 扩展。
 * 调用方必须串行调用本函数（ExtensionManager 内部已加队列），因为扩展初始化会临时设置全局 Scratch。
 * @param {VirtualMachine} vm
 * @param {string} extensionId
 * @param {string} [serviceUrl]
 * @returns {Promise<object[]>} 实例化好的扩展对象列表
 */
const loadExtension = async (vm, extensionId, serviceUrl = DEFAULT_GANDI_SERVICE_URL) => {
    installRuntimeCompat(vm.runtime);
    const found = await getExtensionInfo(extensionId, serviceUrl);
    if (!found) throw new Error(`未在 Gandi 扩展库中找到扩展：${extensionId}`);
    const {entry, key} = found;
    const {setupUnsandboxedExtensionAPI} = require('./tw-unsandboxed-extension-runner');
    const registerCalls = [];
    let registeredObjects = null;
    // setupUnsandboxedExtensionAPI 会同步写入 global.Scratch；注册回调仅在 IIFE 型扩展里触发
    const registerPromise = setupUnsandboxedExtensionAPI(vm).then(objects => {
        registeredObjects = objects;
        return objects;
    });
    registerCalls.push(registerPromise);
    const restore = msg => {
        try {
            if (global.Scratch && global.Scratch.extensions) {
                global.Scratch.extensions.register = () => {
                    throw new Error(msg || 'Too late to register new extensions.');
                };
            }
        } catch (error) {
            // ignore
        }
    };
    try {
        const mod = await withTimeout(
            Promise.resolve(entry.Extension()),
            CHUNK_LOAD_TIMEOUT,
            `Gandi 扩展 ${key} 加载超时`
        );
        const candidates = [];
        if (mod) {
            if (mod.default) candidates.push(mod.default);
            if (typeof mod === 'function' && mod !== mod.default) candidates.push(mod);
            if (typeof mod.getInfo === 'function' || typeof mod.getHats === 'function') candidates.push(mod);
            if (Array.isArray(mod)) candidates.push(...mod);
        }
        const instances = [];
        for (const candidate of candidates) {
            if (instances.length) break;
            if (typeof candidate === 'function' && isConstructor(candidate)) {
                instances.push(new candidate(vm.runtime));
            } else if (candidate && typeof candidate.getInfo === 'function') {
                instances.push(candidate);
            }
        }
        if (instances.length === 0) {
            // 给 IIFE 型扩展一个微任务窗口调用 Scratch.extensions.register
            await Promise.race([
                registerPromise,
                new Promise(resolve => setTimeout(resolve, 50))
            ]);
            const objects = registeredObjects || registerCalls[0];
            if (Array.isArray(objects) && objects.length) instances.push(...objects);
            else if (objects && objects.length) instances.push(...objects);
        }
        if (instances.length === 0) {
            throw new Error(`Gandi 扩展 ${key} 没有导出可用的扩展构造器`);
        }
        restore();
        return instances;
    } catch (error) {
        restore();
        log.error(`Failed to load Gandi extension ${key}:`, error);
        throw error;
    }
};

module.exports = {
    DEFAULT_GANDI_SERVICE_URL,
    getCatalog,
    getExtensionInfo,
    installCompat: installRuntimeCompat,
    loadExtension
};