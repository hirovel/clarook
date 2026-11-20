import { expect } from "vitest";

/** 旧日志复制到新文件时，在原事件后追加的唯一元数据。 */
export function expectedSessionIdentity(parentSession?: string) {
  return {
    type: "session/identity",
    at: expect.any(String),
    sessionId: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
    ...(parentSession && { parentSession }),
  };
}
