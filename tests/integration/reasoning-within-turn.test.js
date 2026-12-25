// The model gets its own reasoning back between the steps of one turn.
//
// gpt-oss decides in its reasoning what a tool result is for. Asked to carry on
// from the result without it, it often wrote garbage into the answer. The other
// half matters as much: reasoning kept in the history
// was once two and a half times the size of the answers, sent and paid for on
// every later call. So it is there within the turn, counted by the budgets
// while it is, and gone when the turn is over.
//
// The loop runs for real against a fake provider; what is checked is the
// request bodies that leave.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { createMockStore } from "../helpers/mock-store.js";

const workdir = vi.hoisted(() => ({ path: "/tmp/flint-reasoning-within-turn-test" }));
const cfg = vi.hoisted(() => ({
  apiKey: "test-key",
  model: "some/model",
  fallbackModel: null,
  provider: "openrouter",
  projectRoot: process.cwd(),
  workdir: "/tmp/flint-reasoning-within-turn-test",
  sessionsDir: "/tmp/flint-reasoning-within-turn-test/sessions",
  maxIterations: 50,
  compressAfterTokens: 100000,
}));
const mode = vi.hoisted(() => ({ stream: true }));
const swapSizes = vi.hoisted(() => []);

vi.mock("../../src/config.js", () => ({ config: cfg }));
vi.mock("../../src/agent/intent.js", () => ({
  classifyIntent: async () => ({ intent: "complex_multi", tools: [], max_steps: 30, changes: "maybe", fallback: false }),
  filterToolsByManifest: (defs) => defs,
  formatIntentHint: () => "",
}));
vi.mock("../../src/agent/modes.js", () => ({ getModeForIntent: () => null, listModes: () => [] }));
vi.mock("../../src/memory/store.js", () => ({
  loadAll: () => [], insertMemory: () => ({}), searchMemories: () => [], getMemory: () => null,
  listRecentMemories: () => [], deleteMemory: () => false,
  getMemoryStats: () => ({ total: 0, byCategory: {}, oldest: null, newest: null }),
  clearAllMemories: vi.fn(),
}));
vi.mock("../../src/memory/markdown.js", () => ({ updateMemoryMd: vi.fn(), readMemoryMdHead: () => "" }));
vi.mock("../../src/memory/facts.js", () => ({ extractFacts: async () => [], addFact: () => {}, formatForPrompt: () => "" }));
vi.mock("../../src/memory/patterns.js", () => ({ recordPattern: () => {}, compilePreferences: () => ({}), formatForPrompt: () => "" }));
// The loop always streams; the same loop is run over whole answers too.
vi.mock("../../src/api/client.js", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, chatCompletion: (m, t, onToken, opts) => real.chatCompletion(m, t, onToken, { ...opts, stream: mode.stream }) };
});
vi.mock("../../src/agent/swap.js", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, swapActive: (tokens, from) => { swapSizes.push(tokens); return real.swapActive(tokens, from); } };
});

const callsTool = (id, extra = {}) => ({
  content: "",
  ...extra,
  tool_calls: [{ index: 0, id, type: "function", function: { name: "list_directory", arguments: JSON.stringify({ path: workdir.path }) } }],
});
const says = (content, extra = {}) => ({ content, ...extra });
const refuses = (status, text) => ({ refuse: status, text });

/** The provider's answer, streamed (reasoning split over two chunks) or whole. */
function respond(message) {
  if (message.refuse) return new Response(message.text, { status: message.refuse });
  const usage = { prompt_tokens: 10, completion_tokens: 5 };
  if (!mode.stream) return Response.json({ id: "g", choices: [{ message: { role: "assistant", ...message } }], usage });
  const { content, tool_calls, ...thought } = message;
  const half = (part) => Object.fromEntries(Object.entries(thought).map(([k, v]) => {
    const cut = Math.floor(v.length / 2);
    return [k, part ? v.slice(cut) : v.slice(0, cut)];
  }));
  const deltas = [...(Object.keys(thought).length ? [half(0), half(1)] : []), { content, ...(tool_calls ? { tool_calls } : {}) }];
  return new Response([
    ...deltas.map((delta) => `data: ${JSON.stringify({ id: "g", choices: [{ delta }] })}`),
    `data: ${JSON.stringify({ choices: [], usage })}`,
    "data: [DONE]",
    "",
  ].join("\n\n"));
}

/** Runs one turn per user message; returns each request's messages and the history. */
async function converse(answers, userMessages = ["What is in the folder?"]) {
  const sent = [];
  globalThis.fetch = vi.fn(async (url, init) => {
    if (!init?.body) return Response.json({ data: [] });
    const body = JSON.parse(init.body);
    if (!body.tools?.length) return respond(says("ok"));
    sent.push(body);
    return respond(answers[sent.length - 1] || says("out of script"));
  });
  vi.resetModules();
  const { initRegistry } = await import("../../src/tools/registry.js");
  const { runAgent } = await import("../../src/agent/agent.js");
  initRegistry(createMockStore());
  const history = [{ role: "system", content: "You are helpful" }];
  for (const content of userMessages) {
    history.push({ role: "user", content });
    await runAgent(history, {});
  }
  return { sent, history };
}

/** The reasoning fields on the assistant messages of one request, in order. */
const reasoningIn = (body) => body.messages
  .filter((m) => m.role === "assistant")
  .map(({ reasoning, reasoning_content }) => ({
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(reasoning_content !== undefined ? { reasoning_content } : {}),
  }));

let realFetch;
beforeEach(() => {
  realFetch = globalThis.fetch;
  mkdirSync(workdir.path, { recursive: true });
  Object.assign(cfg, { model: "some/model", fallbackModel: null, compressAfterTokens: 100000 });
  mode.stream = true;
  swapSizes.length = 0;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  rmSync(workdir.path, { recursive: true, force: true });
});

describe.each([["streamed", true], ["whole", false]])("reasoning within a turn, %s answers", (_name, stream) => {
  beforeEach(() => { mode.stream = stream; });

  it.each(["reasoning", "reasoning_content"])("goes back as %s, the field it came in, and is gone in the next turn", async (field) => {
    const { sent, history } = await converse([
      callsTool("c1", { [field]: "I will list the folder first." }),
      callsTool("c2", { [field]: "Once more, to be sure." }),
      says("It is empty.", { [field]: "Nothing there, say so." }),
      says("You are welcome."),
    ], ["What is in the folder?", "Thanks"]);

    expect(sent).toHaveLength(4);
    expect(reasoningIn(sent[1])).toEqual([{ [field]: "I will list the folder first." }]);
    expect(reasoningIn(sent[2])).toEqual([{ [field]: "I will list the folder first." }, { [field]: "Once more, to be sure." }]);
    // The first call of the next turn: three assistant messages, no reasoning.
    expect(reasoningIn(sent[3])).toEqual([{}, {}, {}]);
    expect(reasoningIn({ messages: history })).toEqual([{}, {}, {}, {}]);
  });

  it("a provider that sends no reasoning gets no new field", async () => {
    const { sent } = await converse([callsTool("c1"), says("It is empty.")]);
    const [assistant] = sent[1].messages.filter((m) => m.role === "assistant");
    expect(Object.keys(assistant).sort()).toEqual(["content", "role", "tool_calls"]);
  });
});

describe("who does not get it back", () => {
  it("anyone, with FLINT_TURN_REASONING=0: the requests are those of a model that sent none", async () => {
    const script = (extra) => [callsTool("c1", extra), callsTool("c2", extra), says("It is empty.", extra)];
    const without = await converse(script({}));
    vi.stubEnv("FLINT_TURN_REASONING", "0");
    const off = await converse(script({ reasoning: "Look first." }));
    expect(off.sent).toHaveLength(3);
    expect(off.sent).toEqual(without.sent);
  });

  it("a model whose reasoning Flint strips", async () => {
    cfg.model = "deepseek/deepseek-r1";
    const { sent, history } = await converse([callsTool("c1", { reasoning: "Look first." }), says("<think>Say so.</think>It is empty.")]);
    expect(reasoningIn(sent[1])).toEqual([{}]);
    expect(history.at(-1).content).toBe("It is empty.");
  });

  it("the fallback model, which did not think it", async () => {
    cfg.fallbackModel = "spare/model";
    const { sent } = await converse([
      callsTool("c1", { reasoning: "Look first." }),
      refuses(404, "no such model"),
      says("It is empty."),
    ]);
    expect(sent.map((b) => b.model)).toEqual(["some/model", "some/model", "spare/model"]);
    expect(reasoningIn(sent[2])).toEqual([{}]);
  });

  it("a provider that refuses the field: asked again without it, for the rest of the turn", async () => {
    const { sent, history } = await converse([
      callsTool("c1", { reasoning: "Look first." }),
      refuses(400, "messages.2.reasoning: Extra inputs are not permitted"),
      callsTool("c2", { reasoning: "And again." }),
      says("It is empty."),
    ]);
    expect(sent.map(reasoningIn)).toEqual([[], [{ reasoning: "Look first." }], [{}], [{}, {}]]);
    expect(history.at(-1).content).toBe("It is empty.");
  });
});

describe("the budgets count it while it is there", () => {
  // 4000 characters, a thousand tokens by the budgets' count. The provider
  // reports a prompt of 10 tokens, so only counting the text can see it.
  const long = (letter) => letter.repeat(4000);
  const script = () => [
    callsTool("c1", { reasoning: long("a") }),
    callsTool("c2", { reasoning: long("b") }),
    callsTool("c3", { reasoning: long("c") }),
    says("It is empty."),
  ];

  it("under the compression threshold all of the turn's reasoning is kept", async () => {
    const { sent } = await converse(script());
    expect(reasoningIn(sent[3]).map((r) => r.reasoning?.[0])).toEqual(["a", "b", "c"]);
  });

  it("over it, only the last step's is", async () => {
    cfg.compressAfterTokens = 1800;
    const { sent } = await converse(script());
    expect(reasoningIn(sent[1]).map((r) => r.reasoning?.[0])).toEqual(["a"]);
    expect(reasoningIn(sent[2]).map((r) => r.reasoning?.[0])).toEqual([undefined, "b"]);
    expect(reasoningIn(sent[3]).map((r) => r.reasoning?.[0])).toEqual([undefined, undefined, "c"]);
  });

  it("the swap budget sees it", async () => {
    await converse(script());
    expect(swapSizes[1] - swapSizes[0]).toBeGreaterThanOrEqual(1000);
    expect(swapSizes[3] - swapSizes[0]).toBeGreaterThanOrEqual(3000);
  });
});
