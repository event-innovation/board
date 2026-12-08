// Supabase Edge Function「qr-coupon」。JWT確認なし（verify_jwt: false）で配置する。
// 利用者はLINEのアクセストークン、管理者は x-admin-token で本人確認する（logic.ts）。
import { handleRequest, type Env } from "./logic.ts";

const env: Env = {
  LINE_LOGIN_CHANNEL_ID: Deno.env.get("LINE_LOGIN_CHANNEL_ID") ?? "",
  LINE_ADD_FRIEND_URL: Deno.env.get("LINE_ADD_FRIEND_URL") ?? undefined,
  ADMIN_TOKEN: Deno.env.get("ADMIN_TOKEN") ?? "",
  // 画面を置くサイト。別の場所に置くときは ALLOWED_ORIGINS を設定する
  ALLOWED_ORIGINS: Deno.env.get("ALLOWED_ORIGINS") || "https://event-innovation.github.io",
  SUPABASE_URL: Deno.env.get("SUPABASE_URL") ?? "",
  SUPABASE_SERVICE_ROLE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
};

Deno.serve((req) => handleRequest(req, env, fetch));
