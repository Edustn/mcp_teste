import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type {
  JSONRPCMessage,
  MessageExtraInfo
} from "@modelcontextprotocol/sdk/types";
import type {
  Transport,
  TransportSendOptions
} from "@modelcontextprotocol/sdk/shared/transport";

function toJsonString(payload: JSONRPCMessage): string {
  return JSON.stringify(payload);
}

export class WebSocketServerTransport implements Transport {
  sessionId: string;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;

  constructor(private readonly socket: WebSocket, sessionId?: string) {
    this.sessionId = sessionId ?? randomUUID();
  }

  async start(): Promise<void> {
    this.socket.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf-8");
        const message = JSON.parse(text) as JSONRPCMessage;
        this.onmessage?.(message);
      } catch (error) {
        const wrapped = error instanceof Error ? error : new Error(String(error));
        this.onerror?.(wrapped);
      }
    });

    this.socket.on("error", (error) => {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      this.onerror?.(wrapped);
    });

    this.socket.on("close", () => {
      this.onclose?.();
    });
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    return await new Promise((resolve, reject) => {
      this.socket.send(toJsonString(message), (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  async close(): Promise<void> {
    return await new Promise((resolve) => {
      if (this.socket.readyState === this.socket.CLOSED || this.socket.readyState === this.socket.CLOSING) {
        resolve();
        return;
      }

      this.socket.once("close", () => resolve());
      this.socket.close();
    });
  }
}
