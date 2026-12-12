import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A socket that is refused before it ever opens: GDF emits "error" then
// "close", the way ECONNREFUSED looked in production on 2026-12-07.
vi.mock("ws", async () => {
  const { EventEmitter } = await import("events");
  class RefusedSocket extends EventEmitter {
    static OPEN = 1;
    readyState = 3;
    constructor() {
      super();
      setTimeout(() => {
        this.emit("error", new Error("connect ECONNREFUSED"));
        this.emit("close");
      }, 0);
    }
    send() {}
    close() {}
  }
  return { default: RefusedSocket };
});

import { env } from "../../../../shared/env";
import { GlobalDatafeedsWebSocketClient } from "./global-datafeeds.websocket-client";

describe("GlobalDatafeedsWebSocketClient connect", () => {
  const original = { enabled: env.GLOBAL_DATAFEEDS_ENABLED, key: env.GLOBAL_DATAFEEDS_API_KEY };

  beforeEach(() => {
    Object.assign(env, { GLOBAL_DATAFEEDS_ENABLED: true, GLOBAL_DATAFEEDS_API_KEY: "test-key" });
  });

  afterEach(() => {
    Object.assign(env, { GLOBAL_DATAFEEDS_ENABLED: original.enabled, GLOBAL_DATAFEEDS_API_KEY: original.key });
  });

  it("rejects a request when the socket closes before authenticating instead of hanging", async () => {
    const client = new GlobalDatafeedsWebSocketClient();

    await expect(
      client.request({ MessageType: "GetHistory" } as never, 60_000),
    ).rejects.toThrow("closed before authentication");

    client.close();
  });

  it("does not block the next serialized request behind a refused connect", async () => {
    const client = new GlobalDatafeedsWebSocketClient();

    await expect(client.request({ MessageType: "GetHistory" } as never, 60_000)).rejects.toThrow();
    await expect(client.request({ MessageType: "GetHistory" } as never, 60_000)).rejects.toThrow(
      "closed before authentication",
    );

    client.close();
  });
});
