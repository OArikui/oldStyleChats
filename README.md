# 古典掲示板チャット（GitHub Pages + Supabase） v0.2.0

CSS を使わない、ブラウザ標準表示の半閉鎖チャット／掲示板です。
フロントは GitHub Pages の静的ファイルのみ、バックエンドは Supabase の Edge Function 1本に集約しています。

## ファイル構成

```
index.html                       画面の骨格（CSS なし / 1ファイルでビュー切替）
app.js                           画面切替・API 呼び出し・モックモード
config.js                        FUNCTIONS_BASE_URL のみ
supabase/schema.sql              テーブル・RLS 定義
supabase/functions/api/index.ts  API 本体（POST /functions/v1/api）
tests/acceptance.test.mjs        受け入れ条件の自動確認（Node.js）
SPEC.md                          仕様書
VERSION                          バージョン（v0.2.0）
```

## セットアップ

1. Supabase プロジェクトを作成する。
2. SQL Editor で `supabase/schema.sql` を実行する。全テーブルで RLS が有効になり、anon / authenticated 向けポリシーは作られない。
3. Edge Function をデプロイする。

   ```sh
   supabase functions deploy api --no-verify-jwt
   ```

   `SUPABASE_URL` と `SUPABASE_SERVICE_ROLE_KEY` は Edge Function の環境変数（Secret）に設定する。service_role キーをフロントや `config.js` に置かないこと。

4. `config.js` の `FUNCTIONS_BASE_URL` に `https://<project-ref>.supabase.co/functions/v1` を設定する。空文字のままだとモックモード（localStorage 疑似バックエンド）で動く。
5. `index.html` / `app.js` / `config.js` を GitHub Pages に公開する。

※ Supabase の API ゲートウェイが `apikey` ヘッダを要求する構成の場合は、`index.html` の `<head>` に public（anon）キーをメタタグで追加する。anon キーは秘密情報ではないが、仕様は「`config.js` には URL のみ」のため、`config.js` には書かない。詳細は末尾の「要確認」を参照。

## 認証のしくみ

- ユーザー名は 3〜16文字の `[A-Za-z0-9_]`。大文字小文字を区別せず一意。表示名は登録時の表記を保持する。
- 内部ユーザーID（UUID）を必ず作り、セッション・パスワード・host 権限・発言者はすべてこの ID で参照する。ユーザー名を主キーとして各テーブルへ複製しない。内部IDは UI と API レスポンスに出さない。
- パスワードは 8文字以上128文字以下。平文は保存せず、`user_secrets` に PBKDF2-HMAC-SHA-256 のハッシュとソルトのみを保存する（反復回数 210,000 / ソルト16バイト / 導出鍵32バイト）。RLS により anon / authenticated からアクセス不可（service_role のみ）。忘れた場合の復旧手段はない。
- ログインはユーザー名＋パスワード:
  1. `register` でユーザー名とパスワードを登録する。サーバー側でパスワードをハッシュ化して保存する。
  2. `login` で照合する。照合は定数時間比較。失敗時はユーザーの存在有無にかかわらず `invalid_credentials`（401）を返し、存在しないユーザー名でもダミーのハッシュ計算を同回数行う。
  3. 一致すると64桁 hex のセッショントークンを発行。DB には SHA-256 ハッシュのみ保存（7日間）。フロントは localStorage に保持し、`X-Session-Token` ヘッダで送る。ログアウトで即時無効化。
  4. ログイン試行のレート制限は未実装（将来課題）。
- 既存ユーザー（旧・12桁秘密鍵方式）は移行しない。`browser_test_01` などの既存テストユーザーは再登録が必要。

## ルーム

- ルームは内部 UUID と公開用セッションID（12文字、大文字小文字区別）を持つ。履歴は内部 UUID に紐付き、公開ID変更後もそのまま残る。
- 入室は常にID入力制。ロビーでIDを入力して初めて入室でき、ページを離れる／再読み込みすると再度入力が必要。IDは localStorage に保存せずメモリ内変数だけに保持する。
- `room_participants` には「誰が参加したことがあるか」だけをユーザー名の文字列で記録し、内部ユーザーIDカラムは作らない。発言・取得の可否はこの記録ではなく、ログイン済みであることと有効な `public_id` が付いていることだけで判定する。
- host は内部IDでルームに紐付く（1アカウント最大3ルーム）。host だけがID変更・削除ができる。host 以外にはそれらの UI を表示しない。
- 参加者は5秒ごとのポーリングで新着を取得（`after_no` 差分）。「更新」リンクと「前の100件」リンクもある。Realtime は使わない。
- ユーザー入力は必ず `textContent` で描画し、`innerHTML` に渡さない。

## API（`POST /functions/v1/api`）

| action | 認証 | リクエスト | レスポンス |
| --- | --- | --- | --- |
| `register` | 不要 | `{username, password}` | `{username}` |
| `login` | 不要 | `{username, password}` | `{token, username, expires_at}` |
| `logout` | 要 | - | `{ok:true}` |
| `create_room` | 要 | `{name}` | `{public_id, name}` |
| `join_room` | 要 | `{public_id}` | `{name, is_host, participants}` |
| `my_hosted_rooms` | 要 | - | `{rooms:[{public_id, name}]}` |
| `rotate_room_id` | 要・host | `{public_id}` | `{public_id}` |
| `delete_room` | 要・host | `{public_id}` | `{ok:true}` |
| `get_messages` | 要 | `{public_id, after_no または before_no, limit}` | `{messages:[{no, username, body, created_at}], is_host, participants}` |
| `post_message` | 要 | `{public_id, body}` | `{no}` |

エラーは `{ "error": "コード文字列" }` と適切な HTTP ステータスで返す。

## 受け入れ確認

```sh
node --check app.js
node --test tests/acceptance.test.mjs
```

テストで確認している項目:

- パスワード8文字未満の登録が `invalid_password` で拒否されること
- 誤パスワード・存在しないユーザーが同じ `invalid_credentials` になること
- 平文パスワードが保存されないこと（ハッシュ64桁・ソルト32桁のみ）
- ルーム再入室がID入力制であること（localStorage に `public_id` を保存しない）
- `room_participants` に `user_id` カラムが無いこと
- ID変更後も旧IDでは入室できず、新IDで変更前の履歴が見えること
- host 以外の `rotate_room_id` / `delete_room` が 403 になること
- `<script>` を含む本文が文字列として扱われること
- モックモードで登録→ログイン→ルーム作成→投稿→ID変更が通ること
- リポジトリ内に CSS（style 定義）が無いこと

## 要確認（仕様から判断に迷った点）

1. Supabase の API ゲートウェイは `apikey` ヘッダ（public anon キー）を要求する場合があります。仕様は「`config.js` には `FUNCTIONS_BASE_URL` のみ」ため、`index.html` のメタタグから任意で読む実装にしています（未設定ならヘッダを送りません）。実環境で 401 になる場合は、秘密情報ではない anon キーをメタタグに設定してください。
2. パスワード認証へ切り替える際は、`schema.sql` 適用前に `drop table if exists auth_challenges;` と `drop table if exists user_secrets;` を実行してください（`create table if not exists` では既存テーブルの定義が変わらないため）。既存ユーザーは再登録が必要です。
3. この環境に Deno が入っていないため Edge Function の `deno check` は未実施です。Node.js で `app.js` の構文チェックとモックモードの受け入れテストは実施済みです。
