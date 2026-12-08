-- QRクーポン（LINE連携）
-- 1つのQR（キャンペーン）ごとに発行上限を決め、上限まで1人1枚ずつ配る。
-- 表は qrc_ で始まるものだけ。ほかの表には触らない。
-- 画面からは直接読み書きさせない（RLSを有効にして許可ルールを作らない）。
-- 読み書きはすべて Edge Function（qr-coupon）が service_role で下の関数を呼んで行う。

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.qrc_campaigns (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,                       -- QRに入る推測できない文字列
  title text not null check (char_length(title) between 1 and 80),
  benefit text not null check (char_length(benefit) between 1 and 120),
  note text not null default '' check (char_length(note) <= 1000),
  max_issue integer not null check (max_issue > 0),
  issued_count integer not null default 0 check (issued_count >= 0),
  per_user_limit integer not null default 1 check (per_user_limit between 1 and 10),
  starts_at timestamptz,                           -- 配布開始（空なら今すぐ）
  ends_at timestamptz,                             -- 配布終了（空なら上限まで）
  valid_until timestamptz,                         -- クーポンを使える期限（空なら無期限）
  require_friend boolean not null default true,    -- 公式アカウントの友だち追加を必須にする
  active boolean not null default true,            -- 管理者が止めたら false
  staff_pin_hash text not null,                    -- お店の人が使用済みにする暗証番号（ハッシュ）
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint qrc_not_over_limit check (issued_count <= max_issue)
);

create table if not exists public.qrc_coupons (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.qrc_campaigns(id) on delete cascade,
  line_user_id text not null check (line_user_id ~ '^U[0-9a-f]{32}$'),
  display_code text not null unique,               -- 画面に出す8文字の番号
  issued_at timestamptz not null default now(),
  used_at timestamptz,
  pin_failures integer not null default 0
);
create index if not exists qrc_coupons_owner on public.qrc_coupons (campaign_id, line_user_id);

alter table public.qrc_campaigns enable row level security;
alter table public.qrc_coupons enable row level security;
revoke all on public.qrc_campaigns, public.qrc_coupons from anon, authenticated;

-- 読み間違えにくい文字だけで作るランダム文字列
create or replace function public.qrc_random_code(n integer)
returns text language plpgsql volatile set search_path = public, extensions as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  b bytea := gen_random_bytes(n);
  s text := '';
begin
  for i in 0..n - 1 loop
    s := s || substr(alphabet, (get_byte(b, i) % 31) + 1, 1);
  end loop;
  return s;
end $$;

create or replace function public.qrc_coupon_json(c public.qrc_coupons)
returns jsonb language sql stable as $$
  select jsonb_build_object('id', c.id, 'display_code', c.display_code,
    'issued_at', c.issued_at, 'used_at', c.used_at)
$$;

create or replace function public.qrc_campaign_public(k public.qrc_campaigns)
returns jsonb language sql stable as $$
  select jsonb_build_object('title', k.title, 'benefit', k.benefit, 'note', k.note,
    'valid_until', k.valid_until, 'ends_at', k.ends_at, 'require_friend', k.require_friend,
    'remaining', greatest(k.max_issue - k.issued_count, 0))
$$;

-- クーポンを受け取る。キャンペーンの行をロックしてから数えるので、
-- 同時にたくさん読み取られても上限を超えて発行しない。
-- 友だち追加が必須で、まだ友だちでなく、まだ1枚も持っていない人には need_friend を返す
-- （配布終了などのときは、先にそちらを伝える）。
create or replace function public.qrc_claim(p_code text, p_line_user_id text, p_is_friend boolean default true)
returns jsonb language plpgsql volatile set search_path = public, extensions as $$
declare
  k public.qrc_campaigns;
  mine jsonb;
  mine_count integer;
  newc public.qrc_coupons;
  st text;
begin
  select * into k from public.qrc_campaigns where code = p_code for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  select coalesce(jsonb_agg(public.qrc_coupon_json(c) order by c.issued_at), '[]'::jsonb), count(*)
    into mine, mine_count
    from public.qrc_coupons c where c.campaign_id = k.id and c.line_user_id = p_line_user_id;

  if mine_count >= k.per_user_limit then st := 'already';
  elsif not k.active then st := 'stopped';
  elsif k.starts_at is not null and now() < k.starts_at then st := 'not_started';
  elsif k.ends_at is not null and now() > k.ends_at then st := 'ended';
  elsif k.issued_count >= k.max_issue then st := 'sold_out';
  elsif k.require_friend and not p_is_friend and mine_count = 0 then st := 'need_friend';
  else st := 'issued';
  end if;

  if st = 'issued' then
    loop
      begin
        insert into public.qrc_coupons (campaign_id, line_user_id, display_code)
          values (k.id, p_line_user_id, public.qrc_random_code(8))
          returning * into newc;
        exit;
      exception when unique_violation then
        -- 番号がたまたま重なったら作り直す
      end;
    end loop;
    update public.qrc_campaigns set issued_count = issued_count + 1, updated_at = now()
      where id = k.id returning * into k;
    mine := mine || jsonb_build_array(public.qrc_coupon_json(newc));
  end if;

  return jsonb_build_object('status', st, 'campaign', public.qrc_campaign_public(k), 'coupons', mine);
end $$;

-- お店の人が暗証番号を入れて使用済みにする。5回まちがえるとそのクーポンはロック。
create or replace function public.qrc_redeem(p_coupon_id uuid, p_line_user_id text, p_pin text)
returns jsonb language plpgsql volatile set search_path = public, extensions as $$
declare
  c public.qrc_coupons;
  k public.qrc_campaigns;
begin
  select * into c from public.qrc_coupons where id = p_coupon_id for update;
  if not found or c.line_user_id <> p_line_user_id then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into k from public.qrc_campaigns where id = c.campaign_id;
  if c.used_at is not null then
    return jsonb_build_object('status', 'already_used', 'coupon', public.qrc_coupon_json(c));
  end if;
  if k.valid_until is not null and now() > k.valid_until then
    return jsonb_build_object('status', 'expired', 'coupon', public.qrc_coupon_json(c));
  end if;
  if c.pin_failures >= 5 then
    return jsonb_build_object('status', 'locked');
  end if;
  if crypt(coalesce(p_pin, ''), k.staff_pin_hash) <> k.staff_pin_hash then
    update public.qrc_coupons set pin_failures = pin_failures + 1 where id = c.id
      returning * into c;
    return jsonb_build_object('status', 'wrong_pin', 'tries_left', greatest(5 - c.pin_failures, 0));
  end if;
  update public.qrc_coupons set used_at = now() where id = c.id returning * into c;
  return jsonb_build_object('status', 'used', 'coupon', public.qrc_coupon_json(c));
end $$;

-- ---------- 管理者用 ----------

create or replace function public.qrc_admin_list()
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'created_at' desc), '[]'::jsonb) from (
    select to_jsonb(k) - 'staff_pin_hash'
      || jsonb_build_object('used_count',
           (select count(*) from public.qrc_coupons c where c.campaign_id = k.id and c.used_at is not null)) as x
    from public.qrc_campaigns k
  ) t
$$;

-- 作成（idなし）と変更（idあり）。暗証番号は作成時は必須、変更時は空なら据え置き。
create or replace function public.qrc_admin_save(p jsonb)
returns jsonb language plpgsql volatile set search_path = public, extensions as $$
declare
  k public.qrc_campaigns;
  pin text := nullif(trim(coalesce(p->>'staff_pin', '')), '');
begin
  if pin is not null and pin !~ '^[0-9]{4,8}$' then
    return jsonb_build_object('status', 'error', 'message', '暗証番号は4〜8桁の数字にしてください');
  end if;
  if (p->>'id') is null then
    if pin is null then
      return jsonb_build_object('status', 'error', 'message', '暗証番号を決めてください');
    end if;
    insert into public.qrc_campaigns (code, title, benefit, note, max_issue, per_user_limit,
        starts_at, ends_at, valid_until, require_friend, active, staff_pin_hash)
      values (public.qrc_random_code(12), p->>'title', p->>'benefit', coalesce(p->>'note', ''),
        (p->>'max_issue')::int, coalesce((p->>'per_user_limit')::int, 1),
        nullif(p->>'starts_at', '')::timestamptz, nullif(p->>'ends_at', '')::timestamptz,
        nullif(p->>'valid_until', '')::timestamptz,
        coalesce((p->>'require_friend')::boolean, true), coalesce((p->>'active')::boolean, true),
        crypt(pin, gen_salt('bf')))
      returning * into k;
  else
    select * into k from public.qrc_campaigns where id = (p->>'id')::uuid for update;
    if not found then
      return jsonb_build_object('status', 'error', 'message', 'キャンペーンが見つかりません');
    end if;
    if (p->>'max_issue')::int < k.issued_count then
      return jsonb_build_object('status', 'error',
        'message', format('上限は発行済みの%s枚より少なくできません', k.issued_count));
    end if;
    update public.qrc_campaigns set
        title = coalesce(p->>'title', title),
        benefit = coalesce(p->>'benefit', benefit),
        note = coalesce(p->>'note', note),
        max_issue = coalesce((p->>'max_issue')::int, max_issue),
        per_user_limit = coalesce((p->>'per_user_limit')::int, per_user_limit),
        starts_at = case when p ? 'starts_at' then nullif(p->>'starts_at', '')::timestamptz else starts_at end,
        ends_at = case when p ? 'ends_at' then nullif(p->>'ends_at', '')::timestamptz else ends_at end,
        valid_until = case when p ? 'valid_until' then nullif(p->>'valid_until', '')::timestamptz else valid_until end,
        require_friend = coalesce((p->>'require_friend')::boolean, require_friend),
        active = coalesce((p->>'active')::boolean, active),
        staff_pin_hash = case when pin is null then staff_pin_hash else crypt(pin, gen_salt('bf')) end,
        updated_at = now()
      where id = k.id returning * into k;
  end if;
  return jsonb_build_object('status', 'ok', 'campaign', to_jsonb(k) - 'staff_pin_hash');
exception when check_violation or invalid_text_representation or not_null_violation
          or invalid_datetime_format or datetime_field_overflow then
  return jsonb_build_object('status', 'error', 'message', '入力を確かめてください（' || sqlerrm || '）');
end $$;

-- 管理画面から番号で使用済みにする（お店でスマホが使えないとき用）
create or replace function public.qrc_admin_redeem_by_code(p_display_code text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare c public.qrc_coupons;
begin
  update public.qrc_coupons set used_at = now()
    where display_code = upper(trim(p_display_code)) and used_at is null
    returning * into c;
  if found then return jsonb_build_object('status', 'used', 'coupon', public.qrc_coupon_json(c)); end if;
  select * into c from public.qrc_coupons where display_code = upper(trim(p_display_code));
  if found then return jsonb_build_object('status', 'already_used', 'coupon', public.qrc_coupon_json(c)); end if;
  return jsonb_build_object('status', 'not_found');
end $$;

revoke all on function
  public.qrc_random_code(integer), public.qrc_coupon_json(public.qrc_coupons),
  public.qrc_campaign_public(public.qrc_campaigns), public.qrc_claim(text, text, boolean),
  public.qrc_redeem(uuid, text, text), public.qrc_admin_list(), public.qrc_admin_save(jsonb),
  public.qrc_admin_redeem_by_code(text)
  from public, anon, authenticated;

-- Edge Function（service_role）からだけ使えるようにする
grant select, insert, update, delete on public.qrc_campaigns, public.qrc_coupons to service_role;
grant execute on function
  public.qrc_random_code(integer), public.qrc_coupon_json(public.qrc_coupons),
  public.qrc_campaign_public(public.qrc_campaigns), public.qrc_claim(text, text, boolean),
  public.qrc_redeem(uuid, text, text), public.qrc_admin_list(), public.qrc_admin_save(jsonb),
  public.qrc_admin_redeem_by_code(text)
  to service_role;
