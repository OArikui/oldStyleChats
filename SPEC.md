# 仕様書 — 古典掲示板チャット（GitHub Pages + Supabase）

| 項目 | 内容 |
| --- | --- |
| バージョン | v0.1.0（VERSION ファイル参照） |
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
- Supabase Auth は使わず、独自のチャレンジ・レスポンス認証を行う。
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
- 内部ユーザーID（UUID）を必ず生成し、セッション・チャレンジ・秘密鍵・host 権限・発言者はすべてこの ID で参照する。ユーザー名を主キーとして各テーブルへ複製しない。内部IDは UI・API レスポンスに出さない。

### 3.2 秘密鍵

- 数字のみ12桁をユーザーが自分で決め、メモして保管する（計算は電卓前提）。
- 登録時だけ HTTPS で Edge Function へ送信し、`user_secrets`（主キーは内部ユーザーID）に保存する。RLS により anon / authenticated からアクセス不可（service_role のみ）。
- 忘れた場合の復旧手段は設けない（UI に明記）。再登録は別ユーザー名で行う。

### 3.3 チャレンジ・レスポンス認証

1. `challenge`: サーバが6桁（先行ゼロあり）の乱数チャレンジ `C` を生成・保存して返す。有効期限5分、1回のみ使用可。新しい発行で古い未使用チャレンジは無効化する。
2. 初期値 `X = C`（6桁の数）。秘密鍵 `S` の桁 `d` を左から1桁ずつ12桁すべてについて `X = (X + d) × (d + 17)` を計算し、**結果の下6桁だけ**を新しい `X` とする。最終的な `X` を6桁（先行ゼロを補う）にしたものが応答 `R`。
   - 検算例: `S=427081936517`, `C=038190` → `802074 → 239444 → 746824 → 696008 → 400400 → 207218 → 387902 → 758100 → 436438 → 601746 → 831446 → 954872` → `R=954872`
   - ログイン画面に手順と検算例（途中経過つき）、および「最初からやり直す」案内を表示する。
3. `verify`: サーバが保管中の `S` から同じ手順で期待値を計算し、定数時間比較で検証する。一致したらチャレンジを消費しセッショントークンを発行する。
4. セッショントークン: 暗号乱数64桁 hex。DB には SHA-256 ハッシュのみ保存し、有効期限7日間。フロントは localStorage に保持し、`X-Session-Token` ヘッダで送る。`logout` で即時無効化する。

### 3.4 認証の防御

- 1チャレンジに対する verify は最大5回。超えたらチャレンジを破棄する。
- チャレンジ発行は同一ユーザー名あたり1時間に10回まで。
- 存在しないユーザー名にも見かけ上同じ形式のチャレンジを返すが、verify は必ず失敗させる（ユーザー名の存在を漏らさない）。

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
| `user_secrets` | `user_id`(PK→users), `secret_digits`(12桁) | service_role のみ |
| `auth_challenges` | `id`, `username_lower`, `user_id`(null可), `challenge`(6桁), `expires_at`, `used_at`, `attempts`, `created_at` | 発行制限と存在しないユーザーへの対応用に2列を追加 |
| `sessions` | `id`, `user_id`, `token_hash`(unique), `expires_at`, `created_at` | トークンハッシュのみ保存 |
| `rooms` | `id`(uuid PK), `public_id`(12文字 unique), `name`, `host_id`→users, `created_at` | host のみ内部IDで紐付く |
| `room_participants` | `room_id`, `username`(文字列), `first_joined_at`, `last_joined_at` | PK(room_id, username)／`user_id` カラムなし |
| `messages` | `id`(bigint), `room_id`, `user_id`, `no`, `body`, `created_at` | unique(room_id, no)／表示名は users から取得 |

- 全テーブルで RLS を有効化し、anon / authenticated 向けポリシーは作らない（Edge Function の service_role のみ操作）。

## 7. API 契約（`POST /functions/v1/api`）

JSON で `{ "action": "...", ... }` を受け JSON で返す。エラーは `{ "error": "コード文字列" }` と適切な HTTP ステータスで返す。

| action | 認証 | リクエスト | レスポンス |
| --- | --- | --- | --- |
| `register` | 不要 | `{username, secret}` | `{username}` |
| `challenge` | 不要 | `{username}` | `{challenge, expires_at}` |
| `verify` | 不要 | `{username, response}` | `{token, username, expires_at}` |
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
VERSION                           バージョン（v0.1.0）
```

## 9. 受け入れ条件と確認結果

| 条件 | 結果 |
| --- | --- |
| 検算例 `S=427081936517`, `C=038190` → `954872` | 確認済み（テスト） |
| チャレンジ再利用・期限切れ・6回目 verify の失敗 | 確認済み（テスト） |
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
2. 発行回数制限と存在しないユーザー名への見かけ上のチャレンジ返却を統一するため、`auth_challenges` に `username_lower` と `created_at` を追加している（仕様の列はすべて維持）。
3. 実行環境に Deno が無いため Edge Function の `deno check` は未実施。Node.js による構文チェックとモックモードの受け入れテストは実施済み。
