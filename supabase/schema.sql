-- GitHub Pages + Supabase 古典掲示板チャット用スキーマ
-- Supabase SQL Editor でそのまま実行する。anon / authenticated には一切公開しない。
--
-- 既存プロジェクトへ適用する場合の注意:
--   このファイルは create table if not exists のため、既存テーブルの定義は変わらない。
--   パスワード認証へ切り替えるときは、先に次の2文を実行してから本ファイルを流す。
--     drop table if exists auth_challenges;
--     drop table if exists user_secrets;
--   既存ユーザーのパスワードは移行しない（browser_test_01 などの既存テストユーザーは
--   ログインできなくなるため、同じユーザー名で再登録する）。users / rooms / messages は残る。

create extension if not exists pgcrypto;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),          -- 内部ユーザーID（UI/API には出さない）
  username text not null,                                  -- 表示用（登録時の表記を保持）
  username_lower text not null unique,                     -- 大文字小文字を区別しない一意制約
  created_at timestamptz not null default now()
);

-- パスワードは平文で保存しない。PBKDF2-HMAC-SHA-256 のハッシュとソルトのみ保持する。
-- パラメータ（反復回数 210000 / ソルト 16バイト / 導出鍵 32バイト）は SPEC.md 3.2 を参照。
create table if not exists user_secrets (
  user_id uuid primary key references users(id) on delete cascade,
  password_hash text not null check (password_hash ~ '^[0-9a-f]{64}$'),
  password_salt text not null check (password_salt ~ '^[0-9a-f]{32}$')
);

create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  token_hash text not null unique,                         -- SHA-256 ハッシュのみ保存
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists rooms (
  id uuid primary key default gen_random_uuid(),           -- 履歴はこの内部IDに紐付く
  public_id text not null unique check (public_id ~ '^[A-Za-z0-9]{12}$'),
  name text not null default '',
  host_id uuid not null references users(id),              -- host だけ内部ユーザーIDで紐付く
  created_at timestamptz not null default now()
);

create table if not exists room_participants (
  room_id uuid not null references rooms(id) on delete cascade,
  username text not null,                                  -- ユーザー名の文字列のみ（内部ユーザーIDは持たない）
  first_joined_at timestamptz not null default now(),
  last_joined_at timestamptz not null default now(),
  primary key (room_id, username)
);

create table if not exists messages (
  id bigint generated always as identity primary key,
  room_id uuid not null references rooms(id) on delete cascade,
  user_id uuid not null references users(id),              -- 発言者は内部IDで保持、表示は users から引く
  no integer not null,                                     -- ルーム内連番
  body text not null check (char_length(body) between 1 and 500),
  created_at timestamptz not null default now(),
  unique (room_id, no)
);
create index if not exists messages_room_no_idx on messages (room_id, no);

alter table users enable row level security;
alter table user_secrets enable row level security;
alter table sessions enable row level security;
alter table rooms enable row level security;
alter table room_participants enable row level security;
alter table messages enable row level security;

-- anon / authenticated 向けのポリシーは意図的に作らない。
-- Edge Function が service_role キーで唯一アクセスする。
