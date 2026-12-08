// QRを読んだ人の画面（LIFF）。
// 1. LINEログイン（LINEアプリ内なら自動。外のブラウザならLINEのログイン画面へ）
// 2. サーバーでLINEのIDと友だち状態を確かめてクーポンを発行
// 3. お店の人が暗証番号を入れて使用済みにする
"use strict";

const CFG = window.QRC_CONFIG || {};
const view = document.getElementById("view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (iso) => iso ? new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
let campaignCode = "";
let last = null;

function render(html) { view.innerHTML = html; }
function message(title, body) {
  render(`<div class="card center stack"><p class="status">${esc(title)}</p>${body ? `<p class="muted">${body}</p>` : ""}</div>`);
}

async function api(body) {
  const res = await fetch(CFG.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, accessToken: liff.getAccessToken() }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    // ログインが切れていたら、もう一度ログインしてから同じ画面に戻る
    liff.logout();
    liff.login({ redirectUri: location.href });
    throw new Error("login");
  }
  if (!res.ok) throw new Error(data.code || "error");
  return data;
}

function couponHtml(c, k) {
  const used = !!c.used_at;
  return `
  <div class="coupon ${used ? "used" : ""}">
    <div class="muted">${esc(k.title)}</div>
    <div class="benefit">${esc(k.benefit)}</div>
    <div class="code">${esc(c.display_code)}</div>
    ${used ? `<div class="stamp">使用済み ${esc(fmt(c.used_at))}</div>`
           : (k.valid_until ? `<div class="muted">使える期限：${esc(fmt(k.valid_until))}まで</div>` : "")}
  </div>
  ${used ? "" : `
  <p class="center muted">お会計のときに、この画面をお店の人に見せてください。</p>
  <button class="btn sub" data-redeem="${esc(c.id)}">お店の人が操作する（使用済みにする）</button>`}`;
}

const STATUS_TEXT = {
  sold_out: ["配布は終了しました", "このクーポンは予定の枚数に達しました。"],
  ended: ["配布期間が終わりました", ""],
  not_started: ["まだ配布が始まっていません", ""],
  stopped: ["配布を一時停止しています", ""],
  not_found: ["このQRコードは使えません", "QRコードをもう一度読み取ってください。"],
};

function show(data) {
  last = data;
  const k = data.campaign || {};
  const coupons = data.coupons || [];
  if (data.status === "need_friend") {
    render(`<div class="card stack center">
      ${k.title ? `<p class="muted">${esc(k.title)}</p><p class="status">${esc(k.benefit)}</p>` : ""}
      <p>クーポンを受け取るには、公式アカウントを<strong>友だち追加</strong>してください。</p>
      <button class="btn line" id="addFriend">友だち追加する</button>
      ${data.addFriendUrl ? `<a class="btn sub" id="addFriendLink" href="${esc(data.addFriendUrl)}">うまく開かないときはこちら</a>` : ""}
    </div>`);
    document.getElementById("addFriend").onclick = async () => {
      try {
        // LINEの中で友だち追加の小さな画面を出す（LIFFの画面サイズが Full のとき使える）
        await liff.requestFriendship();
        claim();
      } catch (e) {
        if (data.addFriendUrl) location.href = data.addFriendUrl;
      }
    };
    const a = document.getElementById("addFriendLink");
    if (a) a.onclick = () => {
      // 友だち追加の画面から戻ってきたら自動で受け取りを試す
      const back = () => { if (document.visibilityState === "visible") { document.removeEventListener("visibilitychange", back); claim(); } };
      document.addEventListener("visibilitychange", back);
    };
    return;
  }
  if (coupons.length) {
    const head = data.status === "issued" ? `<p class="center okmsg">クーポンを受け取りました</p>` : "";
    render(head + coupons.map((c) => couponHtml(c, k)).join("<hr style='border:0;margin:16px 0'>")
      + (k.note ? `<div class="card muted">${esc(k.note).replace(/\n/g, "<br>")}</div>` : ""));
    view.querySelectorAll("[data-redeem]").forEach((b) => (b.onclick = () => askPin(b.dataset.redeem)));
    return;
  }
  const [t, b] = STATUS_TEXT[data.status] || ["うまく受け取れませんでした", "時間をおいてもう一度お試しください。"];
  message(t, esc(b));
}

function askPin(couponId, note) {
  const k = (last && last.campaign) || {};
  render(`<div class="card stack">
    <p class="status center">お店の人の操作</p>
    <p class="muted center">${esc(k.benefit)}</p>
    <p>お店の暗証番号を入れてください。使用済みにすると元に戻せません。</p>
    <input class="pin" id="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="8">
    ${note ? `<p class="err center">${esc(note)}</p>` : ""}
    <button class="btn" id="doRedeem">使用済みにする</button>
    <button class="btn sub" id="cancel">もどる</button>
  </div>`);
  document.getElementById("pin").focus();
  document.getElementById("cancel").onclick = () => show(last);
  document.getElementById("doRedeem").onclick = async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await api({ action: "redeem", couponId, pin: document.getElementById("pin").value });
      if (r.status === "used" || r.status === "already_used") {
        last.coupons = last.coupons.map((c) => (c.id === couponId ? r.coupon : c));
        show(last);
      } else if (r.status === "wrong_pin") {
        askPin(couponId, `暗証番号がちがいます（あと${r.tries_left}回）`);
      } else if (r.status === "locked") {
        message("このクーポンはロックされました", "暗証番号を5回まちがえました。運営に連絡してください。");
      } else if (r.status === "expired") {
        message("使える期限が過ぎています", "");
      } else {
        message("使用済みにできませんでした", "");
      }
    } catch (e) {
      if (e.message !== "login") askPin(couponId, "通信できませんでした。もう一度押してください。");
    }
  };
}

async function claim() {
  render(`<div class="spinner"></div><p class="center muted">クーポンを確認しています…</p>`);
  try {
    show(await api({ action: "claim", code: campaignCode }));
  } catch (e) {
    if (e.message !== "login") message("通信できませんでした", "電波のよい場所で、もう一度QRコードを読み取ってください。");
  }
}

async function main() {
  if (!CFG.liffId || !CFG.apiUrl) return message("準備中です", "設定が終わっていません。");
  try {
    await liff.init({ liffId: CFG.liffId });
  } catch (e) {
    return message("LINEにつながりませんでした", "もう一度QRコードを読み取ってください。");
  }
  // liff.init の後に読むと、LIFFのURLに付けた ?c= を取り出せる
  campaignCode = new URLSearchParams(location.search).get("c") || "";
  if (!liff.isLoggedIn()) {
    // LINEアプリの外で開いたときは、LINEのログイン画面へ（ログイン後この画面に戻る）
    liff.login({ redirectUri: location.href });
    return;
  }
  if (!campaignCode) return message("このQRコードは使えません", "QRコードをもう一度読み取ってください。");
  claim();
}
main();
