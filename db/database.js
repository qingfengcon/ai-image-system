const initSQL = require('./init');
const config = require('../config');
const path = require('path');
const fs = require('fs');

let db = null;

async function getDb() {
  if (db) return db;

  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();

  const dbDir = path.dirname(config.DB_PATH);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const dbPath = config.DB_PATH;
  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
    db.run(initSQL);
    // 创建默认管理员
    const bcrypt = require('bcryptjs');
    const hashedPassword = bcrypt.hashSync(config.ADMIN_PASSWORD, 10);
    db.run(`INSERT OR IGNORE INTO users (username, password, role) VALUES (?, ?, ?)`,
      [config.ADMIN_USERNAME, hashedPassword, 'admin']);
    saveDb();
  }

  return db;
}

// 数据库迁移：确保表结构最新
function migrateDb() {
  try {
    // 检查 tasks 表是否需要添加 timeout 状态或视频类型支持
    const tableInfo = queryAll("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'");
    if (tableInfo.length > 0) {
      const tableSql = tableInfo[0].sql;
      const needsTimeout = !tableSql.includes('timeout');
      const needsVideoType = !tableSql.includes('text-to-video');
      const needsDuration = !tableSql.includes('duration');

      if (needsTimeout || needsVideoType || needsDuration) {
        console.log('[Migration] 更新 tasks 表结构，添加视频类型和字段...');
        db.run(`
          CREATE TABLE tasks_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            type TEXT NOT NULL CHECK(type IN ('text-to-image', 'image-to-image', 'text-to-video', 'image-to-video')),
            prompt TEXT NOT NULL,
            aspect_ratio TEXT DEFAULT '1:1',
            resolution TEXT DEFAULT '1k',
            output_format TEXT DEFAULT 'png',
            duration TEXT DEFAULT '5',
            guidance_scale REAL DEFAULT 0.5,
            status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'processing', 'completed', 'failed', 'timeout')),
            request_id TEXT,
            input_images TEXT,
            output_images TEXT,
            error TEXT,
            inference_time INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            completed_at DATETIME,
            FOREIGN KEY (user_id) REFERENCES users(id)
          )
        `);
        db.run('INSERT INTO tasks_new (id, user_id, type, prompt, aspect_ratio, resolution, output_format, status, request_id, input_images, output_images, error, inference_time, created_at, completed_at) SELECT id, user_id, type, prompt, aspect_ratio, resolution, output_format, status, request_id, input_images, output_images, error, inference_time, created_at, completed_at FROM tasks');
        db.run('DROP TABLE tasks');
        db.run('ALTER TABLE tasks_new RENAME TO tasks');
        saveDb();
        console.log('[Migration] tasks 表结构更新完成');
      }
    }

    // 添加用户 status 字段（启用/禁用）
    try {
      const userTableInfo = queryAll("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
      if (userTableInfo.length > 0 && !userTableInfo[0].sql.includes('status')) {
        console.log('[Migration] 添加 users 表 status 字段...');
        db.run(`ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'enabled'`);
        saveDb();
        console.log('[Migration] users 表 status 字段添加完成');
      }
    } catch (e) {
      console.error('[Migration] users status 字段迁移异常:', e.message);
    }

    // 确保 license 表存在
    try {
      const licenseTable = queryAll("SELECT name FROM sqlite_master WHERE type='table' AND name='license'");
      if (licenseTable.length === 0) {
        console.log('[Migration] 创建 license 表...');
        db.run(`
          CREATE TABLE license (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            machine_id TEXT NOT NULL,
            license_key TEXT NOT NULL,
            type TEXT DEFAULT 'standard',
            expire_date TEXT,
            activated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(machine_id)
          )
        `);
        saveDb();
        console.log('[Migration] license 表创建完成');
      }
    } catch (e) {
      console.error('[Migration] license 表迁移异常:', e.message);
    }

    // 确保 providers / models 表存在（模型配置）
    try {
      db.run(`
        CREATE TABLE IF NOT EXISTS providers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          base_url TEXT NOT NULL,
          api_key TEXT DEFAULT '',
          protocol TEXT DEFAULT 'openai' CHECK(protocol IN ('openai', 'wavespeed')),
          enabled INTEGER DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.run(`
        CREATE TABLE IF NOT EXISTS models (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          provider_id INTEGER NOT NULL,
          model_key TEXT NOT NULL,
          display_name TEXT,
          category TEXT DEFAULT 'other' CHECK(category IN ('text-to-image', 'image-to-image', 'text-to-video', 'image-to-video', 'chat', 'other')),
          protocol TEXT DEFAULT 'openai' CHECK(protocol IN ('openai', 'wavespeed')),
          enabled INTEGER DEFAULT 1,
          is_custom INTEGER DEFAULT 0,
          sort_order INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(provider_id, model_key),
          FOREIGN KEY (provider_id) REFERENCES providers(id)
        )
      `);
      saveDb();
    } catch (e) {
      console.error('[Migration] providers/models 表迁移异常:', e.message);
    }

    // tasks 表增加模型相关字段
    try {
      const taskTable = queryAll("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'");
      if (taskTable.length > 0 && !taskTable[0].sql.includes('model_id')) {
        console.log('[Migration] 添加 tasks 表 model_id / model_name 字段...');
        db.run('ALTER TABLE tasks ADD COLUMN model_id INTEGER');
        db.run('ALTER TABLE tasks ADD COLUMN model_name TEXT');
        saveDb();
      }
    } catch (e) {
      console.error('[Migration] tasks 模型字段迁移异常:', e.message);
    }

    console.log('[Migration] 数据库迁移完成');
  } catch (err) {
    console.error('[Migration] 迁移失败:', err.message);
  }
}

function saveDb() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  const dbDir = path.dirname(config.DB_PATH);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  fs.writeFileSync(config.DB_PATH, buffer);
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const results = [];
  while (stmt.step()) {
    results.push(stmt.getAsObject());
  }
  stmt.free();
  return results;
}

function queryOne(sql, params = []) {
  const results = queryAll(sql, params);
  return results.length > 0 ? results[0] : null;
}

function run(sql, params = []) {
  db.run(sql, params);
  // sql.js 不直接暴露 lastInsertRowid，通过查询获取
  let lastId = null;
  try {
    const stmt = db.prepare('SELECT last_insert_rowid() as id');
    if (stmt.step()) {
      lastId = stmt.getAsObject().id;
    }
    stmt.free();
  } catch {}
  saveDb();
  return {
    lastInsertRowid: lastId
  };
}

module.exports = { getDb, saveDb, queryAll, queryOne, run, migrateDb };
