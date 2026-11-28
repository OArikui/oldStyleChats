(function (global) {
  "use strict";

  var USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
  var PUBLIC_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  var SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  var PAGE_SIZE = 100;
  var MAX_BODY_LENGTH = 500;

  // パスワード認証のパラメータ（Edge Function / SPEC.md 3.2 と一致させる）。
  var PASSWORD_MIN_LENGTH = 8;
  var PASSWORD_MAX_LENGTH = 128;
  var PBKDF2_ITERATIONS = 210000;
  var PBKDF2_SALT_BYTES = 16;
  var PBKDF2_KEY_BYTES = 32;
  var DUMMY_PASSWORD = "dummy-password-for-timing";
  var DUMMY_SALT = new Array(PBKDF2_SALT_BYTES * 2 + 1).join("0");

  var SESSION_KEY = "classicChat.sessionToken";
  var USERNAME_KEY = "classicChat.username";
  var MOCK_KEY = "classicChat.mockState";

  function passwordText(value) {
    return value == null ? "" : String(value);
  }

  function validPassword(value) {
    var password = passwordText(value);
    return password.length >= PASSWORD_MIN_LENGTH && password.length <= PASSWORD_MAX_LENGTH;
  }

  function subtleCrypto() {
    var c = global.crypto;
    if (c && c.subtle) return c.subtle;
    if (typeof require === "function") {
      try {
        var nc = require("crypto");
        if (nc && nc.webcrypto && nc.webcrypto.subtle) return nc.webcrypto.subtle;
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function hexToBytes(hex) {
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  function bytesToHex(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  }

  // PBKDF2-HMAC-SHA-256（ソルト付き・ストレッチング）。
  function pbkdf2Hex(password, saltHex) {
    var subtle = subtleCrypto();
    if (!subtle) return Promise.reject(new Error("crypto_unavailable"));
    var encoder = new TextEncoder();
    return subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]).then(function (key) {
      return subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations: PBKDF2_ITERATIONS },
        key,
        PBKDF2_KEY_BYTES * 8
      );
    }).then(function (bits) {
      return bytesToHex(new Uint8Array(bits));
    });
  }

  function constantTimeEqual(a, b) {
    if (a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  function fillRandom(array) {
    var c = global.crypto;
    if (c && typeof c.getRandomValues === "function") {
      c.getRandomValues(array);
      return;
    }
    if (typeof require === "function") {
      try {
        var nc = require("crypto");
        if (nc && nc.webcrypto && typeof nc.webcrypto.getRandomValues === "function") {
          nc.webcrypto.getRandomValues(array);
          return;
        }
      } catch (e) { /* ignore */ }
    }
    for (var i = 0; i < array.length; i++) array[i] = Math.floor(Math.random() * 256);
  }

  function randomInt(max) {
    var limit = Math.floor(4294967296 / max) * max;
    var buf = new Uint32Array(1);
    var v;
    do {
      fillRandom(buf);
      v = buf[0];
    } while (v >= limit);
    return v % max;
  }

  function randomHex(byteLength) {
    var bytes = new Uint8Array(byteLength);
    fillRandom(bytes);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  }

  function randomString(chars, length) {
    var out = "";
    for (var i = 0; i < length; i++) out += chars.charAt(randomInt(chars.length));
    return out;
  }

  function randomPublicId() {
    return randomString(PUBLIC_ID_CHARS, 12);
  }

  function uuidLike() {
    var h = randomHex(16);
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }

  function lower(value) {
    return String(value || "").toLowerCase();
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function fail(code, status) {
    var err = new Error(code);
    err.code = code;
    err.status = status || 400;
    throw err;
  }

  function sortedNames(record) {
    return Object.keys(record || {}).sort();
  }

  function emptyState() {
    return {
      users: {},
      credentials: {},
      sessions: {},
      rooms: {},
      participants: {},
      messages: {}
    };
  }

  // localStorage に退避する疑似バックエンド。URL 未設定時にだけ使う。
  function createMockBackend(storage) {
    var state;
    try {
      var saved = storage.getItem(MOCK_KEY);
      state = saved ? JSON.parse(saved) : emptyState();
    } catch (e) {
      state = emptyState();
    }
    if (!state.credentials) state.credentials = {}; // 旧形式の保存データとの互換

    function save() {
      try { storage.setItem(MOCK_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
    }

    function requireAuth(token) {
      var session = state.sessions[token || ""];
      if (!session || Date.parse(session.expires_at) <= Date.now()) fail("unauthorized", 401);
      return session.user_id;
    }

    function getRoom(publicId) {
      var room = state.rooms[publicId];
      if (!room) fail("room_not_found", 404);
      return room;
    }

    function requireHost(room, userId) {
      if (room.host_id !== userId) fail("forbidden", 403);
    }

    function participantsOf(publicId) {
      return sortedNames(state.participants[publicId]);
    }

    function moveRoomKey(oldId, newId) {
      state.rooms[newId] = state.rooms[oldId];
      state.rooms[newId].public_id = newId;
      state.participants[newId] = state.participants[oldId];
      state.messages[newId] = state.messages[oldId];
      delete state.rooms[oldId];
      delete state.participants[oldId];
      delete state.messages[oldId];
    }

    function dispatch(action, params, token) {
      params = params || {};
      var key, user, room, userId, i;

      switch (action) {
        case "register":
          if (!USERNAME_RE.test(params.username || "")) fail("invalid_username", 400);
          if (!validPassword(params.password)) fail("invalid_password", 400);
          key = lower(params.username);
          if (state.users[key]) fail("username_taken", 409);
          user = { id: uuidLike(), username: params.username, created_at: nowIso() };
          var salt = randomHex(PBKDF2_SALT_BYTES);
          return pbkdf2Hex(passwordText(params.password), salt).then(function (hash) {
            state.users[key] = user;
            state.credentials[user.id] = { hash: hash, salt: salt };
            save();
            return { username: user.username };
          });

        case "login":
          key = lower(params.username);
          user = state.users[key] || null;
          var cred = user ? state.credentials[user.id] : null;
          if (!user || !cred) {
            // 存在しないユーザー名でも同じ計算量を費やし、同じエラーを返す。
            return pbkdf2Hex(DUMMY_PASSWORD, DUMMY_SALT).then(function () {
              fail("invalid_credentials", 401);
            });
          }
          return pbkdf2Hex(passwordText(params.password), cred.salt).then(function (hash) {
            if (!constantTimeEqual(hash, cred.hash)) fail("invalid_credentials", 401);
            var newToken = randomHex(32);
            var expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
            state.sessions[newToken] = { user_id: user.id, expires_at: expiresAt };
            save();
            return { token: newToken, username: user.username, expires_at: expiresAt };
          });

        case "logout":
          requireAuth(token);
          delete state.sessions[token];
          save();
          return { ok: true };

        case "create_room":
          userId = requireAuth(token);
          var count = 0;
          Object.keys(state.rooms).forEach(function (k) { if (state.rooms[k].host_id === userId) count++; });
          if (count >= 3) fail("room_limit_reached", 409);
          var name = params.name == null || params.name === "" ? "" : String(params.name);
          if (name.length > 40) fail("invalid_room_name", 400);
          var pid;
          do { pid = randomPublicId(); } while (state.rooms[pid]);
          state.rooms[pid] = {
            id: uuidLike(), public_id: pid, name: name, host_id: userId,
            created_at: nowIso(), next_no: 1
          };
          state.participants[pid] = {};
          state.messages[pid] = [];
          save();
          return { public_id: pid, name: name };

        case "join_room":
          userId = requireAuth(token);
          room = getRoom(params.public_id);
          user = null;
          Object.keys(state.users).forEach(function (k) { if (state.users[k].id === userId) user = state.users[k]; });
          if (!user) fail("unauthorized", 401);
          var part = state.participants[params.public_id];
          if (!part[user.username]) part[user.username] = { first_joined_at: nowIso(), last_joined_at: nowIso() };
          else part[user.username].last_joined_at = nowIso();
          save();
          return {
            name: room.name,
            is_host: room.host_id === userId,
            participants: participantsOf(params.public_id)
          };

        case "my_hosted_rooms":
          userId = requireAuth(token);
          var hosted = [];
          Object.keys(state.rooms).forEach(function (k) {
            if (state.rooms[k].host_id === userId) {
              hosted.push({ public_id: state.rooms[k].public_id, name: state.rooms[k].name });
            }
          });
          return { rooms: hosted };

        case "rotate_room_id":
          userId = requireAuth(token);
          room = getRoom(params.public_id);
          requireHost(room, userId);
          var newId;
          do { newId = randomPublicId(); } while (state.rooms[newId] || newId === params.public_id);
          moveRoomKey(params.public_id, newId);
          save();
          return { public_id: newId };

        case "delete_room":
          userId = requireAuth(token);
          room = getRoom(params.public_id);
          requireHost(room, userId);
          delete state.rooms[params.public_id];
          delete state.participants[params.public_id];
          delete state.messages[params.public_id];
          save();
          return { ok: true };

        case "get_messages":
          requireAuth(token);
          room = getRoom(params.public_id);
          var list = (state.messages[params.public_id] || []).slice();
          if (params.before_no != null) {
            list = list.filter(function (m) { return m.no < Number(params.before_no); });
            list.sort(function (a, b) { return b.no - a.no; });
            list = list.slice(0, Number(params.limit) || PAGE_SIZE);
            list.reverse();
          } else if (params.after_no != null) {
            list = list.filter(function (m) { return m.no > Number(params.after_no); });
            list.sort(function (a, b) { return a.no - b.no; });
            list = list.slice(0, Number(params.limit) || PAGE_SIZE);
          } else {
            list.sort(function (a, b) { return b.no - a.no; });
            list = list.slice(0, Number(params.limit) || PAGE_SIZE);
            list.reverse();
          }
          userId = state.sessions[token].user_id;
          return {
            messages: list.map(function (m) {
              return { no: m.no, username: m.username, body: m.body, created_at: m.created_at };
            }),
            is_host: room.host_id === userId,
            participants: participantsOf(params.public_id)
          };

        case "post_message":
          userId = requireAuth(token);
          room = getRoom(params.public_id);
          var body = String(params.body == null ? "" : params.body);
          if (body.length < 1 || body.length > MAX_BODY_LENGTH) fail("invalid_body", 400);
          user = null;
          Object.keys(state.users).forEach(function (k) { if (state.users[k].id === userId) user = state.users[k]; });
          if (!user) fail("unauthorized", 401);
          var no = room.next_no++;
          var msg = { no: no, user_id: userId, username: user.username, body: body, created_at: nowIso() };
          state.messages[params.public_id].push(msg);
          save();
          return { no: no };

        default:
          fail("unknown_action", 404);
      }
      return null;
    }

    return { dispatch: dispatch };
  }

  function createApi(baseUrl, storage) {
    var mock = baseUrl ? null : createMockBackend(storage);
    return function api(action, params, token) {
      params = params || {};
      token = token || "";
      if (mock) return Promise.resolve().then(function () { return mock.dispatch(action, params, token); });
      var headers = { "Content-Type": "application/json" };
      var anonKey = "";
      if (typeof document !== "undefined") {
        var meta = document.querySelector('meta[name="supabase-anon-key"]');
        anonKey = meta ? (meta.getAttribute("content") || "") : "";
      }
      if (anonKey) headers.apikey = anonKey;
      if (token) headers["X-Session-Token"] = token;
      return fetch(String(baseUrl).replace(/\/$/, "") + "/api", {
        method: "POST",
        headers: headers,
        body: JSON.stringify(Object.assign({ action: action }, params))
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error(data.error || ("http_" + res.status));
          return data;
        });
      });
    };
  }

  function initUI(api) {
    var $ = function (id) { return document.getElementById(id); };
    var views = ["register", "login", "lobby", "room"];
    var token = global.localStorage.getItem(SESSION_KEY) || "";
    var currentUser = global.localStorage.getItem(USERNAME_KEY) || "";
    var publicId = "";
    var isHost = false;
    var known = new Map();
    var firstNo = null;
    var lastNo = null;
    var pollTimer = null;

    function setStatus(text) { $("status").textContent = text || ""; }

    function show(view) {
      views.forEach(function (v) { $("view-" + v).hidden = v !== view; });
      setStatus("");
    }

    function guard(handler) {
      return function (event) {
        if (event) event.preventDefault();
        Promise.resolve().then(function () { return handler(); }).catch(function (err) {
          setStatus(err && err.message ? err.message : String(err));
        });
      };
    }

    function renderList(element, items) {
      element.textContent = "";
      items.forEach(function (text) {
        var li = document.createElement("li");
        li.textContent = text;
        element.appendChild(li);
      });
    }

    function mergeMessages(list) {
      list.forEach(function (m) { known.set(m.no, m); });
      var all = Array.from(known.values()).sort(function (a, b) { return a.no - b.no; });
      var body = $("messages-body");
      body.textContent = "";
      all.forEach(function (m) {
        var tr = document.createElement("tr");
        [String(m.no), m.username, m.created_at, m.body].forEach(function (value) {
          var td = document.createElement("td");
          td.textContent = value;
          tr.appendChild(td);
        });
        body.appendChild(tr);
      });
      firstNo = all.length ? all[0].no : null;
      lastNo = all.length ? all[all.length - 1].no : null;
    }

    function loadHosted() {
      return api("my_hosted_rooms", {}, token).then(function (result) {
        renderList($("hosted-rooms"), (result.rooms || []).map(function (r) {
          return r.public_id + " / " + r.name;
        }));
      });
    }

    function stopPolling() {
      if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    }

    function loadMessages(mode) {
      var params = { public_id: publicId, limit: PAGE_SIZE };
      if (mode === "prev" && firstNo !== null) params.before_no = firstNo;
      if (mode === "update" && lastNo !== null) params.after_no = lastNo;
      return api("get_messages", params, token).then(function (result) {
        isHost = !!result.is_host;
        $("host-controls").hidden = !isHost;
        renderList($("room-participants"), result.participants || []);
        mergeMessages(result.messages || []);
      });
    }

    function leaveRoom() {
      stopPolling();
      publicId = "";
      known.clear();
      firstNo = null;
      lastNo = null;
      show("lobby");
      loadHosted().catch(function (err) { setStatus(err.message || String(err)); });
    }

    $("to-login").addEventListener("click", guard(function () { show("login"); }));
    $("to-register").addEventListener("click", guard(function () { show("register"); }));

    $("register-form").addEventListener("submit", guard(function () {
      var username = $("register-username").value;
      var password = $("register-password").value;
      if (!USERNAME_RE.test(username)) throw new Error("invalid_username");
      if (!validPassword(password)) throw new Error("invalid_password");
      return api("register", { username: username, password: password }, "").then(function (result) {
        $("register-username").value = "";
        $("register-password").value = "";
        $("login-username").value = result.username;
        $("login-password").value = "";
        show("login");
        setStatus("登録しました。ログインしてください。");
      });
    }));

    $("login-form").addEventListener("submit", guard(function () {
      var username = $("login-username").value;
      var password = $("login-password").value;
      if (!USERNAME_RE.test(username)) throw new Error("invalid_username");
      if (!validPassword(password)) throw new Error("invalid_password");
      return api("login", { username: username, password: password }, "").then(function (result) {
        token = result.token;
        currentUser = result.username;
        global.localStorage.setItem(SESSION_KEY, token);
        global.localStorage.setItem(USERNAME_KEY, currentUser);
        $("lobby-username").textContent = currentUser;
        $("login-password").value = "";
        show("lobby");
        return loadHosted();
      });
    }));

    $("logout-link").addEventListener("click", guard(function () {
      return api("logout", {}, token).catch(function () { /* ignore */ }).then(function () {
        token = "";
        currentUser = "";
        global.localStorage.removeItem(SESSION_KEY);
        global.localStorage.removeItem(USERNAME_KEY);
        show("login");
      });
    }));

    $("create-room-form").addEventListener("submit", guard(function () {
      var name = $("room-name").value;
      return api("create_room", { name: name }, token).then(function (result) {
        $("room-name").value = "";
        setStatus("ルームを作成しました。セッションID: " + result.public_id + " （入室するにはこのIDを入力してください）");
        return loadHosted();
      });
    }));

    $("join-room-form").addEventListener("submit", guard(function () {
      var id = $("join-public-id").value;
      return api("join_room", { public_id: id }, token).then(function (result) {
        publicId = id;
        isHost = !!result.is_host;
        $("room-title").textContent = result.name;
        $("room-public-id").textContent = publicId;
        $("host-controls").hidden = !isHost;
        known.clear();
        firstNo = null;
        lastNo = null;
        show("room");
        return loadMessages("initial").then(function () {
          stopPolling();
          pollTimer = setInterval(function () {
            loadMessages("update").catch(function (err) { setStatus(err.message || String(err)); });
          }, 5000);
        });
      });
    }));

    $("refresh-link").addEventListener("click", guard(function () { return loadMessages("update"); }));
    $("prev-link").addEventListener("click", guard(function () { return loadMessages("prev"); }));
    $("exit-link").addEventListener("click", guard(leaveRoom));

    $("post-form").addEventListener("submit", guard(function () {
      var body = $("post-body").value;
      if (body.length < 1 || body.length > MAX_BODY_LENGTH) throw new Error("invalid_body");
      return api("post_message", { public_id: publicId, body: body }, token).then(function () {
        $("post-body").value = "";
        return loadMessages("update");
      });
    }));

    $("rotate-link").addEventListener("click", guard(function () {
      if (!global.confirm("セッションIDを変更します。旧IDは即時無効になります。よろしいですか？")) return;
      return api("rotate_room_id", { public_id: publicId }, token).then(function (result) {
        publicId = result.public_id;
        $("room-public-id").textContent = publicId;
        setStatus("セッションIDを変更しました: " + publicId);
        return loadMessages("initial");
      });
    }));

    $("delete-link").addEventListener("click", guard(function () {
      if (!global.confirm("ルームと履歴を完全に削除します。よろしいですか？")) return;
      return api("delete_room", { public_id: publicId }, token).then(function () {
        leaveRoom();
        setStatus("ルームを削除しました。");
      });
    }));

    $("lobby-username").textContent = currentUser;
    if (token) {
      show("lobby");
      loadHosted().catch(function () {
        token = "";
        currentUser = "";
        global.localStorage.removeItem(SESSION_KEY);
        global.localStorage.removeItem(USERNAME_KEY);
        show("login");
      });
    } else {
      show("register");
    }
  }

  var exported = {
    constantTimeEqual: constantTimeEqual,
    createApi: createApi,
    createMockBackend: createMockBackend,
    emptyState: emptyState,
    SESSION_KEY: SESSION_KEY,
    MOCK_KEY: MOCK_KEY
  };

  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  global.ClassicChat = exported;

  if (typeof document !== "undefined") {
    document.addEventListener("DOMContentLoaded", function () {
      var baseUrl = (global.FUNCTIONS_BASE_URL || "").trim();
      initUI(createApi(baseUrl, global.localStorage));
    });
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
