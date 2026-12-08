// QRクーポンの設定。ここには公開してよい値だけを書く（秘密の鍵は書かない）。
window.QRC_CONFIG = {
  // LINE Developers で作った LIFF アプリの ID（例 "2001234567-AbCdEfGh"）
  liffId: "",
  // Supabase の Edge Function の URL
  apiUrl: "https://bufuycdrptcymmmdubex.supabase.co/functions/v1/qr-coupon",
};
