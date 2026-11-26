const initSQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  role TEXT DEFAULT 'user' CHECK(role IN ('admin', 'user')),
  status TEXT DEFAULT 'enabled' CHECK(status IN ('enabled', 'disabled')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tasks (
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
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO settings (key, value) VALUES ('wavespeed_api_key', '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_resolution', '1k');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_aspect_ratio', '1:1');
INSERT OR IGNORE INTO settings (key, value) VALUES ('default_output_format', 'png');
INSERT OR IGNORE INTO settings (key, value) VALUES ('max_tasks_per_user_per_day', '100');
INSERT OR IGNORE INTO settings (key, value) VALUES ('system_name', 'AI图片处理系统');

CREATE TABLE IF NOT EXISTS providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT DEFAULT '',
  protocol TEXT DEFAULT 'openai' CHECK(protocol IN ('openai', 'wavespeed', 'flybird')),
  enabled INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL,
  model_key TEXT NOT NULL,
  display_name TEXT,
  category TEXT DEFAULT 'other' CHECK(category IN ('text-to-image', 'image-to-image', 'text-to-video', 'image-to-video', 'chat', 'other')),
  protocol TEXT DEFAULT 'openai' CHECK(protocol IN ('openai', 'wavespeed', 'flybird')),
  enabled INTEGER DEFAULT 1,
  is_custom INTEGER DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider_id, model_key),
  FOREIGN KEY (provider_id) REFERENCES providers(id)
);

CREATE TABLE IF NOT EXISTS license (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id TEXT NOT NULL,
  license_key TEXT NOT NULL,
  type TEXT DEFAULT 'standard',
  expire_date TEXT,
  activated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(machine_id)
);
`;

module.exports = initSQL;
