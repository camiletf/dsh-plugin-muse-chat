import { createTurns } from "../lib/runtime/turns.js";
import { createFinalize } from "../lib/runtime/finalize.js";

const room = {
  id: "room-dbg", style: "chat", planKind: "single",
  participants: [
    { id: "p1", name: "架构师", role: "架构", provider: "mock", model: "m1", profileId: "prof-a" },
  ],
  messages: [], memories: [], memoryEvents: [], interactions: [], conclusions: [], turns: [],
};
const store = { persist() {}, persistRooms() {} };
const turns = createTurns({ store });
const finalize = createFinalize({ store, turns });
turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "存储怎么选" });
turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "我建议用 jsonl，写起来简单" });

const payload = {
  answer: "x", evidence: [],
  issues: [{ id: "存储选型", question: "存储选哪个" }],
  memories: [{
    kind: "decision", issueId: "存储选型", title: "采用 jsonl", content: "用 jsonl 存",
    claimedBy: "架构师", quote: "我建议用 jsonl",
  }],
};
const llm = {
  stream() {
    return (async function* () {
      yield { type: "text-delta", text: JSON.stringify(payload) };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
  },
};
await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
console.log("memory.status =", room.jobs.memory.status);
console.log("memory.error  =", room.jobs.memory.error || "(无)");
console.log("memories =", JSON.stringify(room.memories.map((m) => ({ kind: m.kind, title: m.title, issueId: m.issueId })), null, 1));
console.log("registry =", JSON.stringify(room.issueRegistry || null));
