require('dotenv').config();

module.exports = {
  PORT: process.env.PORT || 3000,
  JWT_SECRET: process.env.JWT_SECRET || 'ai-image-system-secret-key-2024',
  WAVESPEED_API_KEY: process.env.WAVESPEED_API_KEY || '',
  // 系统默认仍走 WaveSpeed；如需指向自建网关/镜像地址可通过环境变量覆盖
  WAVESPEED_BASE_URL: process.env.WAVESPEED_BASE_URL || 'https://api.wavespeed.ai/api/v3',
  // FlyBird 平台（图像模型聚合）：优先使用「模型管理」中配置的密钥，这里仅作系统级兜底
  FLYBIRD_API_KEY: process.env.FLYBIRD_API_KEY || '',
  FLYBIRD_BASE_URL: process.env.FLYBIRD_BASE_URL || 'https://api.flybird-ai.com/api',
  DB_PATH: process.env.DB_PATH || './data/database.sqlite',
  UPLOAD_DIR: './uploads',
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'admin123'
};
