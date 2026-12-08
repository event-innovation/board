#!/usr/bin/env bash
# データベース関数のテスト。空のPostgresに対して流す。
#   （空のDBに先に: create schema extensions; create role anon; create role authenticated; create role service_role;
#    その後 supabase/migrations/20261208_qr_coupon.sql を流す）
#   PGTEST="psql -h /tmp -p 5499 -U postgres -d qt" bash coupon-server/tests/db_test.sh
# 本番のデータベースには流さないこと（テスト用のキャンペーンを作るため）。
set -euo pipefail
PSQL=${PGTEST:?PGTEST にテスト用DBへの psql コマンドを入れてください}
q() { $PSQL -qtAX -v ON_ERROR_STOP=1 -c "$1"; }
fail() { echo "NG: $1"; exit 1; }
ok() { echo "ok: $1"; }
uid() { printf 'U%032x' "$1"; }

code=$(q "select public.qrc_admin_save('{\"title\":\"テスト\",\"benefit\":\"ドリンク1杯\",\"max_issue\":10,\"staff_pin\":\"1234\"}')->'campaign'->>'code'")
[ -n "$code" ] || fail "キャンペーンを作れない"

# 1) 同じ人は何度読んでも1枚
s1=$(q "select public.qrc_claim('$code','$(uid 1)')->>'status'")
s2=$(q "select public.qrc_claim('$code','$(uid 1)')->>'status'")
n=$(q "select jsonb_array_length(public.qrc_claim('$code','$(uid 1)')->'coupons')")
[ "$s1" = issued ] && [ "$s2" = already ] && [ "$n" = 1 ] || fail "1人1枚 ($s1 $s2 $n)"
ok "1人1枚"

# 2) 60人が同時に読んでも、上限10枚を超えない
for i in $(seq 100 159); do q "select public.qrc_claim('$code','$(uid "$i")')->>'status'" & done > /tmp/qrc_par.txt
wait
issued=$(grep -c '^issued$' /tmp/qrc_par.txt || true)
sold=$(grep -c '^sold_out$' /tmp/qrc_par.txt || true)
cnt=$(q "select count(*) from public.qrc_coupons c join public.qrc_campaigns k on k.id=c.campaign_id where k.code='$code'")
ic=$(q "select issued_count from public.qrc_campaigns where code='$code'")
[ "$issued" = 9 ] && [ "$sold" = 51 ] && [ "$cnt" = 10 ] && [ "$ic" = 10 ] || fail "同時発行 issued=$issued sold=$sold rows=$cnt count=$ic"
ok "同時60件で上限10枚ちょうど"

# 3) 配布終了の後も、もらった人は自分のクーポンが見られる
s=$(q "select public.qrc_claim('$code','$(uid 1)')->>'status'")
[ "$s" = already ] || fail "配布終了後の再表示 ($s)"
ok "配布終了後も自分の分は表示"

# 4) 使用済み処理：暗証番号まちがい、正しい番号、二重使用
cid=$(q "select (public.qrc_claim('$code','$(uid 1)')->'coupons'->0->>'id')")
[ "$(q "select public.qrc_redeem('$cid','$(uid 2)','1234')->>'status'")" = not_found ] || fail "他人のクーポンを使えた"
[ "$(q "select public.qrc_redeem('$cid','$(uid 1)','0000')->>'status'")" = wrong_pin ] || fail "まちがった番号"
[ "$(q "select public.qrc_redeem('$cid','$(uid 1)','1234')->>'status'")" = used ] || fail "正しい番号"
[ "$(q "select public.qrc_redeem('$cid','$(uid 1)','1234')->>'status'")" = already_used ] || fail "二重使用"
ok "使用済み処理"

# 5) 5回まちがえるとロック
cid2=$(q "select (public.qrc_claim('$code','$(uid 100)')->'coupons'->0->>'id')")
if [ -z "$cid2" ]; then cid2=$(q "select c.id from public.qrc_coupons c join public.qrc_campaigns k on k.id=c.campaign_id where k.code='$code' and c.used_at is null limit 1"); fi
owner=$(q "select line_user_id from public.qrc_coupons where id='$cid2'")
for _ in 1 2 3 4 5; do q "select public.qrc_redeem('$cid2','$owner','9999')" >/dev/null; done
[ "$(q "select public.qrc_redeem('$cid2','$owner','1234')->>'status'")" = locked ] || fail "ロック"
ok "5回まちがえでロック"

# 6) 上限を発行済みより少なくできない／増やせば再開
kid=$(q "select id from public.qrc_campaigns where code='$code'")
[ "$(q "select public.qrc_admin_save('{\"id\":\"$kid\",\"max_issue\":5}')->>'status'")" = error ] || fail "上限の引き下げ"
[ "$(q "select public.qrc_admin_save('{\"id\":\"$kid\",\"max_issue\":11}')->>'status'")" = ok ] || fail "上限の引き上げ"
[ "$(q "select public.qrc_claim('$code','$(uid 999)')->>'status'")" = issued ] || fail "引き上げ後の発行"
ok "上限の変更"

# 7) 停止・期限
q "select public.qrc_admin_save('{\"id\":\"$kid\",\"max_issue\":100,\"active\":false}')" >/dev/null
[ "$(q "select public.qrc_claim('$code','$(uid 1000)')->>'status'")" = stopped ] || fail "停止"
q "select public.qrc_admin_save('{\"id\":\"$kid\",\"active\":true,\"ends_at\":\"2000-01-01T00:00:00Z\"}')" >/dev/null
[ "$(q "select public.qrc_claim('$code','$(uid 1000)')->>'status'")" = ended ] || fail "配布期限"
[ "$(q "select public.qrc_claim('nope','$(uid 1000)')->>'status'")" = not_found ] || fail "存在しないQR"
ok "停止・期限・存在しないQR"

# 8) 友だち必須：友だちでない人には発行しない（数も減らない）
q "select public.qrc_admin_save('{\"id\":\"$kid\",\"ends_at\":\"\"}')" >/dev/null
before=$(q "select issued_count from public.qrc_campaigns where id='$kid'")
[ "$(q "select public.qrc_claim('$code','$(uid 2000)', false)->>'status'")" = need_friend ] || fail "友だち必須"
[ "$(q "select issued_count from public.qrc_campaigns where id='$kid'")" = "$before" ] || fail "友だち必須で数が減った"
[ "$(q "select public.qrc_claim('$code','$(uid 2000)', true)->>'status'")" = issued ] || fail "友だち追加後の発行"
[ "$(q "select public.qrc_claim('$code','$(uid 2000)', false)->>'status'")" = already ] || fail "ブロック後も自分の分は表示"
ok "友だち必須"

# 9) 管理一覧に暗証番号のハッシュを出さない
q "select public.qrc_admin_list()::text" | grep -q staff_pin_hash && fail "ハッシュが漏れる"
ok "管理一覧にハッシュなし"

# 10) 画面側の鍵（anon）からは表も関数も使えない
if $PSQL -qtAX -c "set role anon; select public.qrc_claim('$code','$(uid 5)')" 2>/dev/null; then fail "anonで関数が呼べる"; fi
if $PSQL -qtAX -c "set role anon; select * from public.qrc_coupons" 2>/dev/null; then fail "anonで表が読める"; fi
ok "anonからは使えない"

# 11) service_role（Edge Function）からは使える
$PSQL -qtAX -v ON_ERROR_STOP=1 -c "set role service_role; select public.qrc_admin_list()" >/dev/null || fail "service_roleで使えない"
ok "service_roleからは使える"
echo "すべてOK"
