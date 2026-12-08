// QRクーポンの管理画面。合言葉（ADMIN_TOKEN）はこの端末の localStorage にだけ置く。
"use strict";

const CFG = window.QRC_CONFIG || {};
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (iso) => iso ? new Date(iso).toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* 保存できない端末 */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch (e) { /* noop */ } },
};
let campaigns = [];

async function api(body) {
  const res = await fetch(CFG.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-token": store.get("qrc_admin_token") || "" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { store.del("qrc_admin_token"); showLogin("合言葉がちがいます"); throw new Error("auth"); }
  if (!res.ok) throw new Error(data.code || "通信エラー");
  return data;
}

function showLogin(err) {
  $("#app").hidden = true; $("#login").hidden = false; $("#loginErr").textContent = err || "";
}

const qrUrl = (code) => `https://liff.line.me/${CFG.liffId}?c=${encodeURIComponent(code)}`;

async function load() {
  $("#login").hidden = true; $("#app").hidden = false;
  $("#setupWarn").hidden = !!CFG.liffId;
  try {
    campaigns = (await api({ action: "admin_list" })).campaigns || [];
  } catch (e) {
    if (e.message !== "auth") $("#list").innerHTML = `<p class="err">読み込めませんでした（${esc(e.message)}）</p>`;
    return;
  }
  if (!campaigns.length) { $("#list").innerHTML = `<p class="muted">まだありません。下のフォームから作ってください。</p>`; return; }
  $("#list").innerHTML = `<table><thead><tr><th>名前・内容</th><th>発行</th><th>使用済み</th><th>期間</th><th></th></tr></thead><tbody>${
    campaigns.map((k, i) => {
      const pct = Math.min(100, Math.round((k.issued_count / k.max_issue) * 100));
      const state = !k.active ? "停止中" : k.issued_count >= k.max_issue ? "配布終了" : (k.ends_at && new Date(k.ends_at) < new Date()) ? "期間終了" : "配布中";
      return `<tr>
        <td><strong>${esc(k.title)}</strong><br>${esc(k.benefit)}<br><span class="muted">${state}${k.require_friend ? "・友だち必須" : ""}・1人${k.per_user_limit}枚</span></td>
        <td>${k.issued_count} / ${k.max_issue}<div class="bar"><span style="width:${pct}%"></span></div></td>
        <td>${k.used_count}</td>
        <td class="muted">配布 ${fmt(k.starts_at)}〜${fmt(k.ends_at)}<br>使用期限 ${fmt(k.valid_until)}</td>
        <td><button class="btn small" data-qr="${i}" ${CFG.liffId ? "" : "disabled"}>QR</button>
            <button class="btn sub small" data-edit="${i}">編集</button>
            <button class="btn sub small" data-toggle="${i}">${k.active ? "停止" : "再開"}</button></td>
      </tr>`;
    }).join("")}</tbody></table>`;
  document.querySelectorAll("[data-qr]").forEach((b) => (b.onclick = () => openQr(campaigns[b.dataset.qr])));
  document.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => edit(campaigns[b.dataset.edit])));
  document.querySelectorAll("[data-toggle]").forEach((b) => (b.onclick = async () => {
    const k = campaigns[b.dataset.toggle];
    b.disabled = true;
    try { await api({ action: "admin_save", campaign: { id: k.id, max_issue: k.max_issue, active: !k.active } }); } catch (e) { /* 下で再読込 */ }
    load();
  }));
}

function openQr(k) {
  const url = qrUrl(k.code);
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  // 印刷しても読みやすいよう、大きめのPNGにする
  const n = qr.getModuleCount(), cell = 16, margin = 4, size = (n + margin * 2) * cell;
  const cv = document.createElement("canvas");
  cv.width = cv.height = size;
  const g = cv.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, size, size); g.fillStyle = "#000";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
  const png = cv.toDataURL("image/png");
  $("#qrTitle").textContent = k.title;
  $("#qrImg").src = png;
  $("#qrUrl").textContent = url;
  $("#qrDownload").href = png;
  $("#qrDownload").download = `QR_${k.title.replace(/[\\/:*?"<>|\s]/g, "_")}.png`;
  $("#qr").showModal();
}

const toLocal = (iso) => {
  if (!iso) return "";
  const d = new Date(iso); const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocal = (v) => (v ? new Date(v).toISOString() : "");

function edit(k) {
  const f = $("#form");
  f.id.value = k.id; f.title.value = k.title; f.benefit.value = k.benefit; f.note.value = k.note || "";
  f.max_issue.value = k.max_issue; f.per_user_limit.value = k.per_user_limit;
  f.starts_at.value = toLocal(k.starts_at); f.ends_at.value = toLocal(k.ends_at); f.valid_until.value = toLocal(k.valid_until);
  f.require_friend.checked = k.require_friend; f.active.checked = k.active; f.staff_pin.value = "";
  $("#formTitle").textContent = `編集：${k.title}（発行済み ${k.issued_count}枚）`;
  f.scrollIntoView({ behavior: "smooth" });
}

function resetForm() {
  $("#form").reset(); $("#form").id.value = ""; $("#formTitle").textContent = "新しく作る"; $("#formErr").textContent = "";
}

$("#form").onsubmit = async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const c = {
    title: f.title.value.trim(), benefit: f.benefit.value.trim(), note: f.note.value.trim(),
    max_issue: Number(f.max_issue.value), per_user_limit: Number(f.per_user_limit.value || 1),
    starts_at: fromLocal(f.starts_at.value), ends_at: fromLocal(f.ends_at.value), valid_until: fromLocal(f.valid_until.value),
    require_friend: f.require_friend.checked, active: f.active.checked, staff_pin: f.staff_pin.value.trim(),
  };
  if (f.id.value) c.id = f.id.value;
  $("#formErr").textContent = "";
  try {
    const r = await api({ action: "admin_save", campaign: c });
    if (r.status !== "ok") { $("#formErr").textContent = r.message || "保存できませんでした"; return; }
    resetForm();
    await load();
  } catch (e) {
    if (e.message !== "auth") $("#formErr").textContent = `保存できませんでした（${e.message}）`;
  }
};

$("#redeemBtn").onclick = async () => {
  const code = $("#redeemCode").value.trim();
  if (!code) return;
  if (!confirm(`${code} を使用済みにします。元に戻せません。`)) return;
  try {
    const r = await api({ action: "admin_redeem", displayCode: code });
    $("#redeemMsg").innerHTML = r.status === "used" ? `<span class="okmsg">使用済みにしました</span>`
      : r.status === "already_used" ? `<span class="err">すでに使用済みです（${esc(fmt(r.coupon.used_at))}）</span>`
      : `<span class="err">その番号のクーポンはありません</span>`;
    load();
  } catch (e) { if (e.message !== "auth") $("#redeemMsg").textContent = "通信できませんでした"; }
};

$("#resetForm").onclick = resetForm;
$("#qrClose").onclick = () => $("#qr").close();
$("#saveToken").onclick = () => { store.set("qrc_admin_token", $("#token").value.trim()); load(); };
$("#logout").onclick = () => { store.del("qrc_admin_token"); showLogin(); };

if (store.get("qrc_admin_token")) load(); else showLogin();
