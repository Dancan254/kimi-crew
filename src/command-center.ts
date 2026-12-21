import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { COMMAND_CENTER_WEBSOCKET_JS, COMMAND_CENTER_WORKLET_JS } from "./command-center-websocket.js";
import {
  COMMAND_CENTER_CSS,
  COMMAND_CENTER_HTML,
  COMMAND_CENTER_JS,
  commandCenterCss,
  commandCenterHtml,
  commandCenterJs,
} from "./command-center-page.js";

export { COMMAND_CENTER_WEBSOCKET_JS, COMMAND_CENTER_WORKLET_JS } from "./command-center-websocket.js";

export {
  COMMAND_CENTER_CSS,
  COMMAND_CENTER_HTML,
  COMMAND_CENTER_JS,
  commandCenterCss,
  commandCenterHtml,
  commandCenterJs,
};

export interface CommandCenterOptions {
  host?: string;
  port?: number;
  livekitClientPath?: string;
}

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self' https: wss: ws:",
  "media-src 'self' blob:",
  "img-src 'self' data:",
  "font-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
  "Cache-Control": "no-store",
};

const STATIC_ROUTES = {
  "/": { contentType: "text/html; charset=utf-8", content: COMMAND_CENTER_HTML },
  "/assets/command-center.js": { contentType: "text/javascript; charset=utf-8", content: COMMAND_CENTER_JS },
  "/assets/command-center-websocket.js": { contentType: "text/javascript; charset=utf-8", content: COMMAND_CENTER_WEBSOCKET_JS },
  "/assets/pcm-capture-worklet.js": { contentType: "text/javascript; charset=utf-8", content: COMMAND_CENTER_WORKLET_JS },
  "/assets/command-center.css": { contentType: "text/css; charset=utf-8", content: COMMAND_CENTER_CSS },
} as const;

type StaticRoute = keyof typeof STATIC_ROUTES | "/vendor/livekit-client.js";

function installedLivekitClientPath(): string {
  return createRequire(import.meta.url).resolve("livekit-client");
}

function send(
  response: ServerResponse,
  status: number,
  contentType: string,
  content: string | Buffer,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(content),
    ...extraHeaders,
  });
  response.end(content);
}

function sendError(response: ServerResponse, status: number, message: string, allowGet = false): void {
  send(
    response,
    status,
    "text/plain; charset=utf-8",
    message + "\n",
    allowGet ? { Allow: "GET" } : {},
  );
}

function requestPath(request: IncomingMessage): string {
  return (request.url ?? "/").split("?", 1)[0] ?? "/";
}

function isUnsafePath(pathname: string): boolean {
  if (pathname.includes("\\") || pathname.includes("%") || pathname.includes("\0")) {
    return true;
  }
  return pathname.split("/").some((segment) => segment === "." || segment === "..");
}

export function createCommandCenterHandler(options: CommandCenterOptions = {}): RequestListener {
  const livekitClientPath = options.livekitClientPath ?? installedLivekitClientPath();

  return (request, response) => {
    void serveCommandCenter(request, response, livekitClientPath).catch(() => {
      if (!response.headersSent) {
        sendError(response, 500, "Internal Server Error");
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  };
}

async function serveCommandCenter(
  request: IncomingMessage,
  response: ServerResponse,
  livekitClientPath: string,
): Promise<void> {
  const pathname = requestPath(request);
  const knownRoute = pathname in STATIC_ROUTES || pathname === "/vendor/livekit-client.js";

  if (isUnsafePath(pathname)) {
    sendError(response, 400, "Invalid static asset path");
    return;
  }
  if (!knownRoute) {
    sendError(response, 404, "Not Found");
    return;
  }
  if (request.method !== "GET") {
    sendError(response, 405, "Method Not Allowed", true);
    return;
  }

  if (pathname === "/vendor/livekit-client.js") {
    try {
      const content = await readFile(livekitClientPath);
      send(response, 200, "text/javascript; charset=utf-8", content);
    } catch {
      sendError(response, 503, "LiveKit client is unavailable");
    }
    return;
  }

  const asset = STATIC_ROUTES[pathname as keyof typeof STATIC_ROUTES];
  send(response, 200, asset.contentType, asset.content);
}

export class CommandCenterServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  private listening: Promise<void> | undefined;

  constructor(options: CommandCenterOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.server = createServer(createCommandCenterHandler(options));
  }

  async listen(): Promise<this> {
    if (this.server.listening) {
      return this;
    }
    if (!this.listening) {
      this.listening = new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          this.server.off("listening", onListening);
          this.listening = undefined;
          reject(error);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(this.port, this.host);
      });
    }
    await this.listening;
    return this;
  }

  get url(): string {
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Command center is not listening");
    }
    return `http://${this.host}:${address.port}`;
  }

  async close(): Promise<void> {
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve());
    });
  }
}

export function createCommandCenterServer(options: CommandCenterOptions = {}): CommandCenterServer {
  return new CommandCenterServer(options);
}

export async function startCommandCenter(options: CommandCenterOptions = {}): Promise<CommandCenterServer> {
  return new CommandCenterServer(options).listen();
}
