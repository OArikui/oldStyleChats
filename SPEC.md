# 仕様書 — 古典掲示板チャット（GitHub Pages + Supabase）

| 項目 | 内容 |
| --- | --- |
| バージョン | v0.2.0（VERSION ファイル参照） |
| 公開先 | GitHub Pages（静的配信のみ／ビルド工程なし） |
| バックエンド | Supabase（PostgreSQL + Edge Function 1本） |
| 対象 | 半閉鎖的な古典的掲示板形式のチャット |

## 1. システム構成

```
ブラウザ（GitHub Pages）
  index.html / app.js / config.js
        │  POST /functions/v1/api  (JSON, X-Session-Token)
        ▼
Supabase Edge Function: api
        │  service_role キー
        ▼
PostgreSQL（RLS 有効・anon/authenticated 向けポリシーなし）
```

- フロントは Supabase のテーブルへ直接アクセスせず、必ず Edge Function 経由で操作する。
- Supabase Auth は使わず、独自のパスワード認証（PBKDF2-HMAC-SHA-256）を行う。
- `config.js` には `FUNCTIONS_BASE_URL` のみを記載する。service_role キーなどの秘密情報はフロントに置かない。
- `FUNCTIONS_BASE_URL` が空の場合は、localStorage を使った疑似バックエンド（モックモード）で単体動作する。

## 2. 画面・UI 仕様

- CSS は一切使わない（`<style>`、`.css`、`style` 属性、装飾目的の `class` は禁止）。ブラウザ標準表示の `<h1> <hr> <table> <form> <ul>` などを使用する。
- `index.html` 1画面内で JS が `hidden` 属性を切り替え、登録／ログイン／ロビー／ルームの4ビューを表示する。
- ユーザー入力（ユーザー名・本文など）の描画は必ず `textContent` 経由とし、`innerHTML` には渡さない。
- ルーム画面は5秒ごとのポーリング（`after_no` 差分）に加え、手動の「更新」リンクと「前の100件」リンクを備える。Supabase Realtime は使わない。

## 3. アカウントと認証

### 3.1 アカウント

- ユーザーに見える識別子はユーザー名のみ。メールアドレスは使わない。
- ユーザー名: 3〜16文字、`[A-Za-z0-9_]` のみ、大文字小文字を区別せず一意（表示名は登録時の表記を保持）。
- 内部ユーザーID（UUID）を必ず生成し、セッション・パスワード・host 権限・発言者はすべてこの ID で参照する。ユーザー名を主キーとして各テーブルへ複製しない。内部IDは UI・API レスポンスに出さない。

### 3.2 パスワード

- ユーザーが自分で決める。8文字以上128文字以下。長さの検証はサーバー側（Edge Function）で必ず行う。
- 平文は保存しない。`user_secrets` に **PBKDF2-HMAC-SHA-256** のハッシュとソルトのみを保存する。
- パラメータ: 反復回数 **210,000**、ソルト **16バイト**（hex 32桁、ユーザーごとに暗号乱数で生成）、導出鍵 **32バイト**（hex 64桁）。
- 照合は定数時間比較で行う。平文パスワード・ハッシュ・ソルトはログに出力しない。
- 忘れた場合の復旧手段は設けない（UI に明記）。再登録は別ユーザー名で行う。

### 3.3 ログイン

1. `register`: ユーザー名＋パスワードで登録する。サーバーでハッシュ化して `user_secrets` に保存する。
2. `login`: ユーザー名＋パスワードを照合し、一致したらセッショントークンを発行する。
3. 失敗時は、ユーザーの存在有無にかかわらず `invalid_credentials`（401）を返す。存在しないユーザー名や形式不正の入力でもダミーのハッシュ計算を同回数行い、応答時間から存在を推測できないようにする。
4. セッショントークン: 暗号乱数64桁 hex。DB には SHA-256 ハッシュのみ保存し、有効期限7日間。フロントは localStorage に保持し、`X-Session-Token` ヘッダで送る。`logout` で即時無効化する。

### 3.4 認証の制限

- パスワードの最小長8文字・最大128文字はサーバーで検証する。
- ログイン試行のレート制限は今回のスコープ外（将来課題）。総当たり対策は未実装である。

## 4. ルーム仕様

- ルームは内部 UUID（主キー）と公開用セッションID（12文字の `[A-Za-z0-9]`、暗号乱数、大文字小文字区別）を持つ。履歴は内部 UUID に紐付け、公開ID変更後も保持される。衝突時は再生成する。
- 入室は常に入力制。ログイン済みユーザーがロビーでIDを入力して初めて入室できる（`join_room`）。IDを知っていること自体が参加資格。
- 「参加中のルーム一覧」や再入室ショートカットは作らない。ページを離れる／リロードすると再度ID入力が必要。IDは localStorage に保存せずメモリ内変数だけに保持し、以降のリクエストに `public_id` として添える。host 本人も入室はID入力制。
- `room_participants` には「そのルームに誰が参加したことがあるか」だけをユーザー名の文字列で記録し、**内部ユーザーIDカラムは作らない**。ルーム画面に「参加したことのある人」として表示してよい。発言・取得の可否はこの記録では判定せず、ログイン済みであることと有効な `public_id` が付いていることだけで決める。
- ルーム作成は1アカウント最大3つ。ルーム名は任意（1〜40文字）。作成者が host になる（host のみ内部ユーザーIDでルームに紐付く）。
- host 権限（host 自身のセッションでのみ実行可）:
  - `rotate_room_id`: 新しい12文字IDを生成し旧IDを即時無効化。履歴・参加者記録は保持。変更前に確認画面を出す。
  - `delete_room`: ルームと履歴を削除。
  - `my_hosted_rooms`: 管理用の一覧（public_id、name）を表示してよいが、そこから入室はさせない。
- host 以外はID入力による参加・発言・退出のみ。ID変更・削除の UI は表示しない。

## 5. メッセージ仕様

- 本文: 1〜500文字、改行可。
- 各発言にルーム内連番 `No.` を付け、`No. / ユーザー名 / 日時 / 本文` の形で表示する。
- 取得は `get_messages`（`after_no` で差分／`before_no` で過去100件）。ルームを開いたら最新100件を表示し、「前の100件」で遡れる。
- 投稿は `post_message`。有効なセッションと有効な `public_id` を持つリクエストのみ受け付ける。

## 6. DB スキーマ（`supabase/schema.sql`）

| テーブル | 主な列 | 備考 |
| --- | --- | --- |
| `users` | `id`(uuid PK), `username`, `username_lower`(unique), `created_at` | 内部IDは外部に出さない |
| `user_secrets` | `user_id`(PK→users), `password_hash`(hex 64桁), `password_salt`(hex 32桁) | PBKDF2 ハッシュとソルトのみ／service_role のみ |
| `sessions` | `id`, `user_id`, `token_hash`(unique), `expires_at`, `created_at` | トークンハッシュのみ保存 |
| `rooms` | `id`(uuid PK), `public_id`(12文字 unique), `name`, `host_id`→users, `created_at` | host のみ内部IDで紐付く |
| `room_participants` | `room_id`, `username`(文字列), `first_joined_at`, `last_joined_at` | PK(room_id, username)／`user_id` カラムなし |
| `messages` | `id`(bigint), `room_id`, `user_id`, `no`, `body`, `created_at` | unique(room_id, no)／表示名は users から取得 |

- 全テーブルで RLS を有効化し、anon / authenticated 向けポリシーは作らない（Edge Function の service_role のみ操作）。
- `auth_challenges` は認証方式の変更に伴い廃止した。
- **既存プロジェクトへの適用**: `schema.sql` は `create table if not exists` のため、既存テーブルの定義は変わらない。適用前に `drop table if exists auth_challenges;` と `drop table if exists user_secrets;` を実行してから流す（`users` / `rooms` / `messages` は残る）。
- **既存ユーザーの移行は行わない**。旧方式のユーザー（`browser_test_01` などの既存テストユーザーを含む）は新方式ではログインできず、同じユーザー名での再登録が必要になる。

## 7. API 契約（`POST /functions/v1/api`）

JSON で `{ "action": "...", ... }` を受け JSON で返す。エラーは `{ "error": "コード文字列" }` と適切な HTTP ステータスで返す。

| action | 認証 | リクエスト | レスポンス |
| --- | --- | --- | --- |
| `register` | 不要 | `{username, password}` | `{username}` |
| `login` | 不要 | `{username, password}` | `{token, username, expires_at}` |
| `logout` | 要トークン | - | `{ok:true}` |
| `create_room` | 要トークン | `{name}` | `{public_id, name}` |
| `join_room` | 要トークン | `{public_id}` | `{name, is_host, participants}`※内部 room_id は含めない |
| `my_hosted_rooms` | 要トークン | - | `{rooms:[{public_id, name}]}`※入室リンクなし |
| `rotate_room_id` | 要・host | `{public_id}` | `{public_id}`（新ID） |
| `delete_room` | 要・host | `{public_id}` | `{ok:true}` |
| `get_messages` | 要トークン | `{public_id, after_no または before_no, limit}` | `{messages:[{no, username, body, created_at}], is_host, participants}` |
| `post_message` | 要トークン | `{public_id, body}` | `{no}` |

## 8. ファイル構成

```
index.html                        画面の骨格（CSSなし）
app.js                            画面切替・API呼び出し・モックモード
config.js                         FUNCTIONS_BASE_URL のみ
supabase/schema.sql               テーブル・RLS定義
supabase/functions/api/index.ts   API本体
tests/acceptance.test.mjs         受け入れ条件テスト
README.md                         導入手順・認証計算の説明
SPEC.md                           本仕様書
VERSION                           バージョン（v0.2.0）
```

## 9. 受け入れ条件と確認結果

| 条件 | 結果 |
| --- | --- |
| パスワード8文字未満の登録が `invalid_password` で拒否される | 確認済み（テスト） |
| 誤パスワード・存在しないユーザー・短すぎるパスワードがすべて `invalid_credentials` | 確認済み（テスト） |
| 平文パスワードが保存されない（ハッシュ64桁・ソルト32桁のみ） | 確認済み（テスト） |
| `logout` 後にトークンが無効になる | 確認済み（テスト） |
| リロードでルームから出る／localStorage に `public_id` を保存しない | 確認済み（コード・テスト） |
| `room_participants` に `user_id` カラムが無い | 確認済み（テスト） |
| ID変更後は旧IDで入室不可、新IDで変更前の履歴が見える | 確認済み（テスト） |
| host 以外の `rotate_room_id` / `delete_room` が 403 | 確認済み（テスト） |
| `<script>` を含む本文が文字列として表示される | 確認済み（テスト／`innerHTML` 不使用） |
| `node --check app.js` | 通過 |
| モックモードで登録→ログイン→作成→投稿→ID変更 | APIレベルで確認済み（実ブラウザ操作は未実施） |
| リポジトリ内に CSS が無い | 確認済み（テスト） |

`node --test tests/acceptance.test.mjs`: 6件すべて成功。

## 10. 要確認事項

1. Supabase の API ゲートウェイが `apikey` ヘッダ（public anon キー）を要求する構成の場合、仕様は「`config.js` には URL のみ」のため `index.html` のメタタグから任意で読み込む実装としている。実環境で 401 になる場合は設定が必要。
2. パスワード認証への切り替え時は、`schema.sql` 適用前に `drop table if exists auth_challenges;` と `drop table if exists user_secrets;` が必要（`create table if not exists` では既存テーブルが変わらないため）。既存ユーザーは再登録する。
3. ログイン試行のレート制限は未実装（将来課題）。パスワードは8文字以上だが、総当たり対策としては十分ではない。
4. 実行環境に Deno が無いため Edge Function の `deno check` は未実施。Node.js による構文チェックとモックモードの受け入れテストは実施済み。

## 11. 変更履歴

| 日付 | 内容 |
| --- | --- |
| 2026-11-28 | 認証方式を「ユーザー名＋12桁秘密情報」のチャレンジ・レスポンス方式から、ユーザー名＋パスワード（PBKDF2-HMAC-SHA-256 / 210,000回 / ソルト16バイト / 導出鍵32バイト）方式へ変更。`challenge` / `verify` を廃止し `login` を追加。`user_secrets` を `password_hash` + `password_salt` 保存に変更し、`auth_challenges` を廃止。既存ユーザーは移行しない（再登録が必要）。 |
| 2026-11-27 | v0.1.0 初版（チャレンジ・レスポンス認証）。 |

