/**
 * ============================================================================
 * 58zy.vip 全栈商业系统 - Cloudflare Worker 后端主引擎
 * ============================================================================
 * 说明：本文件为纯后端逻辑，所有密码、密钥、产品、推送开关均在网页后台配置，
 * 部署后平时无需修改此文件。
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // ------------------------------------------------------------------------
    // 一、 搜索引擎与 AI 爬虫专用基础文件（自动动态生成，利于收录）
    // ------------------------------------------------------------------------
    if (path === '/robots.txt') return handleRobotsTxt(url);
    if (path === '/sitemap.xml') return handleSitemapXml(env, url);
    if (path === '/llms.txt') return handleLlmsTxt(env, url);

    // ------------------------------------------------------------------------
    // 二、 前台公开接口（访客浏览、提交询盘、AI 导购）
    // ------------------------------------------------------------------------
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
      return handlePublicAIChat(request, env);
    }

    // ------------------------------------------------------------------------
    // 三、 管理员后台接口（全部需要 2 小时有效登录凭证校验）
    // ------------------------------------------------------------------------
    if (path.startsWith('/api/admin/')) {
      // 登录接口无需先带 Token
      if (path === '/api/admin/login' && request.method === 'POST') {
        return handleAdminLogin(request, env);
      }

      // 校验管理员 2 小时滑动 Token，若有效则顺便签发一个新续期的 Token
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
      else if (path === '/api/admin/settings' && request.method === 'POST') res = await handleSaveSettings(request, env);
      else res = jsonResp({ ok: false, error: '未知后台接口' }, 404);

      // 在响应头附带自动续期后的 2 小时 Token，前端会自动接住保存
      const newHeaders = new Headers(res.headers);
      newHeaders.set('X-Renewed-Token', renewedToken);
      return new Response(res.body, { status: res.status, headers: newHeaders });
    }

    // ------------------------------------------------------------------------
    // 四、 单品种独立 SEO 详情网址处理（/herbs/minxian-danggui 等）
    // ------------------------------------------------------------------------
    if (path.startsWith('/herbs/')) {
      return handleHerbSeoPage(request, env, path.replace(/^\/herbs\//, '').replace(/\/$/, ''));
    }

    // ------------------------------------------------------------------------
    // 五、 默认静态文件托管（返回 public/index.html 或 public/admin.html）
    // ------------------------------------------------------------------------
    return env.ASSETS.fetch(request);
  }
};


// ============================================================================
// 模块 A：鉴权中心（管理员 2 小时滑动续期 + 访客 2 小时 Turnstile 免检通行证）
// ============================================================================
async function getAuthSecret(env) {
  return env.JWT_SECRET || (env.ADMIN_PASSWORD || '58zyAdmin2026!') + '_zy58_salt_v2';
}

async function handleAdminLogin(request, env) {
  const { password } = await request.json();
  // 优先检查 D1 数据库里是否存有管理员修改过的新密码哈希，没有则用环境变量初始密码
  const savedHash = await getSetting(env, 'admin_password_hash', '');
  let passed = false;

  if (savedHash) {
    const inputHash = await sha256Hex(password || '');
    passed = (inputHash === savedHash);
  } else {
    const fallbackPass = env.ADMIN_PASSWORD || '58zyAdmin2026!';
    passed = (password === fallbackPass);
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
  // 每次有效操作自动续期 2 小时，防止在手机写文章时突然掉线
  return await signTimedToken(secret, 'admin', 2 * 3600 * 1000);
}

async function handleChangePassword(request, env) {
  const { new_password } = await request.json();
  if (!new_password || new_password.length < 6) {
    return jsonResp({ ok: false, error: '新密码至少需要 6 位字符' }, 400);
  }
  const hash = await sha256Hex(new_password);
  await saveSetting(env, 'admin_password_hash', hash);
  return jsonResp({ ok: true });
}

/**
 * 校验访客人机身份：
 * - 若后台没填 Turnstile 密钥（预留状态）：直接放行，靠 D1 IP 限流保护
 * - 若后台已填 Turnstile 密钥：先看 2 小时免检通行证是否有效，无效再校验一次性 Turnstile Token 并签发新通行证
 */
async function ensureVisitorHuman(request, env, turnstileToken) {
  const tsCfg = await getSettingJson(env, 'turnstile_config', { site_key: '', secret_key: '' });
  if (!tsCfg.secret_key) {
    return { ok: true, visitor_pass: '' }; // 尚未开启 Turnstile，直接放行
  }

  const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
  const secret = await getAuthSecret(env);
  const existingPass = request.headers.get('X-Visitor-Pass') || '';

  // 1. 先检查访客手里有没有 2 小时内的免检通行证
  if (existingPass) {
    const parsed = await verifyTimedToken(secret, existingPass);
    if (parsed && parsed.role === 'visitor' && parsed.ip === clientIP) {
      return { ok: true, visitor_pass: existingPass };
    }
  }

  // 2. 没有通行证或已过 2 小时，校验 Turnstile Token
  if (!turnstileToken) {
    return { ok: false, need_turnstile: true, error: '请完成一次人机安全验证（通过后2小时内免重复验证）' };
  }

  const form = new FormData();
  form.append('secret', tsCfg.secret_key);
  form.append('response', turnstileToken);
  form.append('remoteip', clientIP);

  const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form
  });
  const verifyData = await verifyRes.json();
  if (!verifyData.success) {
    return { ok: false, need_turnstile: true, error: '人机验证未通过或已过期，请刷新重试' };
  }

  // 3. 验证通过，颁发 2 小时有效通行证
  const newPass = await signTimedToken(secret, 'visitor', 2 * 3600 * 1000, clientIP);
  return { ok: true, visitor_pass: newPass };
}

async function handleVerifyTurnstileEndpoint(request, env) {
  const body = await request.json();
  const check = await ensureVisitorHuman(request, env, body.turnstile_token);
  if (!check.ok) return jsonResp(check, 403);
  return jsonResp({ ok: true, visitor_pass: check.visitor_pass });
}

// D1 2 小时滑动窗口限流（防止恶意刷接口耗尽 Resend 与免费 AI 额度）
async function checkRateLimit(env, bucket, ip, maxCount, windowMs = 2 * 3600 * 1000) {
  const key = `${bucket}:${ip}`;
  const now = Date.now();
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
// 模块 B：前台询盘接收 + 双端多语言通知（管理员 11 渠道 + 客户 4 语回执）
// ============================================================================
async function handleInquirySubmit(request, env, ctx) {
  try {
    const body = await request.json();
    // 1. 蜜罐防机器人
    if (body.hp_trap) return jsonResp({ ok: true });

    // 2. 人机验证（若后台已配 Turnstile 且 2 小时通行证过期则校验）
    const human = await ensureVisitorHuman(request, env, body.turnstile_token);
    if (!human.ok) return jsonResp(human, 403);

    // 3. 单 IP 2 小时限流（最多允许 5 次提交）
    const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const allowed = await checkRateLimit(env, 'inquiry', clientIP, 5);
    if (!allowed) {
      return jsonResp({ ok: false, error: '提交过于频繁，请 2 小时后再试或直接通过页面联系方式联系我们' }, 429);
    }

    const name = (body.customer_name || '').trim();
    const phone = (body.customer_phone || '').trim();
    const email = (body.customer_email || '').trim();
    if (!name || (!phone && !email)) {
      return jsonResp({ ok: false, error: '请填写您的称呼及至少一种联系方式' }, 400);
    }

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

    // 后台异步推送，不卡顿客户页面
    ctx.waitUntil(dispatchAllNotifications(env, inquiryId, {
      lang, buyer_role: body.buyer_role || '-', customer_name: name,
      customer_email: email, customer_phone: phone,
      products_selected: body.products_selected || '全品类/常规目录',
      process_form: body.process_form || '未指定',
      message: body.message || '无', utm_source: body.utm_source || 'direct', ip_address: clientIP
    }));

    return jsonResp({ ok: true, inquiry_id: inquiryId, visitor_pass: human.visitor_pass });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}

async function dispatchAllNotifications(env, inquiryId, data) {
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
  ].join('\n');

  const { results: channels } = await env.DB.prepare(`SELECT * FROM notify_channels WHERE is_enabled = 1`).all();
  const tasks = [];

  for (const ch of channels || []) {
    const config = safeJsonParse(ch.config_json, {});

    if (ch.channel_type !== 'customer_email' && ch.channel_type !== 'customer_sms') {
      tasks.push(
        sendToChannel(ch.channel_type, config, adminTitle, adminMarkdown)
          .then(res => logNotify(env, inquiryId, ch.name, 'admin', res.ok ? 'success' : 'failed', res.detail))
      );
    }

    // 客户自动回执邮件（严格匹配 中/英/日/韩 4种语言，支持 Reply-To 回复进你个人邮箱）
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
      body: `${data.customer_name} 様\n\n甘粛省道地生薬サプライチェーン（58zy.vip）へお問い合わせいただき誠にありがとうございます。\nご指定の品目【${data.products_selected}】につきまして、担当者より2営業時間以内に当日のお見積書およびCOA分析証明書をお送りいたします。\n\n※このメールに直接ご返信いただけます。`
    };
  }
  if (lang === 'ko') {
    return {
      subject: `[58zy.vip] 약재 도매 문의가 정상 접수되었습니다 (접수번호 #${inquiryId})`,
      body: `${data.customer_name} 님 안녕하세요.\n\n중국 간쑤성 도지약재 직공급 플랫폼(58zy.vip)에 문의해 주셔서 감사합니다.\n선택하신 품목 [${data.products_selected}]에 대한 당일 산지 견적서 및 성분/잔류농약 성적서(COA)를 담당자가 2시간 이내에 회신해 드리겠습니다.\n\n본 메일로 직접 회신하실 수 있습니다.`
    };
  }
  if (lang === 'en') {
    return {
      subject: `Inquiry Received (#${inquiryId}) - Gansu Origin Herbs (58zy.vip)`,
      body: `Dear ${data.customer_name},\n\nThank you for contacting Gansu Origin Herbs (58zy.vip).\nWe have received your inquiry regarding [${data.products_selected}] (${data.process_form}). Our specialist will send today's FOB/DDP price sheet and batch COA within 2 business hours.\n\nYou may reply directly to this email if you have additional specs.`
    };
  }
  return {
    subject: `【58zy.vip 陇药源头】已收到您的药材采购询价（编号 #${inquiryId}）`,
    body: `尊敬的 ${data.customer_name} 您好：\n\n感谢您联系甘肃道地药材产地直供平台（58zy.vip）。\n我们已收到您关于【${data.products_selected}】（形态：${data.process_form}）的采购询价，产区负责人将在 2 小时内通过微信、电话或邮件为您提供今日产地实价、货品实拍及批检报告（COA）。\n\n如需补充要求，可直接回复本邮件。`
  };
}


// ============================================================================
// 模块 C：全 9 种机器人 + Resend 邮件（带 Reply-To）+ 短信通用分发器
// ============================================================================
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
          body: JSON.stringify({ embeds: [{ title, description: content, color: 1088578 }] })
        });
        return { ok: res.ok, detail: `HTTP ${res.status}` };
      }

      case 'telegram': {
        const cleanText = `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(content.replace(/\*\*/g, ''))}`;
        const res = await fetch(`https://api.telegram.org/bot${config.bot_token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: config.chat_id, text: cleanText, parse_mode: 'HTML' })
        });
        const text = await res.text();
        return { ok: res.ok && text.includes('"ok":true'), detail: text };
      }

      case 'bark': {
        const server = (config.server_url || 'https://api.day.app').replace(/\/$/, '');
        const res = await fetch(`${server}/push`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_key: config.device_key, title, body: content.replace(/\*\*/g, ''), group: '58zy询盘' })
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
        return { ok: false, detail: `未知渠道类型: ${type}` };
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

/**
 * Resend 发信（默认使用 @mail.58zy.vip，支持 Reply-To 回复直达你常用个人邮箱）
 */
async function sendEmailViaResend(config, subject, textBody) {
  const payload = {
    from: config.from_email || '58zy.vip <noreply@mail.58zy.vip>',
    to: [config.to_email],
    subject: subject,
    html: `<div style="font-family:sans-serif;line-height:1.7;white-space:pre-wrap;">${escapeHtml(textBody)}</div>`
  };
  if (config.reply_to && config.reply_to.includes('@')) {
    payload.reply_to = config.reply_to.trim();
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${config.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return { ok: res.ok, detail: await res.text() };
}


// ============================================================================
// 模块 D：四层大模型轮询兜底网关（单号多模型 -> 跨平台轮询 -> CF Workers AI -> 本地兜底）
// ============================================================================
async function callLLMWith4LayerFallback(env, messages, temperature = 0.35) {
  const strategy = await getSettingJson(env, 'llm_strategy', { mode: 'sequential', cursor: 0, use_cf_ai: true });
  const { results: rawProviders } = await env.DB.prepare(
    `SELECT * FROM llm_providers WHERE is_enabled = 1 ORDER BY priority ASC, id ASC`
  ).all();

  const providers = [...(rawProviders || [])];

  // 如果是“轮询均衡模式”，根据 cursor 轮换起始平台，均匀消耗各家免费额度
  if (strategy.mode === 'round_robin' && providers.length > 1) {
    const startIdx = (Number(strategy.cursor || 0)) % providers.length;
    const rotated = [...providers.slice(startIdx), ...providers.slice(0, startIdx)];
    providers.splice(0, providers.length, ...rotated);
    await saveSetting(env, 'llm_strategy', { ...strategy, cursor: (startIdx + 1) % 100000 });
  }

  const errors = [];

  // 第 1 层 & 第 2 层：遍历外部国内外免费大模型账户，并尝试每个账户逗号分隔的多个模型名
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
            body: JSON.stringify({
              systemInstruction: sys ? { parts: [{ text: sys }] } : undefined,
              contents, generationConfig: { temperature }
            })
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
          const data = await res.json();
          replyText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        } else {
          const res = await fetch(p.base_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${p.api_key}` },
            body: JSON.stringify({ model: modelName, messages, temperature })
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
          const data = await res.json();
          replyText = data.choices?.[0]?.message?.content || '';
        }

        if (!replyText) throw new Error('模型返回空白');

        await env.DB.prepare(`UPDATE llm_providers SET last_error = '', success_count = success_count + 1 WHERE id = ?`).bind(p.id).run();
        return { ok: true, provider_name: p.name, model: modelName, text: replyText };
      } catch (err) {
        lastProviderErr = `[${modelName}] ${err.message}`;
        errors.push(`${p.name}${lastProviderErr}`);
      }
    }

    if (lastProviderErr) {
      await env.DB.prepare(`UPDATE llm_providers SET last_error = ? WHERE id = ?`).bind(lastProviderErr.slice(0, 200), p.id).run();
    }
  }

  // 第 3 层兜底：启用 Cloudflare 自带免费 Workers AI（无需任何第三方 Key，每天 10,000 Neurons 免费）
  if (strategy.use_cf_ai !== false && env.AI) {
    const cfModels = ['@cf/qwen/qwen3.8-27b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'];
    for (const cfModel of cfModels) {
      try {
        const aiResp = await env.AI.run(cfModel, { messages });
        const text = aiResp?.response || aiResp?.choices?.[0]?.message?.content || '';
        if (text) return { ok: true, provider_name: 'Cloudflare自带免费AI兜底', model: cfModel, text };
      } catch (err) {
        errors.push(`CF_AI[${cfModel}]: ${err.message}`);
      }
    }
  }

  throw new Error(errors.join(' | ') || '暂无可用大模型');
}

// 后台一键自动拉取该平台当前还能用的模型列表（方便不懂代码的人不用到处查模型名）
async function handleDetectModels(request) {
  try {
    const { provider_type, base_url, api_key } = await request.json();
    if (!api_key) return jsonResp({ ok: false, error: '请先填入 API Key' }, 400);

    let models = [];
    if (provider_type === 'gemini_native') {
      const base = (base_url || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
      const res = await fetch(`${base}/v1beta/models?key=${api_key}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      const data = await res.json();
      models = (data.models || [])
        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => m.name.replace(/^models\//, ''));
    } else {
      // 自动推导 /models 接口地址
      const modelsUrl = base_url.replace(/\/chat\/completions\/?$/, '/models');
      const res = await fetch(modelsUrl, { headers: { 'Authorization': `Bearer ${api_key}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      const data = await res.json();
      models = (data.data || []).map(m => m.id).slice(0, 40);
    }

    return jsonResp({ ok: true, models });
  } catch (err) {
    return jsonResp({ ok: false, error: '自动获取模型失败（部分小厂未开放 /models 查询，可手动填模型名）：' + err.message }, 400);
  }
}

// 前台 AI 智能导购接口（含第 4 层本地规则终极兜底 + 2小时限流）
async function handlePublicAIChat(request, env) {
  try {
    const body = await request.json();
    const question = (body.question || '').trim();
    const lang = ['zh', 'en', 'ja', 'ko'].includes(body.lang) ? body.lang : 'en';
    if (!question || question.length > 400) {
      return jsonResp({ ok: false, error: '问题长度需在 1–400 字之间' }, 400);
    }

    // 校验 2 小时防刷通行证 & IP 限流（每 2 小时最多 25 次 AI 提问）
    const human = await ensureVisitorHuman(request, env, body.turnstile_token);
    if (!human.ok) return jsonResp(human, 403);

    const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const allowed = await checkRateLimit(env, 'ai_chat', clientIP, 25);
    if (!allowed) {
      return jsonResp({ ok: false, error: 'AI 咨询次数已达 2 小时上限，请直接提交下方询盘表单与我们联系' }, 429);
    }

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
      const sys = `You are the official wholesale & export assistant for 58zy.vip (Gansu Origin Medicinal Herbs: Minxian Angelica, Longxi Astragalus, Weiyuan Codonopsis, etc.). Answer concisely in ${langNames[lang]} using ONLY these verified catalog facts. Never invent exact market prices; invite the buyer to submit the RFQ form for today's live quote & COA sample:\n${knowledge}`;

      const aiRes = await callLLMWith4LayerFallback(env, [
        { role: 'system', content: sys },
        { role: 'user', content: question }
      ], 0.3);

      return jsonResp({ ok: true, reply: aiRes.text, model_used: aiRes.provider_name, visitor_pass: human.visitor_pass });
    } catch (_) {
      // 第 4 层终极本地规则兜底（保证任何情况下永不给客户弹报错！）
      const fallbackReplies = {
        zh: '感谢咨询甘肃道地药材产地直供（58zy.vip）！我们主营岷县当归、陇西黄芪、渭源党参、礼县大黄、河西甘草、民乐板蓝根（50kg起批，全程无硫加工，符合2025版《中国药典》及出口COA标准）。因药材价格随行就市，请在页面下方“获取报价”表单勾选品种并留下微信或邮箱，产区负责人将在 2 小时内发给您今日实价与样品方案。',
        en: 'Thank you for contacting Gansu Origin Herbs (58zy.vip). We supply sulfur-free Angelica sinensis, Astragalus, Codonopsis, Rhubarb, Licorice & Isatis roots (MOQ from 50kg, ChP 2025 / USP / EP compliant with batch COA). Please submit the RFQ form below for today’s live FOB/DDP quotation and sample dispatch.',
        ja: '甘粛省道地生薬直供給プラットフォーム（58zy.vip）へのお問い合わせありがとうございます。無硫黄加工の当帰・黄耆・党参などを50kgから卸売供給しております（COA・植物検疫証明書対応）。本日の最新お見積りとサンプルのご請求は下部フォームより送信ください。',
        ko: '간쑤성 도지약재 직공급 플랫폼(58zy.vip)입니다. 무유황 당귀, 황기, 당삼, 대황, 감초, 판람근을 50kg부터 도매 공급하며 COA 성적서 및 수출 통관 서류를 지원합니다. 당일 견적 및 샘플 신청은 하단 견적 양식을 이용해 주세요.'
      };
      return jsonResp({ ok: true, reply: fallbackReplies[lang], model_used: 'local_fallback', visitor_pass: human.visitor_pass });
    }
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}

// 后台 AI 一键多语翻译（同时生成 英文/日文/韩文 + SEO 标题）
async function handleAdminAITranslate(request, env) {
  try {
    const { zh_name, zh_region, zh_desc, latin_name } = await request.json();
    const prompt = `你是专业中药材外贸与植提翻译专家。请将以下甘肃药材中文资料精准翻译为英文(en)、日文(ja)、韩文(ko)三套专业B2B采购文案及SEO标题。
严格只输出合法 JSON，不要包含 markdown 代码块标记，结构如下：
{"en":{"name":"","badge":"Sulfur-Free · GAP","region":"","shortDesc":"","seoTitle":""},"ja":{"name":"","badge":"無硫黄・GAP産地","region":"","shortDesc":"","seoTitle":""},"ko":{"name":"","badge":"무유황·GAP산지","region":"","shortDesc":"","seoTitle":""}}
中文名称：${zh_name}
拉丁名：${latin_name}
产地：${zh_region}
简介：${zh_desc}`;

    const aiRes = await callLLMWith4LayerFallback(env, [{ role: 'user', content: prompt }], 0.2);
    return jsonResp({ ok: true, result: aiRes.text, provider: aiRes.provider_name });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}


// ============================================================================
// 模块 E：动态 SEO 文件与后台管理基础接口
// ============================================================================
function handleRobotsTxt(url) {
  const txt = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /api/admin/',
    '',
    'User-agent: OAI-SearchBot',
    'Allow: /',
    'User-agent: PerplexityBot',
    'Allow: /',
    'User-agent: ClaudeBot',
    'Allow: /',
    'User-agent: GPTBot',
    'Allow: /',
    '',
    `Sitemap: ${url.origin}/sitemap.xml`
  ].join('\n');
  return new Response(txt, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

async function handleSitemapXml(env, url) {
  const { results: products } = await env.DB.prepare(`SELECT slug FROM products WHERE is_published = 1`).all();
  const urls = [
    `${url.origin}/`,
    `${url.origin}/?lang=zh`,
    `${url.origin}/?lang=en`,
    `${url.origin}/?lang=ja`,
    `${url.origin}/?lang=ko`,
    ...(products || []).map(p => `${url.origin}/herbs/${p.slug}`)
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map(u => `  <url><loc>${escapeHtml(u)}</loc><changefreq>weekly</changefreq></url>`).join('\n') +
    `\n</urlset>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
}

async function handleLlmsTxt(env, url) {
  const { results: products } = await env.DB.prepare(`SELECT slug, latin_name, moq, i18n_json FROM products WHERE is_published = 1`).all();
  const lines = [
    `# Gansu Origin Medicinal Herbs Wholesale (${url.origin})`,
    `> Direct Gansu origin supplier (Minxian, Longxi, Weiyuan, China) of sulfur-free herbs compliant with ChP 2025, USP, and EP standards.`,
    '',
    '## Core Medicinal & Botanical Varieties',
    ...(products || []).map(p => {
      const i18n = safeJsonParse(p.i18n_json, {});
      return `- [${i18n.en?.name || p.slug} / ${i18n.zh?.name || ''}](${url.origin}/herbs/${p.slug}): *${p.latin_name}*, MOQ ${p.moq}. ${i18n.en?.shortDesc || ''}`;
    })
  ];
  return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

// 为 /herbs/[slug] 注入真实 SEO Meta 标签，让谷歌/百度/AI 直接抓到每个品种独立标题
async function handleHerbSeoPage(request, env, slug) {
  const assetUrl = new URL('/index.html', request.url);
  const res = await env.ASSETS.fetch(new Request(assetUrl, request));
  const prod = await env.DB.prepare(`SELECT * FROM products WHERE slug = ? AND is_published = 1`).bind(slug).first();
  if (!prod) return res;

  let html = await res.text();
  const i18n = safeJsonParse(prod.i18n_json, {});
  const title = escapeHtml(`${i18n.zh?.name || slug} | ${i18n.en?.name || ''} - 58zy.vip`);
  const desc = escapeHtml(`${i18n.zh?.shortDesc || ''} ${i18n.en?.shortDesc || ''}`.trim());

  html = html.replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
             .replace(/<meta name="description" content=".*?" \/>/, `<meta name="description" content="${desc}" />`);
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function handlePublicBootstrap(request, env) {
  const [products, coas, settings] = await Promise.all([
    env.DB.prepare(`SELECT * FROM products WHERE is_published = 1 ORDER BY sort_order DESC, id ASC`).all(),
    env.DB.prepare(`SELECT * FROM coa_reports WHERE is_published = 1 ORDER BY id DESC`).all(),
    env.DB.prepare(`SELECT key, value FROM site_settings WHERE key IN ('announcement', 'turnstile_config', 'site_contact')`).all()
  ]);

  // 仅向前台暴露公开的 site_key，绝不暴露 secret_key
  const tsCfg = await getSettingJson(env, 'turnstile_config', { site_key: '', secret_key: '' });
  const clientIP = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
  const passHdr = request.headers.get('X-Visitor-Pass') || '';
  let passValid = false;
  if (passHdr && tsCfg.secret_key) {
    const parsed = await verifyTimedToken(await getAuthSecret(env), passHdr);
    passValid = !!(parsed && parsed.role === 'visitor' && parsed.ip === clientIP);
  }

  const safeSettings = (settings.results || []).filter(s => s.key !== 'turnstile_config');
  return jsonResp({
    ok: true,
    products: products.results,
    coas: coas.results,
    settings: safeSettings,
    turnstile_site_key: tsCfg.secret_key ? tsCfg.site_key : '',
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
  return jsonResp({
    ok: true,
    products: products.results,
    coas: coas.results,
    inquiries: inquiries.results,
    channels: channels.results,
    logs: logs.results,
    llms: llms.results,
    settings: settings.results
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
    ? await sendEmailViaResend({ ...config, to_email: config.reply_to || config.from_email }, '🧪 [58zy.vip 客户回执通道测试]', '这是一封测试回执邮件，确认 mail.58zy.vip 发信与 Reply-To 回复配置均正常。')
    : await sendToChannel(ch.channel_type, config, '🧪 [58zy.vip 管理员通道测试]', '恭喜！此推送渠道配置成功，收到客户询盘时将秒级推送到这里。');
  await logNotify(env, 0, ch.name, 'admin_test', res.ok ? 'success' : 'failed', res.detail);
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
    await env.DB.prepare(`INSERT INTO products (slug, category, latin_name, image_url, moq, sort_order, is_published, i18n_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(d.slug, d.category, d.latin_name, d.image_url || '', d.moq, Number(d.sort_order || 0), d.is_published ? 1 : 0, JSON.stringify(d.i18n || {})).run();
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

// ============================================================================
// 模块 F：通用加密与数据库工具函数
// ============================================================================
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
  const exp = Date.now() + ttlMs;
  const payload = btoa(`${role}|${ip}|${exp}`);
  const sig = await hmacSha256Base64(secret, payload);
  return `${payload}.${sig}`;
}

async function verifyTimedToken(secret, token) {
  try {
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = await hmacSha256Base64(secret, payload);
    if (sig !== expected) return null;
    const [role, ip, expStr] = atob(payload).split('|');
    if (Number(expStr) < Date.now()) return null;
    return { role, ip, exp: Number(expStr) };
  } catch {
    return null;
  }
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Base64(keyStr, msgStr) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msgStr));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

function safeJsonParse(str, fallback) {
  try { return str ? JSON.parse(str) : fallback; } catch { return fallback; }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}
