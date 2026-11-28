import { createClient } from "npm:@supabase/supabase-js@2";

// デプロイ時: supabase functions deploy api --no-verify-jwt
// 環境変数 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY は Edge Function 側で設定する。
const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!supabaseUrl || !serviceRoleKey) throw new Error("missing supabase env");

const db = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-session-token",
  "Access-Control-Max-Age": "86400",
};

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const PUBLIC_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_LENGTH = 500;
const PAGE_SIZE = 100;

// パスワード認証のパラメータ（SPEC.md 3.2 と一致させる）。
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;
const PBKDF2_ITERATIONS = 210000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_KEY_BYTES = 32;
// 存在しないユーザー名でも同じ計算量を費やすためのダミー値（認証には使わない）。
const DUMMY_PASSWORD = "dummy-password-for-timing";
const DUMMY_SALT = "0".repeat(PBKDF2_SALT_BYTES * 2);

class ApiError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

function fail(code: string, status = 400): never {
  throw new ApiError(code, status);
}

function lower(value: unknown): string {
  return String(value ?? "").toLowerCase();
}

function nowIso(): string {
  return new Date().toISOString();
}

function passwordText(value: unknown): string {
  return value == null ? "" : String(value);
}

function validPasswordLength(password: string): boolean {
  return password.length >= PASSWORD_MIN_LENGTH && password.length <= PASSWORD_MAX_LENGTH;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// PBKDF2-HMAC-SHA-256（ソルト付き・ストレッチング）。方式とパラメータは SPEC.md 3.2 に記載。
async function pbkdf2Hex(password: string, saltHex: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: hexToBytes(saltHex),
      iterations: PBKDF2_ITERATIONS,
    },
    key,
    PBKDF2_KEY_BYTES * 8,
  );
  return bytesToHex(new Uint8Array(bits));
}

// 長さが固定の文字列を定数時間で比較する。
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomInt(max: number): number {
  const limit = Math.floor(4294967296 / max) * max;
  const buf = new Uint32Array(1);
  let v: number;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % max;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomString(chars: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += chars.charAt(randomInt(chars.length));
  return out;
}

async function newPublicId(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const candidate = randomString(PUBLIC_ID_CHARS, 12);
    const { data } = await db.from("rooms").select("id").eq("public_id", candidate).maybeSingle();
    if (!data) return candidate;
  }
  fail("id_generation_failed", 500);
}

function dbFail(error: {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
} | null): never {
  if (error?.code === "23505") {
    fail("conflict", 409);
  }

  if (error) {
    console.error("database operation failed");
  }

  fail("db_error", 500);
}

async function requireToken(req: Request): Promise<string> {
  const token = req.headers.get("x-session-token") ?? "";
  if (!TOKEN_RE.test(token)) fail("unauthorized", 401);
  const tokenHash = await sha256hex(token);
  const { data, error } = await db
    .from("sessions")
    .select("user_id, expires_at")
    .eq("token_hash", tokenHash)
    .maybeSingle();
  if (error) dbFail(error);
  if (!data || Date.parse(data.expires_at) <= Date.now()) fail("unauthorized", 401);
  return data.user_id as string;
}

async function findRoom(publicId: unknown) {
  const { data, error } = await db
    .from("rooms")
    .select("id, public_id, name, host_id")
    .eq("public_id", String(publicId ?? ""))
    .maybeSingle();
  if (error) dbFail(error);
  if (!data) fail("room_not_found", 404);
  return data;
}

async function requireHost(room: { host_id: string }, userId: string): Promise<void> {
  if (room.host_id !== userId) fail("forbidden", 403);
}

async function participantsOf(roomId: string): Promise<string[]> {
  const { data, error } = await db
    .from("room_participants")
    .select("username")
    .eq("room_id", roomId)
    .order("username", { ascending: true });
  if (error) dbFail(error);
  return (data ?? []).map((row) => row.username as string);
}

async function usernameOf(userId: string): Promise<string> {
  const { data, error } = await db.from("users").select("username").eq("id", userId).maybeSingle();
  if (error) dbFail(error);
  if (!data) fail("unauthorized", 401);
  return data.username as string;
}

async function issueSession(userId: string) {
  const token = randomHex(32);
  const tokenHash = await sha256hex(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const { error } = await db.from("sessions").insert({
    user_id: userId,
    token_hash: tokenHash,
    expires_at: expiresAt,
  });
  if (error) dbFail(error);
  return { token, username: await usernameOf(userId), expires_at: expiresAt };
}

// ログイン失敗時はユーザーの存在有無にかかわらず同一のエラーを返す。
function invalidCredentials(): never {
  fail("invalid_credentials", 401);
}

async function register(params: Record<string, unknown>) {
  const username = String(params.username ?? "");
  const password = passwordText(params.password);
  if (!USERNAME_RE.test(username)) fail("invalid_username");
  if (!validPasswordLength(password)) fail("invalid_password");
  const key = lower(username);
  const { data: inserted, error: insertError } = await db
    .from("users")
    .insert({ username, username_lower: key })
    .select("id")
    .single();
  if (insertError) {
    if (insertError.code === "23505") fail("username_taken", 409);
    dbFail(insertError);
  }
  // 平文は保存しない。ソルトはユーザーごとに暗号乱数で生成する。
  const salt = randomHex(PBKDF2_SALT_BYTES);
  const hash = await pbkdf2Hex(password, salt);
  const { error: secretError } = await db
    .from("user_secrets")
    .insert({ user_id: inserted.id, password_hash: hash, password_salt: salt });
  if (secretError) dbFail(secretError);
  return { username };
}

async function login(params: Record<string, unknown>) {
  const username = String(params.username ?? "");
  const password = passwordText(params.password);

  // 形式不正でも、存在しないユーザー名と同じ計算量・同じエラーにする。
  if (!USERNAME_RE.test(username) || !validPasswordLength(password)) {
    await pbkdf2Hex(DUMMY_PASSWORD, DUMMY_SALT);
    invalidCredentials();
  }

  const { data: user, error: userError } = await db
    .from("users")
    .select("id, username")
    .eq("username_lower", lower(username))
    .maybeSingle();
  if (userError) dbFail(userError);
  if (!user) {
    await pbkdf2Hex(DUMMY_PASSWORD, DUMMY_SALT);
    invalidCredentials();
  }

  const { data: cred, error: credError } = await db
    .from("user_secrets")
    .select("password_hash, password_salt")
    .eq("user_id", user.id)
    .maybeSingle();
  if (credError) dbFail(credError);
  if (!cred) {
    // 旧方式のままのユーザー（移行対象外）。存在しない場合と同じ扱いにする。
    await pbkdf2Hex(DUMMY_PASSWORD, DUMMY_SALT);
    invalidCredentials();
  }

  const actual = await pbkdf2Hex(password, cred.password_salt as string);
  if (!constantTimeEqual(actual, cred.password_hash as string)) invalidCredentials();

  return issueSession(user.id as string);
}

async function logout(req: Request) {
  const token = req.headers.get("x-session-token") ?? "";
  if (!TOKEN_RE.test(token)) fail("unauthorized", 401);
  const tokenHash = await sha256hex(token);
  const { error } = await db.from("sessions").delete().eq("token_hash", tokenHash);
  if (error) dbFail(error);
  return { ok: true };
}

async function createRoom(req: Request, params: Record<string, unknown>) {
  const userId = await requireToken(req);
  const name = params.name == null || params.name === "" ? "" : String(params.name);
  if (name.length > 40) fail("invalid_room_name");
  const { count, error: countError } = await db
    .from("rooms")
    .select("id", { count: "exact", head: true })
    .eq("host_id", userId);
  if (countError) dbFail(countError);
  if ((count ?? 0) >= 3) fail("room_limit_reached", 409);
  const publicId = await newPublicId();
  const { error } = await db.from("rooms").insert({ public_id: publicId, name, host_id: userId });
  if (error) dbFail(error);
  return { public_id: publicId, name };
}

async function joinRoom(req: Request, params: Record<string, unknown>) {
  const userId = await requireToken(req);
  const room = await findRoom(params.public_id);
  const username = await usernameOf(userId);
  const timestamp = nowIso();
  const { error: insertError } = await db
    .from("room_participants")
    .upsert(
      { room_id: room.id, username, first_joined_at: timestamp, last_joined_at: timestamp },
      { onConflict: "room_id,username", ignoreDuplicates: true },
    );
  if (insertError) dbFail(insertError);
  const { error: touchError } = await db
    .from("room_participants")
    .update({ last_joined_at: timestamp })
    .eq("room_id", room.id)
    .eq("username", username);
  if (touchError) dbFail(touchError);
  // room.id（内部UUID）はレスポンスに含めない。
  return {
    name: room.name,
    is_host: room.host_id === userId,
    participants: await participantsOf(room.id),
  };
}

async function myHostedRooms(req: Request) {
  const userId = await requireToken(req);
  const { data, error } = await db
    .from("rooms")
    .select("public_id, name")
    .eq("host_id", userId)
    .order("created_at", { ascending: false });
  if (error) dbFail(error);
  return { rooms: data ?? [] };
}

async function rotateRoomId(req: Request, params: Record<string, unknown>) {
  const userId = await requireToken(req);
  const room = await findRoom(params.public_id);
  await requireHost(room, userId);
  const current = String(params.public_id);
  let publicId = "";
  for (let i = 0; i < 20; i++) {
    const candidate = randomString(PUBLIC_ID_CHARS, 12);
    if (candidate === current) continue;
    const { data } = await db.from("rooms").select("id").eq("public_id", candidate).maybeSingle();
    if (!data) { publicId = candidate; break; }
  }
  if (!publicId) fail("id_generation_failed", 500);
  const { error } = await db.from("rooms").update({ public_id: publicId }).eq("id", room.id);
  if (error) dbFail(error);
  // messages / room_participants は room.id に紐付いているのでそのまま残る。
  return { public_id: publicId };
}

async function deleteRoom(req: Request, params: Record<string, unknown>) {
  const userId = await requireToken(req);
  const room = await findRoom(params.public_id);
  await requireHost(room, userId);
  const { error } = await db.from("rooms").delete().eq("id", room.id);
  if (error) dbFail(error);
  return { ok: true };
}

async function getMessages(req: Request, params: Record<string, unknown>) {
  const userId = await requireToken(req);
  const room = await findRoom(params.public_id);
  const limitRaw = Number(params.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), PAGE_SIZE) : PAGE_SIZE;
  let query = db.from("messages").select("no, user_id, body, created_at").eq("room_id", room.id);
  let reverse = false;
  if (params.before_no != null) {
    query = query.lt("no", Number(params.before_no)).order("no", { ascending: false }).limit(limit);
    reverse = true;
  } else if (params.after_no != null) {
    query = query.gt("no", Number(params.after_no)).order("no", { ascending: true }).limit(limit);
  } else {
    query = query.order("no", { ascending: false }).limit(limit);
    reverse = true;
  }
  const { data, error } = await query;
  if (error) dbFail(error);
  let rows = data ?? [];
  if (reverse) rows = rows.slice().reverse();

  const userIds = Array.from(new Set(rows.map((r) => r.user_id as string)));
  const names = new Map<string, string>();
  if (userIds.length) {
    const { data: users, error: userError } = await db.from("users").select("id, username").in("id", userIds);
    if (userError) dbFail(userError);
    (users ?? []).forEach((u) => names.set(u.id as string, u.username as string));
  }
  return {
    messages: rows.map((r) => ({
      no: r.no,
      username: names.get(r.user_id as string) ?? "",
      body: r.body,
      created_at: r.created_at,
    })),
    is_host: room.host_id === userId,
    participants: await participantsOf(room.id),
  };
}

async function postMessage(req: Request, params: Record<string, unknown>) {
  const userId = await requireToken(req);
  const room = await findRoom(params.public_id);
  const body = String(params.body ?? "");
  if (body.length < 1 || body.length > MAX_BODY_LENGTH) fail("invalid_body");

  for (let attempt = 0; attempt < 4; attempt++) {
    const { data: latest, error: latestError } = await db
      .from("messages")
      .select("no")
      .eq("room_id", room.id)
      .order("no", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestError) dbFail(latestError);
    const no = ((latest?.no as number | undefined) ?? 0) + 1;
    const { error } = await db.from("messages").insert({
      room_id: room.id,
      user_id: userId,
      no,
      body,
    });
    if (!error) return { no };
    if (error.code !== "23505") dbFail(error);
  }
  fail("post_conflict", 409);
}

async function dispatch(action: string, params: Record<string, unknown>, req: Request) {
  switch (action) {
    case "register": return register(params);
    case "login": return login(params);
    case "logout": return logout(req);
    case "create_room": return createRoom(req, params);
    case "join_room": return joinRoom(req, params);
    case "my_hosted_rooms": return myHostedRooms(req);
    case "rotate_room_id": return rotateRoomId(req, params);
    case "delete_room": return deleteRoom(req, params);
    case "get_messages": return getMessages(req, params);
    case "post_message": return postMessage(req, params);
    default: return fail("unknown_action", 404);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  const path = new URL(req.url).pathname;
  if (req.method !== "POST" || path !== "/api") return json({ error: "not_found" }, 404);
  try {
    const body = await req.json();
    if (!body || typeof body !== "object") fail("invalid_request");
    const params = body as Record<string, unknown>;
    const result = await dispatch(String(params.action ?? ""), params, req);
    return json(result, 200);
  } catch (err) {
    if (err instanceof ApiError) return json({ error: err.code }, err.status);
    console.error("unexpected API error");
    return json({ error: "internal_error" }, 500);
  }
});
