const axios = require('axios');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { normalizeBaseUrl } = require('./modelRegistry');

// FlyBird 接入文档：https://flybird-ai.com/docs
//   POST {root}/v1/generate  图像生成（replyType: json | stream | async）
//   GET  {root}/v1/result?id= 异步任务查询
//   GET  {root}/v1/models     OpenAI 风格模型列表
// 注意：FlyBird 没有 /v1/images/generations、/v1/images/edits 这类 OpenAI 图像接口，
// 直接按 OpenAI 图片协议调用会被网关返回 nginx 404。

const SUBMIT_TIMEOUT = 60 * 1000;
const POLL_TIMEOUT = 30 * 1000;

// FlyBird 任务状态 -> 系统任务状态
const STATUS_MAP = {
  running: 'processing',
  pending: 'processing',
  queued: 'processing',
  processing: 'processing',
  created: 'processing',
  submitted: 'processing',
  succeeded: 'completed',
  completed: 'completed',
  success: 'completed',
  failed: 'failed',
  error: 'failed',
  violation: 'failed',
  rejected: 'failed'
};

function mapStatus(status) {
  return STATUS_MAP[String(status || '').toLowerCase()] || 'processing';
}

// 服务前缀缓存：同一个 base_url 只需探测一次
const prefixCache = new Map();

// 平台地址与密钥兜底：模型未单独配置时回退到环境变量
function resolveRuntime(runtime = {}) {
  return {
    ...runtime,
    baseUrl: normalizeBaseUrl(runtime.baseUrl || config.FLYBIRD_BASE_URL),
    apiKey: runtime.apiKey || config.FLYBIRD_API_KEY || ''
  };
}

// 生成候选服务前缀，例如 https://api.flybird-ai.com/api/v1
function prefixCandidates(baseUrl) {
  const base = normalizeBaseUrl(baseUrl).replace(/\/v1$/i, '');
  if (/\/api$/i.test(base)) return [`${base}/v1`];
  return [`${base}/api/v1`, `${base}/v1`];
}

function orderedCandidates(baseUrl) {
  const list = prefixCandidates(baseUrl);
  const cached = prefixCache.get(normalizeBaseUrl(baseUrl));
  if (cached && list.includes(cached)) return [cached, ...list.filter(x => x !== cached)];
  return list;
}

// 404 且响应体不是 JSON（nginx 直接返回 HTML）说明是路径没挂上，而不是业务报错
function isRoutingMiss(data) {
  return data === undefined || data === null || typeof data === 'string';
}

function wrapError(err) {
  const data = err.response?.data;
  const raw = data?.error?.message || data?.message || data?.error || err.message;
  const e = new Error(typeof raw === 'string' ? raw : JSON.stringify(raw));
  e.response = err.response;
  return e;
}

async function request(rawRuntime, method, pathname, { body, params, timeout } = {}) {
  const runtime = resolveRuntime(rawRuntime);
  const base = runtime.baseUrl;
  let lastError = null;

  for (const prefix of orderedCandidates(base)) {
    const url = prefix + pathname;
    try {
      const res = await axios({
        method,
        url,
        headers: {
          Authorization: `Bearer ${runtime.apiKey || ''}`,
          'Content-Type': 'application/json'
        },
        data: body,
        params,
        timeout: timeout || (method === 'get' ? POLL_TIMEOUT : SUBMIT_TIMEOUT)
      });
      prefixCache.set(base, prefix);
      return res.data;
    } catch (err) {
      lastError = err;
      if (err.response?.status === 404 && isRoutingMiss(err.response?.data)) {
        console.warn(`[FlyBird] ${url} 不存在，尝试其它服务前缀`);
        continue;
      }
      break;
    }
  }

  if (lastError) throw wrapError(lastError);
  throw new Error('FlyBird 服务地址不可用');
}

// 分辨率档位：0.5k/1k -> 1K，2k -> 2K，4k -> 4K
function mapImageSize(resolution) {
  const s = String(resolution || '').trim().toLowerCase();
  if (/^4/.test(s)) return '4K';
  if (/^2/.test(s)) return '2K';
  return '1K';
}

// 画面比例直接透传，非法值回退为 1:1
const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4', '21:9'];
function mapAspectRatio(aspectRatio) {
  const s = String(aspectRatio || '').trim();
  return ASPECT_RATIOS.includes(s) ? s : '1:1';
}

// 本地上传图片转成 FlyBird 可用的 Base64 参考图
function fileToDataUrl(filePath) {
  const buffer = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
    : ext === '.webp' ? 'image/webp'
    : ext === '.gif' ? 'image/gif'
    : 'image/png';
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function toDataUrls(files = []) {
  return files
    .map(f => (typeof f === 'string' ? f : f?.path))
    .filter(Boolean)
    .map(fileToDataUrl);
}

// 从响应中提取图片地址（results[].url / results[].b64_json / data.outputs）
function extractResults(data) {
  const list = Array.isArray(data?.results) ? data.results
    : Array.isArray(data?.data?.results) ? data.data.results
    : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.outputs) ? data.outputs
    : [];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      if (/^https?:\/\//i.test(item) || item.startsWith('data:')) out.push({ url: item });
      else out.push({ b64: item });
    } else if (item?.url) out.push({ url: item.url });
    else if (item?.image_url) out.push({ url: typeof item.image_url === 'string' ? item.image_url : item.image_url?.url });
    else if (item?.b64_json) out.push({ b64: item.b64_json });
    else if (item?.base64) out.push({ b64: item.base64 });
  }
  return out;
}

// 提交图像生成任务（异步模式，返回任务 ID 后由 /v1/result 轮询）
async function createTask(rawRuntime, { prompt, images, aspectRatio, resolution, quality }) {
  const runtime = resolveRuntime(rawRuntime);
  const payload = {
    model: runtime.modelKey,
    prompt,
    replyType: 'async',
    aspectRatio: mapAspectRatio(aspectRatio),
    imageSize: mapImageSize(resolution)
  };
  if (images?.length) payload.images = images;
  if (quality) payload.quality = quality;

  console.log(`[FlyBird] 提交生成任务 -> ${normalizeBaseUrl(runtime.baseUrl)} | model=${payload.model} | aspectRatio=${payload.aspectRatio} | imageSize=${payload.imageSize} | 参考图=${images?.length || 0}张`);

  try {
    const data = await request(runtime, 'post', '/generate', { body: payload });
    console.log(`[FlyBird] 提交响应: ${JSON.stringify(data).slice(0, 300)}`);
    return data;
  } catch (err) {
    // 平台不支持某个扩展参数时（HTTP 400），降级为最简参数重试一次
    const badRequest = err.response?.status === 400;
    if (badRequest && /aspectratio|imagesize|size|resolution|unsupported|unknown|invalid.*param|not support/i.test(err.message)) {
      console.warn(`[FlyBird] 平台拒绝扩展参数，使用最简参数重试: ${err.message}`);
      const data = await request(runtime, 'post', '/generate', {
        body: { model: payload.model, prompt: payload.prompt, replyType: 'async', images: payload.images }
      });
      console.log(`[FlyBird] 重试提交响应: ${JSON.stringify(data).slice(0, 300)}`);
      return data;
    }
    console.error(`[FlyBird] 提交失败: ${err.message}`);
    throw err;
  }
}

// 查询异步任务结果，返回与系统内部轮询逻辑一致的视图
async function getTaskResult(rawRuntime, taskId) {
  const runtime = resolveRuntime(rawRuntime);
  const data = await request(runtime, 'get', '/result', { params: { id: taskId } });
  const inner = data?.data && typeof data.data === 'object' ? data.data : data;
  const status = mapStatus(inner?.status ?? data?.status);
  return {
    id: taskId,
    status,
    progress: inner?.progress ?? data?.progress,
    images: extractResults(inner || data),
    error: inner?.error || data?.error?.message || (status === 'failed' ? '生成失败' : null)
  };
}

module.exports = {
  createTask,
  getTaskResult,
  extractResults,
  toDataUrls,
  mapAspectRatio,
  mapImageSize,
  mapStatus
};
