/*!
 * DSS Opportunity Radar — hosted data adapter (by Pentarch Systems).
 * Load BEFORE the board's main script:  <script src="db-adapter.js"></script>
 * Gives the board the same window.pentarch.use("db" | "user" | "sample" | "downloads") interface it uses in
 * the preview, backed by the PHP API in ./api/ (session sign-in, polling sync, optimistic writes, Admin proxy).
 */
(function () {
  "use strict";
  if (window.pentarch && window.pentarch.use) return; // already running inside the preview viewer

  var script = document.currentScript;
  var NONCE = (script && (script.nonce || script.getAttribute("nonce"))) || "";
  var BASE = (script && script.src ? script.src.replace(/[^/]*$/, "") : "./") + "api/";
  var COLLS = ["opportunities", "applications", "nudges", "team", "library", "suppliers", "pricelist", "pricewatch", "documents", "meta"];
  var POLL_VISIBLE = 4000, POLL_HIDDEN = 30000, POLL_MAX = 60000;

  var me = null, csrf = "", seq = 0, synced = false;
  var cache = {};             // coll -> { id: data }
  var pending = {};           // "coll/id" -> count of writes in flight
  var colSubs = {};           // coll -> [{next, error}]
  var docSubs = {};           // "coll/id" -> [{next, error}]
  var readyWaiters = [];
  var pollTimer = null, pollBusy = false, failCount = 0;
  COLLS.forEach(function (c) { cache[c] = {}; });

  /* ------------------------------------------------------------------ http */
  function err(code, text) { var e = new Error(text || code); e.code = code; e.text = text || ""; return e; }
  function codeFor(status, body) {
    if (body && body.code) return body.code;
    return status === 401 ? "unauthenticated" : status === 403 ? "permission-denied" : status === 404 ? "not-found" : status === 429 ? "rate_limited" : "unavailable";
  }
  var lastInput = Date.now();
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach(function (t) { window.addEventListener(t, function () { lastInput = Date.now(); }, { passive: true, capture: true }); });
  function api(path, opts) {
    opts = opts || {};
    var h = { "Accept": "application/json" };
    // Polls from an unattended tab don't keep the session alive (30-minute idle sign-out).
    if (opts.background && Date.now() - lastInput > 300000) h["X-Radar-Background"] = "1";
    if (opts.body !== undefined) { h["Content-Type"] = "application/json"; h["X-CSRF-Token"] = csrf; }
    return fetch(BASE + path, { method: opts.body !== undefined ? "POST" : "GET", credentials: "same-origin", cache: "no-store", headers: h,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, signal: opts.signal })
      .then(function (r) {
        return r.text().then(function (t) {
          var j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {}
          if (!r.ok) {
            if (r.status === 401 && path.indexOf("session.php") !== 0) signedOut();
            throw err(codeFor(r.status, j), (j && j.error) || "The board couldn't be reached. Check your connection.");
          }
          return j;
        });
      }, function (e) { if (e && e.name === "AbortError") throw e; throw err("unavailable", "The board couldn't be reached. Check your connection."); });
  }

  /* ------------------------------------------------------------ snapshots */
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function docSnap(coll, id) {
    var d = cache[coll] && cache[coll][id];
    return { id: id, ref: docRef(coll + "/" + id), exists: d !== undefined,
      data: function () { return d === undefined ? undefined : clone(d); },
      get: function (f) { return d === undefined ? undefined : clone(d[f]); },
      metadata: { fromCache: !synced, hasPendingWrites: !!pending[coll + "/" + id] } };
  }
  function colSnap(coll) {
    var ids = Object.keys(cache[coll]).sort();
    var docs = ids.map(function (id) { return docSnap(coll, id); });
    var pend = ids.some(function (id) { return pending[coll + "/" + id]; });
    return { docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: !synced, hasPendingWrites: pend },
      forEach: function (fn, t) { docs.forEach(fn, t); } };
  }
  function emit(coll, ids) {
    (colSubs[coll] || []).slice().forEach(function (s) { safe(s.next, colSnap(coll)); });
    (ids || Object.keys(docSubs).filter(function (p) { return p.indexOf(coll + "/") === 0; }).map(function (p) { return p.slice(coll.length + 1); }))
      .forEach(function (id) { (docSubs[coll + "/" + id] || []).slice().forEach(function (s) { safe(s.next, docSnap(coll, id)); }); });
  }
  function safe(fn, arg) { try { fn(arg); } catch (e) { setTimeout(function () { throw e; }); } }

  /* ------------------------------------------------------------------ sync */
  function applySync(res) {
    var touched = {};
    if (res.full) {
      COLLS.forEach(function (c) {
        if (!res.docs[c]) return;
        var next = {};
        Object.keys(cache[c]).forEach(function (id) { if (pending[c + "/" + id]) next[id] = cache[c][id]; });
        res.docs[c].forEach(function (d) { if (!pending[c + "/" + d.id]) next[d.id] = d.data; });
        cache[c] = next; touched[c] = null;
      });
    } else {
      Object.keys(res.docs || {}).forEach(function (c) {
        if (!cache[c]) return; touched[c] = touched[c] || [];
        res.docs[c].forEach(function (d) { if (pending[c + "/" + d.id]) return; cache[c][d.id] = d.data; touched[c].push(d.id); });
      });
      Object.keys(res.deleted || {}).forEach(function (c) {
        if (!cache[c]) return; touched[c] = touched[c] || [];
        res.deleted[c].forEach(function (id) { if (pending[c + "/" + id]) return; delete cache[c][id]; touched[c].push(id); });
      });
    }
    seq = res.seq;
    var first = !synced; synced = true;
    if (first) { COLLS.forEach(function (c) { emit(c); }); readyWaiters.splice(0).forEach(function (f) { f(); }); }
    else Object.keys(touched).forEach(function (c) { if (touched[c] === null || touched[c].length) emit(c, touched[c] || undefined); });
  }
  function poll() {
    clearTimeout(pollTimer); pollTimer = null;
    if (!me || pollBusy) return schedule();
    pollBusy = true;
    api("sync.php?since=" + seq, { background: true }).then(function (res) { failCount = 0; applySync(res); }, function () { failCount++; }).then(function () { pollBusy = false; schedule(); });
  }
  function schedule(ms) {
    clearTimeout(pollTimer);
    if (!me) return;
    var base = document.hidden ? POLL_HIDDEN : POLL_VISIBLE;
    pollTimer = setTimeout(poll, ms != null ? ms : Math.min(POLL_MAX, base * Math.pow(2, Math.min(failCount, 4))));
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden && me) schedule(0); });
  window.addEventListener("online", function () { if (me) schedule(0); });
  function whenReady() {
    return new Promise(function (res) { if (synced) return res(); readyWaiters.push(res); });
  }

  /* ---------------------------------------------------------------- writes */
  function write(op, coll, id, data) {
    var key = coll + "/" + id, had = Object.prototype.hasOwnProperty.call(cache[coll], id), before = cache[coll][id];
    if (op === "update" && !had) return Promise.reject(err("not-found", "That item no longer exists."));
    if (!me || !me.canWrite) return Promise.reject(err("permission-denied", "You can view this board but not change it."));
    pending[key] = (pending[key] || 0) + 1;
    if (op === "delete") delete cache[coll][id];
    else if (op === "set") cache[coll][id] = clone(data);
    else cache[coll][id] = Object.assign({}, before, clone(data));
    emit(coll, [id]);
    var body = { op: op, path: key }; if (op !== "delete") body.data = data;
    return api("docs.php", { body: body }).then(function (r) {
      if (!--pending[key]) delete pending[key];
      schedule(0); return r;
    }, function (e) {
      if (!--pending[key]) delete pending[key];
      if (had) cache[coll][id] = before; else delete cache[coll][id];
      emit(coll, [id]); schedule(0); throw e;
    });
  }
  function newId() {
    var a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", b = new Uint8Array(20), s = "";
    crypto.getRandomValues(b); for (var i = 0; i < 20; i++) s += a[b[i] % 62]; return s;
  }
  function checkColl(c) { if (COLLS.indexOf(c) < 0) throw err("invalid-argument", "Unknown collection " + c); return c; }
  function sub(list, key, next, error) {
    var s = { next: typeof next === "function" ? next : (next && next.next) || function () {}, error: typeof error === "function" ? error : (next && next.error) || function () {} };
    (list[key] = list[key] || []).push(s);
    return function () { var l = list[key] || []; var i = l.indexOf(s); if (i >= 0) l.splice(i, 1); };
  }
  function docRef(path) {
    var p = String(path).split("/"); var coll = checkColl(p[0]), id = p[1];
    return {
      id: id, path: coll + "/" + id,
      get: function () { return whenReady().then(function () { return docSnap(coll, id); }); },
      set: function (data) { return write("set", coll, id, data).then(function () {}); },
      update: function (patch) { return write("update", coll, id, patch).then(function () {}); },
      delete: function () { return write("delete", coll, id).then(function () {}); },
      onSnapshot: function (next, error) {
        var key = coll + "/" + id, un = sub(docSubs, key, next, error), s = docSubs[key][docSubs[key].length - 1];
        if (synced) setTimeout(function () { if ((docSubs[key] || []).indexOf(s) >= 0) safe(s.next, docSnap(coll, id)); });
        return un;
      }
    };
  }
  function colRef(coll) {
    checkColl(coll);
    return {
      id: coll, path: coll,
      doc: function (id) { return docRef(coll + "/" + (id || newId())); },
      add: function (data) { var id = newId(); return write("set", coll, id, data).then(function () { return docRef(coll + "/" + id); }); },
      get: function () { return whenReady().then(function () { return colSnap(coll); }); },
      onSnapshot: function (next, error) {
        var un = sub(colSubs, coll, next, error);
        var s = colSubs[coll][colSubs[coll].length - 1];
        if (synced) setTimeout(function () { if ((colSubs[coll] || []).indexOf(s) >= 0) safe(s.next, colSnap(coll)); });
        return un;
      }
    };
  }
  var db = { collection: colRef, doc: docRef };

  /* ----------------------------------------------------------------- Admin */
  function sample(input, opts) {
    opts = opts || {};
    var prompt = typeof input === "string" ? input : (input && (input.prompt || input.text)) || JSON.stringify(input);
    var ctrl = new AbortController();
    if (opts.signal) { if (opts.signal.aborted) ctrl.abort(); else opts.signal.addEventListener("abort", function () { ctrl.abort(); }); }
    var text = "";
    function aborted() { var e = err("aborted", text || "Stopped."); e.name = "AbortError"; return e; }
    return fetch(BASE + "admin.php", { method: "POST", credentials: "same-origin", cache: "no-store", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "Accept": "text/event-stream, application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ prompt: prompt, stream: true }) })
      .then(function (r) {
        var ct = r.headers.get("Content-Type") || "";
        if (ct.indexOf("text/event-stream") < 0 || !r.body) {
          return r.text().then(function (t) {
            var j = null; try { j = JSON.parse(t); } catch (_) {}
            if (!r.ok) { if (r.status === 401) signedOut(); throw err(codeFor(r.status, j), (j && j.error) || "Admin couldn't answer just now. Try again."); }
            text = (j && j.text) || ""; if (opts.onText) safe(opts.onText, { text: text }); return { text: text };
          });
        }
        var reader = r.body.getReader(), dec = new TextDecoder(), buf = "", failure = null;
        function pump() {
          return reader.read().then(function (x) {
            if (x.done) { if (failure) throw failure; return { text: text }; }
            buf += dec.decode(x.value, { stream: true });
            var parts = buf.split("\n\n"); buf = parts.pop();
            parts.forEach(function (block) {
              block.split("\n").forEach(function (line) {
                if (line.indexOf("data:") !== 0) return;
                var ev; try { ev = JSON.parse(line.slice(5)); } catch (_) { return; }
                if (typeof ev.t === "string") { text = ev.t; if (opts.onText) safe(opts.onText, { text: text }); }
                if (ev.done) { text = ev.text || text; if (opts.onText) safe(opts.onText, { text: text }); }
                if (ev.error) { if (ev.text) text = ev.text; failure = err(ev.code || "unavailable", text ? text + "\n\n" + ev.error : ev.error); }
              });
            });
            return pump();
          });
        }
        return pump();
      })
      .catch(function (e) { if (ctrl.signal.aborted || (e && e.name === "AbortError")) throw aborted(); throw e.code ? e : err("unavailable", "Admin couldn't answer just now. Try again."); });
  }

  /* ------------------------------------------------------------- downloads */
  var downloads = {
    save: function (o) {
      return new Promise(function (res, rej) {
        try {
          var blob = o.data instanceof Blob ? o.data : new Blob([o.data], { type: o.mimeType || o.type || "application/octet-stream" });
          var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = o.filename || "download";
          document.body.appendChild(a); a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000); res(true);
        } catch (e) { rej(err("unavailable", "Couldn't save the file.")); }
      });
    }
  };

  /* --------------------------------------------------------------- sign-in */
  var loginWaiters = [];
  function signedIn(j) {
    me = j.user; csrf = j.csrf;
    loginWaiters.splice(0).forEach(function (f) { f(); });
    poll();
  }
  function signedOut() {
    if (!me) return; me = null; clearTimeout(pollTimer); showLogin("You were signed out. Sign in again to carry on.");
  }
  var session = api("session.php").then(signedIn, function (e) {
    if (e.code === "unauthenticated") showLogin();
    else showLogin("The board couldn't be reached. Check your connection and try again.");
  });
  function whenSignedIn() { return me ? Promise.resolve() : new Promise(function (r) { loginWaiters.push(r); }); }

  function showLogin(note) {
    function build() {
      if (document.getElementById("dssr-login")) { setNote(note || ""); return; }
      var st = document.createElement("style");
      if (NONCE) st.nonce = NONCE; // page is served with a CSP nonce (index.php)
      st.textContent = "#dssr-login{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:20px;background:#f4f6fb;font-family:var(--body,Inter,system-ui,sans-serif);color:#14213d}" +
        "#dssr-login .dssr-card{display:block;width:100%;max-width:400px;background:#fff;border:1px solid #d5dbe8;border-radius:14px;box-shadow:0 18px 48px rgba(29,33,86,.12);padding:32px 28px 24px}" +
        "#dssr-login .dssr-logo{display:block;height:44px;width:auto;margin:0 0 18px}#dssr-login h1{font-family:var(--display,Montserrat,system-ui,sans-serif);font-size:22px;line-height:1.25;margin:0 0 4px;color:#1d2156}" +
        "#dssr-login p.dssr-sub{margin:0 0 22px;color:#4a5573;font-size:14px}#dssr-login label{display:block;padding:0;font-size:13px;font-weight:600;margin:0 0 6px;color:#1d2156}" +
        "#dssr-login input{display:block;width:100%;box-sizing:border-box;height:44px;border:1px solid #c3cadb;border-radius:8px;padding:0 12px;font:inherit;font-size:15px;margin:0 0 14px;background:#fff;color:#14213d}" +
        "#dssr-login input:focus{outline:3px solid rgba(27,79,158,.25);border-color:#1b4f9e}#dssr-login button{display:block;text-align:center;padding:0;white-space:normal;width:100%;height:46px;border:0;border-radius:8px;background:#1b4f9e;color:#fff;font:inherit;font-weight:700;font-size:15px;cursor:pointer}" +
        "#dssr-login button:hover{background:#1d2156}#dssr-login button:disabled{opacity:.6;cursor:progress}#dssr-login .dssr-note{display:block;min-height:20px;margin:4px 0 12px;font-size:13px;color:#a4270f}" +
        "#dssr-login .dssr-help{margin:16px 0 0;font-size:13px;color:#4a5573}#dssr-login .dssr-foot{margin:22px 0 0;padding-top:14px;border-top:1px solid #e3e7f0;font-size:12px;color:#6b7590;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}" +
        "#dssr-login .dssr-bar{display:block;height:4px;background:#f7941d;border-radius:14px 14px 0 0;margin:-32px -28px 28px}";
      document.head.appendChild(st);
      var w = document.createElement("div"); w.id = "dssr-login"; w.setAttribute("role", "dialog"); w.setAttribute("aria-modal", "true"); w.setAttribute("aria-labelledby", "dssr-h");
      w.innerHTML = '<form class="dssr-card" novalidate><div class="dssr-bar"></div><div id="dssr-logo"></div><h1 id="dssr-h">Opportunity Radar</h1><p class="dssr-sub">Dynamic Smart Systems. Sign in with your work email.</p>' +
        '<label for="dssr-e">Email</label><input id="dssr-e" type="email" autocomplete="username" required>' +
        '<label for="dssr-p">Password</label><input id="dssr-p" type="password" autocomplete="current-password" required>' +
        '<div class="dssr-note" id="dssr-n" role="alert" aria-live="polite"></div><button type="submit" id="dssr-b">Sign in</button>' +
        '<p class="dssr-help">Forgotten your password? Ask the director to reset it.</p><div class="dssr-foot"><span>Dynamic Smart Systems Ltd</span><span>by Pentarch Systems</span></div></form>';
      document.body.appendChild(w);
      var logo = document.querySelector('img[alt="Dynamic Smart Systems"]');
      if (logo) { var l = logo.cloneNode(); l.className = "dssr-logo"; l.removeAttribute("id"); l.alt = "Dynamic Smart Systems"; document.getElementById("dssr-logo").appendChild(l); }
      setNote(note || "");
      var f = w.querySelector("form"), b = document.getElementById("dssr-b");
      f.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var email = document.getElementById("dssr-e").value.trim(), pass = document.getElementById("dssr-p").value;
        if (!email || !pass) { setNote("Enter your email and password."); return; }
        b.disabled = true; b.textContent = "Signing in…"; setNote("");
        api("session.php", { body: { action: "login", email: email, password: pass } }).then(function (j) {
          var hadBoard = !!me || synced;
          try { if (["director", "sales", "tech"].indexOf(j.user.role) >= 0) localStorage.setItem("dss-role", j.user.role); } catch (_) {}
          // First sign-in on this device: reload so the board opens on this person's desk.
          if (!hadBoard && !sessionStorage.getItem("dssr-reloaded")) { sessionStorage.setItem("dssr-reloaded", "1"); location.reload(); return; }
          w.remove(); signedIn(j);
        }, function (e) {
          b.disabled = false; b.textContent = "Sign in"; setNote(e.text || "Couldn't sign in. Try again.");
          document.getElementById("dssr-p").select();
        });
      });
      setTimeout(function () { document.getElementById("dssr-e").focus(); }, 50);
    }
    function setNote(t) { var n = document.getElementById("dssr-n"); if (n) n.textContent = t; }
    if (document.body) build(); else document.addEventListener("DOMContentLoaded", build);
  }

  function signOut() {
    return api("session.php", { body: { action: "logout" } }).catch(function () {}).then(function () {
      me = null; csrf = ""; try { sessionStorage.removeItem("dssr-reloaded"); } catch (_) {} location.reload();
    });
  }

  /* ------------------------------------------------------------ interface */
  var user = {
    can: function (perm) { return whenSignedIn().then(function () { return perm === "data.write" ? !!me.canWrite : perm === "data.read"; }); },
    get name() { return me && me.name; }, get email() { return me && me.email; }, get role() { return me && me.role; },
    signOut: signOut
  };
  window.pentarch = {
    use: function (name) {
      // The board subscribes straight away; snapshots arrive as soon as the first sync lands.
      if (name === "db") return whenSignedIn().then(function () { return db; });
      if (name === "user") return whenSignedIn().then(function () { return user; });
      if (name === "sample") return whenSignedIn().then(function () { return sample; });
      if (name === "downloads") return Promise.resolve(downloads);
      return Promise.reject(err("not_granted", "Not available on this site."));
    }
  };
  window.DSSRadarHosted = { signOut: signOut, user: user, refresh: function () { schedule(0); } };
  void session;
})();
