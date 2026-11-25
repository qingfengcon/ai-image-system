const axios = require('axios');
const fs = require('fs');
const FormData = require('form-data');
const { buildUrl } = require('./modelRegistry');

const TIMEOUT = 5 * 60 * 1000;

function authHeaders(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

// 画面比例 -> OpenAI 图片尺寸
function mapSize(aspectRatio) {
  const ratio = String(aspectRatio || '1:1');
  if (['16:9', '4:3', '3:2', '5:4', '21:9', '4:1', '8:1'].includes(ratio)) return '1536x1024';
  if (['9:16', '3:4', '2:3', '4:5', '1:4', '1:8'].includes(ratio)) return '1024x1536';
  return '1024x1024';
}

function parseImages(data) {
  const list = Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.images) ? data.images
    : Array.isArray(data?.output) ? data.output
    : [];
  const images = [];
  for (const item of list) {
    if (typeof item === 'string') {
      if (/^https?:\/\//i.test(item) || item.startsWith('data:')) images.push({ url: item });
      else images.push({ b64: item });
    } else if (item?.url) {
      images.push({ url: item.url });
    } else if (item?.b64_json) {
      images.push({ b64: item.b64_json });
    } else if (item?.base64) {
      images.push({ b64: item.base64 });
    }
  }
  if (images.length === 0) {
    if (typeof data?.url === 'string') images.push({ url: data.url });
    else if (typeof data?.b64_json === 'string') images.push({ b64: data.b64_json });
    else if (typeof data === 'string' && /^https?:\/\//i.test(data)) images.push({ url: data });
  }
  return images;
}

function wrapError(err) {
  const data = err.response?.data;
  const raw = data?.error?.message || data?.message || data?.error || err.message;
  const e = new Error(typeof raw === 'string' ? raw : JSON.stringify(raw));
  e.response = err.response;
  return e;
}

function supportsRetryWithoutOptions(err) {
  if (err.response?.status !== 400) return false;
  const data = err.response?.data;
  const msg = String(data?.error?.message || data?.message || '').toLowerCase();
  return /size|unsupported|unknown|invalid.*param|not support/.test(msg);
}

// 文生图（OpenAI 兼容：POST {base}/v1/images/generations）
async function textToImage(runtime, { prompt, aspectRatio }) {
  const url = buildUrl(runtime.baseUrl, '/v1/images/generations');
  const headers = { ...authHeaders(runtime.apiKey), 'Content-Type': 'application/json' };
  const payload = { model: runtime.modelKey, prompt, n: 1, size: mapSize(aspectRatio) };
  console.log(`[OpenAI] 文生图请求 -> ${url} | model=${runtime.modelKey} | size=${payload.size}`);

  try {
    const res = await axios.post(url, payload, { headers, timeout: TIMEOUT });
    return parseImages(res.data);
  } catch (err) {
    if (supportsRetryWithoutOptions(err)) {
      console.warn(`[OpenAI] 平台不支持扩展参数，使用最简参数重试: ${err.message}`);
      const res = await axios.post(url, { model: runtime.modelKey, prompt, n: 1 }, { headers, timeout: TIMEOUT });
      return parseImages(res.data);
    }
    console.error(`[OpenAI] 文生图失败: HTTP ${err.response?.status} ${JSON.stringify(err.response?.data || {})}`);
    throw wrapError(err);
  }
}

// 图生图（OpenAI 兼容：POST {base}/v1/images/edits，multipart）
async function imageToImage(runtime, { prompt, files, aspectRatio }) {
  const url = buildUrl(runtime.baseUrl, '/v1/images/edits');
  console.log(`[OpenAI] 图生图请求 -> ${url} | model=${runtime.modelKey} | 图片=${files.length}张`);

  const buildForm = (withSize) => {
    const form = new FormData();
    form.append('model', runtime.modelKey);
    form.append('prompt', prompt);
    form.append('n', '1');
    if (withSize) form.append('size', mapSize(aspectRatio));
    files.forEach(f => form.append('image[]', fs.createReadStream(f.path)));
    return form;
  };

  const send = (form) => axios.post(url, form, {
    headers: { ...form.getHeaders(), ...authHeaders(runtime.apiKey) },
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    timeout: TIMEOUT
  });

  try {
    const res = await send(buildForm(true));
    return parseImages(res.data);
  } catch (err) {
    if (supportsRetryWithoutOptions(err)) {
      console.warn(`[OpenAI] 平台不支持扩展参数，使用最简参数重试: ${err.message}`);
      const res = await send(buildForm(false));
      return parseImages(res.data);
    }
    console.error(`[OpenAI] 图生图失败: HTTP ${err.response?.status} ${JSON.stringify(err.response?.data || {})}`);
    throw wrapError(err);
  }
}

module.exports = { textToImage, imageToImage, mapSize, parseImages };