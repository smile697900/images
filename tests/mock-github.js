/* Mock GitHub REST API (브라우저에서 그대로 실행) — sync.js 를 실제 GitHub 없이 검증
   지원: /user, /repos/{o}/{r},
        /repos/{o}/{r}/contents/{path}(GET/PUT/ETag/sha 충돌, 1MB 초과는 실제 GitHub처럼 제한),
        /repos/{o}/{r}/git/blobs(POST/GET), /git/ref/heads/{b}, /git/refs/heads/{b}(PATCH),
        /git/refs(POST), /git/commits(GET/POST), /git/trees(POST),
        /gists (POST/GET/PATCH, 1MB truncate 흉내) */
(function (global) {
  'use strict';

  var CONTENTS_MAX = 1024 * 1024;   // 실제 GitHub Contents API 한도(1MB)

  function utf8ToB64(str) {
    var bytes = new TextEncoder().encode(str), bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  // 실제 API는 큰 blob을 줄바꿈(60자) 섞어서 돌려줍니다 — 디코더가 공백을 무시하는지 함께 확인
  function utf8ToB64Wrapped(str) {
    var s = utf8ToB64(str), out = '';
    for (var i = 0; i < s.length; i += 60) out += s.slice(i, i + 60) + '\n';
    return out;
  }
  function b64ToUtf8(b64) {
    var bin = atob(String(b64 || '').replace(/\s/g, '')), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function byteLen(str) { return new TextEncoder().encode(str).length; }

  function makeMockGitHub(opts) {
    opts = opts || {};
    var files = new Map();     // path -> {content, sha}   (지금 브랜치의 파일 모습)
    var gists = new Map();     // id -> {files:{name:{content}}, etag}
    var blobs = new Map();     // sha -> content
    var trees = new Map();     // sha -> Map(path -> {mode,type,sha})
    var commits = new Map();   // sha -> {tree, parents:[], message}
    var refs = new Map();      // branch -> commitSha
    var shaN = 1, gistN = 0;
    var failRefPatch = Number(opts.failRefPatchTimes) || 0;
    var serverNow = opts.serverNow || Date.parse('2026-11-26T01:00:00Z');
    var calls = [];
    var truncateBytes = opts.gistTruncateBytes || null;
    var contentsMax = opts.contentsMaxBytes || CONTENTS_MAX;

    function newSha() { return ('sha' + (shaN++)).padEnd(40, '0'); }
    function dateHdr() { return { 'Date': new Date(serverNow).toUTCString() }; }
    function json(obj, status, extra) {
      return new Response(JSON.stringify(obj), {
        status: status || 200,
        headers: Object.assign({ 'Content-Type': 'application/json' }, dateHdr(), extra || {})
      });
    }
    function mapGistFiles(g) {
      var out = {};
      Object.keys(g.files).forEach(function (name) {
        var size = byteLen(g.files[name].content || '');
        var truncated = truncateBytes ? size > truncateBytes : false;
        out[name] = {
          filename: name, size: size,
          content: truncated ? (g.files[name].content || '').slice(0, 50) : g.files[name].content,
          truncated: truncated
        };
      });
      return out;
    }
    // 브랜치의 tree를 실제 파일 모습(files)으로 반영 — pull 검증이 그대로 통과하도록
    function materialize(branch) {
      var c = commits.get(refs.get(branch));
      if (!c) return;
      var map = trees.get(c.tree) || new Map();
      files.clear();
      map.forEach(function (entry, path) {
        files.set(path, { content: blobs.get(entry.sha) || '', sha: entry.sha });
      });
    }

    function fetchMock(url, init) {
      init = init || {};
      var u = new URL(url, 'https://api.github.com');
      var method = (init.method || 'GET').toUpperCase();
      var h = init.headers || {};
      var auth = h['Authorization'] || h['authorization'];
      var p = u.pathname;
      calls.push({ method: method, path: p + u.search, hasAuth: !!auth });
      if (!auth || auth === 'Bearer wrong') return Promise.resolve(json({ message: 'Bad credentials' }, 401));

      if (p === '/user' && method === 'GET') return Promise.resolve(json({ login: 'smile697900' }));

      var m = p.match(/^\/repos\/([^/]+)\/([^/]+)$/);
      if (m && method === 'GET') {
        if (opts.repoMissing) return Promise.resolve(json({ message: 'Not Found' }, 404));
        return Promise.resolve(json({
          private: opts.repoPrivate !== false,
          default_branch: opts.defaultBranch || 'main',
          permissions: { push: true, admin: true }
        }));
      }

      /* ---------------- Git Data API ---------------- */
      m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/git\/blobs(?:\/(.+))?$/);
      if (m && opts.repoMissing) return Promise.resolve(json({ message: 'Not Found' }, 404));
      if (m) {
        if (method === 'POST' && !m[3]) {
          var bb = JSON.parse(init.body);
          var content = bb.encoding === 'base64' ? b64ToUtf8(bb.content) : String(bb.content || '');
          var bsha = newSha();
          blobs.set(bsha, content);
          return Promise.resolve(json({ sha: bsha, size: byteLen(content) }, 201));
        }
        if (method === 'GET' && m[3]) {
          var id = decodeURIComponent(m[3]);
          if (!blobs.has(id)) return Promise.resolve(json({ message: 'Not Found' }, 404));
          var btxt = blobs.get(id);
          return Promise.resolve(json({
            sha: id, size: byteLen(btxt), encoding: 'base64', content: utf8ToB64Wrapped(btxt)
          }));
        }
      }

      m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/git\/refs?\/(.+)$/);
      if (m && opts.repoMissing) return Promise.resolve(json({ message: 'Not Found' }, 404));
      if (m) {
        var refName = decodeURIComponent(m[3]);              // heads/main
        var bname = refName.replace(/^heads\//, '');
        if (method === 'GET') {
          if (!refs.has(bname)) return Promise.resolve(json({ message: 'Not Found' }, 404));
          return Promise.resolve(json({ ref: 'refs/heads/' + bname, object: { sha: refs.get(bname), type: 'commit' } }));
        }
        if (method === 'PATCH') {
          if (failRefPatch > 0) {
            failRefPatch--;
            return Promise.resolve(json({ message: 'Update is not a fast forward' }, 422));
          }
          if (!refs.has(bname)) return Promise.resolve(json({ message: 'Reference does not exist' }, 422));
          var pb = JSON.parse(init.body);
          refs.set(bname, pb.sha);
          materialize(bname);
          return Promise.resolve(json({ ref: 'refs/heads/' + bname, object: { sha: pb.sha, type: 'commit' } }));
        }
      }

      m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/git\/refs$/);
      if (m && method === 'POST') {
        var rb = JSON.parse(init.body);
        var nb = String(rb.ref || '').replace(/^refs\/heads\//, '');
        if (refs.has(nb)) return Promise.resolve(json({ message: 'Reference already exists' }, 422));
        refs.set(nb, rb.sha);
        materialize(nb);
        return Promise.resolve(json({ ref: 'refs/heads/' + nb, object: { sha: rb.sha, type: 'commit' } }, 201));
      }

      m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/git\/commits(?:\/(.+))?$/);
      if (m) {
        if (method === 'GET' && m[3]) {
          var cid = decodeURIComponent(m[3]);
          if (!commits.has(cid)) return Promise.resolve(json({ message: 'Not Found' }, 404));
          var cc = commits.get(cid);
          return Promise.resolve(json({ sha: cid, message: cc.message, tree: { sha: cc.tree }, parents: cc.parents.map(function (x) { return { sha: x }; }) }));
        }
        if (method === 'POST' && !m[3]) {
          var cb = JSON.parse(init.body);
          if (!cb.tree || !trees.has(cb.tree)) return Promise.resolve(json({ message: 'Tree not found' }, 422));
          var ncs = newSha();
          commits.set(ncs, { tree: cb.tree, parents: (cb.parents || []).slice(), message: cb.message || '' });
          return Promise.resolve(json({ sha: ncs, tree: { sha: cb.tree }, parents: (cb.parents || []).map(function (x) { return { sha: x }; }) }, 201));
        }
      }

      m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/git\/trees$/);
      if (m && method === 'POST') {
        var tb = JSON.parse(init.body);
        var map = new Map();
        if (tb.base_tree) {
          if (!trees.has(tb.base_tree)) return Promise.resolve(json({ message: 'Tree not found' }, 422));
          trees.get(tb.base_tree).forEach(function (v, k) { map.set(k, { mode: v.mode, type: v.type, sha: v.sha }); });
        }
        (tb.tree || []).forEach(function (e) {
          if (!blobs.has(e.sha)) throw new Error('mock: blob 없음 ' + e.sha);
          map.set(String(e.path), { mode: e.mode || '100644', type: e.type || 'blob', sha: e.sha });
        });        var tsha = newSha();
        trees.set(tsha, map);
        return Promise.resolve(json({ sha: tsha }, 201));
      }

      /* ---------------- Contents API (1MB 제한 그대로 흉내) ---------------- */
      m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
      if (m && opts.repoMissing) return Promise.resolve(json({ message: 'Not Found' }, 404));
      if (m) {
        var path = decodeURIComponent(m[3]);
        var rec = files.get(path);
        if (method === 'GET') {
          if (!rec) return Promise.resolve(json({ message: 'Not Found' }, 404));
          var etag = '"' + rec.sha + '"';
          if (h['If-None-Match'] === etag) {
            return Promise.resolve(new Response(null, { status: 304, headers: Object.assign({ ETag: etag }, dateHdr()) }));
          }
          var sz = byteLen(rec.content);
          var tooBig = sz > contentsMax;
          return Promise.resolve(json({
            name: path, path: path, sha: rec.sha, size: sz,
            encoding: tooBig ? 'none' : 'base64',
            content: tooBig ? '' : utf8ToB64(rec.content)
          }, 200, { ETag: etag }));
        }
        if (method === 'PUT') {
          var body = JSON.parse(init.body);
          var incoming = b64ToUtf8(body.content);
          if (byteLen(incoming) > contentsMax) {
            return Promise.resolve(json({ message: 'Sorry, the file is too large to be processed. Consider creating/updating the file in a local clone and pushing it to GitHub.' }, 422));
          }
          if (rec && body.sha !== rec.sha) return Promise.resolve(json({ message: 'sha does not match' }, 409));
          if (!rec && body.sha) return Promise.resolve(json({ message: 'sha does not match' }, 409));
          var sha = newSha();
          files.set(path, { content: incoming, sha: sha, message: body.message });
          return Promise.resolve(json({ content: { sha: sha }, commit: { sha: newSha() } }, rec ? 200 : 201));
        }
      }

      /* ---------------- Gist ---------------- */
      if (p === '/gists' && method === 'POST') {
        var b = JSON.parse(init.body);
        var gid = 'gist' + (++gistN);
        var stored = {};
        Object.keys(b.files || {}).forEach(function (n) { stored[n] = { content: b.files[n].content }; });
        gists.set(gid, { files: stored, etag: '"e' + gid + '"', public: !!b.public });
        return Promise.resolve(json({ id: gid, files: mapGistFiles(gists.get(gid)) }, 201));
      }
      m = p.match(/^\/gists\/([^/]+)$/);
      if (m) {
        var g = gists.get(m[1]);
        if (!g) return Promise.resolve(json({ message: 'Not Found' }, 404));
        if (method === 'GET') {
          if (h['If-None-Match'] === g.etag) {
            return Promise.resolve(new Response(null, { status: 304, headers: Object.assign({ ETag: g.etag }, dateHdr()) }));
          }
          return Promise.resolve(json({ id: m[1], files: mapGistFiles(g) }, 200, { ETag: g.etag }));
        }
        if (method === 'PATCH') {
          var pb2 = JSON.parse(init.body);
          Object.keys(pb2.files || {}).forEach(function (n) { g.files[n] = { content: pb2.files[n].content }; });
          g.etag = '"e' + m[1] + '-' + (++shaN) + '"';
          return Promise.resolve(json({ id: m[1], files: mapGistFiles(g) }));
        }
      }
      return Promise.resolve(json({ message: 'Not Found' }, 404));
    }

    return {
      fetch: fetchMock,
      files: files,
      gists: gists,
      blobs: blobs,
      trees: trees,
      commits: commits,
      refs: refs,
      calls: calls,
      setServerTime: function (iso) { serverNow = Date.parse(iso); },
      rawFile: function (path) { return files.get(path); },
      truncateBytes: truncateBytes,
      contentsMaxBytes: contentsMax
    };
  }

  function memoryStorage(initial) {
    var m = new Map(Object.entries(initial || {}));
    return {
      getItem: function (k) { return m.has(k) ? m.get(k) : null; },
      setItem: function (k, v) { m.set(k, String(v)); },
      removeItem: function (k) { m.delete(k); },
      _dump: function () { var o = {}; m.forEach(function (v, k) { o[k] = v; }); return o; }
    };
  }

  global.makeMockGitHub = makeMockGitHub;
  global.memoryStorage = memoryStorage;
})(typeof self !== 'undefined' ? self : this);
