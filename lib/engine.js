/**
 * 群聊的共享常量与错误类型（host-only，不依赖 DSH SDK）。
 *
 * 这里只保留「宿主半」需要、且与运行环境无关的边界值；调度、发言、总结都在
 * lib/index.js 里，因为那些逻辑需要 ctx 服务（llm / sessions / sessionController）。
 */

export const LIMITS = {
  minParticipants: 2,
  maxParticipants: 5,
  /** 结论整理的单次输出上限。 */
  summaryMaxTokens: 900,
  personaChars: 400,
  /** 本场职责指引（房间级，不进 Profile）。 */
  dutyChars: 200,
  topicChars: 2000,
};

export class MuseChatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MuseChatError";
    this.code = code;
  }
}
