import { Accounts } from "./accounts.ts";
import { Accounts as CodexAccounts } from "./codex/accounts.ts";
import { AccountStore as CodexStore } from "./codex/store.ts";
import { Transport as CodexTransport } from "./codex/transport.ts";
import { codexHttp, upgrade, proxyError, upstreamError } from "./codex/proxy.ts";
import type { SocketRelay } from "./codex/relay.ts";
import { MAX_PAYLOAD } from "./codex/websocket.ts";
import { streamResponses } from "./codex/sse.ts";
import { authorized, handler } from "./proxy.ts";
import { Stats } from "./stats.ts";
import { dashboard } from "./dashboard.ts";
import { AdminApi } from "./admin.ts";
import { Accounts as ChatGPTAccounts } from "./chatgpt/accounts.ts";
import { AccountStore as ChatGPTStore } from "./chatgpt/store.ts";
import { Transport as ChatGPTTransport } from "./chatgpt/transport.ts";
import { chatgptHttp, streamResponses as chatgptResponses, upgrade as chatgptUpgrade,
  upstreamError as chatgptError } from "./chatgpt/proxy.ts";

function publicOrigin(request: Request, url: URL) {
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return ["http", "https"].includes(forwardedProto ?? "") && forwardedHost
    ? `${forwardedProto}://${forwardedHost}` : url.origin;
}

export function serve(accounts: Accounts, hostname = "127.0.0.1", port = 3000, key?: string,
  codex = new CodexAccounts(new CodexStore(), new CodexTransport()),
  chatgpt = new ChatGPTAccounts(new ChatGPTStore(), new ChatGPTTransport())) {
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname) && !key)
    throw new Error("Set PROXY_API_KEY before binding a non-loopback interface");
  const stats = new Stats();
  const admin = new AdminApi(accounts, codex, chatgpt);
  const claude = handler(accounts, key, stats);
  const server = Bun.serve<SocketRelay>({
    // Omitting this option restores Bun's default 128 MiB cap; Infinity disables it.
    hostname, port, idleTimeout: 0, maxRequestBodySize: Infinity,
    async fetch(request, server) {
      const url = new URL(request.url);
      const path = url.pathname;
      const origin = publicOrigin(request, url);
      // Deliberately public; protect this route at the reverse proxy when exposing the server.
      if (path === "/dashboard" && request.method === "GET") {
        return dashboard(accounts, codex, stats, key, origin, chatgpt,
          url.searchParams.has("refresh") ? url.searchParams : undefined);
      }
      if (path.startsWith("/admin/") && !key)
        return proxyError(503, "Set PROXY_API_KEY to enable admin routes");
      if (!authorized(request, key)) return proxyError(401, "Invalid proxy API key");
      const browserOrigin = request.headers.get("origin");
      if (browserOrigin && !(path.startsWith("/admin/") && browserOrigin === origin))
        return proxyError(403, "Browser origins are not supported");
      try {
        if (path.startsWith("/admin/")) return await admin.handle(request);
        if (path === "/chatgpt/v1/responses") return request.method === "POST"
          ? await chatgptResponses(chatgpt, request, stats) : await chatgptUpgrade(chatgpt, request, server, stats);
        if (path.startsWith("/chatgpt/")) return await chatgptHttp(chatgpt, request);
        if (path === "/v1/responses") return request.method === "POST"
          ? await streamResponses(codex, request, stats) : await upgrade(codex, request, server, stats);
        if (path.startsWith("/codex/")) return await codexHttp(codex, request);
        return claude(request);
      } catch (error) { return path.startsWith("/chatgpt/") ? chatgptError(error) : upstreamError(error); }
    },
    websocket: {
      maxPayloadLength: MAX_PAYLOAD, backpressureLimit: MAX_PAYLOAD, closeOnBackpressureLimit: true,
      idleTimeout: 0, perMessageDeflate: false,
      open(client) { client.data.attach(client); },
      message(client, message) { client.data.send(message); },
      close(client, code, reason) { client.data.close(code, reason); },
    },
  });
  return { url: server.url, stop: () => server.stop(true) };
}
