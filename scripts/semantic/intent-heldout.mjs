/**
 * 留出集（held-out）：**没有参与过 prompt 调整**的句子。
 *
 * 为什么要有它：
 *   `intent-corpus.mjs` 那 52 条是拿来调 prompt 的。在调过的集合上跑出 100%，
 *   只能说明「prompt 记住了这些说法」，不能说明模型真的理解了不同表达。
 *   所以另建一组没见过的说法，只跑一次，结果照实报。
 *
 * 纪律：**看到这里的跑分之后不要再回去改 prompt 来迎合它们**。
 * 要改就说明「这组也进入调参集了」，然后另建一组新的留出集。
 */

import { MEMBERS } from "./intent-corpus.mjs";

/** 复用一个当前 Topic，测上下文依赖类。 */
const ACTIVE = { trigger: "检索条数上限定 200 还是 20000", topic: "ES 检索上限该定多少" };

export const HELDOUT = Object.freeze([
  // ---- 期望 topic ----
  { id: "t01", text: "让两人把这件事争论到底，别中途收", expect: "topic", why: "「争论到底」+「别中途收」= 多轮推进" },
  { id: "t02", text: "我想看他们互相拆解对方的论证", expect: "topic", why: "「互相拆解对方的」= 后手依赖前手" },
  { id: "t03", text: "从两个立场来回打几轮", expect: "topic", why: "「来回」+「几轮」" },
  { id: "t04", text: "各位轮番反驳，看谁站得住", expect: "topic", why: "「轮番反驳」= 交替回应" },
  { id: "t05", text: "你先说，然后让他专门挑你的漏洞", expect: "topic", why: "后一个发言的条件是前一个说了什么" },
  { id: "t06", text: "别一个人说完了事，让他们交替发言", expect: "topic", why: "否定独白 + 要求交替" },
  { id: "t07", text: "按刚才的分歧再推一轮", expect: "topic", topic: ACTIVE, why: "续接当前 Topic 的分歧" },

  // ---- 期望 response ----
  { id: "p01", text: "帮我评估一下这个改动的风险", expect: "response", why: "评估=结论交付" },
  { id: "p02", text: "做个技术选型对比给我", expect: "response", why: "交付物是一份对比" },
  { id: "p03", text: "他们都各自提交一份评估", expect: "response", why: "「各自提交一份」= 并排交付" },
  { id: "p04", text: "每人给我一条建议", expect: "response", why: "并排交付" },
  { id: "p05", text: "这个设计哪里不合理", expect: "response", why: "单点疑问" },
  { id: "p06", text: "汇总一下大家的意见", expect: "response", why: "整理=单步" },
  { id: "p07", text: "都来说一句欢迎词", expect: "response", why: "每人一句，说给用户" },
  { id: "p08", text: "先给个结论", expect: "response", why: "要一个交付物" },
  { id: "p09", text: "这个报错怎么解", expect: "response", why: "纯技术提问" },
  { id: "p10", text: "顺便问下，上线时间定了吗", expect: "response", topic: ACTIVE, why: "与当前 Topic 无关的新问题" },

  // ---- 期望 response（模糊，拿不准走轻的一侧）----
  { id: "m01", text: "随便说点什么", expect: "response", why: "没有要推进的对象" },
  { id: "m02", text: "你们在吗", expect: "response", why: "寒暄" },
]);

export const HELDOUT_MEMBERS = MEMBERS;
