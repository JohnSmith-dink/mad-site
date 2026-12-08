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

function env(ai, extra = {}) {
  return { AI: ai, RATE_LIMIT_SALT: "salt", MAD_BUCKET: new Bucket(), ...extra };
}

function ask(text, recent = null, ip = "1.2.3.4") {
  return new Request("https://mad.kalts.it/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ text, recent }),
  });
}

// A fake env.AI. message: OpenAI-style choices[0].message; raw: the whole answer as given.
function modelSays(message, { raw, fails } = {}) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, body: input });
      if (fails) throw new Error("AI error");
      return raw !== undefined ? raw : { object: "chat.completion", choices: [{ message }] };
    },
  };
}

const toolCall = (name, args) => ({ role: "assistant", content: null,
  tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });

describe("/api/chat", () => {
  test("a tool call comes back as tool and args", async () => {
    const model = modelSays(toolCall("fight", { stage: "CE-6", times: 3 }));
    const res = await handleChat(ask("最近缺钱帮我弄点"), env(model));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tool: "fight", args: { stage: "CE-6", times: 3 } });
    const sent = model.calls[0];
    expect(sent.model).toBe("@cf/zai-org/glm-4.7-flash");
    expect(sent.body.tools.length).toBe(TOOLS.length);
    expect(sent.body.tools[0].type).toBe("function");
    expect(sent.body.messages[1].content).toBe("最近缺钱帮我弄点");
  });

  test("CHAT_MODEL picks another model", async () => {
    const model = modelSays({ content: "好" });
    await handleChat(ask("你好"), env(model, { CHAT_MODEL: "@cf/qwen/qwen3.8-27b" }));
    expect(model.calls[0].model).toBe("@cf/qwen/qwen3.8-27b");
  });

  test("text answers and the last task as context", async () => {
    const model = modelSays({ role: "assistant", content: "抽卡我做不了，得你自己来。" });
    const res = await handleChat(ask("帮我抽卡", { tool: "fight", args: { stage: "1-7" } }), env(model));
    expect(await res.json()).toEqual({ reply: "抽卡我做不了，得你自己来。" });
    expect(model.calls[0].body.messages[1].content).toContain("fight");
  });

  test("the older Workers AI shape: top-level tool_calls with object arguments, text in response", async () => {
    const call = modelSays(null, { raw: { tool_calls: [{ name: "rogue", arguments: { theme: "Sami", runs: 3 } }] } });
    expect(await (await handleChat(ask("打三局萨米"), env(call))).json()).toEqual({ tool: "rogue", args: { theme: "Sami", runs: 3 } });
    const text = modelSays(null, { raw: { response: "做不到。" } });
    expect(await (await handleChat(ask("帮我抽卡"), env(text))).json()).toEqual({ reply: "做不到。" });
  });

  test("unknown tools, broken arguments and model errors are not passed on", async () => {
    const broken = [
      toolCall("shell", {}),
      { tool_calls: [{ function: { name: "fight", arguments: "{oops" } }] },
    ];
    for (const message of broken) {
      expect((await handleChat(ask("随便"), env(modelSays(message)))).status).toBe(502);
    }
    const odd = modelSays(null, { raw: { tool_calls: [{ name: "fight", arguments: [1] }] } });
    expect((await handleChat(ask("随便"), env(odd))).status).toBe(502);
    expect((await handleChat(ask("随便"), env(modelSays({}, { fails: true })))).status).toBe(502);
    expect((await handleChat(ask("随便"), env(modelSays({}, { raw: null })))).status).toBe(502);
  });

  test("bad requests, no AI binding, switched off", async () => {
    expect((await handleChat(ask(""), env(modelSays({})))).status).toBe(400);
    expect((await handleChat(ask("清日常"), env(undefined))).status).toBe(503);
    expect((await handleChat(ask("清日常"), env(modelSays({}), { CHAT_DISABLED: "1" }))).status).toBe(503);
    const get = new Request("https://mad.kalts.it/api/chat");
    expect((await handleChat(get, env(modelSays({})))).status).toBe(405);
  });

  test("30 a day per device, and a cap for everyone", async () => {
    const model = modelSays({ content: "好" });
    const shared = env(model);
    for (let i = 0; i < 30; i++) expect((await handleChat(ask("你好"), shared)).status).toBe(200);
    expect((await handleChat(ask("你好"), shared)).status).toBe(429);
    expect((await handleChat(ask("你好", null, "5.6.7.8"), shared)).status).toBe(200);
    const capped = env(model, { CHAT_DAILY_CAP: "2" });
    await handleChat(ask("a", null, "1.1.1.1"), capped);
    await handleChat(ask("b", null, "2.2.2.2"), capped);
    expect((await handleChat(ask("c", null, "3.3.3.3"), capped)).status).toBe(429);
    expect(model.calls.length).toBe(33);
  });

  test("long text is cut and replies are capped", async () => {
    const model = modelSays({ content: "长".repeat(1000) });
    const res = await handleChat(ask("字".repeat(500)), env(model));
    expect((await res.json()).reply.length).toBe(400);
    expect(model.calls[0].body.messages[1].content.length).toBe(200);
  });

  test("readModelAnswer ignores empty answers", () => {
    expect(readModelAnswer({})).toBeNull();
    expect(readModelAnswer(null)).toBeNull();
    expect(readModelAnswer({ choices: [{ message: { content: "  " } }] })).toBeNull();
  });
});
