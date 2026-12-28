-- =========================================================================
-- 58zy.vip 商业全栈系统 - Cloudflare D1 云数据库建表脚本
-- 支持：中/英/日/韩四语、多模型轮询密钥池、11种推送、2小时防刷限流、永久防丢配置
-- =========================================================================

-- 1. 网站全局设置表
-- 说明：这里面存着「修改后的管理员密码、Turnstile验证密钥、邮件Reply-To、4语公告」
-- 因为存在数据库里，无论以后代码怎么重新部署，这些配置永远不会丢失！
CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,              -- 设置项名称（如 admin_pass_hash / turnstile_config / llm_strategy / announcement）
  value TEXT NOT NULL,               -- 设置内容（JSON 格式）
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. 多语言药材/产品表（支持 中 zh / 英 en / 日 ja / 韩 ko 四国语言）
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,         -- 独立网址路径（如 minxian-danggui，利于 Google/百度/AI 收录）
  category TEXT DEFAULT 'root',      -- 分类：root(原药材) / slice(无硫切片) / export(切丁打粉出口)
  latin_name TEXT DEFAULT '',        -- 植物拉丁学名（国际买家核对用，如 Angelica sinensis）
  image_url TEXT DEFAULT '',         -- 产品图片链接（留空时前台自动显示高颜值产地占位框）
  moq TEXT DEFAULT '50kg',           -- 起订量
  sort_order INTEGER DEFAULT 0,      -- 排序权重（数字越大越靠前）
  is_published INTEGER DEFAULT 1,    -- 1=上架展示，0=隐藏下架
  -- 多语言 JSON：同时存放 zh / en / ja / ko 的名称、产区、规格等级、SEO标题描述
  i18n_json TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 3. 第三方检测报告 / COA 证书表
CREATE TABLE IF NOT EXISTS coa_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no TEXT NOT NULL,            -- 批次号（如 BATCH-GS-202612）
  product_slug TEXT DEFAULT '',      -- 关联的药材 slug
  file_url TEXT DEFAULT '',          -- 扫描件图片或 PDF 链接（选填）
  i18n_json TEXT NOT NULL,           -- 四语种检验项目与实测结果 JSON
  is_published INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 4. 客户询盘表（每一条留言永久入库，支持导出 Excel）
CREATE TABLE IF NOT EXISTS inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lang TEXT DEFAULT 'zh',            -- 客户提交时使用的语言（zh/en/ja/ko，决定回执邮件用什么语言）
  buyer_role TEXT DEFAULT '',        -- 采购身份（药企/电商/外贸等）
  customer_name TEXT NOT NULL,       -- 客户称呼/公司名
  customer_email TEXT DEFAULT '',    -- 客户邮箱（填了就会自动收到对应语种的回执邮件）
  customer_phone TEXT DEFAULT '',    -- 客户手机/微信/WhatsApp
  products_selected TEXT DEFAULT '', -- 勾选的药材品种清单
  process_form TEXT DEFAULT '',      -- 需求形态（原药/切片/打粉/寄样）
  message TEXT DEFAULT '',           -- 补充需求备注
  utm_source TEXT DEFAULT 'direct',  -- 来源归因（如 google / baidu / direct）
  ip_address TEXT DEFAULT '',        -- 访客IP
  status TEXT DEFAULT 'new',         -- 跟进状态：new / following / won / invalid
  admin_note TEXT DEFAULT '',        -- 管理员跟进记录
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 5. 消息通知渠道表（11种推送 + 客户自动回执，全在后台可视化增删）
CREATE TABLE IF NOT EXISTS notify_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,                -- 备注名称（如："老板PushPlus微信"、"Resend客户回执"）
  -- 支持类型：
  -- pushplus | serverchan | dingtalk | wecom | feishu | discord | telegram | bark
  -- email_resend | customer_email | sms_webhook | customer_sms | custom_json
  channel_type TEXT NOT NULL,
  -- 专属配置 JSON（包含 Token/Webhook/Secret，邮件还包含 from_email 和 reply_to）
  config_json TEXT NOT NULL,
  is_enabled INTEGER DEFAULT 1,      -- 1=启用，0=停用
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 6. 通知发送日志表（每一次发送成功或报错原因都记下来，后台一眼排查）
CREATE TABLE IF NOT EXISTS notify_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inquiry_id INTEGER DEFAULT 0,      -- 关联的询盘编号（0 代表后台点击“测试发送”）
  channel_name TEXT NOT NULL,
  target_role TEXT DEFAULT 'admin',  -- admin(管理员) 或 customer(客户回执)
  status TEXT NOT NULL,              -- success 或 failed
  response_text TEXT DEFAULT '',     -- 对方接口返回的原始状态或报错信息
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 7. 国内外大模型 API 密钥池表（支持“单平台填多个模型轮询”+“跨平台自动兜底”）
CREATE TABLE IF NOT EXISTS llm_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,                -- 备注名（如："1号-智谱免费"、"2号-Gemini备用"）
  -- 协议类型：openai_compatible（绝大部分国内外模型）或 gemini_native（Google Gemini 原生）
  provider_type TEXT DEFAULT 'openai_compatible',
  base_url TEXT NOT NULL,            -- 接口地址
  api_key TEXT NOT NULL,             -- API 密钥
  -- 模型列表（支持逗号隔开填多个模型！例如：gemini-2.5-flash, gemini-2.5-flash-lite）
  -- 第1个模型报错或限流时，自动切换同一账户下的第2个模型，全失败再切下一个平台！
  models_csv TEXT NOT NULL,
  priority INTEGER DEFAULT 10,       -- 优先级（数字越小越优先）
  is_enabled INTEGER DEFAULT 1,      -- 1=启用，0=停用
  last_error TEXT DEFAULT '',        -- 最近一次报错记录（正常则为空）
  success_count INTEGER DEFAULT 0,   -- 累计成功次数（方便在后台看哪个免费接口最稳）
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 8. 访客防刷限流计数表（2小时滑动窗口，保护你的 Resend 免费邮件和大模型额度）
CREATE TABLE IF NOT EXISTS rate_limits (
  rl_key TEXT PRIMARY KEY,           -- 限制键（例如 chat:1.2.3.4 或 inquiry:1.2.3.4）
  req_count INTEGER DEFAULT 0,       -- 当前窗口请求次数
  reset_at INTEGER NOT NULL          -- 过期时间戳（毫秒）
);

-- 性能优化索引（减少 D1 免费版读取行数消耗）
CREATE INDEX IF NOT EXISTS idx_products_slug ON products(slug);
CREATE INDEX IF NOT EXISTS idx_inquiries_created ON inquiries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_priority ON llm_providers(is_enabled, priority ASC);
CREATE INDEX IF NOT EXISTS idx_logs_created ON notify_logs(created_at DESC);

————————————————————————————

实际在Cloudflare后台D1数据库控制台部署用以下内容
————————————————————————————

CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, category TEXT DEFAULT 'root', latin_name TEXT DEFAULT '', image_url TEXT DEFAULT '', moq TEXT DEFAULT '50kg', sort_order INTEGER DEFAULT 0, is_published INTEGER DEFAULT 1, i18n_json TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS coa_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_no TEXT NOT NULL, product_slug TEXT DEFAULT '', file_url TEXT DEFAULT '', i18n_json TEXT NOT NULL, is_published INTEGER DEFAULT 1, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY AUTOINCREMENT, lang TEXT DEFAULT 'zh', buyer_role TEXT DEFAULT '', customer_name TEXT NOT NULL, customer_email TEXT DEFAULT '', customer_phone TEXT DEFAULT '', products_selected TEXT DEFAULT '', process_form TEXT DEFAULT '', message TEXT DEFAULT '', utm_source TEXT DEFAULT 'direct', ip_address TEXT DEFAULT '', status TEXT DEFAULT 'new', admin_note TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS notify_channels (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, channel_type TEXT NOT NULL, config_json TEXT NOT NULL, is_enabled INTEGER DEFAULT 1, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS notify_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, inquiry_id INTEGER DEFAULT 0, channel_name TEXT NOT NULL, target_role TEXT DEFAULT 'admin', status TEXT NOT NULL, response_text TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS llm_providers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, provider_type TEXT DEFAULT 'openai_compatible', base_url TEXT NOT NULL, api_key TEXT NOT NULL, models_csv TEXT NOT NULL, priority INTEGER DEFAULT 10, is_enabled INTEGER DEFAULT 1, last_error TEXT DEFAULT '', success_count INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS rate_limits (rl_key TEXT PRIMARY KEY, req_count INTEGER DEFAULT 0, reset_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_products_slug ON products(slug);
CREATE INDEX IF NOT EXISTS idx_inquiries_created ON inquiries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_priority ON llm_providers(is_enabled, priority ASC);
CREATE INDEX IF NOT EXISTS idx_logs_created ON notify_logs(created_at DESC);
