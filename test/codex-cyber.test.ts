import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { fixture, openSocket, tokens } from "./codex-fixture.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const fixtures: Fixture[] = [];
async function setup() { const f = await fixture(); fixtures.push(f); return f; }
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });

const grant = (level: string) => ({ programs: [{ program: "cyber", state: "active", grants: [{ level }] }] });
const userInput = [{ role: "user", content: "Review this input validation." }];
function send(f: Fixture, sessionId: string, program?: string, input: unknown[] = userInput, previous?: string) {
  const body = JSON.stringify({ model: "test-model", input, stream: true,
    ...(program !== undefined && { access_programs: { cyber: program } }),
    ...(previous && { previous_response_id: previous }) });
  return fetch(`${f.url}v1/responses`, { method: "POST", body,
    headers: { authorization: "Bearer local-key", "content-type": "application/json", "session-id": sessionId } });
}
const inference = (f: Fixture) => f.calls.filter(call => call.path === "/responses");

test("Daybreak needs verified account access and the same account’s model support", async () => {
  const f = await setup();
  f.verifiedAccess.set("Bearer a-access", grant("tac2"));
  f.modelPrograms.set("Bearer a-access", ["standard", "daybreak_blue"]);
  f.modelPrograms.set("Bearer b-access", ["standard", "daybreak_blue", "daybreak_red"]);
  const c = await f.accounts.add(tokens("c"), "C");
  f.verifiedAccess.set("Bearer c-access", grant("tac3"));
  f.modelPrograms.set("Bearer c-access", ["standard"]);

  const res = await send(f, "daybreak", "daybreak_blue");
  expect(res.status).toBe(200);
  await res.text();
  expect(inference(f).map(call => call.headers.authorization)).toEqual(["Bearer a-access"]);
  expect(JSON.parse(inference(f)[0]!.body).access_programs).toEqual({ cyber: "daybreak_blue" });
  expect(f.calls.filter(call => call.path === "/verified-access").map(call => call.headers["chatgpt-account-id"]).sort())
    .toEqual(["a", "b", "c"]);

  const red = await send(f, "red", "daybreak_red");
  expect(red.status).toBe(503);
  expect((await red.json()).error.message).toContain("daybreak_red");
  expect((await send(f, "invalid", "unknown")).status).toBe(400);
  expect(inference(f)).toHaveLength(1);

  const models = await (await fetch(`${f.url}codex/v1/models`, {
    headers: { authorization: "Bearer local-key" },
  })).json();
  expect(models.models[0].available_access_programs.cyber).toEqual(["standard", "daybreak_blue"]);
  const html = await (await fetch(`${f.url}dashboard?refresh=1`)).json();
  expect(html.parts.accounts).toContain("Daybreak Blue");
  expect(html.parts.accounts).toContain("Daybreak Red");
  expect(html.parts.accounts).toContain("No Cyber access");
  expect(f.calls.filter(call => call.path === "/verified-access")).toHaveLength(3);

  f.modelPrograms.set("Bearer c-access", ["standard", "daybreak_red"]);
  await f.accounts.models(c.id, true);
  const allowedRed = await send(f, "red", "daybreak_red");
  expect(allowedRed.status).toBe(200);
  await allowedRed.text();
  expect(inference(f).at(-1)?.headers.authorization).toBe("Bearer c-access");
});

test("Daybreak quota retry never enters the ordinary pool", async () => {
  const f = await setup();
  f.verifiedAccess.set("Bearer a-access", grant("tac1"));
  f.modelPrograms.set("Bearer a-access", ["daybreak_blue"]);
  f.verifiedAccess.set("Bearer b-access", new Response("Temporarily unavailable", { status: 503 }));
  f.modelPrograms.set("Bearer b-access", ["daybreak_blue"]);
  f.options.onResponses = () => Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
  const res = await send(f, "limited", "daybreak_blue");
  expect(res.status).toBe(429);
  expect(await res.json()).toEqual({ error: { type: "usage_limit_reached" } });
  expect(inference(f).map(call => call.headers.authorization)).toEqual(["Bearer a-access"]);
});

test("strict Daybreak clients cannot send unmarked requests to the ordinary pool", async () => {
  const f = await setup();
  const strict = { "x-oaproxy-require-daybreak": "true" };
  const { socket } = await openSocket(f.wsUrl, strict);
  const sseHeaders = { authorization: "Bearer local-key", "content-type": "application/json", "session-id": "strict" };
  for (const [headers, model, access] of [
    [strict, "test-model", {}],
    [strict, "test-model", { access_programs: { cyber: "standard" } }],
    [{}, "gpt-daybreak-blue-latest", {}],
  ] as const) {
    const body = JSON.stringify({ model, input: userInput, stream: true, ...access });
    const response = await fetch(`${f.url}v1/responses`, {
      method: "POST", headers: { ...sseHeaders, ...headers }, body,
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("requires an explicit Daybreak program");
  }
  for (const selection of [{}, { access_programs: { cyber: "standard" } }, { generate: false }]) {
    const result = once(socket, "message");
    socket.send(JSON.stringify({ type: "response.create", model: "test-model", input: userInput, ...selection }));
    expect(JSON.parse((await result)[0].toString())).toMatchObject({
      type: "error", status: 400, error: { message: expect.stringContaining("requires an explicit Daybreak program") },
    });
  }
  expect(inference(f)).toHaveLength(0);
  expect(f.frames).toHaveLength(0);
  socket.close();
});

test("program changes cannot move account-bound context to different credentials", async () => {
  const f = await setup();
  f.verifiedAccess.set("Bearer b-access", grant("tac1"));
  f.modelPrograms.set("Bearer b-access", ["standard", "daybreak_blue"]);
  f.usage.set("Bearer b-access", { rate_limit: { allowed: false, limit_reached: true } });
  await (await send(f, "continued")).text();
  expect(inference(f)[0]!.headers.authorization).toBe("Bearer a-access");
  f.usage.delete("Bearer b-access");
  f.accounts.invalidateUsage(f.b.id);
  const encrypted = [...userInput, { type: "reasoning", encrypted_content: "opaque" }];
  for (const res of [
    await send(f, "continued", "daybreak_blue", encrypted),
    await send(f, "continued", "daybreak_blue", userInput, "resp_test"),
  ]) {
    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toContain("start a new chat");
  }
  expect(inference(f)).toHaveLength(1);
  expect((await send(f, "fresh", "daybreak_blue")).status).toBe(200);
  await (await send(f, "fresh", "standard", encrypted)).text();
  expect(inference(f).slice(1).map(call => call.headers.authorization)).toEqual(["Bearer b-access", "Bearer b-access"]);
});

test("WebSocket switches to a verified Daybreak upstream and keeps the downstream open", async () => {
  const f = await setup();
  f.usage.set("Bearer b-access", { rate_limit: { allowed: false, limit_reached: true } });
  f.verifiedAccess.set("Bearer b-access", grant("tac1"));
  f.modelPrograms.set("Bearer b-access", ["standard", "daybreak_blue"]);
  f.options.onFrame = (socket, frame) => socket.send(JSON.stringify({
    type: "response.completed", stream_id: JSON.parse(frame).stream_id, response: { id: "resp_test" },
  }));
  const { socket } = await openSocket(f.wsUrl);
  expect(f.handshakes.map(headers => headers.authorization)).toEqual(["Bearer a-access"]);
  f.usage.delete("Bearer b-access");
  f.accounts.invalidateUsage(f.b.id);
  const frame = { type: "response.create", stream_id: "one", model: "test-model", input: userInput,
    access_programs: { cyber: "daybreak_blue" } };
  const denied = once(socket, "message");
  socket.send(JSON.stringify({ ...frame, previous_response_id: "resp_old" }));
  const [message] = await denied;
  expect(JSON.parse(message.toString())).toMatchObject({
    type: "error", status: 409, stream_id: "one",
  });
  expect(f.frames).toEqual([]);
  const completed = once(socket, "message");
  socket.send(JSON.stringify(frame));
  expect(JSON.parse((await completed)[0].toString())).toMatchObject({ type: "response.completed", stream_id: "one" });
  expect(f.handshakes.map(headers => headers.authorization)).toEqual(["Bearer a-access", "Bearer b-access"]);
  expect(f.frames).toEqual([JSON.stringify(frame)]);

  const standard = once(socket, "message");
  socket.send(JSON.stringify({ ...frame, stream_id: "two", previous_response_id: "resp_test",
    access_programs: { cyber: "standard" } }));
  expect(JSON.parse((await standard)[0].toString())).toMatchObject({ type: "response.completed", stream_id: "two" });
  expect(f.handshakes).toHaveLength(2);

  f.options.onFrame = (upstream, message) => upstream.send(JSON.stringify({
    type: "error", stream_id: JSON.parse(message).stream_id, error: { code: "usage_limit_reached" },
  }));
  const limited = once(socket, "message");
  socket.send(JSON.stringify({ ...frame, stream_id: "three" }));
  expect(JSON.parse((await limited)[0].toString())).toMatchObject({
    type: "error", stream_id: "three", error: { code: "usage_limit_reached" },
  });
  expect(f.handshakes).toHaveLength(2); // The only other account lacks a verified grant.
  socket.close();
});

test("WebSocket does not interrupt an active stream to switch to Daybreak", async () => {
  const f = await setup();
  f.usage.set("Bearer b-access", { rate_limit: { allowed: false, limit_reached: true } });
  f.verifiedAccess.set("Bearer b-access", grant("tac2"));
  f.modelPrograms.set("Bearer b-access", ["daybreak_blue"]);
  f.options.onFrame = (socket, frame) => socket.send(JSON.stringify({
    type: "response.output_text.delta", stream_id: JSON.parse(frame).stream_id, delta: "in progress",
  }));
  const { socket } = await openSocket(f.wsUrl);
  f.usage.delete("Bearer b-access");
  f.accounts.invalidateUsage(f.b.id);
  const base = { type: "response.create", model: "test-model", input: userInput };
  const delta = once(socket, "message");
  socket.send(JSON.stringify({ ...base, stream_id: "active" }));
  expect(JSON.parse((await delta)[0].toString()).type).toBe("response.output_text.delta");
  const denied = once(socket, "message");
  socket.send(JSON.stringify({ ...base, stream_id: "second", access_programs: { cyber: "daybreak_blue" } }));
  expect(JSON.parse((await denied)[0].toString())).toMatchObject({
    type: "error", status: 409, stream_id: "second",
  });
  expect(f.frames).toHaveLength(1);
  expect(f.handshakes).toHaveLength(1);
  socket.close();
});
