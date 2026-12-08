import { describe, expect, test } from "bun:test";
import { handleChat, readModelAnswer, TOOLS } from "../src/chat.js";

class Bucket {
  constructor() {
    this.store = new Map();
  }
  async put(key, value) {
    this.store.set(key, String(value));
  }
  async get(key) {
    if (!this.store.has(key)) return null;
    const text = this.store.get(key);
    return { async text() { return text; } };
  }
}

function env(extra = {}) {
  return { CHAT_API_KEY: "test-key", RATE_LIMIT_SALT: "salt", MAD_BUCKET: new Bucket(), ...extra };
}

function ask(text, recent = null, ip = "1.2.3.4") {
  return new Request("https://mad.kalts.it/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ text, recent }),
  });
}

function modelSays(message, status = 200) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    return new Response(JSON.stringify({ choices: [{ message }] }), { status });
  };
  impl.calls = calls;
  return impl;
}

const toolCall = (name, args) => ({ role: "assistant", content: null,
  tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });

describe("/api/chat", () => {
  test("a tool call comes back as tool and args", async () => {
    const model = modelSays(toolCall("fight", { stage: "CE-6", times: 3 }));
    const res = await handleChat(ask("龙门币不够了帮我弄点"), env(), model);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tool: "fight", args: { stage: "CE-6", times: 3 } });
    const sent = model.calls[0];
    expect(sent.url).toBe("https://api.deepseek.com/chat/completions");
    expect(sent.auth).toBe("Bearer test-key");
    expect(sent.body.model).toBe("deepseek-flash");
    expect(sent.body.thinking).toEqual({ type: "disabled" });
    expect(sent.body.tools.length).toBe(TOOLS.length);
    expect(sent.body.messages[1].content).toBe("龙门币不够了帮我弄点");
  });

  test("text answers and the last task as context", async () => {
    const model = modelSays({ role: "assistant", content: "抽卡我做不了，得你自己来。" });
    const res = await handleChat(ask("帮我抽卡", { tool: "fight", args: { stage: "1-7" } }), env(), model);
    expect(await res.json()).toEqual({ reply: "抽卡我做不了，得你自己来。" });
    expect(model.calls[0].body.messages[1].content).toContain("fight");
  });

  test("unknown tools, broken arguments and model errors are not passed on", async () => {
    for (const message of [toolCall("shell", {}), { tool_calls: [{ function: { name: "fight", arguments: "{oops" } }] }]) {
      const res = await handleChat(ask("随便"), env(), modelSays(message));
      expect(res.status).toBe(502);
    }
    expect((await handleChat(ask("随便"), env(), modelSays({}, 402))).status).toBe(502);
    const throws = async () => { throw new Error("network"); };
    expect((await handleChat(ask("随便"), env(), throws)).status).toBe(502);
  });

  test("bad requests and a missing key", async () => {
    expect((await handleChat(ask(""), env(), modelSays({}))).status).toBe(400);
    expect((await handleChat(ask("清日常"), env({ CHAT_API_KEY: "" }), modelSays({}))).status).toBe(503);
    const get = new Request("https://mad.kalts.it/api/chat");
    expect((await handleChat(get, env(), modelSays({}))).status).toBe(405);
  });

  test("30 a day per device, and a cap for everyone", async () => {
    const shared = env();
    const model = modelSays({ content: "好" });
    for (let i = 0; i < 30; i++) expect((await handleChat(ask("你好"), shared, model)).status).toBe(200);
    expect((await handleChat(ask("你好"), shared, model)).status).toBe(429);
    expect((await handleChat(ask("你好", null, "5.6.7.8"), shared, model)).status).toBe(200);
    const capped = env({ CHAT_DAILY_CAP: "2" });
    await handleChat(ask("a", null, "1.1.1.1"), capped, model);
    await handleChat(ask("b", null, "2.2.2.2"), capped, model);
    expect((await handleChat(ask("c", null, "3.3.3.3"), capped, model)).status).toBe(429);
    expect(model.calls.length).toBe(33);
  });

  test("long text is cut and replies are capped", async () => {
    const model = modelSays({ content: "长".repeat(1000) });
    const res = await handleChat(ask("字".repeat(500)), env(), model);
    expect((await res.json()).reply.length).toBe(400);
    expect(model.calls[0].body.messages[1].content.length).toBe(200);
  });

  test("readModelAnswer ignores empty answers", () => {
    expect(readModelAnswer({})).toBeNull();
    expect(readModelAnswer({ choices: [{ message: { content: "  " } }] })).toBeNull();
  });
});
