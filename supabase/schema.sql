-- GitHub Pages + Supabase 古典掲示板チャット用スキーマ
-- Supabase SQL Editor でそのまま実行する。anon / authenticated には一切公開しない。

create extension if not exists pgcrypto;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),          -- 内部ユーザーID（UI/API には出さない）
  username text not null,                                  -- 表示用（登録時の表記を保持）
  username_lower text not null unique,                     -- 大文字小文字を区別しない一意制約
  created_at timestamptz not null default now()
);

create table if not exists user_secrets (
  user_id uuid primary key references users(id) on delete cascade,
  secret_digits text not null check (secret_digits ~ '^[0-9]{12}$')
);

create table if not exists auth_challenges (
  id uuid primary key default gen_random_uuid(),
  username_lower text not null,                            -- ユーザー名ごとの発行回数制限・検索用
  user_id uuid references users(id) on delete cascade,     -- 存在しないユーザー名向けは null（応答の形を揃える）
  challenge text not null check (challenge ~ '^[0-9]{6}$'),
  expires_at timestamptz not null,
  used_at timestamptz,
  attempts integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists auth_challenges_lookup_idx
  on auth_challenges (username_lower, used_at, created_at desc);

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
alter table auth_challenges enable row level security;
alter table sessions enable row level security;
alter table rooms enable row level security;
alter table room_participants enable row level security;
alter table messages enable row level security;

-- anon / authenticated 向けのポリシーは意図的に作らない。
-- Edge Function が service_role キーで唯一アクセスする。
