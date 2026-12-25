/**
 * Hand-over point between the collector and the archive: every record the local service
 * receives is appended, with a sequence number that only grows, to a daily file in the tap
 * folder. The archive script reads those files. Nothing here throws into the caller.
 *
 * Files in the tap folder: tap-YYYY-MM-DD.jsonl (the records), seq.json (the sequence number),
 * me.json (the account and client versions), health.json (the heartbeat).
 */
import fs from 'node:fs';
import path from 'node:path';

function pad2(n) { return n < 10 ? '0' + n : String(n); }
function localDateStr(d) {
  const dt = d || new Date();
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}
function localIsoStr(d) {
  const dt = d || new Date();
  return `${localDateStr(dt)} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

function createArchiveTap(opts = {}) {
  if (!opts || typeof opts.tapDir !== 'string' || !opts.tapDir.trim()) throw new Error('createArchiveTap needs a tapDir');
  const cfg = {
    tapDir: path.resolve(opts.tapDir),
    maxQueue: Math.max(100, Number(opts.maxQueue || 5000)),
    heartbeatSec: Math.max(10, Number(opts.heartbeatSec || 60)),
  };

  const st = {
    seq: 0,
    written: 0,
    dropped: 0,
    rejected: 0,     // records without a conversation or without a message id
    errors: 0,
    lastWriteAt: '',
    lastHeartbeatAt: '',
    myUserId: '',
    versions: null,
    queue: [],
    flushing: false,
    timer: null,
    statusProvider: opts.statusProvider || null,
  };

  function seqFilePath() { return path.join(cfg.tapDir, 'seq.json'); }
  function healthFilePath() { return path.join(cfg.tapDir, 'health.json'); }
  function meFilePath() { return path.join(cfg.tapDir, 'me.json'); }

  function ensureDir() {
    try { fs.mkdirSync(cfg.tapDir, { recursive: true }); } catch {}
  }
  /** Small files are written whole: to a temporary name first, then renamed into place. */
  function replaceFile(file, text) {
    ensureDir();
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  }

  function loadSeq() {
    try {
      const p = seqFilePath();
      if (fs.existsSync(p)) {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (j && Number.isFinite(Number(j.seq))) st.seq = Number(j.seq);
      }
    } catch {}
  }
  function saveSeqSync() {
    try { replaceFile(seqFilePath(), JSON.stringify({ seq: st.seq, updatedAt: localIsoStr() })); } catch {}
  }
  loadSeq();

  function normalizeForTap(msg, meta) {
    const m = msg || {};
    const myUid = String((meta && meta.myUserId) || st.myUserId || '');
    const senderId = String(m.senderUserId || m.senderId || '');
    const uid = String(m.messageUId || m.messageUid || m.messageId || '');
    const isOwn = !!(m.own || (uid && uid.startsWith('own_')));
    const isApp = !!m.appLevel;
    const channel = isOwn ? 'own' : (isApp ? 'app' : 'engine');
    const text = typeof m.text === 'string' ? m.text : '';
    const isSelf = isOwn || (!!myUid && !!senderId && senderId === myUid);
    const atMe = !isApp && !!m.atMe;
    const atAll = !!(m.atAll || (text && text.includes('@所有人')));

    const extra = {};
    if (m.fileName) extra.fileName = String(m.fileName);
    if (m.docName) extra.docName = String(m.docName);
    if (m.docId) extra.docId = String(m.docId);
    if (m.isOffLine) extra.isOffLine = true;

    return {
      v: 1,
      seq: ++st.seq,
      capturedAt: localIsoStr(),
      capturedAtMs: Date.now(),
      channel,
      myUserId: myUid,
      messageUId: uid,
      targetId: String(m.targetId || m.conversationId || ''),
      conversationType: Number(m.conversationType || 0),
      senderUserId: senderId,
      senderName: m.senderName && m.senderName !== 'me' ? String(m.senderName) : '',
      objectName: String(m.objectName || ''),
      isText: !!m.isText,
      isDoc: !!m.isDoc,
      isSelf,
      text,
      quoteText: typeof m.quoteText === 'string' ? m.quoteText : '',
      sentTime: Number(m.sentTime || Date.now()),
      atMe,
      atAll,
      extra,
    };
  }

  function currentTapFile() {
    return path.join(cfg.tapDir, `tap-${localDateStr()}.jsonl`);
  }

  function flushSync() {
    try {
      if (!st.queue.length) return;
      ensureDir();
      const batch = st.queue.splice(0, st.queue.length);
      const data = batch.map((o) => JSON.stringify(o)).join('\n') + '\n';
      fs.appendFileSync(currentTapFile(), data, 'utf8');
      st.written += batch.length;
      st.lastWriteAt = localIsoStr();
      saveSeqSync();
    } catch {
      st.errors++;
    }
  }

  function scheduleDrain() {
    if (st.flushing || !st.queue.length) return;
    st.flushing = true;
    setImmediate(() => {
      try {
        ensureDir();
        const batch = st.queue.splice(0, 200);
        if (!batch.length) { st.flushing = false; return; }
        const data = batch.map((o) => JSON.stringify(o)).join('\n') + '\n';
        fs.appendFile(currentTapFile(), data, 'utf8', (err) => {
          st.flushing = false;
          if (err) {
            st.errors++;
            // Put the batch back at the head of the queue, within the queue limit
            const room = Math.max(0, cfg.maxQueue - st.queue.length);
            if (room > 0) st.queue.unshift(...batch.slice(0, room));
            st.dropped += Math.max(0, batch.length - room);
            return;
          }
          st.written += batch.length;
          st.lastWriteAt = localIsoStr();
          saveSeqSync();
          if (st.queue.length) scheduleDrain();
        });
      } catch {
        st.flushing = false;
        st.errors++;
      }
    });
  }

  /** Queues one record. Returns false when the record cannot be archived at all. */
  function onMessage(msg, meta) {
    try {
      if (!msg || typeof msg !== 'object') { st.rejected++; return false; }
      const entry = normalizeForTap(msg, meta);
      if (!entry.targetId || !entry.messageUId) { st.rejected++; st.seq--; return false; }
      if (st.queue.length >= cfg.maxQueue) {
        st.queue.shift();
        st.dropped++;
      }
      st.queue.push(entry);
      scheduleDrain();
      return true;
    } catch {
      st.errors++;
      return false;
    }
  }

  function onHello(info) {
    try {
      if (!info || typeof info !== 'object') return;
      if (info.myUserId) st.myUserId = String(info.myUserId);
      if (info.versions) st.versions = info.versions;
      ensureDir();
      replaceFile(meFilePath(), JSON.stringify({ userId: st.myUserId, versions: st.versions || {}, updatedAt: localIsoStr() }, null, 2));
      writeHeartbeat();
    } catch {
      st.errors++;
    }
  }

  function writeHeartbeat() {
    try {
      ensureDir();
      const extra = typeof st.statusProvider === 'function' ? (st.statusProvider() || {}) : {};
      const now = localIsoStr();
      const payload = {
        ts: Date.now(),
        iso: now,
        pid: process.pid,
        enabled: true,
        myUserId: st.myUserId || (extra.myUserId || ''),
        seq: st.seq,
        written: st.written,
        queued: st.queue.length,
        dropped: st.dropped,
        rejected: st.rejected,
        errors: st.errors,
        lastWriteAt: st.lastWriteAt,
        connected: !!extra.connected,
        handshake: extra.handshake || null,
      };
      replaceFile(healthFilePath(), JSON.stringify(payload, null, 2));
      st.lastHeartbeatAt = now;
    } catch {
      st.errors++;
    }
  }

  function start(statusProvider) {
    if (statusProvider) st.statusProvider = statusProvider;
    writeHeartbeat();
    if (st.timer) clearInterval(st.timer);
    st.timer = setInterval(writeHeartbeat, cfg.heartbeatSec * 1000);
    if (st.timer.unref) st.timer.unref();
  }

  function stop() {
    if (st.timer) { clearInterval(st.timer); st.timer = null; }
    flushSync();
    writeHeartbeat();
  }

  function getStatus() {
    return {
      enabled: true,
      tapDir: cfg.tapDir,
      seq: st.seq,
      written: st.written,
      queued: st.queue.length,
      dropped: st.dropped,
      rejected: st.rejected,
      errors: st.errors,
      lastWriteAt: st.lastWriteAt,
      lastHeartbeatAt: st.lastHeartbeatAt,
    };
  }

  if (!opts.noProcessHooks) {
    process.on('exit', () => { try { flushSync(); } catch {} });
  }

  return { onMessage, onHello, writeHeartbeat, start, stop, flushSync, getStatus, normalizeForTap };
}

export { createArchiveTap };
