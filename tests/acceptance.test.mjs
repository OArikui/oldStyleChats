import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import app from "../app.js";
const { createApi, SESSION_KEY, MOCK_KEY } = app;

const root = fileURLToPath(new URL("..", import.meta.url));

const ALICE_PASSWORD = "alice-pass-1234";
const BOB_PASSWORD = "bob-pass-5678";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

async function expectError(promise, code, status) {
  try {
    await promise;
    assert.fail(`expected error ${code}`);
  } catch (err) {
    assert.equal(err.code, code);
    if (status != null) assert.equal(err.status, status);
  }
}

async function login(api, username, password) {
  const result = await api("login", { username, password });
  return result.token;
}

test("パスワード認証: 登録・ログイン・失敗時の統一エラー", async () => {
  const storage = memoryStorage();
  const api = createApi("", storage);

  await expectError(api("register", { username: "alice", password: "short12" }), "invalid_password", 400);
  await api("register", { username: "alice", password: ALICE_PASSWORD });
  await expectError(api("register", { username: "ALICE", password: ALICE_PASSWORD }), "username_taken", 409);

  const session = await api("login", { username: "alice", password: ALICE_PASSWORD });
  assert.match(session.token, /^[0-9a-f]{64}$/);
  assert.equal(session.username, "alice");

  // ユーザー名は大文字小文字を区別しない。
  const upper = await api("login", { username: "ALICE", password: ALICE_PASSWORD });
  assert.equal(upper.username, "alice");

  // 誤パスワード・存在しないユーザー・短すぎるパスワードは同じエラーになる。
  await expectError(api("login", { username: "alice", password: "wrong-password" }), "invalid_credentials", 401);
  await expectError(api("login", { username: "ghostuser", password: "wrong-password" }), "invalid_credentials", 401);
  await expectError(api("login", { username: "alice", password: "short" }), "invalid_credentials", 401);

  // 平文パスワードは保存しない（モックも同じ形）。
  const state = JSON.parse(storage.getItem(MOCK_KEY));
  const stored = state.credentials[state.users.alice.id];
  assert.match(stored.hash, /^[0-9a-f]{64}$/);
  assert.match(stored.salt, /^[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(state).includes(ALICE_PASSWORD), false);

  await api("logout", {}, session.token);
  await expectError(api("get_messages", { public_id: "AAAAAAAAAAAA" }, session.token), "unauthorized", 401);
});

test("モックモードの登録→ログイン→ルーム作成→投稿→ID変更", async () => {
  const storage = memoryStorage();
  const api = createApi("", storage);
  await api("register", { username: "alice", password: ALICE_PASSWORD });
  const aliceToken = await login(api, "alice", ALICE_PASSWORD);
  assert.equal(storage.getItem(SESSION_KEY), null); // UI が保存する前に API 側は触らない

  const room = await api("create_room", { name: "一般" }, aliceToken);
  assert.match(room.public_id, /^[A-Za-z0-9]{12}$/);
  await expectError(api("join_room", { public_id: "ZZZZZZZZZZZZ" }, aliceToken), "room_not_found", 404);

  const joined = await api("join_room", { public_id: room.public_id }, aliceToken);
  assert.equal(joined.is_host, true);
  assert.deepEqual(joined.participants, ["alice"]);
  assert.equal(Object.prototype.hasOwnProperty.call(joined, "id"), false);
  assert.equal(storage.getItem("classicChat.publicId"), null);
  assert.equal(JSON.parse(storage.getItem(MOCK_KEY)).rooms[room.public_id].id.length, 36);

  const xss = '<script>alert("x")</script> & 改行\n2行目';
  const posted = await api("post_message", { public_id: room.public_id, body: xss }, aliceToken);
  assert.equal(posted.no, 1);
  const before = await api("get_messages", { public_id: room.public_id, limit: 100 }, aliceToken);
  assert.equal(before.messages[0].body, xss);
  assert.equal(before.messages[0].username, "alice");
  assert.equal(before.is_host, true);

  await api("register", { username: "bob", password: BOB_PASSWORD });
  const bobToken = await login(api, "bob", BOB_PASSWORD);
  const bobJoined = await api("join_room", { public_id: room.public_id }, bobToken);
  assert.equal(bobJoined.is_host, false);
  await expectError(api("rotate_room_id", { public_id: room.public_id }, bobToken), "forbidden", 403);
  await expectError(api("delete_room", { public_id: room.public_id }, bobToken), "forbidden", 403);
  assert.deepEqual(bobJoined.participants, ["alice", "bob"]);

  const rotated = await api("rotate_room_id", { public_id: room.public_id }, aliceToken);
  assert.notEqual(rotated.public_id, room.public_id);
  await expectError(api("get_messages", { public_id: room.public_id }, aliceToken), "room_not_found", 404);
  const after = await api("get_messages", { public_id: rotated.public_id }, aliceToken);
  assert.equal(after.messages.length, 1);
  assert.equal(after.messages[0].no, 1);
  assert.equal(after.messages[0].body, xss);
  assert.deepEqual(after.participants, ["alice", "bob"]);

  await api("logout", {}, bobToken);
  await expectError(api("get_messages", { public_id: rotated.public_id }, bobToken), "unauthorized", 401);
});

test("schema.sql と Edge Function がパスワードハッシュ方式になっている", () => {
  const sql = readFileSync(join(root, "supabase", "schema.sql"), "utf8");
  assert.match(sql, /password_hash text not null/);
  assert.match(sql, /password_salt text not null/);
  assert.equal(sql.includes("secret_digits"), false);
  assert.equal(sql.includes("create table if not exists auth_challenges"), false);

  const api = readFileSync(join(root, "supabase", "functions", "api", "index.ts"), "utf8");
  assert.equal(/case "challenge"/.test(api), false);
  assert.equal(/case "verify"/.test(api), false);
  assert.match(api, /case "login"/);
  assert.equal(/secret_digits/.test(api), false);
});

test("room_participants に user_id カラムが無い", () => {
  const sql = readFileSync(join(root, "supabase", "schema.sql"), "utf8");
  const block = sql.slice(sql.indexOf("create table if not exists room_participants"), sql.indexOf("create table if not exists messages"));
  assert.equal(block.includes("user_id"), false);
  assert.match(block, /primary key \(room_id, username\)/);
});

test("リポジトリ内に CSS が無い / innerHTML にユーザー入力を渡していない", () => {
  const files = [];
  const self = fileURLToPath(import.meta.url);
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      if (name === ".git") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  }
  walk(root);
  for (const file of files) {
    if (file === self) continue; // 検査用の正規表現自身は除外する
    if (file.endsWith(".md")) continue; // ドキュメント内の CSS 用語の記述は実装ファイルではない
    const text = readFileSync(file, "utf8");
    assert.equal(/<style\b/i.test(text), false, `style element in ${file}`);
    assert.equal(/\bstyle\s*=/.test(text), false, `style attribute in ${file}`);
    assert.equal(/\bclass\s*=/.test(text), false, `class attribute in ${file}`);
    if (/\.(html|js|mjs|ts)$/.test(file)) {
      assert.equal(/innerHTML/.test(text), false, `innerHTML in ${file}`);
    }
  }
  assert.equal(files.some((f) => f.endsWith(".css")), false);
});

test("app.js の構文チェック", () => {
  execFileSync(process.execPath, ["--check", join(root, "app.js")], { stdio: "pipe" });
});
