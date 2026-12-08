// /api/chat: the launcher's assistant sends the sentences its own rules did not understand.
// The model may only pick one of MAD's tools or answer in text; the launcher checks the tool
// call again and asks the player before spending 理智药 or 源石. The key never leaves the Worker.

import { hashClientIp } from "./feedback.js";

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const DEFAULT_MODEL = "deepseek-flash";
const MAX_TEXT = 200;
const MAX_REPLY = 400;
const PER_DEVICE_PER_DAY = 30;
const DEFAULT_DAILY_CAP = 2000;
const MODEL_TIMEOUT_MS = 8000;

// Keep in step with agent/tools.py in MaaAutomatesDailies.
export const TOOLS = [
  { name: "run_daily", description: "按 MAD 现有设置清一遍日常：基建、公招、信用商店、作战、领奖。今天已清过则不会重复。",
    parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "fight", description: "单独刷一个关卡。times 不填表示刷到理智用完。默认不吃理智药、不碎源石。",
    parameters: { type: "object", properties: {
      stage: { type: "string", description: "关卡代号，如 1-7、CE-6、LS-6" },
      times: { type: "integer", minimum: 1, maximum: 99 },
      medicine: { type: "integer", minimum: 0, maximum: 9, description: "最多使用的理智药数量，玩家明确说了数量才填" },
      stone: { type: "integer", minimum: 0, maximum: 9, description: "最多使用的源石数量，玩家明确说了数量才填" },
    }, required: ["stage"], additionalProperties: false } },
  { name: "award", description: "只领任务奖励（玩家在日常页选了的话也领邮件），一两分钟。",
    parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "rogue", description: "打集成战略。没给的设置用玩家上次在启动器里选的。",
    parameters: { type: "object", properties: {
      theme: { type: "string", enum: ["Phantom", "Mizuki", "Sami", "Sarkaz", "JieGarden", "BlackFlow"],
               description: "Phantom 傀影，Mizuki 水月，Sami 萨米，Sarkaz 萨卡兹，JieGarden 界园，BlackFlow 黑流" },
      mode: { type: "integer", enum: [0, 1, 4], description: "0 刷等级，1 刷源石锭，4 凹开局" },
      runs: { type: "integer", minimum: 1, maximum: 99 },
    }, additionalProperties: false } },
  { name: "reclaim", description: "在沙洲遗闻刷生息演算点数，到时间停。没给的设置用玩家上次在启动器里选的。",
    parameters: { type: "object", properties: {
      mode: { type: "integer", enum: [0, 1], description: "0 进出关卡，1 做道具" },
      minutes: { type: "integer", enum: [60, 120, 240] },
    }, additionalProperties: false } },
  { name: "get_status", description: "查看今天日常是否完成、是否有任务在跑、定时设置和今天单独刷过的关卡。",
    parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "stop", description: "停止当前正在运行的任务。",
    parameters: { type: "object", properties: {}, additionalProperties: false } },
];
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

const SYSTEM_PROMPT = [
  "你是 MAD（明日方舟日常托管）启动器里的助手，玩家是明日方舟国服老玩家。",
  "玩家想让 MAD 做事时，调用一个最合适的工具；只调用一个。",
  "没说的设置就不填，启动器会用玩家上次的选择。",
  "理智药和源石：只有玩家明确说了数量才填 medicine / stone，否则一律不填。",
  "MAD 做不到的事（抽卡、换干员、打活动剧情等），用一两句中文直接说明做不到，不要编造功能。",
  "和 MAD 无关的闲聊，简短回应一句，再提醒可以让你清日常、刷图、打集成战略或生息演算。",
  "回答用简体中文，不超过三句，不用 Markdown。",
].join("\n");

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function readCount(bucket, key) {
  const obj = await bucket.get(key);
  if (!obj) return 0;
  try {
    const n = JSON.parse(await obj.text()).count;
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function writeCount(bucket, key, count) {
  await bucket.put(key, JSON.stringify({ count }), { httpMetadata: { contentType: "application/json" } });
}

function describeRecent(recent) {
  if (!recent || typeof recent !== "object" || !TOOL_NAMES.has(recent.tool)) return "";
  const args = recent.args && typeof recent.args === "object" && !Array.isArray(recent.args) ? recent.args : {};
  return `（这次聊天里上一个开始的任务：${recent.tool} ${JSON.stringify(args).slice(0, 200)}）`;
}

// The model's answer → {tool, args} or {reply}; anything else is null.
export function readModelAnswer(data) {
  const message = data && data.choices && data.choices[0] && data.choices[0].message;
  if (!message) return null;
  const call = Array.isArray(message.tool_calls) ? message.tool_calls[0] : null;
  if (call && call.function && TOOL_NAMES.has(call.function.name)) {
    let args = {};
    if (call.function.arguments) {
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        return null;
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    return { tool: call.function.name, args };
  }
  const text = typeof message.content === "string" ? message.content.trim() : "";
  return text ? { reply: text.slice(0, MAX_REPLY) } : null;
}

export async function handleChat(request, env, fetchImpl = fetch) {
  if (request.method.toUpperCase() !== "POST") return json({ error: "method" }, 405);
  if (!env || !env.CHAT_API_KEY || !env.MAD_BUCKET) return json({ error: "unavailable" }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const text = body && typeof body.text === "string" ? body.text.trim().slice(0, MAX_TEXT) : "";
  if (!text) return json({ error: "bad_request" }, 400);

  const day = today();
  const device = await hashClientIp(request.headers.get("CF-Connecting-IP"), day, env);
  const deviceKey = `private/chat-rl/${day}/${device}.json`;
  const totalKey = `private/chat-rl/${day}/total.json`;
  const cap = Number.parseInt(env.CHAT_DAILY_CAP, 10) > 0 ? Number.parseInt(env.CHAT_DAILY_CAP, 10) : DEFAULT_DAILY_CAP;
  const [mine, total] = await Promise.all([readCount(env.MAD_BUCKET, deviceKey), readCount(env.MAD_BUCKET, totalKey)]);
  if (mine >= PER_DEVICE_PER_DAY || total >= cap) return json({ error: "limit" }, 429);
  // Counted before the call, so failed calls cost the device a turn too (no free retries).
  await Promise.all([writeCount(env.MAD_BUCKET, deviceKey, mine + 1), writeCount(env.MAD_BUCKET, totalKey, total + 1)]);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
  let data;
  try {
    const response = await fetchImpl(DEEPSEEK_URL, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.CHAT_API_KEY}` },
      body: JSON.stringify({
        model: env.CHAT_MODEL || DEFAULT_MODEL,
        thinking: { type: "disabled" },
        max_tokens: 300,
        tool_choice: "auto",
        tools: TOOLS.map((t) => ({ type: "function", function: t })),
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: text + describeRecent(body.recent) },
        ],
      }),
    });
    if (!response.ok) return json({ error: "unavailable" }, 502);
    data = await response.json();
  } catch {
    return json({ error: "unavailable" }, 502);
  } finally {
    clearTimeout(timer);
  }
  const answer = readModelAnswer(data);
  return answer ? json(answer) : json({ error: "unavailable" }, 502);
}
