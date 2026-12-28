/**
 * Page script of the capture-only collector, injected into the main window of the client.
 * It reports who the user is, hands incoming messages (engine layer and app layer) and the
 * user's own sends to the local service, and answers three read-only archive queries.
 * It contains no code that sends a message, opens a document or calls out to a server.
 */
(function () {
  'use strict';
  const AGENT_WS_URL = __GZT_QMX_AGENT_WS_URL__;
  const AGENT_TOKEN = __GZT_QMX_AGENT_TOKEN__;
  const SUBPROTOCOL = 'gzt-qmx-agent';
  // The only client module this script knows: the im library of the supported client builds.
  const KNOWN_MODULE_ID = 0x77c12;
  // Key under which the main process keeps the account that is logged in.
  const LOGIN_CONFIG_KEY = '__LZ_SDK_.user.user';
  const CH_NOTIFY = '__RC_CHANNEL_NOTIFICATION_FROM_MAIN__';
  const CH_CALL = '__RC_CHANNEL_CALL_MAIN__';
  const CH_RESULT = '__RC_CHANNEL_RESULT_FROM_MAIN__';

  const AGENT = {
    ws: null, wsTimer: null, ridSeq: 1,
    wr: null,                     // __webpack_require__, once the chunk callback handed it over
    pinia: null,
    myUserId: null,
    appLayer: null,               // true / false once the app-layer subscription is known to work or not
    receiveHooked: false, ownHooked: false,
    engineResolve: {},            // rid -> fn, for answers that arrive on the result channel
    stats: { engine: 0, app: 0, own: 0 },
  };
  // Fixed-text diagnostics only: never message text, names, ids or page content.
  function dbg(msg) {
    try { if (AGENT.ws && AGENT.ws.readyState === 1) AGENT.ws.send(JSON.stringify({ type: 'dbg', msg: String(msg).slice(0, 160) })); } catch {}
  }
  const safe = (fn) => function () { try { return fn.apply(this, arguments); } catch (e) { dbg('handler failed: ' + (e && e.name)); } };

  /* ---------------- 1. connection to the local service ---------------- */
  function connect() {
    try {
      const ws = new WebSocket(AGENT_WS_URL, [SUBPROTOCOL, 'auth.' + AGENT_TOKEN]);
      AGENT.ws = ws;
      ws.onopen = () => { hello(); };
      ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } safe(onCommand)(m); };
      ws.onclose = () => { AGENT.ws = null; clearTimeout(AGENT.wsTimer); AGENT.wsTimer = setTimeout(connect, 5000); };
      ws.onerror = () => { try { ws.close(); } catch {} };
    } catch { AGENT.wsTimer = setTimeout(connect, 8000); }
  }
  // A ping every 30 s; the service tells live agents by their last answer.
  setInterval(() => { try { if (AGENT.ws && AGENT.ws.readyState === 1) AGENT.ws.send(JSON.stringify({ type: 'ping' })); } catch {} }, 30000);
  function post(obj) { try { if (AGENT.ws && AGENT.ws.readyState === 1) AGENT.ws.send(JSON.stringify(obj)); } catch {} }
  function reply(rid, data, error) { post({ rid, data, error }); }

  /* ---------------- 2. who the user is ---------------- */
  function parseMaybeJson(value) {
    if (typeof value === 'string') {
      try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : null; } catch { return null; }
    }
    return value && typeof value === 'object' ? value : null;
  }
  function idOf(record) {
    if (!record || typeof record !== 'object') return null;
    const nested = record.user && typeof record.user === 'object' ? record.user : null;
    const raw = record.userId !== undefined ? record.userId : (record.id !== undefined ? record.id : (nested ? (nested.userId !== undefined ? nested.userId : nested.id) : undefined));
    if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
    if (typeof raw !== 'string') return null;
    const id = raw.trim();
    return id && id !== 'undefined' && id !== 'null' ? id : null;
  }
  /**
   * The account of the user at this computer, from the two reliable places only: the login
   * configuration kept by the main process and the account store of the page.
   * Returns the id as a string, or null when neither place knows it.
   */
  function resolveOwnId({ loginConfig, accountStore } = {}) {
    const fromConfig = idOf(parseMaybeJson(loginConfig));
    if (fromConfig) return fromConfig;
    const store = accountStore && typeof accountStore === 'object' ? accountStore : null;
    if (store) {
      // `loginUser` is the name a real client keeps the user under (seen on 2026-12-25, with id and userId in it); the
      // other three were written from the other program and were not on that client. The store is empty at first.
      const fromStore = idOf(store.loginUser) || idOf(store.loginUserInfo) || idOf(store.userInfo) || idOf(store.user);
      if (fromStore) return fromStore;
    }
    return null;
  }
  async function discoverMyUserId() {
    let loginConfig;
    let accountStore = null;
    try {
      if (window.configCtx && typeof window.configCtx.get === 'function') loginConfig = await window.configCtx.get(LOGIN_CONFIG_KEY);
    } catch {}
    try {
      const p = getPinia();
      const acc = p && p._s.get('account-store');
      accountStore = (acc && (acc.$state || acc.state)) || null;
    } catch {}
    const id = resolveOwnId({ loginConfig, accountStore });
    if (id) AGENT.myUserId = id;
    return id || null;
  }
  function getPinia() {
    if (AGENT.pinia) return AGENT.pinia;
    try {
      const el = document.querySelector('#app');
      const app = el && (el.__vue_app__ || (el.__vue__ && el.__vue__.$app));
      const gp = app && app.config && app.config.globalProperties;
      const p = gp && (gp.$pinia || gp.$store);
      if (p && p._s) { AGENT.pinia = p; return p; }
    } catch {}
    return null;
  }

  async function hello() {
    await discoverMyUserId();
    let appVersion = '';
    try { if (window.appApi && typeof window.appApi.getAppVersion === 'function') appVersion = String(await window.appApi.getAppVersion()); } catch {}
    let electronVersion = '';
    try { electronVersion = (navigator.userAgent.match(/Electron\/([\d.]+)/) || [])[1] || ''; } catch {}
    post({ type: 'hello', myUserId: AGENT.myUserId, versions: { app: appVersion, electron: electronVersion }, hasCtx: !!(window.userCtx && window.__ContextBridge__), appLayer: AGENT.appLayer });
  }
  function reportStatus() { post({ type: 'status', myUserId: AGENT.myUserId, appLayer: AGENT.appLayer }); }

  /* ---------------- 3. the client's module loader ---------------- */
  function captureWebpackRequire() {
    return new Promise((resolve) => {
      try {
        const arr = window['webpackChunkzdxlz_app'];
        if (!arr || typeof arr.push !== 'function') return resolve(null);
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        // The third argument of a chunk push is the runtime callback; it hands over the require function.
        arr.push([[987654], {}, (require) => finish(require)]);
        setTimeout(() => finish(null), 5000);
      } catch { resolve(null); }
    });
  }
  /** The one module this script knows, or null. No other module id is tried. */
  function knownModule() {
    try {
      const wr = AGENT.wr;
      if (!wr) return null;
      const mod = wr(KNOWN_MODULE_ID);
      return mod && typeof mod === 'object' ? mod : null;
    } catch { return null; }
  }

  /* ---------------- 4. receive, engine layer ---------------- */
  function hookBridge() {
    const cb = window.__ContextBridge__;
    if (!cb || typeof cb.on !== 'function') return dbg('no engine bridge');
    try {
      cb.on(CH_NOTIFY, function () {
        // Same signature as the electron renderer bridge: (arg0, method, ...rest)
        const args = Array.from(arguments);
        if (args[1] === 'batchMessage') onBatchMessage(args[2]);
      });
      // Answers to read-only engine queries (see bridgeCall)
      cb.on(CH_RESULT, function () {
        const args = Array.from(arguments);
        const fn = AGENT.engineResolve[args[1]];
        if (fn) { delete AGENT.engineResolve[args[1]]; fn(args.slice(2)); }
      });
      dbg('engine layer hooked');
    } catch (e) { dbg('engine layer hook failed: ' + (e && e.name)); }
  }

  function onBatchMessage(msg) {
    AGENT.stats.engine++;
    try {
      if (!msg || typeof msg !== 'object') return;
      const nm = normalizeIncoming(msg);
      if (!nm) return;
      post({ type: 'message', msg: nm });
    } catch (e) { dbg('engine message failed: ' + (e && e.name)); }
  }

  function normalizeIncoming(raw) {
    const content = parseContent(raw.content);
    const objectName = raw.objectName || raw.messageType || (content && (content.objectName || content.messageType)) || '';
    const isText = objectName === 'LZ:TextMsg';
    const text = isText ? extractText(content, raw) : '';
    // Mentions: the list sits in content.a, or one level down in content.content, under the older names
    let atMe = false;
    if (content) {
      let atArr = content.a;
      if (!Array.isArray(atArr) && typeof content.content === 'string') {
        const inner = parseContent(content.content);
        if (inner && Array.isArray(inner.a)) atArr = inner.a;
      }
      if (!Array.isArray(atArr)) atArr = content.atUserList || content.m || (content.mentionedInfo && content.mentionedInfo.userIdList);
      if (Array.isArray(atArr) && AGENT.myUserId) {
        atMe = atArr.some((x) => String((x && (x.i || x.userId || x.id)) || x) === String(AGENT.myUserId));
      }
    }
    const nm = {
      targetId: String(raw.targetId || raw.conversationId || ''),
      conversationType: raw.conversationType,
      senderUserId: String(raw.senderUserId || (content && content.senderId) || ''),
      senderName: raw.senderUserName || (content && (content.senderName || content.name)) || '',
      objectName: String(objectName),
      isText,
      text,
      quoteText: '',
      sentTime: raw.sentTime || raw.sendTime || Date.now(),
      isOffLine: !!(raw.isOffLineMessage || raw.isOfflineMessage || raw.offLine),
      messageUId: raw.messageUId || raw.messageUid || raw.messageId || '',
      atMe,
      atAll: !!(text && text.includes('@所有人')),
      fileName: isText ? undefined : extractFileName(raw),
      isDoc: false, docId: '', docName: '',
    };
    if (objectName === 'LZ:ReferenceMsg' || objectName === 'RC:ReferenceMsg') {
      try {
        const refInfo = extractReferenceInfo(content);
        if (refInfo.text && !nm.text) nm.text = refInfo.text;
        if (refInfo.quoteText) nm.quoteText = refInfo.quoteText;
      } catch {}
    }
    // A shared document arrives as a card; only its type and its name are recorded.
    if (objectName === 'LZ:CardNotifyMsg') {
      const cc = parseContent(raw.content);
      const innerDoc = (cc && cc.messageType === 'onlineFile') ? cc : ((cc && parseContent(cc.content)) || null);
      if (innerDoc && innerDoc.messageType === 'onlineFile') {
        nm.isDoc = true;
        nm.docId = String(innerDoc.fileId || '');
        nm.docName = String(innerDoc.fileName || '') + String(innerDoc.ext || '');
        nm.text = '[在线文档] ' + nm.docName;
      }
    }
    return nm;
  }
  function extractReferenceInfo(content) {
    if (!content || typeof content !== 'object') return { text: '', quoteText: '' };
    const inner = parseContent(content.content) || {};
    const text = String(content.contentText || inner.contentText || content.text || inner.text || '');
    let quoteText = '';
    const refObj = parseContent(content.referMsg || content.referContent || inner.referMsg || inner.referContent || content.referenceMsg);
    if (typeof refObj === 'string') quoteText = refObj;
    else if (refObj && typeof refObj === 'object') {
      const rc = parseContent(refObj.content) || refObj;
      quoteText = String(rc.contentText || rc.text || refObj.contentText || refObj.text || '');
    }
    return { text, quoteText };
  }
  function extractFileName(raw) {
    const c = parseContent(raw.content);
    const inner = c && parseContent(c.content);
    const o = inner || c || {};
    return String(o.name || o.fileName || o.file_name || '');
  }
  function parseContent(c) {
    if (!c) return null;
    if (typeof c === 'object') return c;
    try { return JSON.parse(c); } catch { return null; }
  }
  function extractText(content, raw) {
    if (!content) return '';
    // An encrypted message reaches this layer as cipher text; its text comes with the app-layer event.
    try {
      const es = content.extra && (content.extra.encrypt_status ?? content.extra.encryptStatus);
      if (es !== undefined && [2, 4, 5, 6].includes(Number(es))) return '';
    } catch {}
    for (const k of ['contentText', 'text', 't', 'content', 'c', 'msg']) {
      if (typeof content[k] === 'string' && content[k] && !/^[\[{]$|^(\{\}|\[\])$/.test(content[k].trim())) return content[k];
    }
    return '';
  }

  /* ---------------- 5. receive, app layer, and the user's own sends ---------------- */
  /** Passes what is known about the app layer to the service when it changes. Returns the same value. */
  function reportAppLayer(working) {
    if (working !== AGENT.appLayer) {
      AGENT.appLayer = working;
      reportStatus();
    }
    return working;
  }
  /** Subscribes to the im library of the client. Resolves true once incoming messages arrive here. */
  async function hookAppListener() {
    try {
      if (!AGENT.wr) AGENT.wr = await captureWebpackRequire();
      if (!AGENT.wr) return false;
      const mod = knownModule();
      const iml = mod ? mod.IMListenerManager : null;
      if (!iml || typeof iml !== 'object') return reportAppLayer(false);
      if (!AGENT.receiveHooked) {
        if (typeof iml.onReceiveMessage === 'function') {
          iml.onReceiveMessage(safe((...a) => onAppMessage(a[0], a)));
          AGENT.receiveHooked = true;
        } else if (typeof iml.on === 'function') {
          iml.on('onReceiveMessage', safe((...a) => onAppMessage(a[0], a)));
          AGENT.receiveHooked = true;
        }
      }
      if (AGENT.receiveHooked && !AGENT.ownHooked && typeof iml.onSendMessage === 'function') {
        iml.onSendMessage(safe((m) => onOwnSent(m)));
        AGENT.ownHooked = true;
      }
      return reportAppLayer(AGENT.receiveHooked);
    } catch (e) {
      dbg('app layer hook failed: ' + (e && e.name));
      return false;
    }
  }

  function onAppMessage(msg, args) {
    try {
      if (!msg || typeof msg !== 'object') return;
      // The app-layer model; field names differ from the engine layer, so several are accepted
      const nm = {
        targetId: String(msg.targetId || msg.conversationId || (msg.conversation && msg.conversation.targetId) || ''),
        conversationType: msg.conversationType ?? (msg.conversation && msg.conversation.conversationType),
        senderUserId: String(msg.senderUserId || msg.senderId || msg.fromId || ''),
        senderName: msg.senderUserName || msg.senderName || msg.name || '',
        objectName: String(msg.objectName || msg.messageType || msg.msgType || ''),
        isText: false, text: msg.contentText || msg.text || '',
        sentTime: msg.sentTime || msg.sendTime || Date.now(),
        isOffLine: !!(msg.isOffLineMessage ?? msg.isOfflineMessage),
        messageUId: msg.messageUId || msg.messageUid || msg.msgId || msg.messageId || '',
        atMe: !!(msg.atMe || msg.hasAtMe),
        appLevel: true,
      };
      nm.isText = nm.objectName === 'LZ:TextMsg';
      if (!nm.isText && !nm.objectName && nm.text) { nm.objectName = '(app未知类型)'; }
      AGENT.stats.app++;
      post({ type: 'message', msg: nm });
    } catch (e) { dbg('app message failed: ' + (e && e.name)); }
  }

  function onOwnSent(m) {
    try {
      if (!m || typeof m !== 'object') return;
      const text = m.contentText || m.text || (m.dataLocal && m.dataLocal.text) || '';
      if (!text) return;
      AGENT.stats.own++;
      post({ type: 'message', msg: {
        targetId: String(m.targetId || m.conversationId || (m.dataLocal && m.dataLocal.conversationId) || ''),
        conversationType: m.conversationType ?? (m.dataLocal && m.dataLocal.conversationType),
        senderUserId: AGENT.myUserId || 'me',
        senderName: 'me',
        objectName: 'LZ:TextMsg', isText: true, text,
        sentTime: m.sentTime || m.sendTime || Date.now(), isOffLine: false,
        messageUId: 'own_' + (m.msgId || m.messageId || (Date.now() + '_' + Math.random().toString(36).slice(2, 6))),
        atMe: false, own: true,
      } });
    } catch (e) { dbg('own send failed: ' + (e && e.name)); }
  }

  /* ---------------- 6. read-only engine queries ---------------- */
  function bridgeCall(method, args, timeoutMs = 15000) {
    return new Promise((resolve) => {
      try {
        const cb = window.__ContextBridge__;
        if (!cb || typeof cb.send !== 'function') return resolve(null);
        const rid = 'qmx_' + (AGENT.ridSeq++);
        AGENT.engineResolve[rid] = (a) => resolve(a);
        setTimeout(() => { if (AGENT.engineResolve[rid]) { delete AGENT.engineResolve[rid]; resolve(null); } }, timeoutMs);
        cb.send(CH_CALL, rid, method, ...args);
      } catch { resolve(null); }
    });
  }
  async function historyOf(conversationType, targetId, timestamp) {
    const ts = timestamp || 0;
    // As the client calls it: getHistoryMessage(type, target, timestamp, count, order, channelId, policy, traceId)
    const attempts = [
      ['getHistoryMessage', conversationType, targetId, ts, 20, 0, '', '', ''],
      ['getHistoryMessage', conversationType, targetId, ts, 20, 0, '', ''],
      ['getHistoryMessage', conversationType, targetId, ts, 20, 0],
    ];
    for (const a of attempts) {
      const r = await bridgeCall(a[0], a.slice(1), 20000);
      if (Array.isArray(r)) for (const x of r) {
        if (x && x.data && Array.isArray(x.data.list)) return x.data.list;
        if (Array.isArray(x)) return x;
      }
    }
    return null;
  }
  function extractHistoryText(m) {
    if (!m) return '';
    const parse = (x) => {
      if (typeof x === 'string') { try { return JSON.parse(x); } catch { return null; } }
      return (x && typeof x === 'object') ? x : null;
    };
    const okText = (v) => { const s = String(v || '').trim(); return (s.length >= 2 && !/^[\[{]/.test(s) && /[一-龥a-zA-Z]/.test(s)) ? s : ''; };
    const tryKeys = (o) => { for (const k of ['contentText', 't', 'text', 'c', 'msg']) { if (o && typeof o[k] === 'string') { const v = okText(o[k]); if (v) return v; } } return ''; };
    const c = parse(m.content);
    if (c) {
      let v = tryKeys(c);
      if (v) return v;
      const inner = parse(c.content);
      if (inner) { v = tryKeys(inner); if (v) return v; }
    }
    return okText(m.contentText || m.text);
  }

  /* ---------------- 7. the three archive queries (local data only) ---------------- */
  function normUser(u) {
    if (!u) return null;
    const userId = String(u.userId || u.id || u.imUserId || '');
    if (!userId) return null;
    const full = u.fullDepartmentName || '';
    return {
      userId,
      name: u.userName || u.name || u.nickname || userId,
      deptName: full || u.departmentName || u.orgName || '',
      deptShort: u.departmentName || '',
      position: u.position || '',
    };
  }
  function asArray(x) {
    if (Array.isArray(x)) return x;
    if (x && Array.isArray(x.list)) return x.list;
    if (x && Array.isArray(x.users)) return x.users;
    if (x && Array.isArray(x.data)) return x.data;
    if (x && x.data && Array.isArray(x.data.list)) return x.data.list;
    if (x && x.data && Array.isArray(x.data.users)) return x.data.users;
    if (x && Array.isArray(x.rows)) return x.rows;
    return [];
  }

  async function archiveContactsLocal() {
    // Reads the address book the client keeps on this computer. Nothing is requested from a server
    // and only name, department and position are returned.
    const fail = (error) => ({ ok: false, error, count: 0, users: [] });
    if (!window.userCtx || typeof window.userCtx.list !== 'function') return fail('local address book is not available');
    let all;
    try { all = asArray(await window.userCtx.list()); } catch { return fail('local address book could not be read'); }
    const seen = new Set();
    const users = [];
    for (const u of all) {
      const n = normUser(u);
      if (!n || !n.userId || seen.has(n.userId)) continue;
      seen.add(n.userId);
      users.push({ userId: n.userId, name: n.name || '', deptName: n.deptName || '', deptShort: n.deptShort || '', position: n.position || '' });
    }
    return { ok: true, count: users.length, users };
  }

  async function archiveConvSnapshot() {
    // Gathers conversation names and member counts from what the page already holds in memory
    const map = new Map();
    const sources = [];
    const upsert = (id, ctype, name, memberCount, lastTime, src) => {
      const tid = String(id || '').trim();
      if (!tid) return;
      const cur = map.get(tid) || { targetId: tid, conversationType: 0, name: '', memberCount: 0, lastMessageTime: 0, source: '' };
      if (ctype && !cur.conversationType) cur.conversationType = Number(ctype);
      if (name && !cur.name) { cur.name = String(name).trim(); cur.source = src || cur.source; }
      if (memberCount && Number(memberCount) > cur.memberCount) cur.memberCount = Number(memberCount);
      if (lastTime && Number(lastTime) > cur.lastMessageTime) cur.lastMessageTime = Number(lastTime);
      map.set(tid, cur);
    };

    try {
      const r = await bridgeCall('getConversationList', [], 20000);
      const convs = [];
      if (Array.isArray(r)) for (const x of r) if (x && Array.isArray(x.data)) convs.push(...x.data);
      if (convs.length) {
        sources.push('engine:' + convs.length);
        for (const c of convs) {
          const lt = (c.latestMessage && (c.latestMessage.sentTime || c.latestMessage.sendTime)) || c.sentTime || c.lastMessageTime || c.latestTime || 0;
          const nm = c.name || c.conversationName || c.title || c.remark || c.groupName || (c.conversation && (c.conversation.name || c.conversation.title)) || '';
          upsert(c.targetId || c.conversationId || c.id, c.conversationType ?? c.type, nm, c.memberCount || c.membersCount || 0, lt, 'engine');
        }
      }
    } catch {}

    try {
      if (window.conversationCtx && typeof window.conversationCtx.list === 'function') {
        const list = asArray(await window.conversationCtx.list());
        if (list.length) {
          sources.push('conversationCtx:' + list.length);
          for (const c of list) {
            const nm = c.name || c.conversationName || c.title || c.remark || c.groupName || '';
            upsert(c.targetId || c.conversationId || c.cId || c.id, c.conversationType ?? c.type ?? c.cType, nm, c.memberCount || c.userCount || 0, c.lastMessageTime || c.sentTime || c.updatedTime || 0, 'conversationCtx');
          }
        }
      }
    } catch {}

    try {
      if (window.groupCtx && typeof window.groupCtx.list === 'function') {
        const gs = asArray(await window.groupCtx.list());
        if (gs.length) {
          sources.push('groupCtx:' + gs.length);
          for (const g of gs) {
            upsert(g.groupId || g.conversationId || g.targetId || g.id, 3, g.groupName || g.name || g.title || '', g.memberCount || g.memberNum || g.userCount || 0, 0, 'groupCtx');
          }
        }
      }
    } catch {}

    // State the page keeps in memory for conversations, groups and chats
    try {
      const p = getPinia();
      if (p && p._s) {
        for (const [sid, stObj] of p._s) {
          if (!/conv|group|chat/i.test(sid)) continue;
          const st = (stObj && (stObj.$state || stObj.state)) || stObj;
          if (!st || typeof st !== 'object') continue;
          for (const k of Object.keys(st)) {
            const v = st[k];
            const items = Array.isArray(v) ? v : (v instanceof Map ? [...v.values()] : (v && typeof v === 'object' && Object.keys(v).length > 0 && Object.keys(v).length <= 5000 ? Object.values(v) : null));
            if (!items || !items.length || typeof items[0] !== 'object' || items[0] === null) continue;
            let matched = 0;
            for (const it of items) {
              if (!it || typeof it !== 'object') continue;
              const id = it.conversationId || it.targetId || it.groupId || '';
              const nm = it.conversationName || it.groupName || it.name || it.title || it.remark || '';
              if (id && nm) {
                upsert(id, it.conversationType ?? it.type ?? (it.groupId ? 3 : 0), nm, it.memberCount || it.memberNum || it.count || 0, it.lastMessageTime || it.sentTime || 0, 'pinia:' + sid + '.' + k);
                matched++;
              }
            }
            if (matched > 0) sources.push(`pinia:${sid}.${k}:${matched}`);
          }
        }
      }
    } catch {}

    const convs = [...map.values()].sort((a, b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0));
    return { ok: true, count: convs.length, namedCount: convs.filter((c) => !!c.name).length, sources, convs };
  }

  function normalizeHistoryRecord(m, convTypeFallback, targetIdFallback) {
    if (!m || typeof m !== 'object') return null;
    const content = parseContent(m.content);
    const inner = content && typeof content.content === 'string' ? parseContent(content.content) : null;
    const objectName = String(m.objectName || m.messageType || (content && (content.objectName || content.messageType)) || '');
    const isText = objectName === 'LZ:TextMsg' || objectName === 'RC:TxtMsg';
    let text = '';
    let quoteText = '';
    let isDoc = false, docId = '', docName = '';
    let fileName = '';

    if (isText) {
      text = extractText(content, m) || extractHistoryText(m);
    } else if (objectName === 'LZ:ReferenceMsg' || objectName === 'RC:ReferenceMsg') {
      const refInfo = extractReferenceInfo(content);
      text = refInfo.text || extractHistoryText(m);
      quoteText = refInfo.quoteText || '';
    } else if (objectName === 'LZ:CardNotifyMsg') {
      const innerDoc = (content && content.messageType === 'onlineFile') ? content : inner;
      if (innerDoc && innerDoc.messageType === 'onlineFile') {
        isDoc = true;
        docId = String(innerDoc.fileId || '');
        docName = String(innerDoc.fileName || '') + String(innerDoc.ext || '');
        text = '[在线文档] ' + docName;
      } else if (content) {
        text = String(content.title || content.contentText || content.text || '');
      }
    } else if (objectName === 'LZ:FileMsg' || objectName === 'RC:FileMsg' || objectName === 'LZ:ImageMsg' || objectName === 'LZ:VideoMsg' || objectName === 'LZ:VoiceMsg') {
      fileName = extractFileName(m);
    } else if (objectName === 'LZ:RobotMsg' || objectName === 'LZ:SolitaireEditMsg') {
      text = extractHistoryText(m) || (content && (content.contentText || content.text || content.title) ? String(content.contentText || content.text || content.title) : '');
    } else {
      text = (content && typeof content.contentText === 'string' ? content.contentText : '') || '';
    }

    let atMe = false;
    if (content) {
      const atArr = content.a || (inner && inner.a) || content.atUserList || content.m || (content.mentionedInfo && content.mentionedInfo.userIdList);
      if (Array.isArray(atArr) && AGENT.myUserId) {
        atMe = atArr.some((x) => String((x && (x.i || x.userId || x.id)) || x) === String(AGENT.myUserId));
      }
    }
    const senderUserId = String(m.senderUserId || (content && content.senderId) || '');
    return {
      messageUId: String(m.messageUId || m.messageUid || m.messageId || ''),
      targetId: String(m.targetId || m.conversationId || targetIdFallback || ''),
      conversationType: Number(m.conversationType ?? convTypeFallback ?? 0),
      senderUserId,
      senderName: String(m.senderUserName || (content && (content.senderName || content.name)) || ''),
      sentTime: Number(m.sentTime || m.sendTime || 0),
      objectName,
      isText,
      isSelf: !!(AGENT.myUserId && senderUserId && senderUserId === String(AGENT.myUserId)),
      text,
      quoteText,
      atMe,
      atAll: !!(text && text.includes('@所有人')),
      isDoc,
      docId,
      docName,
      fileName,
      isOffLine: !!(m.isOffLineMessage || m.isOfflineMessage),
    };
  }

  async function archiveHistoryPage(conversationType, targetId, timestamp, count) {
    await discoverMyUserId();
    const ct = Number(conversationType || 1);
    const tid = String(targetId || '');
    const ts = Number(timestamp || 0);
    const n = Math.min(20, Math.max(1, Number(count || 20)));
    let rawMsgs = null;
    let via = 'bridge';
    try {
      // The page's im library answers from memory when the known module offers it; otherwise the engine is asked
      const imlib = knownModule();
      if (imlib && typeof imlib.getHistoryMessage === 'function' && typeof imlib.getConversationList === 'function') {
        const r = await imlib.getHistoryMessage(ct, tid, ts, n, 0, '', '', '');
        if (r && r.data && Array.isArray(r.data.list)) { rawMsgs = r.data.list; via = 'imlib'; }
        else if (Array.isArray(r)) { rawMsgs = r; via = 'imlib'; }
      }
    } catch {}
    if (rawMsgs === null) {
      rawMsgs = await historyOf(ct, tid, ts);
      via = 'bridge';
    }
    if (rawMsgs === null) return { ok: false, error: 'getHistoryMessage returned nothing', messages: [], count: 0, oldestTime: 0, hasMore: false };
    const messages = [];
    let oldestTime = 0;
    for (const m of rawMsgs) {
      const nm = normalizeHistoryRecord(m, ct, tid);
      if (!nm || !nm.messageUId) continue;
      if (nm.sentTime > 0 && (!oldestTime || nm.sentTime < oldestTime)) oldestTime = nm.sentTime;
      messages.push(nm);
    }
    return {
      ok: true,
      via,
      rawCount: rawMsgs.length,
      count: messages.length,
      oldestTime,
      hasMore: rawMsgs.length >= n && oldestTime > 0 && (ts === 0 || oldestTime < ts),
      messages,
    };
  }

  /* ---------------- 8. commands from the local service ---------------- */
  async function onCommand(m) {
    const rid = m.rid;
    try {
      switch (m.type) {
        case 'ping': return reply(rid, { pong: 1, stats: AGENT.stats, myUserId: AGENT.myUserId });
        case 'archive:contactsLocal': return reply(rid, await archiveContactsLocal());
        case 'archive:convSnapshot': return reply(rid, await archiveConvSnapshot());
        case 'archive:historyPage': return reply(rid, await archiveHistoryPage(m.conversationType, m.targetId, m.timestamp, m.count));
        case 'hello-ack': return;
        default: return;   // the service has only the commands above; anything else is ignored
      }
    } catch (e) {
      reply(rid, undefined, 'agent command failed: ' + (e && e.name));
    }
  }

  if (typeof __GZT_QMX_AGENT_TEST_HOOK__ === 'function') {
    __GZT_QMX_AGENT_TEST_HOOK__({
      AGENT, resolveOwnId, discoverMyUserId, hello, connect, hookBridge, onBatchMessage, normalizeIncoming,
      hookAppListener, onAppMessage, onOwnSent, bridgeCall, historyOf, archiveContactsLocal, archiveConvSnapshot,
      archiveHistoryPage, normalizeHistoryRecord, onCommand, knownModule, captureWebpackRequire,
    });
    return;
  }

  /* ---------------- 9. start ---------------- */
  const bridge = window.__ContextBridge__;
  if (!bridge || typeof bridge.on !== 'function') return;   // a window without the engine bridge (preview, sub-window) carries no messages
  hookBridge();
  connect();
  // The im library registers a little after the page has started, and after a login the page loads again.
  (async () => {
    for (let tries = 1; ; tries++) {
      await new Promise((r) => setTimeout(r, tries === 1 ? 1500 : (tries <= 10 ? 8000 : 60000)));
      try { if (await hookAppListener()) return; } catch {}
      if (tries === 10) { AGENT.appLayer = false; reportStatus(); }
      if (tries >= 40) return;
    }
  })();
  // The account of the user is not there when the page has just come up. On a real client (2026-12-25, the first
  // run against one) the account store existed two seconds after the page started and was empty; by the thirtieth
  // second it held the user. So the account is asked for again every two seconds, for five minutes at most, until
  // it is known; before that nothing is captured.
  (async () => {
    for (let tries = 1; tries <= 150; tries++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (AGENT.myUserId) return;
      let found = null;
      try { found = await discoverMyUserId(); } catch {}
      if (!found) continue;
      dbg('the account of this computer is known now');
      await hello();
      return;
    }
  })();
})();
