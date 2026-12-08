// node --experimental-strip-types --test coupon-server/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest, type Env } from "../supabase/functions/qr-coupon/logic.ts";

const UID = "U" + "a".repeat(32);
const env: Env = {
  LINE_LOGIN_CHANNEL_ID: "200",
  LINE_ADD_FRIEND_URL: "https://line.me/R/ti/p/@test",
  ADMIN_TOKEN: "secret-admin-token-123",
  ALLOWED_ORIGINS: "https://event-innovation.github.io",
  SUPABASE_URL: "https://db.example",
  SUPABASE_SERVICE_ROLE_KEY: "srk",
};

type Call = { url: string; body?: unknown };
function fakeFetch(opts: { clientId?: string; friend?: boolean; rpc?: (name: string, args: any) => unknown } = {}) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s });
    if (url.includes("/oauth2/v2.1/verify")) {
      return url.includes("bad") ? json({ error: "invalid" }, 400) : json({ client_id: opts.clientId ?? "200", expires_in: 100 });
    }
    if (url.endsWith("/v2/profile")) return json({ userId: UID });
    if (url.endsWith("/friendship/v1/status")) return json({ friendFlag: opts.friend ?? true });
    const m = url.match(/\/rest\/v1\/rpc\/(\w+)$/);
    if (m) return json(opts.rpc ? opts.rpc(m[1], body) : { status: "ok" });
    return json({}, 404);
  }) as typeof fetch;
  return { f, calls };
}
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://fn.example/qr-coupon", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://event-innovation.github.io", ...headers },
    body: JSON.stringify(body),
  });

test("ログインしていなければ発行しない", async () => {
  const { f, calls } = fakeFetch();
  const r = await handleRequest(post({ action: "claim", code: "ABCDEFGHJKMN" }), env, f);
  assert.equal(r.status, 401);
  assert.equal((await r.json()).code, "login_required");
  assert.ok(!calls.some((c) => c.url.includes("/rpc/")));
});

test("別のチャネルのトークンは受け付けない", async () => {
  const { f, calls } = fakeFetch({ clientId: "999" });
  const r = await handleRequest(post({ action: "claim", code: "ABCDEFGHJKMN", accessToken: "token-xxxxxxxx" }), env, f);
  assert.equal(r.status, 401);
  assert.ok(!calls.some((c) => c.url.includes("/rpc/")));
});

test("無効なトークンは受け付けない", async () => {
  const { f } = fakeFetch();
  const r = await handleRequest(post({ action: "claim", code: "ABCDEFGHJKMN", accessToken: "bad-token-xxxx" }), env, f);
  assert.equal(r.status, 401);
});

test("確かめたLINEのIDと友だち状態でDBを呼ぶ", async () => {
  const { f, calls } = fakeFetch({ friend: false, rpc: () => ({ status: "need_friend" }) });
  const r = await handleRequest(post({ action: "claim", code: "ABCDEFGHJKMN", accessToken: "token-xxxxxxxx", userId: "Ufake" }), env, f);
  const j = await r.json();
  assert.equal(j.status, "need_friend");
  assert.equal(j.addFriendUrl, "https://line.me/R/ti/p/@test");
  const rpc = calls.find((c) => c.url.endsWith("/rpc/qrc_claim"))!;
  assert.deepEqual(rpc.body, { p_code: "ABCDEFGHJKMN", p_line_user_id: UID, p_is_friend: false });
});

test("形のおかしいQRコードはDBに聞かずに not_found", async () => {
  const { f, calls } = fakeFetch();
  const r = await handleRequest(post({ action: "claim", code: "'; drop table x;--", accessToken: "token-xxxxxxxx" }), env, f);
  assert.equal((await r.json()).status, "not_found");
  assert.equal(calls.length, 0);
});

test("使用済み処理は本人のIDで呼ぶ", async () => {
  const { f, calls } = fakeFetch({ rpc: () => ({ status: "used" }) });
  const id = "11111111-2222-3333-4444-555555555555";
  const r = await handleRequest(post({ action: "redeem", couponId: id, pin: "1234", accessToken: "token-xxxxxxxx" }), env, f);
  assert.equal((await r.json()).status, "used");
  assert.deepEqual(calls.find((c) => c.url.endsWith("/rpc/qrc_redeem"))!.body, { p_coupon_id: id, p_line_user_id: UID, p_pin: "1234" });
});

test("管理APIは合言葉が必要", async () => {
  const { f } = fakeFetch({ rpc: () => [] });
  assert.equal((await handleRequest(post({ action: "admin_list" }), env, f)).status, 401);
  assert.equal((await handleRequest(post({ action: "admin_list" }, { "x-admin-token": "wrong" }), env, f)).status, 401);
  const ok = await handleRequest(post({ action: "admin_list" }, { "x-admin-token": env.ADMIN_TOKEN }), env, f);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { status: "ok", campaigns: [] });
});

test("合言葉が未設定なら管理APIは開かない", async () => {
  const { f } = fakeFetch();
  const r = await handleRequest(post({ action: "admin_list" }, { "x-admin-token": "" }), { ...env, ADMIN_TOKEN: "" }, f);
  assert.equal(r.status, 401);
});

test("16文字未満の合言葉は使えない", async () => {
  const { f } = fakeFetch();
  const r = await handleRequest(post({ action: "admin_list" }, { "x-admin-token": "short" }), { ...env, ADMIN_TOKEN: "short" }, f);
  assert.equal(r.status, 401);
});

test("CORS：許可したサイトだけ", async () => {
  const { f } = fakeFetch();
  const r = await handleRequest(new Request("https://fn.example/qr-coupon", { method: "OPTIONS", headers: { origin: "https://evil.example" } }), env, f);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://event-innovation.github.io");
});
