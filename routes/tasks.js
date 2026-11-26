const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const { queryAll, queryOne, run } = require('../db/database');
const { authMiddleware, adminMiddleware } = require('../middleware/auth');
const wavespeed = require('../services/wavespeed');
const openaiCompatible = require('../services/openaiCompatible');
const flybird = require('../services/flybird');
const { resolveModelRuntime } = require('../services/modelRegistry');

const router = express.Router();

// 读取请求中选定的模型配置（未选择时返回 null，沿用系统默认 WaveSpeed）
function getModelRuntime(body, expectedType, options) {
  const modelId = body.model_id ? parseInt(body.model_id, 10) : null;
  return resolveModelRuntime(modelId, expectedType, options);
}

function isOpenAI(runtime) {
  return !!runtime && runtime.protocol === 'openai';
}

// FlyBird 平台：POST /v1/generate 提交异步任务 + GET /v1/result 轮询
function isFlybird(runtime) {
  return !!runtime && runtime.protocol === 'flybird';
}

// WaveSpeed 协议的自定义模型调用参数
function wavespeedOptions(runtime) {
  if (!runtime || runtime.protocol !== 'wavespeed') return {};
  return { baseUrl: runtime.baseUrl, apiKey: runtime.apiKey, modelPath: runtime.modelKey };
}

function modelTaskFields(runtime) {
  return [runtime ? runtime.id : null, runtime ? runtime.displayName : '系统默认模型'];
}

function modelLabel(runtime) {
  return runtime ? `${runtime.providerName}/${runtime.displayName} (${runtime.protocol})` : '系统默认 (WaveSpeed)';
}

// 解析前端拆分好的子任务；未拆分时回退为整段提示词
function parsePromptTasks(body) {
  let raw = body.tasks;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  const list = Array.isArray(raw)
    ? raw.map(item => String(item && typeof item === 'object' ? (item.prompt || '') : (item || '')).trim()).filter(Boolean)
    : [];
  if (list.length) return list;
  const fallback = String(body.prompt || '').trim();
  return fallback ? [fallback] : [];
}

// 单次提交最多拆分出的任务数
const MAX_PROMPT_TASKS = 12;

// 保存 OpenAI 返回的 base64 图片到本地
function saveInlineImage(taskId, raw) {
  const crypto = require('crypto');
  const outputDir = path.join(config.UPLOAD_DIR, 'output');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  let mime = '';
  let b64 = raw;
  if (raw.startsWith('data:')) {
    const match = raw.match(/^data:([^;]+);base64,(.*)$/s);
    if (match) { mime = match[1]; b64 = match[2]; }
  }
  const buffer = Buffer.from(b64, 'base64');
  const hash = crypto.createHash('md5').update(buffer).digest('hex').slice(0, 12);
  const ext = /jpe?g/.test(mime) ? '.jpg' : /webp/.test(mime) ? '.webp' : '.png';
  const filename = `${taskId}-${hash}${ext}`;
  const filepath = path.join(outputDir, filename);
  if (!fs.existsSync(filepath)) fs.writeFileSync(filepath, buffer);
  return `/uploads/output/${filename}`;
}

function normalizeOpenAIOutputs(taskId, images) {
  const outputs = [];
  for (const img of images) {
    if (img.url) outputs.push(img.url);
    else if (img.b64) outputs.push(saveInlineImage(taskId, img.b64));
  }
  return [...new Set(outputs)];
}

// 统一不同协议的远程任务视图：{ status, images, error, inferenceTime, progress }
async function fetchRemoteResult(runtime, requestId, taskId) {
  if (isFlybird(runtime)) {
    const res = await flybird.getTaskResult(runtime, requestId);
    return {
      status: res.status,
      images: res.images,
      error: res.error,
      inferenceTime: null,
      progress: res.progress
    };
  }
  const result = await wavespeed.getTaskResult(requestId, wavespeedOptions(runtime));
  return {
    status: result.data?.status,
    images: (result.data?.outputs || []).map(url => ({ url })),
    error: result.data?.error,
    inferenceTime: result.data?.timings?.inference || null
  };
}

// 生成结果落库（远程直链 / base64 均转为本地可访问地址）
async function commitTaskOutputs(taskId, images, extra = {}) {
  const outputs = normalizeOpenAIOutputs(taskId, images);
  if (outputs.length === 0) throw new Error('接口未返回图片结果');
  run(
    'UPDATE tasks SET status = ?, output_images = ?, inference_time = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?',
    ['completed', JSON.stringify(outputs), extra.inferenceTime || null, taskId]
  );
  await downloadOutputImages(taskId, outputs);
  return outputs;
}

// 配置文件上传
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(config.UPLOAD_DIR, 'input');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.random().toString(36).substr(2, 9)}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

// 文生图
router.post('/text-to-image', authMiddleware, async (req, res) => {
  const startTime = Date.now();
  try {
    const { prompt, aspect_ratio, resolution, output_format, enable_web_search, enable_image_search } = req.body;
    const numImages = Math.min(4, Math.max(1, parseInt(req.body.num_images, 10) || 1));
    const promptTasks = parsePromptTasks(req.body);
    const totalCount = promptTasks.length * numImages;
    console.log(`[Task] 文生图请求 | 用户: ${req.user.username}(${req.user.id}) | 子任务: ${promptTasks.length} | 处理次数: ${numImages} | 提示词: ${prompt?.slice(0, 60)}...`);

    if (promptTasks.length === 0) {
      console.warn(`[Task] 文生图参数校验失败: 提示词为空`);
      return res.status(400).json({ error: '提示词不能为空' });
    }
    if (promptTasks.length > MAX_PROMPT_TASKS) {
      return res.status(400).json({ error: `单次最多拆分为 ${MAX_PROMPT_TASKS} 个任务` });
    }

    // 检查每日任务限制
    const limitSetting = queryOne('SELECT value FROM settings WHERE key = ?', ['max_tasks_per_user_per_day']);
    const dailyLimit = parseInt(limitSetting?.value || '100');
    const todayCount = queryOne(
      `SELECT COUNT(*) as count FROM tasks WHERE user_id = ? AND date(created_at) = date('now')`,
      [req.user.id]
    );
    console.log(`[Task] 每日限制检查: 今日已用 ${todayCount.count}/${dailyLimit}`);
    if (todayCount.count + totalCount > dailyLimit) {
      console.warn(`[Task] 用户 ${req.user.username} 今日剩余任务不足 ${totalCount} 次`);
      return res.status(429).json({ error: `今日任务已达上限(${dailyLimit}次)` });
    }

    // 获取默认设置
    const defaultResolution = queryOne('SELECT value FROM settings WHERE key = ?', ['default_resolution']);
    const defaultAspectRatio = queryOne('SELECT value FROM settings WHERE key = ?', ['default_aspect_ratio']);
    const defaultOutputFormat = queryOne('SELECT value FROM settings WHERE key = ?', ['default_output_format']);

    const finalResolution = resolution || defaultResolution?.value || '1k';
    const finalAspectRatio = aspect_ratio || defaultAspectRatio?.value || '1:1';
    const finalOutputFormat = output_format || defaultOutputFormat?.value || 'png';
    const finalWebSearch = String(enable_web_search) === 'true';
    const finalImageSearch = String(enable_image_search) === 'true';
    console.log(`[Task] 最终参数: aspect_ratio=${finalAspectRatio}, resolution=${finalResolution}, format=${finalOutputFormat}`);

    // 解析所选模型
    let runtime;
    try {
      runtime = getModelRuntime(req.body, 'text-to-image');
    } catch (modelErr) {
      return res.status(modelErr.statusCode || 400).json({ error: modelErr.message });
    }
    console.log(`[Task] 使用模型: ${modelLabel(runtime)}`);

    // 按「子任务 × 处理次数」逐个创建任务并提交
    const taskIds = [];
    const requestIds = [];
    let lastError = null;

    for (const taskPrompt of promptTasks) {
      for (let i = 0; i < numImages; i++) {
        const taskResult = run(
          `INSERT INTO tasks (user_id, type, prompt, aspect_ratio, resolution, output_format, status, model_id, model_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [req.user.id, 'text-to-image', taskPrompt, finalAspectRatio, finalResolution, finalOutputFormat, 'processing', ...modelTaskFields(runtime)]
        );
        const taskId = taskResult.lastInsertRowid;

        try {
          // FlyBird：异步任务模式，提交后用 /v1/result 轮询
          if (isFlybird(runtime)) {
            console.log(`[Task] 调用 FlyBird 文生图 (taskId=${taskId})...`);
            const created = await flybird.createTask(runtime, {
              prompt: taskPrompt,
              aspectRatio: finalAspectRatio,
              resolution: finalResolution
            });
            const images = flybird.extractResults(created);
            const requestId = created?.id || created?.data?.id;

            // 平台直接返回结果时（部分模型忽略 replyType）立即完成
            if (images.length > 0) {
              const outputs = await commitTaskOutputs(taskId, images);
              console.log(`[Task] 任务 ${taskId} 生成完成，输出 ${outputs.length} 个文件`);
              taskIds.push(taskId);
              requestIds.push(requestId || null);
              continue;
            }
            if (!requestId) throw new Error('FlyBird 未返回任务 ID');

            run('UPDATE tasks SET request_id = ? WHERE id = ?', [requestId, taskId]);
            console.log(`[Task] 任务 ${taskId} 已绑定 FlyBird 任务 ${requestId}, 开始轮询`);
            pollTaskResult(taskId, requestId, undefined, runtime);

            taskIds.push(taskId);
            requestIds.push(requestId);
            continue;
          }

          // OpenAI 兼容协议为同步接口，直接返回图片
          if (isOpenAI(runtime)) {
            console.log(`[Task] 调用 OpenAI 兼容文生图 (${taskId})...`);
            const images = await openaiCompatible.textToImage(runtime, {
              prompt: taskPrompt,
              aspectRatio: finalAspectRatio
            });
            const outputs = await commitTaskOutputs(taskId, images);
            console.log(`[Task] 任务 ${taskId} 生成完成，输出 ${outputs.length} 个文件`);
            taskIds.push(taskId);
            requestIds.push(null);
            continue;
          }

          console.log(`[Task] 开始调用WaveSpeed文生图API (taskId=${taskId})...`);
          const apiResult = await wavespeed.textToImage({
            prompt: taskPrompt,
            aspect_ratio: finalAspectRatio,
            resolution: finalResolution,
            output_format: finalOutputFormat,
            enable_web_search: finalWebSearch,
            enable_image_search: finalImageSearch
          }, wavespeedOptions(runtime));

          const requestId = apiResult.data?.id;
          run('UPDATE tasks SET request_id = ? WHERE id = ?', [requestId, taskId]);
          console.log(`[Task] 任务 ${taskId} 已绑定 requestId=${requestId}, 开始轮询`);

          // 轮询获取结果
          pollTaskResult(taskId, requestId, undefined, runtime);

          taskIds.push(taskId);
          requestIds.push(requestId);
        } catch (apiErr) {
          const errorMsg = apiErr.response?.data?.message || apiErr.response?.data?.error?.message || apiErr.message;
          console.error(`[Task] ${modelLabel(runtime)} 调用失败: taskId=${taskId}, 错误: ${errorMsg}`);
          console.error(`[Task] API错误详情: status=${apiErr.response?.status}, data=${JSON.stringify(apiErr.response?.data || {})}`);
          run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', errorMsg, taskId]);
          lastError = errorMsg;
        }
      }
    }

    if (taskIds.length === 0) {
      return res.status(500).json({ error: 'API调用失败: ' + lastError });
    }

    console.log(`[Task] 文生图提交完成: ${taskIds.length}/${totalCount} 个任务, 总耗时=${Date.now() - startTime}ms`);
    res.json({
      message: '任务已提交',
      taskId: taskIds[0],
      requestId: requestIds[0],
      taskIds,
      requestIds,
      failed: totalCount - taskIds.length
    });
  } catch (err) {
    console.error(`[Task] 文生图任务创建异常: ${err.message}`, err.stack);
    res.status(500).json({ error: '创建任务失败: ' + err.message });
  }
});

// 图生图
router.post('/image-to-image', authMiddleware, upload.array('images', 14), async (req, res) => {
  const startTime = Date.now();
  try {
    const { prompt, aspect_ratio, resolution, output_format, enable_web_search, enable_image_search } = req.body;
    const numImages = Math.min(4, Math.max(1, parseInt(req.body.num_images, 10) || 1));
    const promptTasks = parsePromptTasks(req.body);
    const totalCount = promptTasks.length * numImages;
    const files = req.files || [];
    console.log(`[Task] 图生图请求 | 用户: ${req.user.username}(${req.user.id}) | 子任务: ${promptTasks.length} | 处理次数: ${numImages} | 图片: ${files.length}张 | 提示词: ${prompt?.slice(0, 60)}...`);

    if (promptTasks.length === 0) {
      console.warn(`[Task] 图生图参数校验失败: 提示词为空`);
      return res.status(400).json({ error: '提示词不能为空' });
    }
    if (promptTasks.length > MAX_PROMPT_TASKS) {
      return res.status(400).json({ error: `单次最多拆分为 ${MAX_PROMPT_TASKS} 个任务` });
    }

    if (files.length === 0) {
      console.warn(`[Task] 图生图参数校验失败: 未上传参考图片`);
      return res.status(400).json({ error: '请上传至少一张参考图片' });
    }

    // 检查每日任务限制
    const limitSetting = queryOne('SELECT value FROM settings WHERE key = ?', ['max_tasks_per_user_per_day']);
    const dailyLimit = parseInt(limitSetting?.value || '100');
    const todayCount = queryOne(
      `SELECT COUNT(*) as count FROM tasks WHERE user_id = ? AND date(created_at) = date('now')`,
      [req.user.id]
    );
    console.log(`[Task] 每日限制检查: 今日已用 ${todayCount.count}/${dailyLimit}`);
    if (todayCount.count + totalCount > dailyLimit) {
      console.warn(`[Task] 用户 ${req.user.username} 今日剩余任务不足 ${totalCount} 次`);
      return res.status(429).json({ error: `今日任务已达上限(${dailyLimit}次)` });
    }

    const defaultResolution = queryOne('SELECT value FROM settings WHERE key = ?', ['default_resolution']);
    const defaultAspectRatio = queryOne('SELECT value FROM settings WHERE key = ?', ['default_aspect_ratio']);
    const defaultOutputFormat = queryOne('SELECT value FROM settings WHERE key = ?', ['default_output_format']);

    const finalResolution = resolution || defaultResolution?.value || '1k';
    const finalAspectRatio = aspect_ratio || defaultAspectRatio?.value || '1:1';
    const finalOutputFormat = output_format || defaultOutputFormat?.value || 'png';
    const finalWebSearch = String(enable_web_search) === 'true';
    const finalImageSearch = String(enable_image_search) === 'true';
    console.log(`[Task] 最终参数: aspect_ratio=${finalAspectRatio}, resolution=${finalResolution}, format=${finalOutputFormat}`);

    // 解析所选模型
    let runtime;
    try {
      runtime = getModelRuntime(req.body, 'image-to-image');
    } catch (modelErr) {
      return res.status(modelErr.statusCode || 400).json({ error: modelErr.message });
    }
    console.log(`[Task] 使用模型: ${modelLabel(runtime)}`);

    // 将上传的文件转为可访问的URL（使用本地路径）
    const imageUrls = files.map(f => `/uploads/input/${f.filename}`);
    console.log(`[Task] 上传文件本地路径: ${JSON.stringify(imageUrls)}`);

    // 上传图片到WaveSpeed CDN获取公网URL（OpenAI 兼容协议直接读取本地文件，FlyBird 使用 Base64，均无需上传）
    let cdnUrls = [];
    let flybirdImages = [];
    if (isFlybird(runtime)) {
      try {
        flybirdImages = flybird.toDataUrls(files);
        console.log(`[Task] FlyBird 参考图已转为 Base64: ${flybirdImages.length}张`);
      } catch (readErr) {
        console.error(`[Task] 参考图转 Base64 失败: ${readErr.message}`);
        return res.status(500).json({ error: '参考图片读取失败: ' + readErr.message });
      }
    }
    if (!isOpenAI(runtime) && !isFlybird(runtime)) {
      try {
        console.log(`[Task] 开始上传图片到WaveSpeed CDN...`);
        for (let i = 0; i < files.length; i++) {
          const filePath = files[i].path;
          console.log(`[Task] 上传第 ${i + 1}/${files.length} 张图片: ${filePath}`);
          const cdnUrl = await wavespeed.uploadImage(filePath, wavespeedOptions(runtime));
          cdnUrls.push(cdnUrl);
        }
        console.log(`[Task] 所有图片上传完成: ${JSON.stringify(cdnUrls.map(u => u?.slice(0, 60) + '...'))}`);
      } catch (uploadErr) {
        const errorMsg = uploadErr.response?.data?.message || uploadErr.message;
        console.error(`[Task] 图片上传CDN失败: ${errorMsg}`);
        return res.status(500).json({ error: '图片上传失败: ' + errorMsg });
      }
    }

    // 按「子任务 × 处理次数」逐个创建任务并提交
    const taskIds = [];
    const requestIds = [];
    let lastError = null;

    for (const taskPrompt of promptTasks) {
      for (let i = 0; i < numImages; i++) {
        const taskResult = run(
          `INSERT INTO tasks (user_id, type, prompt, aspect_ratio, resolution, output_format, status, input_images, model_id, model_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [req.user.id, 'image-to-image', taskPrompt, finalAspectRatio, finalResolution, finalOutputFormat, 'processing', JSON.stringify(imageUrls), ...modelTaskFields(runtime)]
        );
        const taskId = taskResult.lastInsertRowid;
        console.log(`[Task] 任务记录已创建: taskId=${taskId}`);

        try {
          // FlyBird：参考图走 images 字段（Base64），提交后轮询 /v1/result
          if (isFlybird(runtime)) {
            console.log(`[Task] 调用 FlyBird 图生图 (taskId=${taskId})...`);
            const created = await flybird.createTask(runtime, {
              prompt: taskPrompt,
              images: flybirdImages,
              aspectRatio: finalAspectRatio,
              resolution: finalResolution
            });
            const images = flybird.extractResults(created);
            const requestId = created?.id || created?.data?.id;

            if (images.length > 0) {
              const outputs = await commitTaskOutputs(taskId, images);
              console.log(`[Task] 任务 ${taskId} 生成完成，输出 ${outputs.length} 个文件`);
              taskIds.push(taskId);
              requestIds.push(requestId || null);
              continue;
            }
            if (!requestId) throw new Error('FlyBird 未返回任务 ID');

            run('UPDATE tasks SET request_id = ? WHERE id = ?', [requestId, taskId]);
            console.log(`[Task] 任务 ${taskId} 已绑定 FlyBird 任务 ${requestId}, 开始轮询`);
            pollTaskResult(taskId, requestId, undefined, runtime);

            taskIds.push(taskId);
            requestIds.push(requestId);
            continue;
          }

          // OpenAI 兼容协议为同步接口，直接返回图片
          if (isOpenAI(runtime)) {
            console.log(`[Task] 调用 OpenAI 兼容图生图 (taskId=${taskId})...`);
            const images = await openaiCompatible.imageToImage(runtime, {
              prompt: taskPrompt,
              files,
              aspectRatio: finalAspectRatio
            });
            const outputs = await commitTaskOutputs(taskId, images);
            console.log(`[Task] 任务 ${taskId} 生成完成，输出 ${outputs.length} 个文件`);
            taskIds.push(taskId);
            requestIds.push(null);
            continue;
          }

          console.log(`[Task] 开始调用WaveSpeed图生图API (taskId=${taskId})...`);
          const apiResult = await wavespeed.imageToImage({
            prompt: taskPrompt,
            images: cdnUrls,
            aspect_ratio: finalAspectRatio,
            resolution: finalResolution,
            output_format: finalOutputFormat,
            enable_web_search: finalWebSearch,
            enable_image_search: finalImageSearch
          }, wavespeedOptions(runtime));

          const requestId = apiResult.data?.id;
          console.log(`[Task] WaveSpeed API返回成功: requestId=${requestId}, 耗时=${Date.now() - startTime}ms`);
          run('UPDATE tasks SET request_id = ? WHERE id = ?', [requestId, taskId]);
          console.log(`[Task] 任务 ${taskId} 已绑定 requestId=${requestId}, 开始轮询`);

          pollTaskResult(taskId, requestId, undefined, runtime);

          taskIds.push(taskId);
          requestIds.push(requestId);
        } catch (apiErr) {
          const errorMsg = apiErr.response?.data?.message || apiErr.response?.data?.error?.message || apiErr.message;
          console.error(`[Task] ${modelLabel(runtime)} 调用失败: taskId=${taskId}, 错误: ${errorMsg}`);
          console.error(`[Task] API错误详情: status=${apiErr.response?.status}, data=${JSON.stringify(apiErr.response?.data || {})}`);
          run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', errorMsg, taskId]);
          lastError = errorMsg;
        }
      }
    }

    if (taskIds.length === 0) {
      return res.status(500).json({ error: 'API调用失败: ' + lastError });
    }

    console.log(`[Task] 图生图提交完成: ${taskIds.length}/${totalCount} 个任务, 总耗时=${Date.now() - startTime}ms`);
    res.json({
      message: '任务已提交',
      taskId: taskIds[0],
      requestId: requestIds[0],
      taskIds,
      requestIds,
      failed: totalCount - taskIds.length
    });
  } catch (err) {
    console.error(`[Task] 图生图任务创建异常: ${err.message}`, err.stack);
    res.status(500).json({ error: '创建任务失败: ' + err.message });
  }
});

// 文生视频
router.post('/text-to-video', authMiddleware, async (req, res) => {
  const startTime = Date.now();
  try {
    const { prompt, aspect_ratio, duration, guidance_scale } = req.body;
    const promptTasks = parsePromptTasks(req.body);
    console.log(`[Task] 文生视频请求 | 用户: ${req.user.username}(${req.user.id}) | 子任务: ${promptTasks.length} | 提示词: ${prompt?.slice(0, 60)}...`);

    if (promptTasks.length === 0) {
      return res.status(400).json({ error: '提示词不能为空' });
    }
    if (promptTasks.length > MAX_PROMPT_TASKS) {
      return res.status(400).json({ error: `单次最多拆分为 ${MAX_PROMPT_TASKS} 个任务` });
    }

    // 检查每日任务限制
    const limitSetting = queryOne('SELECT value FROM settings WHERE key = ?', ['max_tasks_per_user_per_day']);
    const dailyLimit = parseInt(limitSetting?.value || '100');
    const todayCount = queryOne(
      `SELECT COUNT(*) as count FROM tasks WHERE user_id = ? AND date(created_at) = date('now')`,
      [req.user.id]
    );
    if (todayCount.count + promptTasks.length > dailyLimit) {
      return res.status(429).json({ error: `今日任务已达上限(${dailyLimit}次)` });
    }

    const finalDuration = duration || '5';
    const finalAspectRatio = aspect_ratio || '16:9';
    const finalGuidanceScale = guidance_scale !== undefined ? parseFloat(guidance_scale) : 0.5;

    // 解析所选模型（视频生成仅支持 WaveSpeed 协议模型）
    let runtime;
    try {
      runtime = getModelRuntime(req.body, 'text-to-video');
    } catch (modelErr) {
      return res.status(modelErr.statusCode || 400).json({ error: modelErr.message });
    }
    if (isOpenAI(runtime) || isFlybird(runtime)) {
      return res.status(400).json({ error: `当前模型（${modelLabel(runtime)}）暂不支持视频生成，请选择 WaveSpeed 协议模型` });
    }
    console.log(`[Task] 使用模型: ${modelLabel(runtime)}`);

    // 逐个创建视频任务并提交
    const taskIds = [];
    const requestIds = [];
    let lastError = null;

    for (const taskPrompt of promptTasks) {
      const taskResult = run(
        `INSERT INTO tasks (user_id, type, prompt, aspect_ratio, duration, guidance_scale, status, model_id, model_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.user.id, 'text-to-video', taskPrompt, finalAspectRatio, finalDuration, finalGuidanceScale, 'processing', ...modelTaskFields(runtime)]
      );

      const taskId = taskResult.lastInsertRowid;
      console.log(`[Task] 视频任务记录已创建: taskId=${taskId}`);

      try {
        const apiResult = await wavespeed.textToVideo({
          prompt: taskPrompt,
          aspect_ratio: finalAspectRatio,
          duration: parseInt(finalDuration),
          guidance_scale: finalGuidanceScale
        }, wavespeedOptions(runtime));

        const requestId = apiResult.data?.id;
        console.log(`[Task] WaveSpeed API返回成功: requestId=${requestId}, 耗时=${Date.now() - startTime}ms`);
        run('UPDATE tasks SET request_id = ? WHERE id = ?', [requestId, taskId]);

        // 视频生成时间更长，使用更多轮询次数
        pollTaskResult(taskId, requestId, 180, runtime);

        taskIds.push(taskId);
        requestIds.push(requestId);
      } catch (apiErr) {
        const errorMsg = apiErr.response?.data?.message || apiErr.message;
        console.error(`[Task] WaveSpeed API调用失败: taskId=${taskId}, 错误: ${errorMsg}`);
        run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', errorMsg, taskId]);
        lastError = errorMsg;
      }
    }

    if (taskIds.length === 0) {
      return res.status(500).json({ error: 'API调用失败: ' + lastError });
    }

    res.json({
      message: '视频任务已提交',
      taskId: taskIds[0],
      requestId: requestIds[0],
      taskIds,
      requestIds,
      failed: promptTasks.length - taskIds.length
    });
  } catch (err) {
    console.error(`[Task] 文生视频任务创建异常: ${err.message}`, err.stack);
    res.status(500).json({ error: '创建任务失败: ' + err.message });
  }
});

// 图生视频
router.post('/image-to-video', authMiddleware, upload.array('images', 2), async (req, res) => {
  const startTime = Date.now();
  try {
    const { prompt, aspect_ratio, duration, guidance_scale, negative_prompt } = req.body;
    const promptTasks = parsePromptTasks(req.body);
    const files = req.files || [];
    console.log(`[Task] 图生视频请求 | 用户: ${req.user.username}(${req.user.id}) | 子任务: ${promptTasks.length} | 图片: ${files.length}张 | 提示词: ${prompt?.slice(0, 60)}...`);

    if (promptTasks.length === 0) {
      return res.status(400).json({ error: '提示词不能为空' });
    }
    if (promptTasks.length > MAX_PROMPT_TASKS) {
      return res.status(400).json({ error: `单次最多拆分为 ${MAX_PROMPT_TASKS} 个任务` });
    }

    if (files.length === 0) {
      return res.status(400).json({ error: '请上传至少一张参考图片' });
    }

    // 检查每日任务限制
    const limitSetting = queryOne('SELECT value FROM settings WHERE key = ?', ['max_tasks_per_user_per_day']);
    const dailyLimit = parseInt(limitSetting?.value || '100');
    const todayCount = queryOne(
      `SELECT COUNT(*) as count FROM tasks WHERE user_id = ? AND date(created_at) = date('now')`,
      [req.user.id]
    );
    if (todayCount.count + promptTasks.length > dailyLimit) {
      return res.status(429).json({ error: `今日任务已达上限(${dailyLimit}次)` });
    }

    const finalDuration = duration || '5';
    const finalAspectRatio = aspect_ratio || '16:9';
    const finalGuidanceScale = guidance_scale !== undefined ? parseFloat(guidance_scale) : 0.5;

    // 解析所选模型（视频生成仅支持 WaveSpeed 协议模型）
    let runtime;
    try {
      runtime = getModelRuntime(req.body, 'image-to-video');
    } catch (modelErr) {
      return res.status(modelErr.statusCode || 400).json({ error: modelErr.message });
    }
    if (isOpenAI(runtime) || isFlybird(runtime)) {
      return res.status(400).json({ error: `当前模型（${modelLabel(runtime)}）暂不支持视频生成，请选择 WaveSpeed 协议模型` });
    }
    console.log(`[Task] 使用模型: ${modelLabel(runtime)}`);

    const imageUrls = files.map(f => `/uploads/input/${f.filename}`);

    // 先上传图片到WaveSpeed CDN获取公网URL（所有子任务共用）
    let cdnUrls = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const cdnUrl = await wavespeed.uploadImage(files[i].path, wavespeedOptions(runtime));
        cdnUrls.push(cdnUrl);
      }
      console.log(`[Task] 图片上传完成: ${cdnUrls.length}张`);
    } catch (uploadErr) {
      const errorMsg = uploadErr.response?.data?.message || uploadErr.message;
      console.error(`[Task] 图片上传CDN失败: ${errorMsg}`);
      return res.status(500).json({ error: '图片上传失败: ' + errorMsg });
    }

    // 逐个创建视频任务并提交
    const taskIds = [];
    const requestIds = [];
    let lastError = null;

    for (const taskPrompt of promptTasks) {
      const taskResult = run(
        `INSERT INTO tasks (user_id, type, prompt, aspect_ratio, duration, guidance_scale, status, input_images, model_id, model_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.user.id, 'image-to-video', taskPrompt, finalAspectRatio, finalDuration, finalGuidanceScale, 'processing', JSON.stringify(imageUrls), ...modelTaskFields(runtime)]
      );

      const taskId = taskResult.lastInsertRowid;
      console.log(`[Task] 图生视频任务记录已创建: taskId=${taskId}`);

      try {
        const videoParams = {
          prompt: taskPrompt,
          image: cdnUrls[0],
          aspect_ratio: finalAspectRatio,
          duration: parseInt(finalDuration),
          guidance_scale: finalGuidanceScale
        };
        // 如果上传了两张图片，第二张作为尾帧
        if (cdnUrls.length > 1) {
          videoParams.last_image = cdnUrls[1];
        }
        if (negative_prompt) {
          videoParams.negative_prompt = negative_prompt;
        }

        const apiResult = await wavespeed.imageToVideo(videoParams, wavespeedOptions(runtime));

        const requestId = apiResult.data?.id;
        console.log(`[Task] WaveSpeed API返回成功: requestId=${requestId}, 耗时=${Date.now() - startTime}ms`);
        run('UPDATE tasks SET request_id = ? WHERE id = ?', [requestId, taskId]);

        pollTaskResult(taskId, requestId, 180, runtime);

        taskIds.push(taskId);
        requestIds.push(requestId);
      } catch (apiErr) {
        const errorMsg = apiErr.response?.data?.message || apiErr.message;
        console.error(`[Task] WaveSpeed API调用失败: taskId=${taskId}, 错误: ${errorMsg}`);
        run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', errorMsg, taskId]);
        lastError = errorMsg;
      }
    }

    if (taskIds.length === 0) {
      return res.status(500).json({ error: 'API调用失败: ' + lastError });
    }

    res.json({
      message: '视频任务已提交',
      taskId: taskIds[0],
      requestId: requestIds[0],
      taskIds,
      requestIds,
      failed: promptTasks.length - taskIds.length
    });
  } catch (err) {
    console.error(`[Task] 图生视频任务创建异常: ${err.message}`, err.stack);
    res.status(500).json({ error: '创建任务失败: ' + err.message });
  }
});

// 轮询任务结果
function pollTaskResult(taskId, requestId, maxAttemptsParam, runtime) {
  if (!requestId) {
    console.warn(`[Poll] 任务 ${taskId} 无requestId, 跳过轮询`);
    return;
  }

  const maxAttempts = maxAttemptsParam || 120;
  let attempts = 0;
  console.log(`[Poll] 开始轮询: taskId=${taskId}, requestId=${requestId}, 最大尝试=${maxAttempts}次, 间隔5秒`);

  const interval = setInterval(async () => {
    attempts++;
    console.log(`[Poll] 第 ${attempts}/${maxAttempts} 次轮询: taskId=${taskId}, requestId=${requestId}`);

    if (attempts > maxAttempts) {
      clearInterval(interval);
      console.error(`[Poll] 轮询超时: taskId=${taskId}, 已尝试 ${maxAttempts} 次`);
      run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', '任务超时', taskId]);
      return;
    }

    try {
      const result = await fetchRemoteResult(runtime, requestId, taskId);
      const remoteStatus = result.status;
      console.log(`[Poll] 轮询结果: taskId=${taskId}, 远程状态=${remoteStatus}, 进度=${result.progress ?? '-'}`);

      if (remoteStatus === 'completed') {
        const outputs = normalizeOpenAIOutputs(taskId, result.images);
        if (outputs.length === 0) {
          clearInterval(interval);
          console.error(`[Poll] 任务已完成但没有图片输出: taskId=${taskId}`);
          run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', '接口未返回图片结果', taskId]);
          return;
        }
        clearInterval(interval);
        const inferenceTime = result.inferenceTime || null;
        console.log(`[Poll] 任务完成: taskId=${taskId}, 输出图片=${outputs.length}张, 推理耗时=${inferenceTime}ms`);
        console.log(`[Poll] 输出图片URL: ${JSON.stringify(outputs)}`);
        run(
          'UPDATE tasks SET status = ?, output_images = ?, inference_time = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?',
          ['completed', JSON.stringify(outputs), inferenceTime, taskId]
        );

        // 下载输出图片到本地
        if (outputs.length > 0) {
          downloadOutputImages(taskId, outputs);
        }
      } else if (remoteStatus === 'failed') {
        clearInterval(interval);
        const errMsg = result.error || '生成失败';
        console.error(`[Poll] 任务失败: taskId=${taskId}, 错误: ${errMsg}`);
        run('UPDATE tasks SET status = ?, error = ? WHERE id = ?',
          ['failed', errMsg, taskId]);
      } else {
        console.log(`[Poll] 任务仍在处理中: taskId=${taskId}, 状态=${remoteStatus}`);
      }
    } catch (err) {
      console.error(`[Poll] 轮询异常: taskId=${taskId}, 第${attempts}次, 错误: ${err.message}`);
      // 继续轮询
    }
  }, 5000);
}

// 下载输出文件到本地（支持图片和视频）
const downloadingTasks = new Set();

async function downloadOutputImages(taskId, urls) {
  // 服务端轮询和前端 /check 可能同时触发下载，这里避免同一任务重复下载
  if (downloadingTasks.has(taskId)) {
    console.log(`[Download] 任务 ${taskId} 正在下载中，跳过重复下载`);
    return;
  }
  downloadingTasks.add(taskId);

  const axios = require('axios');
  const crypto = require('crypto');
  const outputDir = path.join(config.UPLOAD_DIR, 'output');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  // 去重：上游可能返回重复的URL
  urls = [...new Set(urls)];
  console.log(`[Download] 开始下载输出文件: taskId=${taskId}, 共${urls.length}个`);
  const localUrls = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    // 已经是本地文件（如 OpenAI 返回的 base64 已落盘），无需再下载
    if (!/^https?:\/\//i.test(url)) {
      if (!localUrls.includes(url)) localUrls.push(url);
      continue;
    }
    try {
      console.log(`[Download] 下载第 ${i + 1}/${urls.length} 个: ${url.slice(0, 100)}...`);
      const isVideo = url.includes('.mp4') || url.includes('video');
      const timeout = isVideo ? 120000 : 30000;
      const response = await axios.get(url, { responseType: 'arraybuffer', timeout });
      let ext;
      if (isVideo) {
        ext = '.mp4';
      } else if (url.endsWith('.jpg') || url.endsWith('.jpeg')) {
        ext = '.jpg';
      } else {
        ext = '.png';
      }
      // 用内容哈希命名：同一张图片重复下载时会命中同一个文件，避免出现多份重复图
      const hash = crypto.createHash('md5').update(response.data).digest('hex').slice(0, 12);
      const filename = `${taskId}-${hash}${ext}`;
      const filepath = path.join(outputDir, filename);
      if (!fs.existsSync(filepath)) fs.writeFileSync(filepath, response.data);
      const localUrl = `/uploads/output/${filename}`;
      if (!localUrls.includes(localUrl)) localUrls.push(localUrl);
      console.log(`[Download] 第 ${i + 1} 个下载成功: ${filename}, 大小=${(response.data.length / 1024).toFixed(1)}KB`);
    } catch (err) {
      console.error(`[Download] 第 ${i + 1} 个下载失败: ${err.message}, 降级使用原始URL`);
      if (!localUrls.includes(url)) localUrls.push(url);
    }
  }

  console.log(`[Download] 文件下载完成: taskId=${taskId}, 本地路径=${JSON.stringify(localUrls)}`);
  run('UPDATE tasks SET output_images = ? WHERE id = ?', [JSON.stringify(localUrls), taskId]);
  downloadingTasks.delete(taskId);
}

// 获取任务列表
router.get('/', authMiddleware, (req, res) => {
  try {
    const { page = 1, pageSize = 20, status, type } = req.query;
    const offset = (page - 1) * pageSize;

    let whereClause = 'WHERE user_id = ?';
    const params = [req.user.id];

    if (status) {
      whereClause += ' AND status = ?';
      params.push(status);
    }
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }

    const total = queryOne(`SELECT COUNT(*) as count FROM tasks ${whereClause}`, params);
    const tasks = queryAll(
      `SELECT * FROM tasks ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(pageSize), offset]
    );

    res.json({
      tasks,
      total: total.count,
      page: parseInt(page),
      pageSize: parseInt(pageSize)
    });
  } catch (err) {
    res.status(500).json({ error: '获取任务列表失败' });
  }
});

// 管理员：获取所有任务（必须在 /:id 之前，否则 all-tasks 会被当作 :id 匹配）
router.get('/all-tasks', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { page = 1, pageSize = 20, status, type, userId, search } = req.query;
    const offset = (page - 1) * pageSize;

    let whereClause = 'WHERE 1=1';
    const params = [];

    if (status) {
      whereClause += ' AND t.status = ?';
      params.push(status);
    }
    if (type) {
      whereClause += ' AND t.type = ?';
      params.push(type);
    }
    if (userId) {
      whereClause += ' AND t.user_id = ?';
      params.push(parseInt(userId));
    }
    if (search) {
      whereClause += ' AND t.prompt LIKE ?';
      params.push(`%${search}%`);
    }

    const total = queryOne(
      `SELECT COUNT(*) as count FROM tasks t ${whereClause}`,
      params
    );

    const tasks = queryAll(
      `SELECT t.*, u.username FROM tasks t LEFT JOIN users u ON t.user_id = u.id ${whereClause} ORDER BY t.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(pageSize), offset]
    );

    res.json({
      tasks,
      total: total.count,
      page: parseInt(page),
      pageSize: parseInt(pageSize)
    });
  } catch (err) {
    res.status(500).json({ error: '获取任务列表失败' });
  }
});

// 获取任务详情（管理员可查看所有任务）
router.get('/:id', authMiddleware, (req, res) => {
  try {
    let task;
    if (req.user.role === 'admin') {
      task = queryOne('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
    } else {
      task = queryOne('SELECT * FROM tasks WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    }
    if (!task) {
      return res.status(404).json({ error: '任务不存在' });
    }
    // 附加用户名（管理员查看时需要）
    if (task.user_id) {
      const user = queryOne('SELECT username FROM users WHERE id = ?', [task.user_id]);
      task.username = user?.username || '';
    }
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: '获取任务详情失败' });
  }
});

// 手动查询任务状态（管理员可查询所有任务）
router.post('/:id/check', authMiddleware, async (req, res) => {
  try {
    let task;
    if (req.user.role === 'admin') {
      task = queryOne('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
    } else {
      task = queryOne('SELECT * FROM tasks WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    }
    if (!task) {
      console.warn(`[Check] 任务不存在: id=${req.params.id}, userId=${req.user.id}`);
      return res.status(404).json({ error: '任务不存在' });
    }

    // 解析任务使用的模型（模型可能已被删除或禁用，轮询时忽略启用状态）
    let runtime = null;
    if (task.model_id) {
      try {
        runtime = resolveModelRuntime(task.model_id, null, { ignoreEnabled: true });
      } catch (e) {
        runtime = null;
      }
    }
    // OpenAI 兼容协议为同步接口，结果已在提交时写入
    if (isOpenAI(runtime)) {
      console.log(`[Check] 任务使用 OpenAI 兼容模型，直接返回当前结果: id=${task.id}`);
      return res.json(task);
    }

    if (!task.request_id) {
      console.warn(`[Check] 任务无关联API请求: id=${task.id}`);
      return res.status(400).json({ error: '任务没有关联的API请求' });
    }
    if (task.status === 'completed' || task.status === 'failed') {
      console.log(`[Check] 任务已终态: id=${task.id}, status=${task.status}`);
      return res.json(task);
    }

    console.log(`[Check] 手动查询任务状态: id=${task.id}, requestId=${task.request_id}, 当前状态=${task.status}`);
    const result = await fetchRemoteResult(runtime, task.request_id, task.id);
    const remoteStatus = result.status;
    console.log(`[Check] 远程状态: ${remoteStatus}, 协议=${modelLabel(runtime)}`);

    if (remoteStatus === 'completed') {
      const outputs = normalizeOpenAIOutputs(task.id, result.images);
      if (outputs.length === 0) {
        run('UPDATE tasks SET status = ?, error = ? WHERE id = ?', ['failed', '接口未返回图片结果', task.id]);
        return res.json(queryOne('SELECT * FROM tasks WHERE id = ?', [task.id]));
      }
      const inferenceTime = result.inferenceTime || null;
      console.log(`[Check] 任务完成: id=${task.id}, 输出=${outputs.length}张, 推理=${inferenceTime}ms`);
      run(
        'UPDATE tasks SET status = ?, output_images = ?, inference_time = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?',
        ['completed', JSON.stringify(outputs), inferenceTime, task.id]
      );
      if (outputs.length > 0) {
        await downloadOutputImages(task.id, outputs);
      }
      const updatedTask = queryOne('SELECT * FROM tasks WHERE id = ?', [task.id]);
      return res.json(updatedTask);
    } else if (remoteStatus === 'failed') {
      const errMsg = result.error || '生成失败';
      console.error(`[Check] 任务失败: id=${task.id}, 错误: ${errMsg}`);
      run('UPDATE tasks SET status = ?, error = ? WHERE id = ?',
        ['failed', errMsg, task.id]);
      const updatedTask = queryOne('SELECT * FROM tasks WHERE id = ?', [task.id]);
      return res.json(updatedTask);
    }

    console.log(`[Check] 任务仍在处理中: id=${task.id}, 远程状态=${remoteStatus}`);
    res.json(task);
  } catch (err) {
    console.error(`[Check] 查询任务状态异常: id=${req.params.id}, 错误: ${err.message}`);
    res.status(500).json({ error: '查询任务状态失败: ' + err.message });
  }
});

// 删除任务
router.delete('/:id', authMiddleware, (req, res) => {
  try {
    const task = queryOne('SELECT * FROM tasks WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!task) {
      return res.status(404).json({ error: '任务不存在' });
    }
    run('DELETE FROM tasks WHERE id = ?', [req.params.id]);
    res.json({ message: '任务已删除' });
  } catch (err) {
    res.status(500).json({ error: '删除任务失败' });
  }
});

module.exports = router;
