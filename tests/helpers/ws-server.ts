// 最小的 WebSocket 服务端:只为测试收发文本帧,记录握手头。不处理分片与扩展。
import { createHash } from "node:crypto";
import * as http from "node:http";
import type { Duplex } from "node:stream";

export type TestSocket = {
  headers: http.IncomingHttpHeaders;
  send(value: unknown): void;
  close(): void;
};

export async function wsServer(
  onMessage: (socket: TestSocket, message: Record<string, unknown>) => void,
  options: {
    reject?: () => boolean;
    onHttp?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  } = {},
): Promise<{ url: string; connections: TestSocket[]; close(): Promise<void> }> {
  const connections: TestSocket[] = [];
  const raw = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    if (options.onHttp) options.onHttp(req, res);
    else res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    if (options.reject?.()) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    raw.add(socket);
    const frame = (opcode: number, payload: Buffer) => {
      const head =
        payload.length < 126
          ? Buffer.from([0x80 | opcode, payload.length])
          : payload.length < 65536
            ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255])
            : Buffer.concat([
                Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0]),
                Buffer.from(new Uint32Array([payload.length]).buffer).reverse(),
              ]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
    };
    const connection: TestSocket = {
      headers: req.headers,
      send: (value) => frame(1, Buffer.from(JSON.stringify(value))),
      close: () => {
        frame(8, Buffer.alloc(0));
        socket.end();
      },
    };
    connections.push(connection);
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 2) return;
        const opcode = (pending[0] as number) & 15;
        let length = (pending[1] as number) & 127;
        let offset = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) return;
          length = Number(pending.readBigUInt64BE(2));
          offset = 10;
        }
        if (pending.length < offset + 4 + length) return;
        const mask = pending.subarray(offset, offset + 4);
        const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++)
          payload[i] = (payload[i] as number) ^ (mask[i % 4] as number);
        pending = pending.subarray(offset + 4 + length);
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode === 1) onMessage(connection, JSON.parse(payload.toString("utf8")));
      }
    });
    socket.on("close", () => raw.delete(socket));
    socket.on("error", () => raw.delete(socket));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    connections,
    close: async () => {
      for (const socket of raw) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
