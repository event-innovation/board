// QRクーポンのAPI本体。Deno（Supabase Edge Functions）でも Node のテストでも動くよう、
// 外とのやり取り（fetch と環境変数）は引数で受け取る。

export type Env = {
  LINE_LOGIN_CHANNEL_ID: string;      // LIFFを作ったLINEログインチャネルのID
  LINE_ADD_FRIEND_URL?: string;       // 例 https://line.me/R/ti/p/@xxxx（友だち追加の案内に使う）
  ADMIN_TOKEN: string;                // 管理画面の合言葉（長いランダム文字列）
  ALLOWED_ORIGINS?: string;           // カンマ区切り。空なら全部許可
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
};

type Fetch = typeof fetch;
type Json = Record<string, unknown>;

const LINE_API = "https://api.line.me";

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

// LIFFのアクセストークンを確かめ、LINEのユーザーIDと友だちかどうかを返す
export async function lineUser(token: unknown, env: Env, f: Fetch): Promise<{ userId: string; friend: boolean }> {
  if (typeof token !== "string" || token.length < 10 || token.length > 4000) {
    throw new HttpError(401, "login_required");
  }
  const v = await f(`${LINE_API}/oauth2/v2.1/verify?access_token=${encodeURIComponent(token)}`);
  if (!v.ok) throw new HttpError(401, "login_required");
  const vj = (await v.json()) as Json;
  if (String(vj.client_id) !== String(env.LINE_LOGIN_CHANNEL_ID) || Number(vj.expires_in) <= 0) {
    throw new HttpError(401, "login_required");
  }
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const p = await f(`${LINE_API}/v2/profile`, auth);
  if (!p.ok) throw new HttpError(401, "login_required");
  const userId = String(((await p.json()) as Json).userId ?? "");
  if (!/^U[0-9a-f]{32}$/.test(userId)) throw new HttpError(401, "login_required");
  const fr = await f(`${LINE_API}/friendship/v1/status`, auth);
  const friend = fr.ok ? Boolean(((await fr.json()) as Json).friendFlag) : false;
  return { userId, friend };
}

async function rpc(name: string, args: Json, env: Env, f: Fetch): Promise<Json> {
  const r = await f(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new HttpError(500, "db_error", await r.text());
  return (await r.json()) as Json;
}

function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

const CODE_RE = /^[A-Z0-9]{6,20}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function handleAction(body: Json, adminToken: string | null, env: Env, f: Fetch): Promise<Json> {
  const action = String(body.action ?? "");

  if (action === "claim") {
    const code = String(body.code ?? "");
    if (!CODE_RE.test(code)) return { status: "not_found" };
    const u = await lineUser(body.accessToken, env, f);
    const res = await rpc("qrc_claim", { p_code: code, p_line_user_id: u.userId, p_is_friend: u.friend }, env, f);
    if (res.status === "need_friend") res.addFriendUrl = env.LINE_ADD_FRIEND_URL ?? null;
    return res;
  }

  if (action === "redeem") {
    const id = String(body.couponId ?? "");
    if (!UUID_RE.test(id)) return { status: "not_found" };
    const pin = String(body.pin ?? "").slice(0, 8);
    const u = await lineUser(body.accessToken, env, f);
    return await rpc("qrc_redeem", { p_coupon_id: id, p_line_user_id: u.userId, p_pin: pin }, env, f);
  }

  if (action.startsWith("admin_")) {
    // 合言葉は16文字以上のときだけ有効（短い合言葉は総当たりで当てられるため）
    if ((env.ADMIN_TOKEN ?? "").length < 16 || !safeEqual(adminToken ?? "", env.ADMIN_TOKEN)) throw new HttpError(401, "admin_required");
    if (action === "admin_list") return { status: "ok", campaigns: await rpc("qrc_admin_list", {}, env, f) };
    if (action === "admin_save") {
      const c = body.campaign;
      if (!c || typeof c !== "object") throw new HttpError(400, "bad_request");
      return await rpc("qrc_admin_save", { p: c }, env, f);
    }
    if (action === "admin_redeem") {
      return await rpc("qrc_admin_redeem_by_code", { p_display_code: String(body.displayCode ?? "").slice(0, 20) }, env, f);
    }
  }
  throw new HttpError(400, "bad_request");
}

export function corsHeaders(origin: string | null, env: Env): Record<string, string> {
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.length === 0 || (origin !== null && allowed.includes(origin));
  return {
    "Access-Control-Allow-Origin": ok ? (origin ?? "*") : allowed[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-admin-token, authorization, apikey, x-client-info",
    "Vary": "Origin",
  };
}

export async function handleRequest(req: Request, env: Env, f: Fetch): Promise<Response> {
  const cors = corsHeaders(req.headers.get("origin"), env);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const send = (status: number, data: Json) =>
    new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });
  if (req.method !== "POST") return send(405, { status: "error", code: "method_not_allowed" });
  let body: Json;
  try {
    body = (await req.json()) as Json;
  } catch {
    return send(400, { status: "error", code: "bad_request" });
  }
  try {
    return send(200, await handleAction(body, req.headers.get("x-admin-token"), env, f));
  } catch (e) {
    if (e instanceof HttpError) {
      if (e.status >= 500) console.error(e.code, e.message);
      return send(e.status, { status: "error", code: e.code });
    }
    console.error(e);
    return send(500, { status: "error", code: "server_error" });
  }
}
