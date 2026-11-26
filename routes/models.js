const express = require('express');
const { queryAll, queryOne, run } = require('../db/database');
const { authMiddleware, adminMiddleware } = require('../middleware/auth');
const { classifyModel, normalizeBaseUrl, detectProtocol, fetchProviderModels } = require('../services/modelRegistry');

const router = express.Router();

const CATEGORIES = ['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video', 'chat', 'other'];
const PROTOCOLS = ['openai', 'wavespeed', 'flybird'];

function parseId(value) {
  const id = parseInt(value, 10);
  return Number.isFinite(id) ? id : null;
}

// 选择调用协议：优先取用户填写值，再按平台地址自动识别
// （FlyBird 使用自有图像接口，配成 OpenAI 兼容会导致 404）
function pickProtocol(value, baseUrl, fallback = 'openai') {
  const raw = PROTOCOLS.includes(value) ? value : fallback;
  return detectProtocol(raw, baseUrl);
}

// 前台可用模型（已启用模型 + 已启用平台）
router.get('/available', authMiddleware, (req, res) => {
  try {
    const models = queryAll(
      `SELECT m.id, m.model_key, m.display_name, m.category, m.protocol, p.name AS provider_name
       FROM models m JOIN providers p ON m.provider_id = p.id
       WHERE m.enabled = 1 AND p.enabled = 1 AND m.category IN ('text-to-image', 'image-to-image', 'text-to-video', 'image-to-video')
       ORDER BY m.sort_order ASC, m.id ASC`
    );
    res.json(models);
  } catch (err) {
    console.error(`[Models] 获取可用模型失败: ${err.message}`);
    res.status(500).json({ error: '获取可用模型失败' });
  }
});

// ===== 后台管理 =====

// 供应商列表
router.get('/providers', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const providers = queryAll(
      `SELECT p.*, (SELECT COUNT(*) FROM models m WHERE m.provider_id = p.id) AS model_count
       FROM providers p ORDER BY p.id ASC`
    );
    res.json(providers);
  } catch (err) {
    console.error(`[Models] 获取供应商失败: ${err.message}`);
    res.status(500).json({ error: '获取供应商失败' });
  }
});

// 新增供应商
router.post('/providers', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const baseUrl = normalizeBaseUrl(req.body.base_url);
    const apiKey = String(req.body.api_key || '').trim();
    const protocol = pickProtocol(req.body.protocol, baseUrl);
    if (!name || !baseUrl) return res.status(400).json({ error: '请填写供应商名称和 Base URL' });

    run('INSERT INTO providers (name, base_url, api_key, protocol, enabled) VALUES (?, ?, ?, ?, 1)',
      [name, baseUrl, apiKey, protocol]);
    const provider = queryOne('SELECT * FROM providers WHERE name = ? ORDER BY id DESC LIMIT 1', [name]);
    console.log(`[Models] 新增供应商: ${name} (${baseUrl})`);
    res.json(provider);
  } catch (err) {
    console.error(`[Models] 新增供应商失败: ${err.message}`);
    res.status(500).json({ error: '新增供应商失败' });
  }
});

// 更新供应商
router.put('/providers/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const id = parseId(req.params.id);
    const provider = id ? queryOne('SELECT * FROM providers WHERE id = ?', [id]) : null;
    if (!provider) return res.status(404).json({ error: '供应商不存在' });

    const name = req.body.name !== undefined ? String(req.body.name).trim() : provider.name;
    const baseUrl = req.body.base_url !== undefined ? normalizeBaseUrl(req.body.base_url) : provider.base_url;
    const apiKey = req.body.api_key !== undefined ? String(req.body.api_key).trim() : provider.api_key;
    const protocol = pickProtocol(req.body.protocol, baseUrl, provider.protocol);
    const enabled = req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : provider.enabled;
    if (!name || !baseUrl) return res.status(400).json({ error: '供应商名称和 Base URL 不能为空' });

    run('UPDATE providers SET name = ?, base_url = ?, api_key = ?, protocol = ?, enabled = ? WHERE id = ?',
      [name, baseUrl, apiKey, protocol, enabled, id]);
    // 平台协议变化时同步其下模型，避免模型仍按旧的 OpenAI 图片协议调用
    if (protocol !== provider.protocol) {
      run(`UPDATE models SET protocol = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_id = ? AND is_custom = 0`,
        [protocol, id]);
      console.log(`[Models] 供应商 #${id} 协议调整为 ${protocol}，已同步非自定义模型`);
    }
    res.json(queryOne('SELECT * FROM providers WHERE id = ?', [id]));
  } catch (err) {
    console.error(`[Models] 更新供应商失败: ${err.message}`);
    res.status(500).json({ error: '更新供应商失败' });
  }
});

// 删除供应商（同时删除其模型）
router.delete('/providers/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id || !queryOne('SELECT id FROM providers WHERE id = ?', [id])) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    run('DELETE FROM models WHERE provider_id = ?', [id]);
    run('DELETE FROM providers WHERE id = ?', [id]);
    console.log(`[Models] 已删除供应商 #${id} 及其模型`);
    res.json({ message: '供应商已删除' });
  } catch (err) {
    console.error(`[Models] 删除供应商失败: ${err.message}`);
    res.status(500).json({ error: '删除供应商失败' });
  }
});

// 一键拉取平台模型并自动分类
router.post('/providers/:id/fetch', authMiddleware, adminMiddleware, async (req, res) => {
  const id = parseId(req.params.id);
  try {
    const provider = id ? queryOne('SELECT * FROM providers WHERE id = ?', [id]) : null;
    if (!provider) return res.status(404).json({ error: '供应商不存在' });

    const modelKeys = await fetchProviderModels(provider);
    if (modelKeys.length === 0) {
      return res.status(400).json({ error: '未拉取到模型，请检查 Base URL 与 API Key 是否正确' });
    }

    const existing = queryAll('SELECT model_key FROM models WHERE provider_id = ?', [id]);
    const existingKeys = new Set(existing.map(m => m.model_key));
    const protocol = detectProtocol(provider.protocol, provider.base_url);

    let added = 0;
    for (const key of modelKeys) {
      if (existingKeys.has(key)) continue;
      const category = classifyModel(key);
      run('INSERT INTO models (provider_id, model_key, display_name, category, protocol, enabled) VALUES (?, ?, ?, ?, ?, 1)',
        [id, key, key, category, protocol]);
      existingKeys.add(key);
      added++;
    }

    console.log(`[Models] 供应商 ${provider.name} 拉取完成: 共 ${modelKeys.length} 个，新增 ${added} 个`);
    res.json({ total: modelKeys.length, added, skipped: modelKeys.length - added });
  } catch (err) {
    const status = err.response?.status;
    const detail = err.response?.data?.error?.message || err.response?.data?.message || err.message;
    console.error(`[Models] 拉取模型失败: HTTP ${status || '-'} ${detail}`);
    res.status(500).json({ error: `拉取模型失败: ${detail || '请检查平台地址与密钥'}` });
  }
});

// 全部模型（后台管理）
router.get('/all', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const models = queryAll(
      `SELECT m.*, p.name AS provider_name FROM models m
       JOIN providers p ON m.provider_id = p.id
       ORDER BY m.provider_id ASC, m.category ASC, m.id ASC`
    );
    res.json(models);
  } catch (err) {
    console.error(`[Models] 获取模型列表失败: ${err.message}`);
    res.status(500).json({ error: '获取模型列表失败' });
  }
});

// 手动添加模型
router.post('/', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const providerId = parseId(req.body.provider_id);
    const provider = providerId ? queryOne('SELECT * FROM providers WHERE id = ?', [providerId]) : null;
    if (!provider) return res.status(400).json({ error: '请选择供应商' });

    const modelKey = String(req.body.model_key || '').trim();
    if (!modelKey) return res.status(400).json({ error: '请填写模型 ID' });
    if (queryOne('SELECT id FROM models WHERE provider_id = ? AND model_key = ?', [providerId, modelKey])) {
      return res.status(400).json({ error: '该模型已存在' });
    }

    const category = CATEGORIES.includes(req.body.category) ? req.body.category : classifyModel(modelKey);
    const protocol = pickProtocol(req.body.protocol, provider.base_url, provider.protocol);
    const displayName = String(req.body.display_name || modelKey).trim();

    run('INSERT INTO models (provider_id, model_key, display_name, category, protocol, enabled, is_custom) VALUES (?, ?, ?, ?, ?, 1, 1)',
      [providerId, modelKey, displayName, category, protocol]);
    res.json({ message: '模型已添加' });
  } catch (err) {
    console.error(`[Models] 添加模型失败: ${err.message}`);
    res.status(500).json({ error: '添加模型失败' });
  }
});

// 更新模型（启用/禁用、名称、分类、协议）
router.put('/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const id = parseId(req.params.id);
    const model = id ? queryOne('SELECT * FROM models WHERE id = ?', [id]) : null;
    if (!model) return res.status(404).json({ error: '模型不存在' });

    const displayName = req.body.display_name !== undefined ? String(req.body.display_name).trim() : model.display_name;
    const category = CATEGORIES.includes(req.body.category) ? req.body.category : model.category;
    const provider = queryOne('SELECT * FROM providers WHERE id = ?', [model.provider_id]);
    const protocol = pickProtocol(req.body.protocol, provider?.base_url, model.protocol);
    const enabled = req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : model.enabled;

    run(`UPDATE models SET display_name = ?, category = ?, protocol = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [displayName || model.model_key, category, protocol, enabled, id]);
    res.json(queryOne('SELECT * FROM models WHERE id = ?', [id]));
  } catch (err) {
    console.error(`[Models] 更新模型失败: ${err.message}`);
    res.status(500).json({ error: '更新模型失败' });
  }
});

// 删除模型
router.delete('/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id || !queryOne('SELECT id FROM models WHERE id = ?', [id])) {
      return res.status(404).json({ error: '模型不存在' });
    }
    run('DELETE FROM models WHERE id = ?', [id]);
    res.json({ message: '模型已删除' });
  } catch (err) {
    console.error(`[Models] 删除模型失败: ${err.message}`);
    res.status(500).json({ error: '删除模型失败' });
  }
});

module.exports = router;