# QRクーポン（LINE連携）

1つのQRコードを読むと、LINEログインと友だち追加を通った人に、そのQRで決めた枚数までクーポンを配ります。

## 流れ
1. QRコードは `https://liff.line.me/<LIFF ID>?c=<キャンペーンの番号>` を指す。
2. 読むとLINEが開き、LINEログイン（LINEアプリ内なら自動）。友だち追加の画面も出る。
3. サーバー（Supabase の Edge Function `qr-coupon`）がLINEのトークンを確かめ、
   友だちかどうかを見てから発行する。
4. 1人1枚（設定で10枚まで変更可）。同じ人がもう一度読むと、同じクーポンが出る。
5. 上限に達したら「配布は終了しました」。
6. お会計のとき、お店の人がお客さんのスマホに暗証番号を入れて「使用済み」にする。
   5回まちがえるとそのクーポンはロック。スマホで操作できないときは管理画面で番号から使用済みにできる。

## 置き場所
- 画面：`coupon/index.html`（お客さん用・LIFF）、`coupon/admin.html`（管理）。GitHub Pages。
- データ：Supabase `line-coupon-main` の `qrc_campaigns` `qrc_coupons`（ほかの表には触らない）。
  SQL は `supabase/migrations/20261208_qr_coupon.sql`。
- API：`supabase/functions/qr-coupon`（JWT確認なしで配置。LINEのトークンと管理用の合言葉で本人確認）。

## 守っていること
- 上限を超えない：発行のたびにキャンペーンの行をロックしてから数える。表にも「発行数 ≦ 上限」の決まりがある。
  60人同時の読み取りで上限10枚ちょうどになることをテストで確かめている。
- なりすまし防止：LINEのユーザーIDは画面から受け取らず、サーバーがLINEに問い合わせて確かめる。
  別のチャネルで作ったトークンは受け付けない。
- 画面用の鍵（anon）からは表も関数も使えない。保存するのはLINEのユーザーIDだけ（名前・写真は保存しない）。
- 暗証番号はハッシュで保存し、管理画面にも出さない。

## 設定値（Supabase → Edge Functions → Secrets）
| 名前 | 中身 |
|---|---|
| `ADMIN_TOKEN` | 管理画面の合言葉。16文字以上のランダムな文字列 |
| `LINE_LOGIN_CHANNEL_ID` | LIFFを作ったLINEログインチャネルのチャネルID（数字） |
| `LINE_ADD_FRIEND_URL` | 友だち追加のURL（例 `https://line.me/R/ti/p/@xxxx`） |
| `ALLOWED_ORIGINS` | 省略可。画面を別のサイトに置くときだけ |

`coupon/config.js` の `liffId` に LIFF ID を入れる。

## テスト
```
node --experimental-strip-types --test coupon-server/tests/logic.test.ts
# DB関数（空のPostgresで。本番には流さない）
PGTEST="psql -h /tmp -p 5499 -U postgres -d qt" bash coupon-server/tests/db_test.sh
```
