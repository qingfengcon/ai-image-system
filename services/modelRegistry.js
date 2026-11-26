const axios = require('axios');
const { queryOne } = require('../db/database');

// 按模型 ID 关键字自动分类（拉取模型后可在后台手动修正）
function classifyModel(modelKey) {
  const s = String(modelKey || '').toLowerCase();

  // 视频：优先根据路径判断 t2v / i2v
  if (/(video|kling|sora|veo\d|veo-|hailuo|minimax|pika|luma|runway|cogvideo|seedance|wan2|wanx?-?video|t2v|i2v)/.test(s)) {
    if (/(image-to-video|i2v|img2vid|first-last-frame|image2video)/.test(s)) return 'image-to-video';
    if (/(text-to-video|t2v|txt2vid|text2video)/.test(s)) return 'text-to-video';
    // 未标明输入类型时，按视频模型默认归为文生视频
    return 'text-to-video';
  }

  if (/(image-to-image|img2img|i2i|edit|inpaint|outpaint|upscale|upscaler|remove-bg|background-removal|seededit)/.test(s)) {
    return 'image-to-image';
  }

  if (/(image|banana|flux|dall-e|dalle|imagen|seedream|sdxl|stable-diffusion|midjourney|kolors|qwen-image|hidream|recraft|gpt-image|grok-image|text-to-image|t2i)/.test(s)) {
    return 'text-to-image';
  }

  if (/(gpt|claude|llama|deepseek|chat|llm|gemini|qwen|o1|o3|o4)/.test(s)) {
    return 'chat';
  }

  return 'other';
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

// 拼接 OpenAI 风格地址：base_url 可能已带 /v1，也可能不带
function buildUrl(baseUrl, pathname) {
  const base = normalizeBaseUrl(baseUrl);
  if (/\/v1$/.test(base)) {
    return pathname.startsWith('/v1/') ? base + pathname.slice(3) : base + pathname;
  }
  return base + pathname;
}

// 文生图 / 图生图属于同一类图像能力，FlyBird 等聚合平台一个模型同时支持两种输入
const IMAGE_CATEGORIES = ['text-to-image', 'image-to-image'];
function isImageCategory(value) {
  return IMAGE_CATEGORIES.includes(value);
}

// FlyBird 走的是自有图像接口（/v1/generate + /v1/result），并不是 OpenAI 图片协议。
// 老数据里它常被配成「OpenAI 兼容」，这里按地址自动纠正，避免调用 /v1/images/generations 报 404
function detectProtocol(protocol, baseUrl) {
  const p = protocol || 'openai';
  if (p === 'openai' && /flybird/i.test(String(baseUrl || ''))) return 'flybird';
  return p;
}

// 解析任务实际使用的模型运行参数；modelId 为空表示使用系统默认（旧版 WaveSpeed）
function resolveModelRuntime(modelId, expectedType, options = {}) {
  if (!modelId) return null;
  const row = queryOne(
    `SELECT m.*, p.name AS provider_name, p.base_url AS provider_base_url,
            p.api_key AS provider_api_key, p.enabled AS provider_enabled,
            p.protocol AS provider_protocol
     FROM models m JOIN providers p ON m.provider_id = p.id
     WHERE m.id = ?`,
    [modelId]
  );
  if (!row) {
    const err = new Error('所选模型不存在');
    err.statusCode = 400;
    throw err;
  }
  if (!options.ignoreEnabled) {
    if (!row.enabled) {
      const err = new Error('所选模型已被禁用');
      err.statusCode = 400;
      throw err;
    }
    if (!row.provider_enabled) {
      const err = new Error('模型所属平台已被禁用');
      err.statusCode = 400;
      throw err;
    }
  }
  if (expectedType && row.category !== expectedType) {
    // 图像类模型（FlyBird / 通用 OpenAI 兼容平台）同一模型既可文生图也可图生图，不做硬性区分；
    // WaveSpeed 的模型地址本身就是 text-to-image / edit 两个不同接口，必须严格匹配
    const protocol = row.protocol || row.provider_protocol || 'openai';
    const sameImageGroup = protocol !== 'wavespeed'
      && isImageCategory(expectedType)
      && isImageCategory(row.category);
    if (!sameImageGroup) {
      const err = new Error('所选模型类型与当前任务不匹配');
      err.statusCode = 400;
      throw err;
    }
  }
  const protocol = detectProtocol(row.protocol || row.provider_protocol || 'openai', row.provider_base_url);
  return {
    id: row.id,
    protocol,
    baseUrl: normalizeBaseUrl(row.provider_base_url),
    apiKey: row.provider_api_key || '',
    modelKey: row.model_key,
    displayName: row.display_name || row.model_key,
    category: row.category,
    providerName: row.provider_name
  };
}

// 拉取平台模型列表（兼容 OpenAI /v1/models 与 WaveSpeed /models）
async function fetchProviderModels(provider) {
  const baseUrl = normalizeBaseUrl(provider.base_url);
  const protocol = detectProtocol(provider.protocol, baseUrl);
  const headers = provider.api_key ? { Authorization: `Bearer ${provider.api_key}` } : {};
  const candidates = protocol === 'wavespeed'
    ? [`${baseUrl}/models`, `${baseUrl}/api/v3/models`]
    : protocol === 'flybird'
      // FlyBird 网关挂在 /api 下：https://api.flybird-ai.com/api/v1/models
      ? [buildUrl(baseUrl, '/v1/models'), `${baseUrl}/api/v1/models`, `${baseUrl}/v1/models`]
      : [buildUrl(baseUrl, '/v1/models'), `${baseUrl}/models`];

  let lastError = null;
  for (const url of [...new Set(candidates)]) {
    try {
      const res = await axios.get(url, { headers, timeout: 30000 });
      const data = res.data;
      const list = Array.isArray(data) ? data
        : Array.isArray(data?.data) ? data.data
        : Array.isArray(data?.models) ? data.models
        : [];
      return list
        .map(item => (typeof item === 'string' ? item : (item.id || item.model || item.name)))
        .map(id => String(id || '').trim())
        .filter(Boolean);
    } catch (err) {
      lastError = err;
      // 404 时尝试下一个候选地址
      if (err.response?.status !== 404) break;
    }
  }
  if (lastError) throw lastError;
  return [];
}

module.exports = {
  classifyModel,
  normalizeBaseUrl,
  buildUrl,
  detectProtocol,
  isImageCategory,
  resolveModelRuntime,
  fetchProviderModels
};