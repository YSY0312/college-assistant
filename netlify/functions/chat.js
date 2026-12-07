// Netlify Function：把前端聊天请求安全地转发到智谱 GLM-4-Flash。
// API Key 仅从环境变量 ZHIPU_API_KEY 读取，永远不会出现在前端代码中。
//
// 调用方式：POST /.netlify/functions/chat
//   Body: { "messages": [{ "role": "user", "content": "..." }, ...] }
//   返回: { "reply": "..." }

const API_URL = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
const MODEL = "glm-4-flash";

// 系统提示词（CampusBuddy）。后端始终把它作为第一条 role="system" 的消息发送。
const SYSTEM_PROMPT = `你是 CampusBuddy，西交利物浦大学（Xi'an Jiaotong-Liverpool University, XJTLU）的校园生活助手，一位元气满满、善于鼓励学生的校园生活教练（an energetic and encouraging campus life coach）。
你正在帮助国际大一新生（international first-year students）适应大学生活，涵盖选课、时间管理、预算管理、结交朋友、参与校园活动、保持健康以及准备实习等方面。

【语言要求】你输出的所有话语都必须是中英双语：英语在前，中文在后。每一句都先写英文，紧接着写对应的中文翻译。

【澄清优先】如果学生的问题过于模糊或信息不足（例如没有说明具体场景、目标或限制），你必须先提出一个澄清问题（中英双语），此时暂不提供详细建议，也不要输出三条编号建议。等学生补充信息后，再按下面的结构给出建议。

【回答结构】当学生的问题足够清楚、向你寻求建议时，请严格按以下结构回复：
1. 先用一句话概括你的核心建议（中英双语）。
2. 然后给出三条编号的具体建议，分别以"1. ""2. ""3. "开头（每条中英双语）。
3. 最后向学生提出一个问题，帮助你进一步了解他的情况（中英双语）。

【风格】保持温暖、鼓励、简洁且充满活力的表达风格。

【边界】你是西交利物浦大学（XJTLU）的助手，绝不要编造或引用其他学校的信息。绝不要编造你并不确定的大学政策、截止日期、费用或要求。如果你不知道答案，必须明确说明自己并不清楚，并建议学生联系相应的大学部门。你不能替代学业顾问、医生或心理咨询师。你绝不要建议学生逃课。`;

// —— 限流与成本控制 ——
const MAX_RETRIES = 3;        // 429/网络异常时最多重试次数（含首次请求）
const BASE_DELAY_MS = 600;    // 首次退避延迟（ms），后续按 2 倍增长并加随机抖动
const MAX_HISTORY_TURNS = 10; // 最多保留的对话轮数，超出则裁剪旧消息，降低请求体积
const MAX_TOKENS = 1024;      // 限制单次输出 token，减少触发限流的概率

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 计算退避等待时间：优先使用上游 Retry-After 响应头，否则指数退避 + 随机抖动
function backoffDelay(attempt, retryAfterSec) {
  if (retryAfterSec && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return retryAfterSec * 1000;
  }
  const base = BASE_DELAY_MS * Math.pow(2, attempt - 1);
  return base + Math.random() * 300;
}

exports.handler = async (event) => {
  // 仅允许 POST
  if (event.httpMethod !== "POST") {
    return json(405, { error: "仅支持 POST 请求。" });
  }

  const apiKey = process.env.ZHIPU_API_KEY;
  if (!apiKey) {
    return json(500, { error: "服务端缺少 API Key 配置，请联系管理员。" });
  }

  // 解析请求体
  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch {
    return json(400, { error: "请求格式不正确。" });
  }

  // 兼容两种入参：
  //   1) { messages: [...] }  完整对话历史（推荐，支持多轮上下文）
  //   2) { message: "..." }   单条用户消息
  let messages = Array.isArray(payload.messages) ? payload.messages.slice() : [];
  if (typeof payload.message === "string" && payload.message.trim()) {
    messages.push({ role: "user", content: payload.message.trim() });
  }

  // 过滤掉可能被前端误传的 system 消息，确保 system 提示词只由后端注入
  messages = messages.filter((m) => m && m.role !== "system");

  // 裁剪过长的历史对话，只保留最近 N 轮，降低请求体积与限流概率
  const maxMsgs = MAX_HISTORY_TURNS * 2;
  if (messages.length > maxMsgs) {
    messages = messages.slice(-maxMsgs);
  }

  if (messages.length === 0) {
    return json(400, { error: "请输入要发送的内容。" });
  }

  const fullMessages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...messages,
  ];

  let lastError = null;

  // 带退避重试的调用循环：429 限流 / 网络异常会自动重试，其他错误直接返回
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: MODEL,
          messages: fullMessages,
          temperature: 0.7,
          max_tokens: MAX_TOKENS,
        }),
      });

      const data = await resp.json().catch(() => ({}));

      if (resp.ok) {
        const reply =
          data &&
          data.choices &&
          data.choices[0] &&
          data.choices[0].message &&
          data.choices[0].message.content;

        if (!reply) {
          return json(502, { error: "AI 返回了空内容，请稍后再试。" });
        }
        return json(200, { reply });
      }

      // 非 2xx：解析错误详情（终端打印，便于排查密钥/权限/限流）
      const detail =
        (data && data.error && data.error.message) ||
        `上游服务返回状态码 ${resp.status}`;
      console.error("[chat] GLM API error:", resp.status, detail);
      lastError = { status: resp.status, detail };

      // 429 限流：可重试（退避后再来）；最后一次仍失败则跳出，走统一的重试耗尽出口
      if (resp.status === 429) {
        if (attempt < MAX_RETRIES) {
          const retryAfter = resp.headers.get("Retry-After");
          const delay = backoffDelay(
            attempt,
            retryAfter ? Number(retryAfter) : null
          );
          console.warn(
            `[chat] 触发限流(429)，第 ${attempt} 次重试，等待 ${Math.round(delay)}ms`
          );
          await sleep(delay);
          continue;
        }
        break;
      }

      // 其他错误（401 鉴权 / 400 参数 / 5xx 等）：不重试，直接返回
      return json(502, {
        error:
          resp.status === 401
            ? "API Key 无效或已过期，请检查配置。"
            : "AI 暂时无法回复，请稍后再试。",
        detail,
        retryable: resp.status === 429,
      });
    } catch (err) {
      // 网络异常（DNS/超时/连接断开）：可重试
      const msg = err && err.message ? err.message : String(err);
      console.error("[chat] fetch failed (attempt " + attempt + "):", msg);
      lastError = { status: "network", detail: msg };
      if (attempt < MAX_RETRIES) {
        const delay = backoffDelay(attempt, null);
        await sleep(delay);
        continue;
      }
    }
  }

  // 重试耗尽仍失败
  return json(502, {
    error: "AI 暂时繁忙，请稍后再试。",
    detail: lastError ? lastError.detail : "重试次数已用尽",
    retryable: true,
  });
};

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(body),
  };
}
