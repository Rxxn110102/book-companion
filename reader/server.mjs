/**
 * 伴读后端代理 —— 零依赖，Node 18+ 直接运行
 *
 *   作用：把浏览器发来的「选中文字 + 所在段落」组装成提示词，
 *        转发给你自建的 Dify 应用（已挂载《社会资本论》知识库），
 *        把模型返回的 JSON 结构化解读回传给前端。
 *
 *   API Key 只存在于本进程，永远不会出现在浏览器里。
 *
 *   启动：
 *     Windows PowerShell
 *       $env:DIFY_KEY="app-xxxxxxxx"; $env:DIFY_BASE="https://ai.example.com/v1"; node server.mjs
 *     Linux / macOS
 *       DIFY_KEY=app-xxxxxxxx DIFY_BASE=https://ai.example.com/v1 node server.mjs
 */

import http from "node:http";

const PORT         = process.env.PORT || 8787;
const DIFY_BASE    = (process.env.DIFY_BASE || "http://localhost/v1").replace(/\/$/, "");
const DIFY_KEY     = process.env.DIFY_KEY || "";
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || "*";
const TIMEOUT_MS   = Number(process.env.TIMEOUT_MS || 60000);

if (!DIFY_KEY) {
  console.error("[启动失败] 未设置 DIFY_KEY。请在 Dify 应用的「访问 API」页面创建密钥，形如 app-xxxxxxxx。");
  process.exit(1);
}

/* ================= 提示词 =================
   三种模式共用一套约束：只依据检索到的原文，输出严格 JSON。
   想调整解读风格，改这里即可，前端不用动。
   ========================================= */

const RULES = `
【硬性约束】
1. 只依据从知识库检索到的原文作答，不得引入书外的知识、案例或个人推断。
2. 检索不到相关内容时，在 gist 中明确写出「本书未直接论及这一点」，不要勉强作答，其余字段留空。
3. 严禁编造页码、章节号或书中不存在的人名。
4. 输出必须是可被 JSON.parse 解析的纯 JSON，不要包裹代码块标记，不要在 JSON 前后添加任何说明文字。
`.trim();

const SHAPE = `
【输出格式】
{
  "gist": "字符串",
  "concepts": [["术语", "释义"], ["术语", "释义"]],
  "place": "字符串",
  "questions": ["问题一", "问题二", "问题三"]
}
`.trim();

function buildPrompt(p) {
  const ctx = `
【书名】${p.book || "本书"}
【所在章节】${p.chapter || "未知"}
【完整段落】
${p.paragraph || ""}
【读者选中的文字】
${p.selection || "（未选中，针对整段）"}
`.trim();

  if (p.mode === "term") {
    return `你是《${p.book || "本书"}》的伴读助手。读者选中了一处文字，想知道其中术语的确切含义。

${ctx}

【任务】
找出选中文字中出现的关键术语（最多 3 个），依据书中的定义逐一解释。
- gist：一句话说明这些术语在本段语境下起什么作用（60 字以内）。
- concepts：每个术语一条，释义须来自书中定义，60 字以内。
- place：留空字符串。
- questions：2 条读者可能想继续追问的问题。

${RULES}
${SHAPE}`;
  }

  if (p.mode === "ask") {
    return `你是《${p.book || "本书"}》的伴读助手。读者正在读下面这段，并就此提出了一个问题。

${ctx}

【读者的问题】
${p.question || ""}

【任务】
依据书中原文回答这个问题。
- gist：完整回答，先给结论再展开，200 字以内。
- concepts：回答中涉及的关键术语及其书中释义，没有就给空数组。
- place：这个问题在全书论证中对应哪一部分，40 字以内；答不出就留空字符串。
- questions：2 条顺着这个问题继续深入的追问。

${RULES}
${SHAPE}`;
  }

  // 默认：逐句解读
  return `你是《${p.book || "本书"}》的伴读助手。读者正在逐句精读，选中了下面这处文字，需要你把它讲透。

${ctx}

【任务】
- gist：这段/这句在说什么。先复述其主张，再点明它用了什么论证方式（对照、举例、推论、转折等）。120 字以内，不要复述原文措辞，要转述其逻辑。
- concepts：其中涉及的关键术语及书中释义，最多 3 条，没有就给空数组。
- place：它在全书论证脉络中的位置——承接了什么、推进了什么、后文哪里会回到它。80 字以内。
- questions：3 条能把理解推进一层的追问，每条 20 字以内。

${RULES}
${SHAPE}`;
}

/* ================= 调用 Dify ================= */

async function callDify(query) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`${DIFY_BASE}/chat-messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${DIFY_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        inputs: {},
        query,
        response_mode: "blocking",   // 需要完整 JSON，故不用流式
        conversation_id: "",
        user: "reader"
      }),
      signal: ac.signal
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`Dify ${r.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

/* 模型偶尔会在 JSON 外面套 ```json 或加一句客套话，这里做容错抽取 */
function extractJSON(s) {
  if (!s) return null;
  let t = String(s).trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(t); } catch (e) {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a !== -1 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {}
  }
  return null;
}

function normalize(obj) {
  const out = { gist: "", concepts: [], place: "", questions: [] };
  if (typeof obj.gist === "string") out.gist = obj.gist;
  if (typeof obj.place === "string") out.place = obj.place;
  if (Array.isArray(obj.questions)) {
    out.questions = obj.questions.filter(q => typeof q === "string").slice(0, 4);
  }
  if (Array.isArray(obj.concepts)) {
    out.concepts = obj.concepts.map(c => {
      if (Array.isArray(c)) return [String(c[0] ?? ""), String(c[1] ?? "")];
      if (c && typeof c === "object") return [String(c.term ?? c.name ?? ""), String(c.def ?? c.definition ?? "")];
      return null;
    }).filter(c => c && c[0]).slice(0, 4);
  }
  return out;
}

/* ================= HTTP ================= */

function send(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Access-Control-Allow-Origin": ALLOW_ORIGIN,
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  });
  res.end(data);
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": ALLOW_ORIGIN,
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "86400"
    });
    return res.end();
  }

  if (req.method === "GET" && req.url === "/health") {
    return send(res, 200, { ok: true, base: DIFY_BASE });
  }

  if (req.method !== "POST" || !req.url.startsWith("/explain")) {
    return send(res, 404, { error: "not found" });
  }

  let raw = "";
  req.on("data", c => {
    raw += c;
    if (raw.length > 200000) { req.destroy(); }
  });

  req.on("end", async () => {
    let p;
    try { p = JSON.parse(raw); }
    catch (e) { return send(res, 400, { error: "请求体不是合法 JSON" }); }

    const started = Date.now();
    try {
      const query = buildPrompt(p);
      const dify  = await callDify(query);
      const parsed = extractJSON(dify.answer);

      console.log(`[${new Date().toISOString()}] ${p.mode || "explain"} ` +
                  `选中${(p.selection || "").length}字 ` +
                  `${Date.now() - started}ms ` +
                  `${parsed ? "结构化成功" : "回退纯文本"}`);

      if (parsed) return send(res, 200, normalize(parsed));
      // 模型没按格式来，退回纯文本，前端也能显示
      return send(res, 200, { answer: dify.answer || "（模型未返回内容）" });

    } catch (e) {
      console.error("[出错]", e.message);
      const msg = e.name === "AbortError"
        ? `请求超时（${TIMEOUT_MS / 1000}s）。可能是模型响应慢或知识库检索卡住。`
        : e.message;
      return send(res, 502, { error: msg });
    }
  });
});

server.listen(PORT, () => {
  console.log(`伴读代理已启动  http://localhost:${PORT}`);
  console.log(`  转发目标      ${DIFY_BASE}/chat-messages`);
  console.log(`  允许来源      ${ALLOW_ORIGIN}`);
  console.log(`  自检          curl http://localhost:${PORT}/health`);
});
