import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import app from "../app.js";
const { computeResponse, createApi, SESSION_KEY, MOCK_KEY } = app;

const root = fileURLToPath(new URL("..", import.meta.url));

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

async function login(api, username, secret) {
  const { challenge } = await api("challenge", { username });
  const response = computeResponse(secret, challenge);
  const result = await api("verify", { username, response });
  return result.token;
}

test("検算例: S=427081936517, C=038190 → 954872", () => {
  const secret = "427081936517";
  const steps = [];
  let x = Number("038190");
  for (const c of secret) {
    const d = Number(c);
    x = ((x + d) * (d + 17)) % 1000000;
    steps.push(String(x).padStart(6, "0"));
  }
  assert.equal(steps.join(" "), "802074 239444 746824 696008 400400 207218 387902 758100 436438 601746 831446 954872");
  assert.equal(computeResponse(secret, "038190"), "954872");
  assert.equal(computeResponse(secret, "000001").length, 6);
});

test("チャレンジの再利用・期限切れ・6回目の verify・存在しないユーザー", async () => {
  const storage = memoryStorage();
  const api = createApi("", storage);
  const secret = "427081936517";
  await api("register", { username: "alice", secret });
  await expectError(api("register", { username: "ALICE", secret }), "username_taken", 409);

  const first = await api("challenge", { username: "alice" });
  assert.match(first.challenge, /^[0-9]{6}$/);
  for (let i = 0; i < 5; i++) {
    await expectError(api("verify", { username: "alice", response: "000000" }), "invalid_response", 401);
  }
  await expectError(api("verify", { username: "alice", response: "000000" }), "too_many_attempts", 429);

  const second = await api("challenge", { username: "alice" });
  const good = computeResponse(secret, second.challenge);
  const session = await api("verify", { username: "alice", response: good });
  assert.match(session.token, /^[0-9a-f]{64}$/);
  await expectError(api("verify", { username: "alice", response: good }), "invalid_challenge", 400);

  const third = await api("challenge", { username: "alice" });
  const state = JSON.parse(storage.getItem(MOCK_KEY));
  state.challenges.alice.expires_at = new Date(Date.now() - 1000).toISOString();
  storage.setItem(MOCK_KEY, JSON.stringify(state));
  // バックエンドは生成時に state を読み込むので、期限切れ状態は新しい api インスタンスで確認する。
  const expiredApi = createApi("", storage);
  await expectError(expiredApi("verify", { username: "alice", response: computeResponse(secret, third.challenge) }), "invalid_challenge", 400);

  const ghost = await api("challenge", { username: "ghostuser" });
  assert.match(ghost.challenge, /^[0-9]{6}$/);
  await expectError(api("verify", { username: "ghostuser", response: "123456" }), "invalid_response", 401);
});

test("モックモードの登録→ログイン→ルーム作成→投稿→ID変更", async () => {
  const storage = memoryStorage();
  const api = createApi("", storage);
  await api("register", { username: "alice", secret: "427081936517" });
  const aliceToken = await login(api, "alice", "427081936517");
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

  await api("register", { username: "bob", secret: "123456789012" });
  const bobToken = await login(api, "bob", "123456789012");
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
