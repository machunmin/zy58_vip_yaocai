/**
 * ============================================================================
 * yaocai.58zy.vip / 58zy.vip 全栈商业系统 - Cloudflare Worker 后端主引擎 (v2.2)
 * ============================================================================
 * 新增升级：
 * 1. 管理员询盘推送自动附带【一键拨号 / WhatsApp直聊 / 邮件直回】快捷链接
 * 2. 管理员询盘推送自动附带【AI 中文大意翻译 + 意向评估 + 可复制回复草稿】
 * （保留 v2.1 全部功能：CF变量优先/D1回退、4层AI兜底、剔除<think>、多轮对话、2小时鉴权与防刷）
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. SEO 与 AI 爬虫文件
    if (path === '/robots.txt') return handleRobotsTxt(url);
    if (path === '/sitemap.xml') return handleSitemapXml(env, url);
    if (path === '/llms.txt') return handleLlmsTxt(env, url);

    // 2. 前台公开 API
    if (path === '/api/public/bootstrap' && request.method === 'GET') {
      return handlePublicBootstrap(request, env);
    }
    if (path === '/api/public/verify-turnstile' && request.method === 'POST') {
      return handleVerifyTurnstileEndpoint(request, env);
    }
    if (path === '/api/public/inquiry' && request.method === 'POST') {
      return handleInquirySubmit(request, env, ctx);
    }
    if (path === '/api/public/ai-chat' && request.method === 'POST') {
      return handlePublicAIChat(request, env, ctx);
    }

    // 3. 管理员后台 API（2 小时滑动续期校验）
    if (path.startsWith('/api/admin/')) {
      if (path === '/api/admin/login' && request.method === 'POST') {
        return handleAdminLogin(request, env);
      }

      const renewedToken = await verifyAndRenewAdminToken(request, env);
      if (!renewedToken) {
        return jsonResp({ ok: false, error: '登录已过期（超过2小时未操作），请重新登录' }, 401);
      }

      let res;
      if (path === '/api/admin/dashboard') res = await handleAdminDashboard(env);
      else if (path === '/api/admin/change-password' && request.method === 'POST') res = await handleChangePassword(request, env);
      else if (path === '/api/admin/channels' && request.method === 'POST') res = await handleSaveChannel(request, env);
      else if (path === '/api/admin/channels/delete' && request.method === 'POST') res = await handleDeleteById(request, env, 'notify_channels');
      else if (path === '/api/admin/test-notify' && request.method === 'POST') res = await handleTestNotify(request, env);
      else if (path === '/api/admin/test-env-channel' && request.method === 'POST') res = await handleTestEnvChannel(request, env);
      else if (path === '/api/admin/resend-inquiry' && request.method === 'POST') res = await handleResendInquiry(request, env);
      else if (path === '/api/admin/llms' && request.method === 'POST') res = await handleSaveLLM(request, env);
      else if (path === '/api/admin/llms/delete' && request.method === 'POST') res = await handleDeleteById(request, env, 'llm_providers');
      else if (path === '/api/admin/test-llm' && request.method === 'POST') res = await handleTestLLM(env);
      else if (path === '/api/admin/detect-models' && request.method === 'POST') res = await handleDetectModels(request);
      else if (path === '/api/admin/ai-translate' && request.method === 'POST') res = await handleAdminAITranslate(request, env);
      else if (path === '/api/admin/products' && request.method === 'POST') res = await handleSaveProduct(request, env);
      else if (path === '/api/admin/products/delete' && request.method === 'POST') res = await handleDeleteById(request, env, 'products');
      else if (path === '/api/admin/coas' && request.method === 'POST') res = await handleSaveCOA(request, env);
      else if (path === '/api/admin/coas/delete' && request.method === 'POST') res = await handleDeleteById(request, env, 'coa_reports');
      else if (path === '/api/admin/inquiries/update' && request.method === 'POST') res = await handleUpdateInquiry(request, env);
      else if (path === '/api/admin/inquiries/delete' && request.method === 'POST') res = await handleDeleteById(request, env, 'inquiries');
      else if (path === '/api/admin/settings' && request.method === 'POST') res = await handleSaveSettings(request, env);
      else res = jsonResp({ ok: false, error: '未知接口' }, 404);

      const newHeaders = new Headers(res.headers);
      newHeaders.set('X-Renewed-Token', renewedToken);
      return new Response(res.body, { status: res.status, headers: newHeaders });
    }

    // 4. 独立药材 SEO 详情网址（/herbs/minxian-danggui）
    if (path.startsWith('/herbs/')) {
      return handleHerbSeoPage(request, env, path.replace(/^\/herbs\//, '').replace(/\/$/, ''));
    }

    // 5. 静态文件与友好 404 兜底
    const assetRes = await env.ASSETS.fetch(request);
    if (assetRes.status === 404 && !path.includes('.')) {
      return new Response(
        `<!DOCTYPE html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>页面未找到 - 58zy.vip</title><body style="font-family:sans-serif;text-align:center;padding:60px 20px;color:#333;"><h2>404 - 页面未找到 / Page Not Found</h2><p style="color:#666;margin:16px 0;">您访问的页面不存在或已移动</p><a href="/" style="display:inline-block;padding:12px 24px;background:#065f46;color:#fff;text-decoration:none;border-radius:10px;font-weight:bold;">返回首页 / Back Home</a></body></html>`,
        { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }
    return assetRes;
  }
};


// ============================================================================
// 模块 A：鉴权中心（Cloudflare 变量优先，留空启用 D1 后台数据）
// ============================================================================
function envStr(env, key) {
  return typeof env[key] === 'string' ? env[key].trim() : '';
}

async function getAuthSecret(env) {
  return envStr(env, 'JWT_SECRET') || (envStr(env, 'ADMIN_PASSWORD') || '58zyAdmin2026!') + '_zy58_salt_v21';
}

async function handleAdminLogin(request, env) {
  const { password } = await request.json();
  const envPass = envStr(env, 'ADMIN_PASSWORD');
  let passed = false;

  if (envPass) {
    passed = (password === envPass);
  } else {
    const savedHash = await getSetting(env, 'admin_password_hash', '');
    if (savedHash) {
      passed = ((await sha256Hex(password || '')) === savedHash);
    } else {
      passed = (password === '58zyAdmin2026!');
    }
  }

  if (!passed) return jsonResp({ ok: false, error: '管理密码错误' }, 401);
  const token = await signTimedToken(await getAuthSecret(env), 'admin', 2 * 3600 * 1000);
  return jsonResp({ ok: true, token });
}

async function verifyAndRenewAdminToken(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const secret = await getAuthSecret(env);
  const payload = await verifyTimedToken(secret, token);
  if (!payload || payload.role !== 'admin') return null;
  return await signTimedToken(secret, 'admin', 2 * 3600 * 1000);
}

async function handleChangePassword(request, env) {
  if (envStr(env, 'ADMIN_PASSWORD')) {
    return jsonResp({ ok: false, error: '当前已由 Cloudflare 变量 ADMIN_PASSWORD 优先接管，请去 Cloudflare 后台修改，或将该变量清空后再在此修改。' }, 400);
  }
  const { new_password } = await request.json();
  if (!new_password || new_password.length < 6) {
    return jsonResp({ ok: false, error: '新密码至少需要 6 位字符' }, 400);
  }
  await saveSetting(env, 'admin_password_hash', await sha256Hex(new_password));
  return jsonResp({ ok: true });
}

async function getEffectiveTurnstile(env) {
  const d1Cfg = await getSettingJson(env, 'turnstile_config', { site_key: '', secret_key: '' });
  return {
    site_key: envStr(env, 'TURNSTILE_SITE_KEY') || (d1Cfg.site_key || '').trim(),
    secret_key: envStr(env, 'TURNSTILE_SECRET_KEY') || (d1Cfg.secret_key || '').trim()
  };
}

async function ensureVisitorHuman(request, env, turnstileToken) {
  const tsCfg = await getEffectiveTurnstile(env);
  if (!tsCfg.secret_key || !tsCfg.site_key) {
    return { ok: true, visitor_pass: '' };
  }

  const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
  const secret = await getAuthSecret(env);
  const existingPass = request.headers.get('X-Visitor-Pass') || '';

  if (existingPass) {
    const parsed = await verifyTimedToken(secret, existingPass);
    if (parsed && parsed.role === 'visitor' && parsed.ip === clientIP) {
      return { ok: true, visitor_pass: existingPass };
    }
  }

  if (!turnstileToken) {
    return { ok: false, need_turnstile: true, error: '请先完成下方安全验证（通过后 2 小时内免重复验证）' };
  }

  const form = new FormData();
  form.append('secret', tsCfg.secret_key);
  form.append('response', turnstileToken);
  form.append('remoteip', clientIP);

  const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const verifyData = await verifyRes.json();
  if (!verifyData.success) {
    return { ok: false, need_turnstile: true, error: '人机验证未通过或已过期，请重新勾选验证' };
  }

  const newPass = await signTimedToken(secret, 'visitor', 2 * 3600 * 1000, clientIP);
  return { ok: true, visitor_pass: newPass };
}

async function handleVerifyTurnstileEndpoint(request, env) {
  const body = await request.json();
  const check = await ensureVisitorHuman(request, env, body.turnstile_token);
  if (!check.ok) return jsonResp(check, 403);
  return jsonResp({ ok: true, visitor_pass: check.visitor_pass });
}

async function checkRateLimit(env, bucket, ip, maxCount, windowMs = 2 * 3600 * 1000, ctx = null) {
  const key = `${bucket}:${ip}`;
  const now = Date.now();

  if (ctx && Math.random() < 0.08) {
    ctx.waitUntil(env.DB.prepare(`DELETE FROM rate_limits WHERE reset_at < ?`).bind(now).run().catch(() => {}));
  }

  const row = await env.DB.prepare(`SELECT req_count, reset_at FROM rate_limits WHERE rl_key = ?`).bind(key).first();
  if (!row || row.reset_at < now) {
    await env.DB.prepare(
      `INSERT INTO rate_limits (rl_key, req_count, reset_at) VALUES (?, 1, ?) ON CONFLICT(rl_key) DO UPDATE SET req_count=1, reset_at=excluded.reset_at`
    ).bind(key, now + windowMs).run();
    return true;
  }
  if (row.req_count >= maxCount) return false;
  await env.DB.prepare(`UPDATE rate_limits SET req_count = req_count + 1 WHERE rl_key = ?`).bind(key).run();
  return true;
}


// ============================================================================
// 模块 B：通知通道汇总 + 【新升级】一键直连链接 & AI 翻译回复草稿
// ============================================================================
function buildEnvChannels(env) {
  const list = [];
  if (envStr(env, 'PUSHPLUS_TOKEN')) list.push({ name: '[CF变量] PushPlus微信', channel_type: 'pushplus', config: { token: envStr(env, 'PUSHPLUS_TOKEN') } });
  if (envStr(env, 'SERVERCHAN_KEY')) list.push({ name: '[CF变量] Server酱微信', channel_type: 'serverchan', config: { sendkey: envStr(env, 'SERVERCHAN_KEY') } });
  if (envStr(env, 'DINGTALK_WEBHOOK')) list.push({ name: '[CF变量] 钉钉群机器人', channel_type: 'dingtalk', config: { webhook: envStr(env, 'DINGTALK_WEBHOOK'), secret: envStr(env, 'DINGTALK_SECRET') } });
  if (envStr(env, 'WECOM_WEBHOOK')) list.push({ name: '[CF变量] 企业微信机器人', channel_type: 'wecom', config: { webhook: envStr(env, 'WECOM_WEBHOOK') } });
  if (envStr(env, 'FEISHU_WEBHOOK')) list.push({ name: '[CF变量] 飞书机器人', channel_type: 'feishu', config: { webhook: envStr(env, 'FEISHU_WEBHOOK'), secret: envStr(env, 'FEISHU_SECRET') } });
  if (envStr(env, 'DISCORD_WEBHOOK')) list.push({ name: '[CF变量] Discord', channel_type: 'discord', config: { webhook: envStr(env, 'DISCORD_WEBHOOK') } });
  if (envStr(env, 'TELEGRAM_BOT_TOKEN') && envStr(env, 'TELEGRAM_CHAT_ID')) {
    list.push({ name: '[CF变量] Telegram Bot', channel_type: 'telegram', config: { bot_token: envStr(env, 'TELEGRAM_BOT_TOKEN'), chat_id: envStr(env, 'TELEGRAM_CHAT_ID') } });
  }
  if (envStr(env, 'BARK_DEVICE_KEY')) {
    list.push({ name: '[CF变量] Bark苹果推送', channel_type: 'bark', config: { device_key: envStr(env, 'BARK_DEVICE_KEY'), server_url: envStr(env, 'BARK_SERVER_URL') || 'https://api.day.app' } });
  }
  if (envStr(env, 'ADMIN_SMS_WEBHOOK')) {
    list.push({ name: '[CF变量] 管理员短信网关', channel_type: 'sms_webhook', config: { webhook: envStr(env, 'ADMIN_SMS_WEBHOOK') } });
  }
  if (envStr(env, 'CUSTOMER_SMS_WEBHOOK')) {
    list.push({ name: '[CF变量] 客户回执短信网关', channel_type: 'customer_sms', config: { webhook: envStr(env, 'CUSTOMER_SMS_WEBHOOK') } });
  }
  if (envStr(env, 'CUSTOM_WEBHOOK_URL')) {
    list.push({ name: '[CF变量] 自定义JSON推送', channel_type: 'custom_json', config: { webhook: envStr(env, 'CUSTOM_WEBHOOK_URL') } });
  }
  if (envStr(env, 'RESEND_API_KEY')) {
    const fromEmail = envStr(env, 'MAIL_FROM') || '58zy.vip <sales@mail.58zy.vip>';
    const replyTo = envStr(env, 'MAIL_REPLY_TO');
    if (envStr(env, 'ADMIN_NOTIFY_EMAIL')) {
      list.push({
        name: '[CF变量] Resend管理员邮箱', channel_type: 'email_resend',
        config: { api_key: envStr(env, 'RESEND_API_KEY'), from_email: fromEmail, to_email: envStr(env, 'ADMIN_NOTIFY_EMAIL'), reply_to: replyTo }
      });
    }
    if (envStr(env, 'ENABLE_CUSTOMER_EMAIL_REPLY') !== 'false') {
      list.push({
        name: '[CF变量] Resend客户4语自动回执', channel_type: 'customer_email',
        config: { api_key: envStr(env, 'RESEND_API_KEY'), from_email: fromEmail, reply_to: replyTo || envStr(env, 'ADMIN_NOTIFY_EMAIL') }
      });
    }
  }
  return list;
}

async function getEffectiveChannels(env) {
  const envChannels = buildEnvChannels(env);
  const envTypes = new Set(envChannels.map(c => c.channel_type));
  const { results: d1Rows } = await env.DB.prepare(`SELECT * FROM notify_channels WHERE is_enabled = 1`).all();

  const merged = [...envChannels];
  for (const row of d1Rows || []) {
    if (!envTypes.has(row.channel_type)) {
      merged.push({ name: row.name, channel_type: row.channel_type, config: safeJsonParse(row.config_json, {}) });
    }
  }
  return merged;
}

/**
 * 【升级 1】自动生成手机一键直拨 / WhatsApp直聊 / 邮件直回 快捷链接
 * 说明：使用纯净原始链接，确保在微信/飞书/钉钉/企微/Telegram/Bark/邮箱里全部可点击不乱码
 */
function buildQuickActionLinks(data) {
  const links = [];
  const rawPhone = (data.customer_phone || '').trim();
  const rawEmail = (data.customer_email || '').trim();
  const digits = rawPhone.replace(/\D/g, '');

  // 仅当号码包含至少 7 位数字时，才生成电话和 WhatsApp 链接（纯微信号不乱生成无效链接）
  if (digits.length >= 7) {
    const isCnMobile = /^1[3-9]\d{9}$/.test(digits);
    const dialNum = rawPhone.startsWith('+') ? `+${digits}` : (isCnMobile ? digits : `+${digits}`);
    const waNum = isCnMobile ? `86${digits}` : digits;
    links.push(`• 拨打电话：tel:${dialNum}`);
    links.push(`• WhatsApp：https://wa.me/${waNum}`);
  }
  if (rawEmail && rawEmail.includes('@')) {
    links.push(`• 回复邮件：mailto:${rawEmail}`);
  }

  return links.length ? `\n\n── 📲 快捷直连 ──\n${links.join('\n')}` : '';
}

/**
 * 【升级 2】调用四层大模型池：把外语询盘自动翻译成中文 + 评估采购意向 + 拟定可直接复制的回复草稿
 * 安全保证：任何错误都会被 try/catch 静默吞掉，绝不影响询盘正常推送
 */
async function generateInquiryAIBrief(env, data) {
  const hasRealNote = data.message && data.message !== '无' && data.message !== '无补充说明';
  const hasForeignText = /[a-zA-Z\u3040-\u30ff\uac00-\ud7af]{4,}/.test(`${data.customer_name} ${data.message}`);
  const isNonZh = data.lang !== 'zh' || hasForeignText;

  // 若是纯中文且无备注且未选品种的空白测试单，跳过以节省免费额度
  if (!isNonZh && !hasRealNote && data.products_selected === '常规全品类') {
    return '';
  }

  const targetLangMap = { zh: '中文', en: 'English', ja: '日本語', ko: '한국어' };
  const replyLang = targetLangMap[data.lang] || (hasForeignText ? 'English' : '中文');

  const prompt = `你是甘肃道地药材产地直供外贸销售总监。请分析下面这条刚收到的客户询盘，严格按以下 3 行简洁格式输出（总字数控制在 220 字以内，不要编造具体价格，不要写治病/医疗疗效词）：
1. 中文大意：一句话总结客户要什么（外语内容必须精准译成中文）
2. 意向评估：高/中/低 + 简短原因（如：明确要寄样/报FOB/大宗规格）
3. 回复草稿（用${replyLang}）：写一段礼貌专业、留有[今日实价]占位符、可直接复制发给客户的回复

客户信息：
- 称呼/公司：${data.customer_name}
- 采购身份：${data.buyer_role}（浏览语言：${data.lang}）
- 意向品种：${data.products_selected}
- 加工形态：${data.process_form}
- 备注留言：${data.message}`;

  try {
    const res = await callLLMWith4LayerFallback(env, [{ role: 'user', content: prompt }], 0.3);
    if (!res.text) return '';
    return `\n\n── 🤖 AI 智能分析与回复草稿 ──\n${res.text.slice(0, 600)}\n（生成引擎：${res.provider_name}）`;
  } catch (_) {
    return '';
  }
}

async function handleInquirySubmit(request, env, ctx) {
  try {
    const body = await request.json();
    if (body.hp_trap) return jsonResp({ ok: true });

    const human = await ensureVisitorHuman(request, env, body.turnstile_token);
    if (!human.ok) return jsonResp(human, 403);

    const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const allowed = await checkRateLimit(env, 'inquiry', clientIP, 5, 2 * 3600 * 1000, ctx);
    if (!allowed) return jsonResp({ ok: false, error: '提交过于频繁，请 2 小时后再试' }, 429);

    const name = (body.customer_name || '').trim();
    const phone = (body.customer_phone || '').trim();
    const email = (body.customer_email || '').trim();
    if (!name || (!phone && !email)) return jsonResp({ ok: false, error: '请填写称呼和至少一种联系方式' }, 400);

    const lang = ['zh', 'en', 'ja', 'ko'].includes(body.lang) ? body.lang : 'en';
    const insertRes = await env.DB.prepare(`
      INSERT INTO inquiries (lang, buyer_role, customer_name, customer_email, customer_phone, products_selected, process_form, message, utm_source, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      lang, body.buyer_role || '', name, email, phone,
      body.products_selected || '', body.process_form || '',
      body.message || '', body.utm_source || 'direct', clientIP
    ).run();

    const inquiryId = insertRes.meta?.last_row_id || 0;

    ctx.waitUntil(dispatchAllNotifications(env, inquiryId, {
      lang, buyer_role: body.buyer_role || '-', customer_name: name,
      customer_email: email, customer_phone: phone,
      products_selected: body.products_selected || '常规全品类',
      process_form: body.process_form || '未指定',
      message: body.message || '无', utm_source: body.utm_source || 'direct', ip_address: clientIP
    }));

    return jsonResp({ ok: true, inquiry_id: inquiryId, visitor_pass: human.visitor_pass });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}

async function handleResendInquiry(request, env) {
  const { id } = await request.json();
  const q = await env.DB.prepare(`SELECT * FROM inquiries WHERE id = ?`).bind(id).first();
  if (!q) return jsonResp({ ok: false, error: '未找到该询盘' }, 404);
  await dispatchAllNotifications(env, q.id, {
    lang: q.lang, buyer_role: q.buyer_role, customer_name: q.customer_name,
    customer_email: q.customer_email, customer_phone: q.customer_phone,
    products_selected: q.products_selected || '常规全品类',
    process_form: q.process_form || '未指定',
    message: q.message || '无', utm_source: q.utm_source, ip_address: q.ip_address
  });
  return jsonResp({ ok: true });
}

async function dispatchAllNotifications(env, inquiryId, data) {
  // 先在后台生成 AI 翻译/回复草稿（失败也会秒回空字符串，不耽误管理员通知）
  const aiBrief = await generateInquiryAIBrief(env, data);
  const quickLinks = buildQuickActionLinks(data);

  const adminTitle = `🔔 [58zy.vip 新询盘 #${inquiryId}] ${data.customer_name}`;
  const adminMarkdown = [
    `**客户称呼**：${data.customer_name}`,
    `**身份语言**：${data.buyer_role} (${data.lang.toUpperCase()})`,
    `**电话/社交**：${data.customer_phone || '未填'}`,
    `**客户邮箱**：${data.customer_email || '未填'}`,
    `**意向品种**：${data.products_selected}`,
    `**加工形态**：${data.process_form}`,
    `**补充说明**：${data.message}`,
    `**来源/IP**：${data.utm_source} | ${data.ip_address}`
  ].join('\n') + quickLinks + aiBrief;

  const channels = await getEffectiveChannels(env);
  const tasks = [];

  for (const ch of channels) {
    const config = ch.config || {};
    if (ch.channel_type !== 'customer_email' && ch.channel_type !== 'customer_sms') {
      tasks.push(
        sendToChannel(ch.channel_type, config, adminTitle, adminMarkdown)
          .then(res => logNotify(env, inquiryId, ch.name, 'admin', res.ok ? 'success' : 'failed', res.detail))
      );
    }
    // 客户自动回执邮件：绝对不包含 aiBrief 和内部备注，保持干净专业！
    if (ch.channel_type === 'customer_email' && data.customer_email) {
      const tpl = buildCustomerEmailTemplate(data.lang, inquiryId, data);
      tasks.push(
        sendEmailViaResend({ ...config, to_email: data.customer_email }, tpl.subject, tpl.body)
          .then(res => logNotify(env, inquiryId, ch.name, 'customer', res.ok ? 'success' : 'failed', res.detail))
      );
    }
    if (ch.channel_type === 'customer_sms' && /^1\d{10}$/.test(data.customer_phone)) {
      tasks.push(
        sendViaCustomJson(config, '客户询盘回执', data.customer_phone, {
          phone: data.customer_phone, name: data.customer_name, inquiry_id: String(inquiryId)
        }).then(res => logNotify(env, inquiryId, ch.name, 'customer', res.ok ? 'success' : 'failed', res.detail))
      );
    }
  }
  await Promise.allSettled(tasks);
}

function buildCustomerEmailTemplate(lang, inquiryId, data) {
  if (lang === 'ja') {
    return {
      subject: `【58zy.vip】お問い合わせありがとうございます（受付番号 #${inquiryId}）`,
      body: `${data.customer_name} 様\n\n甘粛省道地生薬サプライチェーン（58zy.vip）へのお問い合わせ誠にありがとうございます。\n品目【${data.products_selected}】につきまして、担当者より2営業時間以内にお見積書およびCOAをお送りいたします。\n\n※このメールに直接ご返信いただけます。`
    };
  }
  if (lang === 'ko') {
    return {
      subject: `[58zy.vip] 약재 도매 문의가 접수되었습니다 (#${inquiryId})`,
      body: `${data.customer_name} 님 안녕하세요.\n\n중국 간쑤성 도지약재 직공급 플랫폼(58zy.vip)입니다.\n선택하신 품목 [${data.products_selected}]의 당일 산지 견적서와 COA 성적서를 2시간 이내에 보내드리겠습니다.\n\n본 메일로 바로 회신하실 수 있습니다.`
    };
  }
  if (lang === 'en') {
    return {
      subject: `Inquiry Received (#${inquiryId}) - Gansu Origin Herbs (58zy.vip)`,
      body: `Dear ${data.customer_name},\n\nThank you for contacting Gansu Origin Herbs (58zy.vip).\nWe received your inquiry regarding [${data.products_selected}] (${data.process_form}). Our specialist will send today's FOB/DDP quote and batch COA within 2 business hours.\n\nFeel free to reply directly to this email.`
    };
  }
  return {
    subject: `【58zy.vip 陇药源头】已收到您的药材采购询价（编号 #${inquiryId}）`,
    body: `尊敬的 ${data.customer_name} 您好：\n\n感谢您联系甘肃道地药材产地直供平台（58zy.vip）。\n我们已收到您关于【${data.products_selected}】（形态：${data.process_form}）的采购询价，产区负责人将在 2 小时内联系您发送今日产地实价、货品实拍与 COA 检验报告。\n\n如需补充说明，可直接回复本邮件。`
  };
}

async function sendToChannel(type, config, title, content) {
  try {
    switch (type) {
      case 'pushplus': {
        const res = await fetch('https://www.pushplus.plus/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: config.token, title, content, template: 'markdown' })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"code":200'), detail: text };
      }
      case 'serverchan': {
        const key = (config.sendkey || '').trim();
        let url = `https://sctapi.ftqq.com/${key}.send`;
        const scx = key.match(/^scx-([^-]+)-/);
        const sctp = key.match(/^sctp(\d+)t/);
        if (scx) url = `https://${scx[1]}.max.ft07.com/${key}.send`;
        else if (sctp) url = `https://${sctp[1]}.push.ft07.com/send/${key}.send`;
        const res = await fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, desp: content })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"code":0'), detail: text };
      }
      case 'dingtalk': {
        let webhook = (config.webhook || '').trim();
        if (config.secret) {
          const ts = Date.now();
          const sign = await hmacSha256Base64(config.secret, `${ts}\n${config.secret}`);
          webhook += `${webhook.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
        }
        const res = await fetch(webhook, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: `### ${title}\n\n${content}` } })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"errcode":0'), detail: text };
      }
      case 'wecom': {
        const res = await fetch(config.webhook, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msgtype: 'markdown', markdown: { content: `### ${title}\n${content}` } })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"errcode":0'), detail: text };
      }
      case 'feishu': {
        const payload = { msg_type: 'text', content: { text: `${title}\n\n${content.replace(/\*\*/g, '')}` } };
        if (config.secret) {
          const ts = String(Math.floor(Date.now() / 1000));
          payload.timestamp = ts;
          payload.sign = await hmacSha256Base64(`${ts}\n${config.secret}`, '');
        }
        const res = await fetch(config.webhook, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const text = await res.text();
        return { ok: res.ok && (text.includes('"StatusCode":0') || text.includes('"code":0')), detail: text };
      }
      case 'discord': {
        const res = await fetch(config.webhook, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [{ title, description: content.slice(0, 4000), color: 1088578 }] })
        });
        return { ok: res.ok, detail: `HTTP ${res.status}` };
      }
      case 'telegram': {
        const cleanText = `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(content.replace(/\*\*/g, ''))}`;
        const res = await fetch(`https://api.telegram.org/bot${config.bot_token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: config.chat_id, text: cleanText.slice(0, 4000), parse_mode: 'HTML' })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"ok":true'), detail: text };
      }
      case 'bark': {
        const server = (config.server_url || 'https://api.day.app').replace(/\/$/, '');
        const res = await fetch(`${server}/push`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_key: config.device_key, title, body: content.replace(/\*\*/g, '').slice(0, 1500), group: '58zy询盘' })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"code":200'), detail: text };
      }
      case 'email_resend':
        return await sendEmailViaResend(config, title, content);
      case 'custom_json':
      case 'sms_webhook':
        return await sendViaCustomJson(config, title, content);
      default:
        return { ok: false, detail: `未知渠道: ${type}` };
    }
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

async function sendViaCustomJson(config, title, content, extraVars = {}) {
  const headers = { 'Content-Type': 'application/json', ...safeJsonParse(config.headers_json, {}) };
  let bodyStr = config.body_template || '{"title":"{{title}}","content":"{{content}}"}';
  bodyStr = bodyStr.replaceAll('{{title}}', JSON.stringify(title).slice(1, -1))
                   .replaceAll('{{content}}', JSON.stringify(content).slice(1, -1));
  for (const [k, v] of Object.entries(extraVars)) {
    bodyStr = bodyStr.replaceAll(`{{${k}}}`, JSON.stringify(String(v)).slice(1, -1));
  }
  const res = await fetch(config.webhook, { method: 'POST', headers, body: bodyStr });
  return { ok: res.ok, detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
}

async function sendEmailViaResend(config, subject, textBody) {
  const payload = {
    from: config.from_email || '58zy.vip <sales@mail.58zy.vip>',
    to: [config.to_email],
    subject: subject,
    html: `<div style="font-family:sans-serif;line-height:1.7;white-space:pre-wrap;">${escapeHtml(textBody)}</div>`
  };
  if (config.reply_to && config.reply_to.includes('@')) payload.reply_to = config.reply_to.trim();
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${config.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return { ok: res.ok, detail: await res.text() };
}


// ============================================================================
// 模块 C：四层大模型轮询兜底（CF变量优先 -> D1池 -> CF AI -> 本地兜底）
// ============================================================================
function buildEnvLLMProviders(env) {
  const list = [];
  if (envStr(env, 'ZHIPU_API_KEY')) list.push({ id: 0, name: '[CF变量] 智谱GLM', provider_type: 'openai_compatible', base_url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', api_key: envStr(env, 'ZHIPU_API_KEY'), models_csv: 'glm-4-flash, glm-4-air' });
  if (envStr(env, 'SILICONFLOW_API_KEY')) list.push({ id: 0, name: '[CF变量] 硅基流动', provider_type: 'openai_compatible', base_url: 'https://api.siliconflow.cn/v1/chat/completions', api_key: envStr(env, 'SILICONFLOW_API_KEY'), models_csv: 'Qwen/Qwen2.5-7B-Instruct, THUDM/glm-4-9b-chat' });
  if (envStr(env, 'GEMINI_API_KEY')) list.push({ id: 0, name: '[CF变量] Gemini', provider_type: 'gemini_native', base_url: 'https://generativelanguage.googleapis.com', api_key: envStr(env, 'GEMINI_API_KEY'), models_csv: 'gemini-2.5-flash, gemini-2.5-flash-lite' });
  if (envStr(env, 'GROQ_API_KEY')) list.push({ id: 0, name: '[CF变量] Groq', provider_type: 'openai_compatible', base_url: 'https://api.groq.com/openai/v1/chat/completions', api_key: envStr(env, 'GROQ_API_KEY'), models_csv: 'llama-3.3-70b-versatile, llama-3.1-8b-instant' });
  if (envStr(env, 'DEEPSEEK_API_KEY')) list.push({ id: 0, name: '[CF变量] DeepSeek', provider_type: 'openai_compatible', base_url: 'https://api.deepseek.com/chat/completions', api_key: envStr(env, 'DEEPSEEK_API_KEY'), models_csv: 'deepseek-chat' });
  if (envStr(env, 'QWEN_API_KEY')) list.push({ id: 0, name: '[CF变量] 通义千问', provider_type: 'openai_compatible', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', api_key: envStr(env, 'QWEN_API_KEY'), models_csv: 'qwen-plus, qwen-turbo' });
  if (envStr(env, 'KIMI_API_KEY')) list.push({ id: 0, name: '[CF变量] Kimi', provider_type: 'openai_compatible', base_url: 'https://api.moonshot.cn/v1/chat/completions', api_key: envStr(env, 'KIMI_API_KEY'), models_csv: 'moonshot-v1-8k' });
  if (envStr(env, 'OPENROUTER_API_KEY')) list.push({ id: 0, name: '[CF变量] OpenRouter', provider_type: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1/chat/completions', api_key: envStr(env, 'OPENROUTER_API_KEY'), models_csv: 'google/gemma-3-27b-it:free, meta-llama/llama-3.3-70b-instruct:free' });
  if (envStr(env, 'CUSTOM_LLM_URL') && envStr(env, 'CUSTOM_LLM_KEY') && envStr(env, 'CUSTOM_LLM_MODELS')) {
    list.push({ id: 0, name: '[CF变量] 自定义大模型', provider_type: 'openai_compatible', base_url: envStr(env, 'CUSTOM_LLM_URL'), api_key: envStr(env, 'CUSTOM_LLM_KEY'), models_csv: envStr(env, 'CUSTOM_LLM_MODELS') });
  }
  return list;
}

function stripThinkTags(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

async function callLLMWith4LayerFallback(env, messages, temperature = 0.35) {
  const strategy = await getSettingJson(env, 'llm_strategy', { mode: 'sequential', cursor: 0, use_cf_ai: true });
  const envProviders = buildEnvLLMProviders(env);
  const { results: d1Providers } = await env.DB.prepare(
    `SELECT * FROM llm_providers WHERE is_enabled = 1 ORDER BY priority ASC, id ASC`
  ).all();

  let providers = [...envProviders, ...(d1Providers || [])];

  if (strategy.mode === 'round_robin' && providers.length > 1) {
    const startIdx = (Number(strategy.cursor || 0)) % providers.length;
    providers = [...providers.slice(startIdx), ...providers.slice(0, startIdx)];
    await saveSetting(env, 'llm_strategy', { ...strategy, cursor: (startIdx + 1) % 100000 });
  }

  const errors = [];

  for (const p of providers) {
    const modelList = (p.models_csv || '').split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
    let lastProviderErr = '';

    for (const modelName of modelList) {
      try {
        let replyText = '';
        if (p.provider_type === 'gemini_native') {
          const base = p.base_url.replace(/\/$/, '');
          const endpoint = `${base}/v1beta/models/${modelName}:generateContent?key=${p.api_key}`;
          const sys = messages.find(m => m.role === 'system')?.content || '';
          const contents = messages.filter(m => m.role !== 'system').map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }]
          }));
          const res = await fetch(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ systemInstruction: sys ? { parts: [{ text: sys }] } : undefined, contents, generationConfig: { temperature } })
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
          const data = await res.json();
          replyText = stripThinkTags(data.candidates?.[0]?.content?.parts?.[0]?.text || '');
        } else {
          const res = await fetch(p.base_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${p.api_key}` },
            body: JSON.stringify({ model: modelName, messages, temperature })
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
          const data = await res.json();
          replyText = stripThinkTags(data.choices?.[0]?.message?.content || '');
        }

        if (!replyText) throw new Error('模型返回空白');

        if (p.id > 0) {
          await env.DB.prepare(`UPDATE llm_providers SET last_error = '', success_count = success_count + 1 WHERE id = ?`).bind(p.id).run();
        }
        return { ok: true, provider_name: p.name, model: modelName, text: replyText };
      } catch (err) {
        lastProviderErr = `[${modelName}] ${err.message}`;
        errors.push(`${p.name}${lastProviderErr}`);
      }
    }

    if (lastProviderErr && p.id > 0) {
      await env.DB.prepare(`UPDATE llm_providers SET last_error = ? WHERE id = ?`).bind(lastProviderErr.slice(0, 200), p.id).run();
    }
  }

  if (strategy.use_cf_ai !== false && env.AI) {
    const cfModels = ['@cf/qwen/qwen3.8-27b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'];
    for (const cfModel of cfModels) {
      try {
        const aiResp = await env.AI.run(cfModel, { messages });
        const text = stripThinkTags(aiResp?.response || aiResp?.choices?.[0]?.message?.content || '');
        if (text) return { ok: true, provider_name: 'Cloudflare自带免费AI兜底', model: cfModel, text };
      } catch (err) {
        errors.push(`CF_AI[${cfModel}]: ${err.message}`);
      }
    }
  }

  throw new Error(errors.join(' | ') || '暂无可用大模型');
}

async function handlePublicAIChat(request, env, ctx) {
  try {
    const body = await request.json();
    const question = (body.question || '').trim();
    const lang = ['zh', 'en', 'ja', 'ko'].includes(body.lang) ? body.lang : 'en';
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
    if (!question || question.length > 400) return jsonResp({ ok: false, error: '问题长度需在 1–400 字之间' }, 400);

    const human = await ensureVisitorHuman(request, env, body.turnstile_token);
    if (!human.ok) return jsonResp(human, 403);

    const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const allowed = await checkRateLimit(env, 'ai_chat', clientIP, 25, 2 * 3600 * 1000, ctx);
    if (!allowed) return jsonResp({ ok: false, error: 'AI 咨询次数已达 2 小时上限，请直接提交下方询盘表单' }, 429);

    const { results: products } = await env.DB.prepare(
      `SELECT slug, latin_name, moq, i18n_json FROM products WHERE is_published = 1 LIMIT 20`
    ).all();

    const knowledge = (products || []).map(p => {
      const info = safeJsonParse(p.i18n_json, {});
      const item = info[lang] || info.en || info.zh || {};
      return `- ${item.name || p.slug} (${p.latin_name}) | MOQ: ${p.moq} | ${item.shortDesc || ''}`;
    }).join('\n');

    try {
      const langNames = { zh: '简体中文', en: 'English', ja: '日本語', ko: '한국어' };
      const sys = `You are the official wholesale & export assistant for Gansu Origin Herbs (yaocai.58zy.vip). Answer concisely in ${langNames[lang]} using ONLY these verified facts. Never invent prices or make medical claims; invite the buyer to submit the RFQ form for today's live quote & COA sample:\n${knowledge}`;

      const chatMsgs = [{ role: 'system', content: sys }];
      for (const h of history) {
        if ((h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') {
          chatMsgs.push({ role: h.role, content: h.content.slice(0, 400) });
        }
      }
      chatMsgs.push({ role: 'user', content: question });

      const aiRes = await callLLMWith4LayerFallback(env, chatMsgs, 0.3);
      return jsonResp({ ok: true, reply: aiRes.text, model_used: aiRes.provider_name, visitor_pass: human.visitor_pass });
    } catch (_) {
      const fallbackReplies = {
        zh: '感谢咨询甘肃道地药材产地直供！我们主营岷县当归、陇西黄芪、渭源党参、礼县大黄、河西甘草、民乐板蓝根（50kg起批，无硫加工，符合2025版《中国药典》及出口COA标准）。请在下方“获取报价”表单留下微信或邮箱，产区负责人将在 2 小时内发送今日实价与样本方案。',
        en: 'Thank you for contacting Gansu Origin Herbs. We supply sulfur-free Angelica sinensis, Astragalus, Codonopsis, Rhubarb, Licorice & Isatis roots (MOQ from 50kg, ChP 2025 / USP / EP compliant with batch COA). Please submit the RFQ form below for today’s live quote and sample dispatch.',
        ja: '甘粛省道地生薬直供給プラットフォームへのお問い合わせありがとうございます。無硫黄加工の当帰・黄耆・党参などを50kgから卸売供給しております（COA・植物検疫証明書対応）。下部フォームよりお見積りとサンプルをご請求ください。',
        ko: '간쑤성 도지약재 직공급 플랫폼입니다. 무유황 당귀, 황기, 당삼, 대황, 감초, 판람근을 50kg부터 공급하며 COA 성적서를 지원합니다. 하단 견적 양식을 통해 당일 견적 및 샘플을 신청해 주세요.'
      };
      return jsonResp({ ok: true, reply: fallbackReplies[lang], model_used: 'local_fallback', visitor_pass: human.visitor_pass });
    }
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}

async function handleDetectModels(request) {
  try {
    const { provider_type, base_url, api_key } = await request.json();
    if (!api_key) return jsonResp({ ok: false, error: '请先填入 API Key' }, 400);
    let models = [];
    if (provider_type === 'gemini_native') {
      const res = await fetch(`${(base_url || 'https://generativelanguage.googleapis.com').replace(/\/$/, '')}/v1beta/models?key=${api_key}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      models = (data.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''));
    } else {
      const res = await fetch(base_url.replace(/\/chat\/completions\/?$/, '/models'), { headers: { 'Authorization': `Bearer ${api_key}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      models = (data.data || []).map(m => m.id).slice(0, 40);
    }
    return jsonResp({ ok: true, models });
  } catch (err) {
    return jsonResp({ ok: false, error: '自动探测失败（可手动输入模型名）：' + err.message }, 400);
  }
}

async function handleAdminAITranslate(request, env) {
  try {
    const { zh_name, zh_region, zh_desc, latin_name } = await request.json();
    const prompt = `你是专业中药材外贸翻译专家。请将以下甘肃药材翻译为英文(en)、日文(ja)、韩文(ko)三套B2B文案及SEO标题。严格只输出合法JSON，不要Markdown代码块：
{"en":{"name":"","badge":"Sulfur-Free · GAP","region":"","shortDesc":"","seoTitle":""},"ja":{"name":"","badge":"無硫黄・GAP産地","region":"","shortDesc":"","seoTitle":""},"ko":{"name":"","badge":"무유황·GAP산지","region":"","shortDesc":"","seoTitle":""}}
中文名称：${zh_name}\n拉丁名：${latin_name}\n产地：${zh_region}\n简介：${zh_desc}`;
    const aiRes = await callLLMWith4LayerFallback(env, [{ role: 'user', content: prompt }], 0.2);
    return jsonResp({ ok: true, result: aiRes.text, provider: aiRes.provider_name });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}


// ============================================================================
// 模块 D：SEO、公开启动数据与后台管理 CRUD
// ============================================================================
function handleRobotsTxt(url) {
  return new Response([
    'User-agent: *', 'Allow: /', 'Disallow: /admin', 'Disallow: /api/admin/', '',
    'User-agent: OAI-SearchBot', 'Allow: /', 'User-agent: PerplexityBot', 'Allow: /',
    'User-agent: ClaudeBot', 'Allow: /', 'User-agent: GPTBot', 'Allow: /', '',
    `Sitemap: ${url.origin}/sitemap.xml`
  ].join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

async function handleSitemapXml(env, url) {
  const { results: products } = await env.DB.prepare(`SELECT slug FROM products WHERE is_published = 1`).all();
  const urls = [
    `${url.origin}/`, `${url.origin}/?lang=zh`, `${url.origin}/?lang=en`, `${url.origin}/?lang=ja`, `${url.origin}/?lang=ko`,
    ...(products || []).map(p => `${url.origin}/herbs/${p.slug}`)
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map(u => `  <url><loc>${escapeHtml(u)}</loc><changefreq>weekly</changefreq></url>`).join('\n') + `\n</urlset>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
}

async function handleLlmsTxt(env, url) {
  const { results: products } = await env.DB.prepare(`SELECT slug, latin_name, moq, i18n_json FROM products WHERE is_published = 1`).all();
  const lines = [
    `# Gansu Origin Medicinal Herbs Wholesale (${url.origin})`,
    `> Direct Gansu origin supplier of sulfur-free herbs compliant with ChP 2025, USP, and EP standards.`, '',
    ...(products || []).map(p => {
      const i18n = safeJsonParse(p.i18n_json, {});
      return `- [${i18n.en?.name || p.slug} / ${i18n.zh?.name || ''}](${url.origin}/herbs/${p.slug}): *${p.latin_name}*, MOQ ${p.moq}. ${i18n.en?.shortDesc || ''}`;
    })
  ];
  return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

async function handleHerbSeoPage(request, env, slug) {
  const res = await env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request));
  const prod = await env.DB.prepare(`SELECT * FROM products WHERE slug = ? AND is_published = 1`).bind(slug).first();
  if (!prod) return res;
  let html = await res.text();
  const i18n = safeJsonParse(prod.i18n_json, {});
  const title = escapeHtml(`${i18n.zh?.name || slug} | ${i18n.en?.name || ''} - ${new URL(request.url).hostname}`);
  const desc = escapeHtml(`${i18n.zh?.shortDesc || ''} ${i18n.en?.shortDesc || ''}`.trim());
  html = html.replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
             .replace(/<meta name="description" content=".*?" \/>/, `<meta name="description" content="${desc}" />`);
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function handlePublicBootstrap(request, env) {
  const [products, coas, settings] = await Promise.all([
    env.DB.prepare(`SELECT * FROM products WHERE is_published = 1 ORDER BY sort_order DESC, id ASC`).all(),
    env.DB.prepare(`SELECT * FROM coa_reports WHERE is_published = 1 ORDER BY id DESC`).all(),
    env.DB.prepare(`SELECT key, value FROM site_settings WHERE key IN ('announcement', 'site_contact')`).all()
  ]);

  const tsCfg = await getEffectiveTurnstile(env);
  const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
  const passHdr = request.headers.get('X-Visitor-Pass') || '';
  let passValid = false;
  if (passHdr && tsCfg.secret_key) {
    const parsed = await verifyTimedToken(await getAuthSecret(env), passHdr);
    passValid = !!(parsed && parsed.role === 'visitor' && parsed.ip === clientIP);
  }

  return jsonResp({
    ok: true,
    products: products.results,
    coas: coas.results,
    settings: settings.results,
    turnstile_site_key: (tsCfg.secret_key && tsCfg.site_key) ? tsCfg.site_key : '',
    visitor_pass_valid: passValid
  });
}

async function handleAdminDashboard(env) {
  const [products, coas, inquiries, channels, logs, llms, settings] = await Promise.all([
    env.DB.prepare(`SELECT * FROM products ORDER BY sort_order DESC, id DESC`).all(),
    env.DB.prepare(`SELECT * FROM coa_reports ORDER BY id DESC`).all(),
    env.DB.prepare(`SELECT * FROM inquiries ORDER BY id DESC LIMIT 150`).all(),
    env.DB.prepare(`SELECT * FROM notify_channels ORDER BY id DESC`).all(),
    env.DB.prepare(`SELECT * FROM notify_logs ORDER BY id DESC LIMIT 60`).all(),
    env.DB.prepare(`SELECT * FROM llm_providers ORDER BY priority ASC, id ASC`).all(),
    env.DB.prepare(`SELECT key, value FROM site_settings WHERE key != 'admin_password_hash'`).all()
  ]);

  const envOverrides = {
    admin_password: !!envStr(env, 'ADMIN_PASSWORD'),
    turnstile: !!(envStr(env, 'TURNSTILE_SITE_KEY') && envStr(env, 'TURNSTILE_SECRET_KEY')),
    channels: buildEnvChannels(env).map(c => `${c.name} (${c.channel_type})`),
    llms: buildEnvLLMProviders(env).map(m => `${m.name}: ${m.models_csv}`)
  };

  return jsonResp({
    ok: true, env_overrides: envOverrides,
    products: products.results, coas: coas.results, inquiries: inquiries.results,
    channels: channels.results, logs: logs.results, llms: llms.results, settings: settings.results
  });
}

async function handleSaveChannel(request, env) {
  const d = await request.json();
  if (d.id) {
    await env.DB.prepare(`UPDATE notify_channels SET name=?, channel_type=?, config_json=?, is_enabled=? WHERE id=?`)
      .bind(d.name, d.channel_type, JSON.stringify(d.config || {}), d.is_enabled ? 1 : 0, d.id).run();
  } else {
    await env.DB.prepare(`INSERT INTO notify_channels (name, channel_type, config_json, is_enabled) VALUES (?, ?, ?, ?)`)
      .bind(d.name, d.channel_type, JSON.stringify(d.config || {}), d.is_enabled ? 1 : 0).run();
  }
  return jsonResp({ ok: true });
}

async function handleTestNotify(request, env) {
  const { id } = await request.json();
  const ch = await env.DB.prepare(`SELECT * FROM notify_channels WHERE id = ?`).bind(id).first();
  if (!ch) return jsonResp({ ok: false, error: '未找到渠道' }, 404);
  const config = safeJsonParse(ch.config_json, {});
  const res = ch.channel_type === 'customer_email'
    ? await sendEmailViaResend({ ...config, to_email: config.reply_to || config.from_email }, '🧪 [58zy.vip 回执测试]', '测试成功！客户回执与 Reply-To 配置正常。')
    : await sendToChannel(ch.channel_type, config, '🧪 [58zy.vip 管理员通道测试]', '恭喜！此推送通道配置成功。');
  await logNotify(env, 0, ch.name, 'admin_test', res.ok ? 'success' : 'failed', res.detail);
  return jsonResp(res);
}

async function handleTestEnvChannel(request, env) {
  const { index } = await request.json();
  const ch = buildEnvChannels(env)[index];
  if (!ch) return jsonResp({ ok: false, error: '未找到该 Cloudflare 变量通道' }, 404);
  const res = ch.channel_type === 'customer_email'
    ? await sendEmailViaResend({ ...ch.config, to_email: ch.config.reply_to || ch.config.from_email }, '🧪 [CF变量回执测试]', '测试成功！Cloudflare 变量配置正常。')
    : await sendToChannel(ch.channel_type, ch.config, '🧪 [CF变量通道测试]', '恭喜！Cloudflare 环境变量推送通道配置正常。');
  await logNotify(env, 0, ch.name, 'env_test', res.ok ? 'success' : 'failed', res.detail);
  return jsonResp(res);
}

async function handleSaveLLM(request, env) {
  const d = await request.json();
  if (d.id) {
    await env.DB.prepare(`UPDATE llm_providers SET name=?, provider_type=?, base_url=?, api_key=?, models_csv=?, priority=?, is_enabled=? WHERE id=?`)
      .bind(d.name, d.provider_type, d.base_url, d.api_key, d.models_csv, Number(d.priority || 10), d.is_enabled ? 1 : 0, d.id).run();
  } else {
    await env.DB.prepare(`INSERT INTO llm_providers (name, provider_type, base_url, api_key, models_csv, priority, is_enabled) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(d.name, d.provider_type, d.base_url, d.api_key, d.models_csv, Number(d.priority || 10), d.is_enabled ? 1 : 0).run();
  }
  return jsonResp({ ok: true });
}

async function handleTestLLM(env) {
  try {
    const res = await callLLMWith4LayerFallback(env, [{ role: 'user', content: '请只回复“连接正常”四个字。' }], 0.1);
    return jsonResp({ ok: true, provider: res.provider_name, model: res.model, reply: res.text });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}

async function handleSaveProduct(request, env) {
  const d = await request.json();
  if (d.id) {
    await env.DB.prepare(`UPDATE products SET slug=?, category=?, latin_name=?, image_url=?, moq=?, sort_order=?, is_published=?, i18n_json=? WHERE id=?`)
      .bind(d.slug, d.category, d.latin_name, d.image_url || '', d.moq, Number(d.sort_order || 0), d.is_published ? 1 : 0, JSON.stringify(d.i18n || {}), d.id).run();
  } else {
    await env.DB.prepare(`
      INSERT INTO products (slug, category, latin_name, image_url, moq, sort_order, is_published, i18n_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        category=excluded.category, latin_name=excluded.latin_name, image_url=excluded.image_url,
        moq=excluded.moq, sort_order=excluded.sort_order, is_published=excluded.is_published, i18n_json=excluded.i18n_json
    `).bind(d.slug, d.category, d.latin_name, d.image_url || '', d.moq, Number(d.sort_order || 0), d.is_published ? 1 : 0, JSON.stringify(d.i18n || {})).run();
  }
  return jsonResp({ ok: true });
}

async function handleSaveCOA(request, env) {
  const d = await request.json();
  if (d.id) {
    await env.DB.prepare(`UPDATE coa_reports SET batch_no=?, product_slug=?, file_url=?, i18n_json=?, is_published=? WHERE id=?`)
      .bind(d.batch_no, d.product_slug || '', d.file_url || '', JSON.stringify(d.i18n || {}), d.is_published ? 1 : 0, d.id).run();
  } else {
    await env.DB.prepare(`INSERT INTO coa_reports (batch_no, product_slug, file_url, i18n_json, is_published) VALUES (?, ?, ?, ?, ?)`)
      .bind(d.batch_no, d.product_slug || '', d.file_url || '', JSON.stringify(d.i18n || {}), d.is_published ? 1 : 0).run();
  }
  return jsonResp({ ok: true });
}

async function handleUpdateInquiry(request, env) {
  const d = await request.json();
  await env.DB.prepare(`UPDATE inquiries SET status=?, admin_note=? WHERE id=?`).bind(d.status, d.admin_note || '', d.id).run();
  return jsonResp({ ok: true });
}

async function handleSaveSettings(request, env) {
  const d = await request.json();
  await saveSetting(env, d.key, d.value);
  return jsonResp({ ok: true });
}

async function handleDeleteById(request, env, table) {
  const { id } = await request.json();
  await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
  return jsonResp({ ok: true });
}

async function getSetting(env, key, fallback = '') {
  const row = await env.DB.prepare(`SELECT value FROM site_settings WHERE key = ?`).bind(key).first();
  return row ? row.value : fallback;
}
async function getSettingJson(env, key, fallback = {}) {
  return safeJsonParse(await getSetting(env, key, ''), fallback);
}
async function saveSetting(env, key, value) {
  const valStr = typeof value === 'string' ? value : JSON.stringify(value);
  await env.DB.prepare(`INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP`)
    .bind(key, valStr).run();
}
async function logNotify(env, inquiryId, channelName, targetRole, status, detail) {
  try {
    await env.DB.prepare(`INSERT INTO notify_logs (inquiry_id, channel_name, target_role, status, response_text) VALUES (?, ?, ?, ?, ?)`)
      .bind(inquiryId, channelName, targetRole, status, String(detail || '').slice(0, 500)).run();
  } catch (_) {}
}

async function signTimedToken(secret, role, ttlMs, ip = '') {
  const payload = btoa(`${role}|${ip}|${Date.now() + ttlMs}`);
  const sig = await hmacSha256Base64(secret, payload);
  return `${payload}.${sig}`;
}
async function verifyTimedToken(secret, token) {
  try {
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    if (sig !== await hmacSha256Base64(secret, payload)) return null;
    const [role, ip, expStr] = atob(payload).split('|');
    if (Number(expStr) < Date.now()) return null;
    return { role, ip, exp: Number(expStr) };
  } catch { return null; }
}
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function hmacSha256Base64(keyStr, msgStr) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msgStr)))));
}
function safeJsonParse(str, fallback) { try { return str ? JSON.parse(str) : fallback; } catch { return fallback; } }
function escapeHtml(str) { return String(str).replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m])); }
function jsonResp(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } }); }
