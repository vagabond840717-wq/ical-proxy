const ALLOWED = [
  'airbnb.com','www.airbnb.com','airbnb.co.kr','www.airbnb.co.kr',
  'booking.com','www.booking.com','agoda.com',
  'jnjhana.netlify.app','jnjhana.pages.dev',
  'ebooking.ctrip.com','secure.booking.com',
  'ical.livn.kr','www.livn.kr','booking.vagabond1984.workers.dev',
  'vagabond840717-wq.github.io'
]

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors(request) });
    const url = new URL(request.url);
    const path = url.pathname;

    // 청소 전용 링크 (cleaner-link) — 비밀번호·원주소가 나가는 길만 누구인지 본다
    let who = null, mode = 'full';
    if (['/rooms', '/extra', '/bookings', '/feed', '/hold/release', '/hold/restore'].includes(path) || path.startsWith('/access/')) {
      who = await whoIs(env, request);
      if (path.startsWith('/access/')) return await handleAccess(env, request, url, path, who);
      mode = await accessMode(env, who);
      if (mode === 'deny') { await logDeny(env, who); return denyResp(request, who); }
    }

    if (path === '/rooms' && request.method === 'POST') {
      if (mode !== 'full') return json({ error: '호실 관리는 예약앱에서만' }, request, 403);   // 원주소 빈칸으로 덮어쓰기 방지
      await env.HANA_KV.put('rooms', JSON.stringify(await request.json()));
      return json({ ok: true }, request);
    }
    if (path === '/rooms' && request.method === 'GET') {
      const data = await env.HANA_KV.get('rooms');
      if (mode !== 'full') {   // 청소 열쇠 — 원주소는 빼고 '있다'는 표시만 (피드는 /feed 로 받는다)
        let rooms = [];
        try { rooms = JSON.parse(data || '[]'); } catch (e) {}
        return json(rooms.map(r => ({ ...r, ...Object.fromEntries(Object.values(FEED_FIELD).map(f => [f, r[f] ? 'hidden' : ''])) })), request);
      }
      return new Response(data || '[]', { headers: { 'Content-Type': 'application/json', ...cors(request) } });
    }
    if (path === '/extra' && request.method === 'POST') {
      const body = await request.json();
      if (!body.key) return json({ error: 'key 없음' }, request, 400);
      if (mode !== 'full') { await extraPost(env, body.key, body.data, mode, who); return json({ ok: true }, request); }
      await env.HANA_KV.put('extra_' + body.key, JSON.stringify(body.data));
      return json({ ok: true }, request);
    }
    if (path === '/extra' && request.method === 'GET') {
      const key = url.searchParams.get('key');
      if (!key) return new Response('{"passwords":[],"memos":[]}', { headers: { 'Content-Type': 'application/json', ...cors(request) } });
      if (mode !== 'full') return new Response(await extraGet(env, request, key, mode, who), { headers: { 'Content-Type': 'application/json', ...cors(request) } });
      const data = await env.HANA_KV.get('extra_' + key);
      return new Response(data || '{"passwords":[],"memos":[]}', { headers: { 'Content-Type': 'application/json', ...cors(request) } });
    }
    if (path === '/feed' && request.method === 'GET') {
      const text = await feedFor(env, url.searchParams.get('room'), url.searchParams.get('ch'));
      if (text === null) return new Response('', { status: 404, headers: cors(request) });
      return new Response(text, { headers: { 'Content-Type': 'text/calendar', ...cors(request) } });
    }
    if (path === '/sync' && request.method === 'POST') {
      const result = await syncAllRooms(env);
      return json({ ok: true, synced: result.synced, time: result.time }, request);
    }
    if (path === '/bookings' && request.method === 'GET') {
      const data = await env.HANA_KV.get('synced_bookings');
      // 화면용 — ① 트립 당일잠금 가짜 블락 제거 (#28) ② 부킹·트립 앞잘림 복원.
      // KV 원본과 내보내기(exportIcal)는 그대로 둔다.
      try {
        let fixed = applyDaylock(JSON.parse(data || '{}'), await readDaylock(env));
        fixed = await applyUntrim(env, fixed);
        if (mode !== 'full') {   // 청소 열쇠 — 전화 끝 4자리(ph)는 사장님만 (cleaner-link)
          for (const data of Object.values(fixed)) if (data && data.ab) data.ab = data.ab.map(({ ph: _p, ...b }) => b);
        }
        return new Response(JSON.stringify(fixed), { headers: { 'Content-Type': 'application/json', ...cors(request) } });
      } catch (e) {
        if (mode !== 'full') return json({}, request);   // 실패해도 원본(ph 포함)으로 물러서지 않는다
        return new Response(data || '{}', { headers: { 'Content-Type': 'application/json', ...cors(request) } });
      }
    }
    // 트립 당일잠금 판정 상태 — 진단용 읽기 전용
    if (path === '/hold/release' && request.method === 'POST') {
      // 사장님이 '확인했어요 — 풀기'. 보여준 밤 목록을 같이 받아 그 밤들만 풀게 한다 (그 뒤 더 빠진 밤은 다시 묻는다)
      if (mode !== 'full') return json({ error: '사장님만' }, request, 403);
      const b = await request.json().catch(() => ({}));
      const st = JSON.parse(await env.HANA_KV.get('feed_hold') || '{}');
      if (!b.key || !st[b.key]) return json({ error: '기다리는 항목이 없어요' }, request, 404);
      const n = Array.isArray(b.n) ? b.n.map(Number).filter(Number.isFinite) : [];
      const ok = JSON.parse(await env.HANA_KV.get('hold_ok') || '{}');
      ok[b.key] = { ts: Date.now(), n };
      await env.HANA_KV.put('hold_ok', JSON.stringify(ok));
      await syncAllRooms(env);   // 바로 반영
      const after = JSON.parse(await env.HANA_KV.get('feed_hold') || '{}');
      return json({ ok: true, released: !after[b.key] || !(after[b.key].q || []).length }, request);
    }
    if (path === '/hold/restore' && request.method === 'POST') {
      // 잘못 누른 '풀기' 되돌리기 (2026-12-08 402 부킹: 진짜 예약인데 부킹이 iCal 에서 뺐고, 풀기로 화면·내보내기에서 사라졌다)
      // 그 예약 한 덩어리를 synced_bookings 에 되넣고, 버팀 상태를 '이미 물어본 밤'으로 되살린다 → 다시 푸시 안 함, 🔒 카드로 계속 막음.
      // 다음 동기화부터는 holdFeed 가 평소처럼 붙잡는다 (피드에 돌아오면 저절로 풀림)
      if (mode !== 'full') return json({ error: '사장님만' }, request, 403);
      const b = await request.json().catch(() => ({}));
      const ch = b.ch, room = b.room, d8 = s => /^\d{8}$/.test(s || '');
      if (!HOLD_PLATFORMS.includes(ch) || !room || !d8(b.cin) || !d8(b.cout) || b.cin >= b.cout) return json({ error: '잘못된 요청' }, request, 400);
      const pd = s => ({ y: +s.slice(0, 4), m: +s.slice(4, 6) - 1, d: +s.slice(6, 8) });
      const ci = pd(b.cin), co = pd(b.cout);
      const SUM = { bk: 'CLOSED - Not available', tr: 'RoomStatus Fully booked', lv: 'Not available' };
      const PLAT = { bk: 'booking', tr: 'trip', lv: 'lv' };
      const bk = { cinY: ci.y, cinM: ci.m, cinD: ci.d, coutY: co.y, coutM: co.m, coutD: co.d, platform: PLAT[ch], summary: b.summary || SUM[ch] };
      const synced = JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}');
      if (!synced[room]) return json({ error: '모르는 방' }, request, 404);
      const list = synced[room][ch] = synced[room][ch] || [];
      const same = x => x.cinY === bk.cinY && x.cinM === bk.cinM && x.cinD === bk.cinD && x.coutY === bk.coutY && x.coutM === bk.coutM && x.coutD === bk.coutD;
      if (!list.some(same)) list.push(bk);
      const dn = (y, m, d) => Math.round(Date.UTC(y, m, d) / 86400000);
      const nights = []; for (let n = dn(ci.y, ci.m, ci.d); n < dn(co.y, co.m, co.d) && nights.length < 400; n++) nights.push(n);
      const hk = `${room}|${ch}`, now = Date.now();
      const hold = JSON.parse(await env.HANA_KV.get('feed_hold') || '{}');
      const st = hold[hk] = hold[hk] || { m: {}, q: [] };
      st.m = st.m || {}; st.q = st.q || [];
      for (const n of nights) { st.m[n] = st.m[n] ?? (now - HOLD_MS); if (!st.q.includes(n)) st.q.push(n); }
      st.q.sort((a, b2) => a - b2);
      const ok = JSON.parse(await env.HANA_KV.get('hold_ok') || '{}');
      if (ok[hk]) { delete ok[hk]; await env.HANA_KV.put('hold_ok', JSON.stringify(ok)); }
      await env.HANA_KV.put('synced_bookings', JSON.stringify(synced));
      await env.HANA_KV.put('feed_hold', JSON.stringify(hold));
      return json({ ok: true, room, ch, nights }, request);
    }
    if (path === '/hold' && request.method === 'GET') {
      // 피드 끊김 버팀 상태 (진단용) — 호실|채널: 처음 풀린 시각. 비어 있으면 버티는 중인 곳 없음
      const raw = await env.HANA_KV.get('feed_hold') || '{}';
      return new Response(raw, { headers: { 'Content-Type': 'application/json', ...cors(request) } });
    }
    if (path === '/daylock' && request.method === 'GET') {
      return json(await readDaylock(env), request);
    }
    // 소급 청소 (1회성). ?dry=1 이면 무엇을 바꿀지 보여주기만 하고 쓰지 않는다.
    if (path === '/daylock/backfill' && request.method === 'POST') {
      return json(await backfillDaylock(env, url.searchParams.get('dry') === '1'), request);
    }
    if (path === '/archive' && request.method === 'GET') {
      const data = await env.HANA_KV.get('booking_archive');
      return new Response(data || '{}', { headers: { 'Content-Type': 'application/json', ...cors(request) } });
    }
    // 과거 확정 원장 — 읽기 전용. from/to 는 "YYYY-MM" (생략 시 최근 13개월)
    if (path === '/ledger' && request.method === 'GET') {
      return json(await readLedger(env, url.searchParams.get('from'), url.searchParams.get('to')), request);
    }
    // 진단용 — 지금 굳히면 무엇이 굳는지. 안전창 밖이면 skipped 를 돌려준다
    if (path === '/ledger/freeze' && request.method === 'POST') {
      return json(await freezeLedger(env), request);
    }
    // 피드 변화 기록 — 진단용 읽기. ?room= · ?ch= · ?limit= 로 좁힌다. 최신이 앞이다.
    if (path === '/changes' && request.method === 'GET') {
      let log = [];
      try { log = JSON.parse(await env.HANA_KV.get('feed_changes') || '[]'); } catch (e) {}
      if (!Array.isArray(log)) log = [];
      const qRoom = url.searchParams.get('room'), qCh = url.searchParams.get('ch');
      const lim = Math.min(parseInt(url.searchParams.get('limit') || '500', 10) || 500, FEED_LOG_MAX);
      const rows = log.filter(e => (!qRoom || e.room === qRoom) && (!qCh || e.ch === qCh));
      return json({ total: log.length, matched: rows.length, changes: rows.slice(0, lim) }, request);
    }
    // 메모 목록 — 진단용 읽기
    if (path === '/memo' && request.method === 'GET') {
      return json(await readMemoIndex(env) || [], request);
    }
    // 메모 1회 이관. ?dry=1 이면 무엇을 바꿀지 보여주기만 하고 쓰지 않는다
    if (path === '/memo/migrate' && request.method === 'POST') {
      return json(await migrateMemos(env, url.searchParams.get('dry') === '1'), request);
    }
    if (path === '/push/subscribe' && request.method === 'POST') {
      const sub = await request.json();
      const key = 'sub_' + btoa(sub.endpoint).slice(0, 40).replace(/[+/=]/g, '');
      await env.PUSH_KV.put(key, JSON.stringify(sub));
      return json({ ok: true }, request);
    }
    if (path === '/push/unsubscribe' && request.method === 'POST') {
      const { endpoint } = await request.json();
      const key = 'sub_' + btoa(endpoint).slice(0, 40).replace(/[+/=]/g, '');
      await env.PUSH_KV.delete(key);
      return json({ ok: true }, request);
    }
    // 알림 이벤트 목록
    if (path === '/push/events' && request.method === 'GET') {
      const data = await env.PUSH_KV.get('events');
      return new Response(data || '[]', { headers: { 'Content-Type': 'application/json', ...cors(request) } });
    }
    // 전체 읽음 처리
    if (path === '/push/events/readall' && request.method === 'POST') {
      const raw = await env.PUSH_KV.get('events');
      const events = raw ? JSON.parse(raw) : [];
      const updated = events.map(e => ({ ...e, read: true }));
      await env.PUSH_KV.put('events', JSON.stringify(updated));
      return json({ ok: true }, request);
    }
    // 이벤트 읽음 처리
    if (path === '/push/events/read' && request.method === 'POST') {
      const { id } = await request.json();
      const raw = await env.PUSH_KV.get('events');
      const events = raw ? JSON.parse(raw) : [];
      const updated = events.map(e => e.id === id ? { ...e, read: true } : e);
      await env.PUSH_KV.put('events', JSON.stringify(updated));
      return json({ ok: true }, request);
    }
    if (path === '/push/key' && request.method === 'GET') {
      // 예약앱이 구독할 때 쓰는 공개 열쇠 (비밀 아님)
      const V = await getVapid(env);
      return json({ publicKey: V.pub }, request);
    }
    if (path === '/push/test' && request.method === 'POST') {
      const results = [];
      const keys = await env.PUSH_KV.list({ prefix: 'sub_' });
      for (const k of keys.keys) {
        const subJson = await env.PUSH_KV.get(k.name);
        if (!subJson) continue;
        try {
          const status = await sendWebPush(env, JSON.parse(subJson), { title: '🔔 테스트 알림', body: 'HANA STAY 푸시 알림 정상 작동!' });
          results.push({ key: k.name.slice(0, 20), status });
          if (status === 410 || status === 404 || status === 401 || status === 403) await env.PUSH_KV.delete(k.name);
        } catch (e) {
          results.push({ key: k.name.slice(0, 20), error: e.message });
        }
      }
      await saveEvent(env, { type: 'test', room: '테스트', platform: 'HANA STAY', ts: Date.now() });
      return json({ ok: true, results }, request);
    }
    // /ical/<호실명>        → 네 플랫폼 전부 (레거시. 동작 불변)
    // /ical/<호실명>/<채널>  → 그 채널 자기 예약만 빼고 (ab|bk|tr|lv)
    // 마지막 조각이 알려진 채널 키일 때만 채널로 해석 → 호실명에 영향 없음
    if (path.startsWith('/ical/')) {
      const rest = decodeURIComponent(path.slice('/ical/'.length));
      const cut = rest.lastIndexOf('/');
      let roomName = rest, target = null;
      if (cut > 0) {
        const tail = rest.slice(cut + 1);
        if (EXPORT_TARGETS.includes(tail)) { target = tail; roomName = rest.slice(0, cut); }
      }
      return await exportIcal(env, roomName, target);
    }
    const icalUrl = url.searchParams.get('url');
    if (!icalUrl) return json({ error: 'url 파라미터 없음' }, request, 400);
    const fetchUrl = icalUrl.replace(/^webcal:\/\//i, 'https://');
    try {
      const hostname = new URL(fetchUrl).hostname;
      if (!ALLOWED.some(d => hostname === d || hostname.endsWith('.' + d))) return json({ error: '허용되지 않은 도메인' }, request, 403);
      const resp = await fetch(fetchUrl);
      let text = await resp.text();
      // fix=tr|bk & room=<호실> 옵트인 — 청소앱 전용. 예약앱(/bookings)과 같은 판을 준다.
      //   tr → 당일잠금 가짜 블락 제거 + 앞잘림 복원 / bk → 앞잘림 복원
      // ⚠ 파라미터가 없으면 원본 바이트 그대로. #28 판별 순서 1번("원본을 받아 대조")을 오염시키면 안 된다.
      //   교정할 게 없어도 원본 그대로 — 재생성조차 하지 않는다.
      const fix = url.searchParams.get('fix');
      const fixHost = { tr: 'ctrip.com', bk: 'booking.com' }[fix];
      if (fixHost && hostname.endsWith(fixHost)) {
        try { text = await fixIcalText(env, text, url.searchParams.get('room'), fix); } catch (e) {}
      }
      // fix=ab — 청소앱 전용. 오늘 입실·퇴실하는 손님 것만 남기고 설명 줄(전화 끝 4자리)을 지운다
      if (fix === 'ab' && /(^|\.)airbnb\.(com|co\.kr)$/.test(hostname)) text = maskAbPhones(text);
      return new Response(text, { headers: { 'Content-Type': 'text/calendar', ...cors(request) } });
    } catch (e) { return json({ error: e.message }, request, 500); }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      // 동기화가 멈추면 알린다 (alarms ③). 실패하면 원장·메모는 건너뛴다 — 낡은 피드로 굳히면 안 된다
      try { await syncAllRooms(env, true); }
      catch (e) { try { await noteSyncResult(env, false, e && e.message); } catch (_) {} return; }
      try { await noteSyncResult(env, true); } catch (e) {}
      // 원장 굳히기는 동기화 성공 후에만. 실패하면 피드가 낡은 상태라 굳히면 안 된다.
      // 여기서 던지면 sync 결과까지 오류로 묻히므로 삼킨다 — 5분 뒤 다음 tick 이 이어받는다.
      try { await freezeLedger(env); } catch (e) {}
      // 메모 관리 (에어비앤비 날짜 이동 · 30일 정리). 실패해도 다음 tick 이 이어받는다
      try { await upkeepMemos(env); } catch (e) {}
    })());
  }
};

// ── Web Push RFC 8291 (aes128gcm) ──
async function sendWebPush(env, sub, payload) {
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));

  const p256dh = b64ToBytes(sub.keys.p256dh);
  const auth   = b64ToBytes(sub.keys.auth);

  const serverKP = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const serverPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', serverKP.publicKey));

  const clientPub = await crypto.subtle.importKey('raw', p256dh, { name: 'ECDH', namedCurve: 'P-256' }, false, []);

  const ecdhBits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: clientPub }, serverKP.privateKey, 256));

  const salt = crypto.getRandomValues(new Uint8Array(16));

  const ikmInfo = concat(te('WebPush: info\0'), p256dh, serverPubRaw);
  const ikm = await hkdf(auth, ecdhBits, ikmInfo, 32);

  const cek   = await hkdf(salt, ikm, te('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te('Content-Encoding: nonce\0'), 12);

  const padded = concat(plaintext, new Uint8Array([2]));
  const cekKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cekKey, padded));

  const rs = 4096;
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs, false);
  header[20] = 65;
  header.set(serverPubRaw, 21);

  const body = concat(header, ciphertext);

  const vapid = await makeVapid(env, sub.endpoint);

  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'Authorization': vapid,
      'TTL': '86400',
    },
    body
  });
  return res.status;
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

// 알림 서명 열쇠 (push-keys, 2026-11-13) — '보낸 사람 도장'
// 왜: Cloudflare 비밀값 VAPID_PRIVATE_KEY 가 빠져 있어 알림이 하나도 안 나갔다 (만들다 'length' 오류).
//     비밀값이 있으면 그걸 쓰고, 없으면 워커가 한 번 만들어 KV vapid_keys 에 두고 계속 쓴다.
//     예약앱은 GET /push/key 로 공개 열쇠를 받아 구독한다 (열쇠가 바뀌면 앱이 알아서 다시 구독).
// ⛔ vapid_keys 를 지우거나 바꾸면 모든 폰의 구독이 무효가 된다 — 앱을 다시 열어야 복구
const PUSH_SUBJECT_DEFAULT = 'https://vagabond840717-wq.github.io/booking/';
let _vapidCache = null;
async function getVapid(env) {
  if (env.VAPID_PRIVATE_KEY && env.VAPID_PUBLIC_KEY)
    return { pub: env.VAPID_PUBLIC_KEY, priv: env.VAPID_PRIVATE_KEY, sub: env.VAPID_SUBJECT || PUSH_SUBJECT_DEFAULT };
  if (_vapidCache) return _vapidCache;
  let k = null;
  try { k = JSON.parse(await env.HANA_KV.get('vapid_keys') || 'null'); } catch (e) { k = null; }
  if (!k || !k.pub || !k.priv) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    await env.HANA_KV.put('vapid_keys', JSON.stringify({ pub: bytesToB64(pubRaw), priv: jwk.d, made: Date.now() }));
    k = JSON.parse(await env.HANA_KV.get('vapid_keys'));   // 동시에 둘이 만들었으면 남은 쪽으로 맞춘다
  }
  _vapidCache = { pub: k.pub, priv: k.priv, sub: env.VAPID_SUBJECT || PUSH_SUBJECT_DEFAULT };
  return _vapidCache;
}

async function makeVapid(env, endpoint) {
  const V = await getVapid(env);
  const origin = new URL(endpoint).origin;
  const b64 = o => btoa(JSON.stringify(o)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  const unsigned = b64({ typ: 'JWT', alg: 'ES256' }) + '.' + b64({ aud: origin, exp: Math.floor(Date.now()/1000) + 43200, sub: V.sub });
  const raw = b64ToBytes(V.priv);
  const pkcs8 = new Uint8Array([
    0x30,0x41,0x02,0x01,0x00,0x30,0x13,
    0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,
    0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,
    0x04,0x27,0x30,0x25,0x02,0x01,0x01,0x04,0x20,
    ...raw
  ]);
  const privKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = bytesToB64(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, te(unsigned))));
  return `vapid t=${unsigned}.${sig}, k=${V.pub}`;
}

const te = s => new TextEncoder().encode(s);
function concat(...arrays) {
  const out = new Uint8Array(arrays.reduce((s, a) => s + a.length, 0));
  let i = 0; for (const a of arrays) { out.set(a, i); i += a.length; } return out;
}
function b64ToBytes(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  return Uint8Array.from(atob((b64 + pad).replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
}
function bytesToB64(arr) {
  return btoa(String.fromCharCode(...arr)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}

// ── 동기화 ──
async function syncAllRooms(env, withPush = false) {
  const roomsRaw = await env.HANA_KV.get('rooms');
  if (!roomsRaw) return { synced: 0, time: new Date().toISOString() };
  const rooms = JSON.parse(roomsRaw);
  const synced_bookings = {};
  const prevSyncedRaw = await env.HANA_KV.get('synced_bookings') || '{}';
  const prevSynced = JSON.parse(prevSyncedRaw);
  const prevArchiveRaw = await env.HANA_KV.get('booking_archive') || '{}';
  const prevArchive = JSON.parse(prevArchiveRaw);
  const newArchive = {};
  const prevUidsRaw = withPush ? (await env.PUSH_KV.get('last_booking_uids') || '{}') : '{}';
  const prev = withPush ? JSON.parse(prevUidsRaw) : {};
  const curr = {};
  // 복구 감지용: 루프 시작 전 현재 미확인 오류 이벤트 목록을 1회 로드
  const cachedEvents = withPush ? JSON.parse(await env.PUSH_KV.get('events') || '[]') : [];
  const recoveryActions = []; // { room, platform } — 루프 후 일괄 처리
  // 피드 끊김 버팀 (feed-hold) — 직전 판정 상태. 호실|채널 → 처음 사라진 시각(ms)
  const holdPrevRaw = await env.HANA_KV.get('feed_hold') || '{}';
  let holdPrev; try { holdPrev = JSON.parse(holdPrevRaw) || {}; } catch (e) { holdPrev = {}; }
  const holdNext = {};
  let holdOk = {}; try { holdOk = JSON.parse(await env.HANA_KV.get('hold_ok') || '{}') || {}; } catch (e) { holdOk = {}; }
  const holdOkUsed = new Set();
  const holdNow = Date.now();
  const holdToday = todayKST();
  const failedFeeds = new Set();
  const alarmQueue = [];   // 이상 알림 (alarms) — 루프가 끝난 뒤 한꺼번에 보낸다
  // 병렬 처리 결과를 호실 배열 순서대로 모아두고, 루프가 끝난 뒤 고정된 순서로 합친다
  // (Promise.all 완료 순서는 매번 달라서, 그 순서로 바로 객체에 써넣으면 키 순서가 흔들려
  //  내용이 같아도 JSON 문자열이 달라져 불필요한 KV 쓰기가 발생함)
  const roomResults = await Promise.all(rooms.map(async (room) => {
    const prevRoomData = prevSynced[room.name] || {};
    const bookings = {
      ab: prevRoomData.ab || [],
      bk: prevRoomData.bk || [],
      tr: prevRoomData.tr || [],
      lv: prevRoomData.lv || [],
    };
    newArchive[room.name] = { ab: [], bk: [], tr: [], lv: [] };
    const roomCurr = {};
    const platforms = [
      { key: 'ab', url: room.url,   label: 'Airbnb',      type: 'airbnb'  },
      { key: 'bk', url: room.bkUrl, label: 'Booking.com', type: 'booking' },
      { key: 'tr', url: room.trUrl, label: 'Trip.com',    type: 'trip'    },
      { key: 'lv', url: room.lvUrl, label: '리브애니웨어', type: 'lv'      },
    ];
    for (const p of platforms) {
      if (!p.url) continue;
      const result = await fetchAndParseIcal(p.url, p.type);
      if (result === null) {
        failedFeeds.add(`${room.name}|${p.key}`);
        if (withPush) {
          // 오류 시 curr에 저장하지 않음 — prev 값은 저장 시 merge로 유지
          const failKey = `fail_${room.name}_${p.key}`;
          const failCount = parseInt(await env.PUSH_KV.get(failKey) || '0') + 1;
          await env.PUSH_KV.put(failKey, String(failCount));
          if (failCount === 3) {
            const msg = { title: `⚠️ ${room.name} 연결 오류`, body: `${p.label} iCal 연결이 15분째 실패 중이에요.`, room: room.name };
            await sendPushToAll(env, msg);
            await saveEvent(env, { type: 'error', room: room.name, platform: p.label, cin: '', cout: '', ts: Date.now() });
          }
        }
        continue;
      }
      if (withPush) {
        const failKey = `fail_${room.name}_${p.key}`;
        // 복구 감지: 이번 성공 전에 미확인 오류 알림이 있었으면 복구 처리 예약
        const hadError = cachedEvents.some(e => e.type === 'error' && !e.read && e.room === room.name && e.platform === p.label);
        if (hadError) recoveryActions.push({ room: room.name, platform: p.label });
        // 목록 전체를 훑어보는(list) 대신, 그 키 하나만 콕 찍어 확인(get) → 나열 한도 대신 여유로운 읽기 한도 사용
        if (await env.PUSH_KV.get(failKey) !== null) await env.PUSH_KV.delete(failKey);
      }
      // ⚠ 아카이브·알림에는 받은 그대로(result), 내보내기·화면 재료(synced_bookings)에는 버팀본을 넣는다
      if (HOLD_PLATFORMS.includes(p.key)) {
        const hk = `${room.name}|${p.key}`;
        const h = holdFeed(prevRoomData[p.key] || [], result, holdPrev[hk], holdNow, holdToday, holdOk[hk]);
        if (h.st) holdNext[hk] = h.st;
        if (h.confirmed) holdOkUsed.add(hk);
        if (h.ask) alarmQueue.push({ kind: 'ask', room: room.name, ch: p.key, nights: h.waitNights, whole: h.whole });
        if (h.recovered && h.recovered.length) alarmQueue.push({ kind: 'back', room: room.name, ch: p.key, nights: h.recovered, still: (h.waitNights || []).filter(n => !h.recovered.includes(n)) });
        bookings[p.key] = h.out;
      } else {
        bookings[p.key] = result;
      }
      newArchive[room.name][p.key] = result;
      if (withPush) {
        const bookingMap = {};
        result.filter(b => !b.summary?.toLowerCase().includes('not available')).forEach(b => {
          const uid = `${b.cinY}_${b.cinM}_${b.cinD}_${b.coutY}_${b.coutM}_${b.coutD}`;
          const cin  = `${b.cinY}/${String(b.cinM+1).padStart(2,'0')}/${String(b.cinD).padStart(2,'0')}`;
          const cout = `${b.coutY}/${String(b.coutM+1).padStart(2,'0')}/${String(b.coutD).padStart(2,'0')}`;
          const { uid: _u, ph: _p, ...plain } = b;   // 예약 번호·전화 끝자리는 알림 기억표에 넣지 않는다
          bookingMap[uid] = { ...plain, cin, cout };
        });
        const uids = Object.keys(bookingMap);
        const prevData = prev[room.name + '_' + p.key] || {};
        const prevUids = Array.isArray(prevData) ? prevData : Object.keys(prevData);
        const prevMap = Array.isArray(prevData) ? {} : prevData;
        // 실제 예약이 하나라도 있을 때만 기억표 갱신 — not available 블록만 있으면 빈 맵이 되어
        // 기존 기록을 지워버리고 다음 싱크에서 이미 알림 보낸 예약을 신규로 오감지하는 버그 방지
        if (uids.length > 0) roomCurr[p.key] = bookingMap;
        const newOnes = uids.filter(u => !prevUids.includes(u));
        const cancelled = prevUids.filter(u => !uids.includes(u));
        const sixMonthsLater = new Date();
        sixMonthsLater.setMonth(sixMonthsLater.getMonth() + 6);
        for (const uid of newOnes) {
          const b = bookingMap[uid];
          if (new Date(b.cinY, b.cinM, b.cinD) > sixMonthsLater) continue;
          // ⛔ 새 예약은 폰 푸시로 보내지 않는다 — 알림 목록(🔔)에만 남긴다 (사장님 2026-11-14).
          //    부킹·트립은 투숙 중 매일 새벽 지난 밤을 잘라 보내서, 날짜 완전일치 비교로는 잘린 모양이 '새 예약'으로 보인다.
          //    푸시는 이상 알림(끊김·막힘 빠짐·오버부킹·동기화 멈춤)만.
          await saveEvent(env, { type: 'new', room: room.name, platform: p.label, cin: b.cin, cout: b.cout, ts: Date.now() });
        }
      }
    }
    return { name: room.name, bookings, roomCurr };
  }));
  // 고정된 호실 순서(rooms 배열 순서) + 고정된 플랫폼 순서(ab,bk,tr,lv)로 합쳐서
  // 매번 같은 키 순서가 나오도록 보장
  for (const r of roomResults) {
    synced_bookings[r.name] = r.bookings;
    if (withPush) {
      for (const key of ['ab', 'bk', 'tr', 'lv']) {
        if (r.roomCurr[key]) curr[r.name + '_' + key] = r.roomCurr[key];
      }
    }
  }
  // 피드 끊김 버팀 상태 저장 — 바뀔 때만 write (KV 한도 원칙).
  // 수신 실패(null)한 채널은 위에서 건너뛰므로 판정 시각을 그대로 물려준다 (실패 중에 타이머가 리셋되지 않게)
  for (const [hk, since] of Object.entries(holdPrev)) {
    if (!(hk in holdNext) && failedFeeds.has(hk)) holdNext[hk] = since;
  }
  try {
    const holdNextRaw = JSON.stringify(holdNext);
    if (holdNextRaw !== JSON.stringify(holdPrev)) await env.HANA_KV.put('feed_hold', holdNextRaw);
    // 쓴 확인·더는 기다리지 않는 곳의 확인은 지운다 (남겨두면 다음 일에 잘못 쓰일 수 있다)
    const okKeys = Object.keys(holdOk);
    const okNext = Object.fromEntries(okKeys.filter(k => !holdOkUsed.has(k) && holdNext[k]).map(k => [k, holdOk[k]]));
    if (okKeys.length !== Object.keys(okNext).length) await env.HANA_KV.put('hold_ok', JSON.stringify(okNext));
  } catch (e) {}

  // 트립 당일잠금 판정 — 갓 받은 피드로 판단해야 하므로 여기서 한 번만 돌린다.
  // 실패해도 sync 결과는 지켜야 하므로 삼킨다 (교정 안 함 = 지금까지와 동일 동작).
  let daylock = {};
  try { daylock = await updateDaylock(env, synced_bookings); } catch (e) {}

  // ⚠ 아카이브에는 교정본을 넣는다. 아래 '부분 스냅샷 제거'는 포함되는 짧은 쪽을 버리는데,
  //   가짜 잠금은 예약을 항상 길게 만들어 매번 가짜가 이긴다 (8/26~8/30 이 8/27~8/30 을 밀어냄).
  //   장부는 되돌릴 수 없으므로 들어오기 전에 거른다. synced_bookings 원본은 손대지 않는다.
  const freshArchive = applyDaylock(newArchive, daylock);

  // 이상 알림 — 실패해도 동기화 결과는 지킨다
  try { await sendAlarms(env, alarmQueue, applyDaylock(synced_bookings, daylock)); } catch (e) {}

  // 아카이브 병합: synced_bookings와 완전 분리된 별도 저장
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 13);
  cutoff.setHours(0, 0, 0, 0);
  const mergedArchive = {};
  for (const room of rooms) {
    const prevRoom = prevArchive[room.name] || {};
    const freshRoom = freshArchive[room.name] || {};
    mergedArchive[room.name] = {};
    for (const key of ['ab', 'bk', 'tr', 'lv']) {
      const existing = prevRoom[key] || [];
      // 플랫폼별 블락 구분 규칙이 다름:
      // ab: "not available"만 블락 / bk: 실제 예약도 전부 "CLOSED - Not available"로 옴 → 전부 보존
      // tr·lv: "not available"은 파서에서 이미 제거됨, 실제 예약은 제목이 비어 올 수 있음 → "closed"만 제외
      const incoming = (freshRoom[key] || []).filter(b => {
        const s = (b.summary || '').toLowerCase();
        if (key === 'ab') return !s.includes('not available');
        if (key === 'bk') return true;
        return s !== 'closed';
      });
      const existingUids = new Set(existing.map(b => `${b.cinY}_${b.cinM}_${b.cinD}_${b.coutY}_${b.coutM}_${b.coutD}`));
      const merged = [...existing];
      for (const b of incoming) {
        const uid = `${b.cinY}_${b.cinM}_${b.cinD}_${b.coutY}_${b.coutM}_${b.coutD}`;
        if (!existingUids.has(uid)) { const { uid: _u, ph: _p, ...plain } = b; merged.push(plain); }   // 아카이브 모양 불변 (번호·끝자리 안 넣음)
      }
      // 앞잘림 잔재 제거 — 트립·부킹이 투숙 중에 시작일을 당겨 보내 같은 숙박이 여러 장 쌓인다.
      // 지문이 뚜렷하다: **끝날짜는 그대로 두고 시작만 늦어진다.** 딱 그 모양만 지운다.
      //
      // ⛔ 옛 규칙("더 넓은 것 안에 완전히 포함되면 지움")으로 되돌리지 말 것 — 진짜 예약을 지운다.
      //    2026-09-23 실측, 진짜 예약 18건이 저장되자마자 지워지고 있었다:
      //    · 601호 — 부킹 7개월짜리 '안 파는 기간'(7/2~2/1) 하나가 그 안의 진짜 예약 9건을 삼킴
      //    · 603호 — ab 10/02~10/13(진짜)이 10/02~10/17(옛 모양) 안에 들어 삭제 → 10/17 유령 예정
      //    · 손님이 예약을 줄이면 진짜가 짧은 쪽이 되어 **매번 진짜가 진다** (#32 의 뿌리)
      //    좁힌 규칙으로 18건 전부 살아나고 앞잘림은 그대로 잡힌다 (실데이터 전수 대조 완료).
      // ⛔ ab 는 앞을 자르지 않는다 → 아예 적용하지 않는다 (UNTRIM_PLATFORMS 와 같은 근거)
      // ⚠ 같은 규칙이 예약앱 mergeArchiveIntoRooms 에도 복제돼 있다 — 함께 고쳐야 한다 (#2)
      const dn = (y, m, d) => new Date(y, m, d).getTime();
      const trims = UNTRIM_PLATFORMS.includes(key);
      mergedArchive[room.name][key] = merged.filter(b => {
        if (new Date(b.coutY, b.coutM, b.coutD) < cutoff) return false;
        if (!trims) return true;
        const bs = dn(b.cinY, b.cinM, b.cinD), be = dn(b.coutY, b.coutM, b.coutD);
        return !merged.some(o => o !== b
          && dn(o.coutY, o.coutM, o.coutD) === be && dn(o.cinY, o.cinM, o.cinD) < bs);
      });
    }
  }

  // 피드 변화 기록 — 저장들보다 먼저 남긴다. 실패해도 동기화 결과는 지킨다.
  // prevSynced 는 이 함수 첫머리에서 읽은 '직전 피드'다 (아카이브 아님).
  try { await appendFeedChanges(env, diffFeedShapes(prevSynced, synced_bookings, Date.now())); } catch (e) {}

  const newSyncedRaw = JSON.stringify(synced_bookings);
  if (newSyncedRaw !== prevSyncedRaw) await env.HANA_KV.put('synced_bookings', newSyncedRaw);
  const newArchiveRaw = JSON.stringify(mergedArchive);
  if (newArchiveRaw !== prevArchiveRaw) await env.HANA_KV.put('booking_archive', newArchiveRaw);
  if (withPush) {
    const mergedCurr = { ...prev, ...curr };
    const newUidsRaw = JSON.stringify(mergedCurr);
    if (newUidsRaw !== prevUidsRaw) await env.PUSH_KV.put('last_booking_uids', newUidsRaw);
  }

  // 복구 처리 일괄 적용: 루프 완료 후 최신 events KV를 다시 읽어 안전하게 수정
  if (withPush && recoveryActions.length > 0) {
    const evRaw = await env.PUSH_KV.get('events');
    const evts = evRaw ? JSON.parse(evRaw) : [];
    for (const { room, platform } of recoveryActions) {
      evts.forEach(e => {
        if (e.type === 'error' && !e.read && e.room === room && e.platform === platform) e.read = true;
      });
      const recId = Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      evts.unshift({ id: recId, type: 'recovered', room, platform, cin: '', cout: '', ts: Date.now(), read: false });
      await sendPushToAll(env, { title: `✅ ${room} 다시 연결됨`, body: `${platform} iCal 연결이 복구됐어요`, room });
    }
    if (evts.length > 50) evts.splice(50);
    await env.PUSH_KV.put('events', JSON.stringify(evts));
  }

  return { synced: rooms.length, time: new Date().toISOString() };
}

// ── 피드 끊김 버팀 (feed-hold) — 2026-11-13 ───────────────────────────────
// 왜: 트립닷컴 피드는 하루 5~14번, 5분씩 **정상 응답인데 예약 0개**인 빈 달력을 보낸다.
//     연결 오류(null)는 위에서 이전 값을 지키지만, 빈 달력은 '전부 취소'로 믿고 그대로 대입했다
//     → 그 5분 동안 /ical 내보내기에서 트립 막힘이 빠짐 → 에어비앤비가 그때 가져가면 날짜가 열림.
//     2026-11-13 601호: 트립 11/12~11/18 위에 에어비앤비 11/14~11/20 이 21:10 에 들어와 오버부킹.
//     10/24~11/13 601호만 열린 틈 165번·857분 (#40).
// 규칙: **막힘은 바로, 풀림은 사장님이 확인한 뒤.**
//   - 앞으로의 밤(오늘 밤 포함)이 직전보다 하나라도 풀리면 → 직전 목록을 그대로 유지 (+ 새로 생긴 막힘은 바로 얹음)
//   - 1시간 안에 돌아오면 끊김이었다 → 조용히 끝 (실측 끊김은 전부 16분 안)
//   - 1시간이 지나도 빠져 있으면 → **계속 막은 채로** 사장님께 푸시 · 예약앱 🔔 '풀기' 를 눌러야 연다 (사장님 2026-11-13)
//     확인한 밤 목록이 전부 포함될 때만 연다. 기다리는 동안 다른 밤이 더 빠지면 다시 묻는다
//   - 예외: 180일보다 먼 밤만 빠진 건 1시간 뒤 그냥 연다 (부킹이 매일 1년 뒤 판매기간 맨 앞 하룻밤을 연다)
//   - 지난 밤만 빠지는 건(자정 앞잘림·07시 당일잠금 해제) 풀림이 아니다 → 그대로 통과
// 대가: 진짜 취소도 사장님이 풀 때까지 다른 채널에서 막혀 있다 — 오버부킹 나는 쪽으로는 틀리지 않는다
// ⛔ 아카이브·알림 기억표·원본 진단(fix 없는 /?url=)에는 받은 그대로 쓴다. 버팀본은 synced_bookings 에만
// 적용 채널: 트립·부킹·리브 (사장님 2026-11-13 — 에어비앤비끼리는 문제 없고, 다른 채널과 엇갈릴 때 생기는 문제).
//   에어비앤비는 넣지 않는다. 시간·채널을 바꾸려면 사장님 승인
//   부킹은 매일 판매 기간 맨 앞 하룻밤(1년 뒤)이 열린다 → 그 밤만 1시간 늦게 열림. 무해
const HOLD_PLATFORMS = ['tr', 'bk', 'lv'];
const HOLD_MS = 1 * 3600 * 1000;

// st: 직전 상태 { m:{밤:처음 빠진 시각}, q:[이미 물어본 밤] }  — 1시간 타이머는 **밤마다** 따로 잰다
//     (하나가 확인을 기다리는 동안 5분 끊김이 와도 다시 묻지 않게. 옛 숫자형·{s} 형도 받는다)
// ok: 사장님 확인 { ts, n:[밤] } — 확인한 밤만 연다
function holdFeed(prevOut, fresh, st, now, today, ok) {
  const dn = (y, m, d) => Math.round(Date.UTC(y, m, d) / 86400000);
  const todayN = dn(today.y, today.m, today.d);
  const nightsOf = b => {
    const out = [], s = dn(b.cinY, b.cinM, b.cinD), e = dn(b.coutY, b.coutM, b.coutD);
    for (let n = s; n < e && out.length < 800; n++) out.push(n);
    return out;
  };
  const freshNights = new Set(fresh.flatMap(nightsOf));
  // 이미 사장님께 물어본 밤 중 피드에 다시 나타난 것 → '신호 돌아옴' 알림용 (확인 안 해도 된다)
  const askedBefore = (st && (st.q || (st.a && st.n))) || [];
  const recovered = askedBefore.filter(n => n >= todayN && freshNights.has(n));
  const opened = [...new Set(prevOut.flatMap(nightsOf))].filter(n => n >= todayN && !freshNights.has(n)).sort((a, b) => a - b);
  if (!opened.length) return { out: fresh, st: null, recovered, waitNights: [] };
  const legacyS = typeof st === 'number' ? st : (st && typeof st.s === 'number' ? st.s : null);
  const pm = (st && st.m) || {};
  const asked = new Set((st && st.q) || (st && st.a && st.n) || []);
  const okSet = new Set((ok && ok.n) || []);
  const m = {};
  for (const n of opened) { const v = pm[n] ?? legacyS ?? now; m[n] = v <= now ? v : now; }
  const due  = opened.filter(n => now - m[n] >= HOLD_MS);
  const near = n => n < todayN + ALARM_REL_DAYS;
  // 열어도 되는 밤: 1시간 지난 먼 밤(부킹 판매기간 롤링) · 사장님이 확인한 밤
  const releasable = n => (now - m[n] >= HOLD_MS && !near(n)) || okSet.has(n);
  if (opened.every(releasable)) return { out: fresh, st: null, confirmed: opened.filter(n => okSet.has(n)), recovered, waitNights: [] };
  const prevNights = new Set(prevOut.flatMap(nightsOf));
  const held = [...prevOut, ...fresh.filter(b => nightsOf(b).some(n => !prevNights.has(n)))];
  const waiting = due.filter(n => near(n) && !okSet.has(n));          // 1시간 넘게 빠져 있고 확인 안 된 밤
  const fresh_q = waiting.filter(n => !asked.has(n));
  const q = [...new Set([...asked].filter(n => opened.includes(n)).concat(waiting))].sort((a, b) => a - b);
  return {
    out: held, st: { m, q },
    ask: fresh_q.length > 0, askNights: fresh_q, waitNights: waiting, recovered,
    whole: !fresh.some(b => nightsOf(b).some(n => n >= todayN)),
  };
}

// ── 이상 알림 (alarms) — 2026-11-13 ──────────────────────────────────────
// 왜: 601호 오버부킹이 21:10 에 생겼는데 사장님은 21:54 화면을 보고서야 알았다. 무방비 상태가 조용히 지나가면 안 된다.
// 사장님 결정: "이상되는 건 알람이 오게" — 폰 푸시로만 보낸다.
// ⛔ 알림 목록(events)에는 넣지 않는다 — 예약앱이 모르는 종류는 '취소'로 그린다. 앱을 고칠 때 같이 넣을 것
// ⛔ 같은 일로 두 번 보내지 않는다 — 상태는 KV alarm_state 에, 바뀔 때만 쓴다
// 종류:
//   ① overbook  앞 120일 안에 한 방·한 밤을 두 채널이 막고 있음 (에어비앤비 블락·수동 블락 제외). 새로 생긴 밤만
//   ② ask       트립·부킹·리브가 앞날 막힘을 1시간 넘게 뺀 채로 옴 → 막은 채로 확인 요청 (통째로 비었으면 '끊김 의심')
//   ③ sync      5분 동기화가 연속 실패 (scheduled 에서)
//   ④ ical      에어비앤비 등이 모르는 방 이름으로 달력을 가져감 → 그 채널은 빈 달력을 받고 있다
//   ⑤ back      ② 로 물어본 밤이 피드에 돌아옴 → '확인 안 해도 돼요' (남은 밤은 계속 막고 같이 알림)
const OB_DAYS = 120;
const ALARM_REL_DAYS = 180;   // 이보다 먼 밤이 풀린 건 알리지 않는다 (부킹 판매기간 맨 앞 하룻밤이 매일 열림)
const CH_NAME = { ab: '에어비앤비', bk: '부킹', tr: '트립', lv: '리브' };
const nightLabel = n => { const d = new Date(n * 86400000); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
function nightRanges(nights) {   // [n…] → "11/15~11/17, 12/2"
  const out = []; let s = null, p = null;
  for (const n of [...nights].sort((a, b) => a - b)) {
    if (s === null) { s = p = n; continue; }
    if (n === p + 1) { p = n; continue; }
    out.push(s === p ? nightLabel(s) : `${nightLabel(s)}~${nightLabel(p)}`); s = p = n;
  }
  if (s !== null) out.push(s === p ? nightLabel(s) : `${nightLabel(s)}~${nightLabel(p)}`);
  return out.join(', ');
}

// 한 방에서 같은 밤을 두 채널 이상이 막고 있는 밤들. { room: { night: [ch...] } }
function findOverbookings(synced, today, days = OB_DAYS) {
  const dn = (y, m, d) => Math.round(Date.UTC(y, m, d) / 86400000);
  const t0 = dn(today.y, today.m, today.d), t1 = t0 + days;
  const res = {};
  for (const [room, data] of Object.entries(synced || {})) {
    const by = {};
    for (const ch of ['ab', 'bk', 'tr', 'lv']) {
      for (const b of (data && data[ch]) || []) {
        if (ch === 'ab' && (b.summary || '').toLowerCase().includes('not available')) continue;   // 에어비앤비 블락은 예약 아님
        const s = Math.max(dn(b.cinY, b.cinM, b.cinD), t0), e = Math.min(dn(b.coutY, b.coutM, b.coutD), t1);
        for (let n = s; n < e; n++) (by[n] = by[n] || new Set()).add(ch);
      }
    }
    for (const [n, set] of Object.entries(by)) if (set.size >= 2) (res[room] = res[room] || {})[n] = [...set];
  }
  return res;
}

async function sendAlarms(env, queue, synced) {
  const raw = await env.HANA_KV.get('alarm_state');
  let st; try { st = JSON.parse(raw || '{}') || {}; } catch (e) { st = {}; }
  st.ob = st.ob || {};
  const msgs = [];
  const today = todayKST();
  const tN = Math.round(Date.UTC(today.y, today.m, today.d) / 86400000);

  // ① 겹침 — 새로 생긴 밤만 알린다. 풀린 밤은 상태에서 지운다 (다시 생기면 다시 알림)
  const ob = findOverbookings(synced, today);
  const nextOb = {};
  for (const [room, nights] of Object.entries(ob)) {
    const known = new Set(st.ob[room] || []);
    const fresh = Object.keys(nights).map(Number).filter(n => !known.has(n));
    nextOb[room] = Object.keys(nights).map(Number).sort((a, b) => a - b);
    if (fresh.length) {
      const chs = [...new Set(fresh.flatMap(n => nights[n]))].map(c => CH_NAME[c] || c).join('+');
      msgs.push({ title: `🚨 ${room} 오버부킹`, body: `${nightRanges(fresh)} 밤이 겹쳐요 (${chs}). 지금 확인하세요`, room });
    }
  }
  st.ob = nextOb;

  // ② 1시간이 지나도 막힘이 빠져 있음 → 막은 채로 확인 요청
  for (const a of queue || []) {
    if (a.kind !== 'ask') continue;
    const ch = CH_NAME[a.ch] || a.ch;
    msgs.push(a.whole
      ? { title: `🔒 ${a.room} ${ch} 달력이 1시간째 비어 있어요`, body: `끊김일 수 있어 ${nightRanges(a.nights)} 은 계속 막아 둡니다. ${ch}에서 손님을 확인하고 예약앱 🔔 에서 풀어 주세요`, room: a.room }
      : { title: `🔒 ${a.room} ${ch} 막힘이 빠졌어요`, body: `${nightRanges(a.nights)} — 확인 전까지 다른 채널에서 계속 막아 둡니다. 취소가 맞으면 예약앱 🔔 에서 풀어 주세요`, room: a.room });
  }

  // ③ 확인 기다리던 밤이 피드에 돌아옴 — 알아서 정리됐다고 알린다 (남은 밤이 있으면 그건 계속 막아 둠)
  for (const a of queue || []) {
    if (a.kind !== 'back') continue;
    const ch = CH_NAME[a.ch] || a.ch;
    msgs.push(a.still && a.still.length
      ? { title: `↩️ ${a.room} ${ch} 신호가 돌아왔어요`, body: `${nightRanges(a.nights)} 은 예약 그대로예요. 다만 ${nightRanges(a.still)} 은 여전히 없어 계속 막아 둡니다 — 확인 후 풀어 주세요`, room: a.room }
      : { title: `✅ ${a.room} ${ch} 신호가 돌아왔어요`, body: `${nightRanges(a.nights)} 예약 그대로예요. 확인 안 하셔도 돼요`, room: a.room });
  }

  for (const m of msgs) await sendPushToAll(env, m);
  const next = JSON.stringify(st);
  if (next !== (raw || '{}')) await env.HANA_KV.put('alarm_state', next);
  return msgs;
}

// ③ 동기화 연속 실패 — 3번째(15분)·이후 3시간마다, 복구되면 한 번
async function noteSyncResult(env, ok, err) {
  const raw = await env.PUSH_KV.get('sync_fail');
  if (ok) {
    if (raw !== null) {
      await env.PUSH_KV.delete('sync_fail');
      if (+raw >= 3) await sendPushToAll(env, { title: '✅ 동기화 다시 됨', body: '예약 동기화가 복구됐어요. 멈춘 동안 들어온 예약을 확인하세요' });
    }
    return;
  }
  const n = (+raw || 0) + 1;
  await env.PUSH_KV.put('sync_fail', String(n));
  if (n === 3 || (n > 3 && (n - 3) % 36 === 0)) {
    await sendPushToAll(env, { title: '🚨 예약 동기화가 멈췄어요', body: `${n * 5}분째 실패 중 — 새 예약이 다른 채널로 안 넘어가요. 확정할 때 채널마다 직접 닫으세요 (${String(err || '').slice(0, 60)})` });
  }
}

// ④ 모르는 방 이름으로 달력을 가져감 — 이름별 하루 한 번, 하루 최대 5개
async function noteUnknownIcal(env, roomName, target) {
  const today = todayKST(), day = ymdStr(today.y, today.m, today.d);
  const raw = await env.HANA_KV.get('ical_unknown');
  let st; try { st = JSON.parse(raw || '{}') || {}; } catch (e) { st = {}; }
  if (st.day !== day) st = { day, names: {} };
  const key = `${roomName}${target ? '/' + target : ''}`.slice(0, 60);
  if (st.names[key] || Object.keys(st.names).length >= 5) return;
  st.names[key] = 1;
  await env.HANA_KV.put('ical_unknown', JSON.stringify(st));
  await sendPushToAll(env, { title: '⚠️ 빈 달력을 가져간 곳이 있어요', body: `'${key}' 라는 방 이름으로 달력을 가져갔는데 그런 방이 없어요. 호실 이름을 바꿨다면 채널에 등록된 달력 주소도 바꿔야 해요` });
}

// ── 피드 변화 기록 (feed_changes) — 2026-09-22 ────────────────────────────
// 왜: '무엇이 사라졌는지'를 매 5분 계산해놓고 버려 왔다 (syncAllRooms 의 cancelled — 쓰는 데가 없다).
//     예약에 이름표가 없어 생기는 사고(#29·#31·#32)의 해법은 전부 '언제 무엇이 바뀌었나'인데,
//     그 기록이 어디에도 안 남는다. 알림 로그(events)로는 대체 불가 — 50개 상한이라 11일치뿐이고,
//     'not available' 필터 때문에 부킹닷컴은 통째로 빠지며, 사라짐은 아예 안 적는다.
//     실측(2026-09-22): 603호 9/15 예약이 16:40→9/21, 16:50→9/22, 19:05→9/20 으로 바뀌었는데
//     이 이력이 남은 곳은 곧 밀려날 알림 로그 하나뿐이었다.
// ⛔ 사용자 알림(events)에는 넣지 않는다 — 정상 퇴실도 피드에서 사라지므로 전부 '취소'로 오인된다.
//    여긴 화면에 안 나오는 관측 기록이다. 푸시·배지·달력 영향 0.
// ⛔ 변화가 있을 때만 KV 에 쓴다 (KV write 한도 원칙). 조용한 tick 은 읽지도 않는다.
// 재료는 synced_bookings 전후 비교뿐 — 아카이브·원장·경계·내보내기를 건드리지 않는다.
const FEED_LOG_MAX  = 3000;   // 줄 수 상한
const FEED_LOG_DAYS = 120;    // 보관 기간

// 동기화 전후의 피드 모양을 견줘 나타남(in)·사라짐(out)을 뽑는다. 네 채널 전부.
// ⚠ 새 목록에 있는 호실만 본다 — 호실을 지웠을 때 그 방 예약이 통째로 'out' 으로 쏟아지는 걸 막는다.
// ⚠ 피드 수신이 실패한 채널은 syncAllRooms 가 이전 값을 그대로 물려주므로 여기서 차이가 안 난다
//    (= 연결 오류를 '사라짐'으로 잘못 적지 않는다).
function diffFeedShapes(prevSynced, nextSynced, ts) {
  const out = [];
  const sig = b => `${b.cinY}_${b.cinM}_${b.cinD}_${b.coutY}_${b.coutM}_${b.coutD}`;
  const ymd = (y, m, d) => `${y}${String(m + 1).padStart(2, '0')}${String(d).padStart(2, '0')}`;
  const row = (room, ch, kind, b) => ({
    ts, room, ch, kind,
    cin:  ymd(b.cinY, b.cinM, b.cinD),
    cout: ymd(b.coutY, b.coutM, b.coutD),
    sum:  b.summary || '',
    ...(b.uid ? { uid: b.uid } : {}),   // 에어비앤비 예약 번호 — 날짜 변경 때 같은 번호인지 확인용
  });
  for (const room of Object.keys(nextSynced || {})) {
    for (const ch of ['ab', 'bk', 'tr', 'lv']) {
      const before = ((prevSynced || {})[room] || {})[ch] || [];
      const after  = ((nextSynced || {})[room] || {})[ch] || [];
      const bSet = new Set(before.map(sig));
      const aSet = new Set(after.map(sig));
      for (const b of after)  if (!bSet.has(sig(b))) out.push(row(room, ch, 'in',  b));
      for (const b of before) if (!aSet.has(sig(b))) out.push(row(room, ch, 'out', b));
    }
  }
  return out;
}

// 변화를 기록 앞에 얹고 오래된 줄을 덜어낸다. 호출부에서 예외를 삼킨다.
async function appendFeedChanges(env, changes) {
  if (!changes.length) return 0;
  let log = [];
  try { log = JSON.parse(await env.HANA_KV.get('feed_changes') || '[]'); } catch (e) { log = []; }
  if (!Array.isArray(log)) log = [];
  const floor = Date.now() - FEED_LOG_DAYS * 86400000;
  log = [...changes, ...log].filter(e => e && e.ts >= floor).slice(0, FEED_LOG_MAX);
  await env.HANA_KV.put('feed_changes', JSON.stringify(log));
  return changes.length;
}

async function saveEvent(env, event) {
  const raw = await env.PUSH_KV.get('events');
  const events = raw ? JSON.parse(raw) : [];
  event.id = Date.now() + '_' + Math.random().toString(36).slice(2,7);
  event.read = false;
  events.unshift(event);
  // 최대 50개 유지
  if (events.length > 50) events.splice(50);
  await env.PUSH_KV.put('events', JSON.stringify(events));
}

async function sendPushToAll(env, data) {
  const keys = await env.PUSH_KV.list({ prefix: 'sub_' });
  let sent = 0;
  for (const k of keys.keys) {
    const subJson = await env.PUSH_KV.get(k.name);
    if (!subJson) continue;
    try {
      const status = await sendWebPush(env, JSON.parse(subJson), data);
      if (status === 410 || status === 404 || status === 401 || status === 403) await env.PUSH_KV.delete(k.name);   // 403 = 다른 도장으로 만든 옛 구독
      else sent++;
    } catch(e) {}
  }
  return sent;
}

async function fetchAndParseIcal(url, platform) {
  try {
    const resp = await fetch(url.replace(/^webcal:\/\//i, 'https://'), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!resp.ok) return null;
    const text = await resp.text();
    // 달력이 아닌 응답(점검·로그인 화면 등)은 '예약 0개'가 아니라 연결 오류다 → 이전 값 유지 (#40)
    if (!/BEGIN:VCALENDAR/i.test(text)) return null;
    return parseIcal(text, platform);
  } catch { return null; }
}

// 청소앱용 에어비앤비 피드 (airbnb-auto-pw, 2026-10-18)
// 비밀번호는 호스트와 손님만 안다 — 청소 인력에게는 **체크인·체크아웃 당일**분만 보낸다.
// 오늘(KST)이 입실일도 퇴실일도 아닌 예약은 DESCRIPTION 줄을 통째로 지운다.
//   전화 줄만 골라 지우지 않는 이유: 에어비앤비가 문구를 바꾸면 번호가 그대로 새어 나간다.
//   청소앱은 DESCRIPTION 을 달력에 쓰지 않는다 (SUMMARY·DTSTART·DTEND 만) → 표시 무영향
// ⛔ 실패하면 설명 줄을 **전부** 지운 판을 준다. 원본으로 물러서지 않는다
// ⛔ fix 없는 /?url= 는 원본 그대로 — 진단(원본 대조)용
function maskAbPhones(text) {
  const flat = text.replace(/\r?\n[ \t]/g, '');
  try {
    const t = todayKST(), today = ymdStr(t.y, t.m, t.d);
    return flat.replace(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g, ev => {
      const s = (ev.match(/DTSTART(?:;[^:]*)?:(\d{8})/) || [])[1];
      const e = (ev.match(/DTEND(?:;[^:]*)?:(\d{8})/)   || [])[1];
      if (s === today || e === today) return ev;
      return ev.replace(/^DESCRIPTION[;:][^\r\n]*\r?\n/m, '');
    });
  } catch (e) {
    return flat.replace(/^DESCRIPTION[;:][^\r\n]*\r?\n/gm, '');
  }
}

function parseIcal(text, platform) {
  const bookings = [];
  const events = text.split('BEGIN:VEVENT');
  for (let i = 1; i < events.length; i++) {
    const block = events[i];
    const dtstart = (block.match(/DTSTART(?:;[^:]*)?:(\d{8})/) || [])[1];
    const dtend   = (block.match(/DTEND(?:;[^:]*)?:(\d{8})/)   || [])[1];
    const summary = (block.match(/SUMMARY:(.+)/)                || [])[1]?.trim() || '';
    if (!dtstart || !dtend) continue;
    const pd = d => ({ y: +d.slice(0,4), m: +d.slice(4,6)-1, d: +d.slice(6,8) });
    let cin = pd(dtstart), cout = pd(dtend);
    // 에어비앤비 "Not Available"은 DTEND가 체크아웃 다음날로 옴 → 하루 빼서 실제 체크아웃일로 저장
    if (platform === 'airbnb' && summary.toLowerCase().includes('not available')) {
      const coutDate = new Date(cout.y, cout.m, cout.d);
      coutDate.setDate(coutDate.getDate() - 1);
      cout = { y: coutDate.getFullYear(), m: coutDate.getMonth(), d: coutDate.getDate() };
    }
    if (platform !== 'booking' && platform !== 'airbnb' && summary.toLowerCase().includes('not available')) continue;
    if (platform === 'airbnb' && summary === 'Reserved') {
      const desc = (block.match(/DESCRIPTION:(.+)/) || [])[1] || '';
      if (!desc.includes('airbnb.com/hosting/reservations')) continue;
    }
    const oneYearAgo = new Date(); oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1); oneYearAgo.setHours(0,0,0,0);
    const coutDate = new Date(cout.y, cout.m, cout.d);
    if (coutDate < oneYearAgo) continue;
    const bk = { cinY: cin.y, cinM: cin.m, cinD: cin.d, coutY: cout.y, coutM: cout.m, coutD: cout.d, platform, summary };
    // 에어비앤비만 예약 번호를 싣는다 — 메모가 날짜 변경을 따라가는 데 쓴다 (memo-indicator).
    // ⛔ 부킹은 UID 를 매일 새로 발급한다는 보고가 있다 → 실으면 매일 KV 쓰기. 싣지 않는다
    if (platform === 'airbnb') {
      const flat = block.replace(/\r?\n[ \t]/g, '');
      const uid = (flat.match(/UID:([^\r\n]+)/) || [])[1]?.trim();
      if (uid) bk.uid = uid;
      // 손님 전화 끝 4자리 = 도어락 비밀번호 (airbnb-auto-pw). 예약앱이 손 입력이 없을 때 보여준다.
      // ⛔ 아카이브·알림 기억표에는 넣지 않는다 (uid 와 같이 뺀다). 숫자 4개가 아니면 싣지 않는다
      const ph = summary === 'Reserved' && (flat.match(/Phone Number \(Last 4 Digits\):\s*(\d{4})(?!\d)/) || [])[1];
      if (ph) bk.ph = ph;
    }
    bookings.push(bk);
  }
  return bookings;
}

// 부킹닷컴·트립닷컴은 실제 예약과 '판매 미오픈 기간'의 제목이 완전히 같다
// (bk: 둘 다 "CLOSED - Not available" / tr: 둘 다 "RoomStatus Fully booked").
// 두 채널은 오늘부터 6개월까지만 판매를 열어두므로, 그 범위 밖에서 끝나는 항목은
// 실제 예약일 수 없다 = 전부 미오픈 기간. 체크인이 아니라 체크아웃으로 재야 한다.
// (402호 트립 2027-01-01~06-15처럼 경계 안쪽에서 시작해 한참 뒤까지 뻗는 꼬리가 있음)
// ⚠ 채널 쪽 판매 오픈 기간을 6개월로 정리한 뒤 켤 것. 기준선이 실제보다 짧으면 진짜 예약이 안 나가 오버부킹.
const HORIZON_ENABLED  = false;
const OPEN_MONTHS_BK_TR = 6;
const GRACE_DAYS        = 7;   // 채널이 월말 단위로 끊는 등 미세하게 더 열어줄 여지

// 채널 전용 내보내기 주소 (/ical/<호실>/<키>). 그 채널 자기 예약만 빼고 내보낸다.
const EXPORT_TARGETS = ['ab', 'bk', 'tr', 'lv'];

const dayMs = (y, m, d) => Date.UTC(y, m, d);

// 워커는 UTC로 도는데 숙소는 한국 → 9시간 보정해서 '한국 기준 오늘'을 구한다
function todayKST() {
  const n = new Date(Date.now() + 9 * 3600 * 1000);
  return { y: n.getUTCFullYear(), m: n.getUTCMonth(), d: n.getUTCDate() };
}

// ══════════════════════════════════════════════════════════════════════════
// 트립 당일잠금 걷어내기 (trip-daylock)
// ══════════════════════════════════════════════════════════════════════════
// 왜: 트립 자동 규칙 '전략 제어 – 당일 객실 마감'이 매일 KST 17:59:59에 그날을 만실로 바꾸고
//     다음날 07:00에 되돌린다 (05-known-issues #28). 트립 iCal은 손님 밤과 잠긴 밤을 똑같이
//     'RoomStatus Fully booked'로 내보내고, 날짜가 맞닿으면 한 덩어리 VEVENT로 합쳐 보낸다.
//     → 입실이 하루 당겨지거나(402호 9/1) 퇴실이 하루 밀려(#28) 보인다.
//     파일 내용으로는 진짜 예약과 구분할 수 없다. 그래서 '시각'으로 가른다.
// 자물쇠 2개, 둘 다 맞을 때만 걷어낸다:
//   ① 안전창(07:30~17:30) 마지막 관측에 그 밤이 비어 있었다  → 손님이면 낮에도 막혀 있었을 것
//   ② 18:00 이후(자정 전)에 그 밤이 막혔다                   → 자동 규칙의 지문 (실측 18:00:57~18:01:01)
//      원래 18:00~18:10 '처음 등장'이었으나 피드 끊김에 놓쳐 넓혔다 (2026-10-26, 402호 유령 1박)
// 하나라도 어긋나면 원본 그대로 둔다. 헷갈리면 무조건 막는 쪽 = 오버부킹이 나는 방향으로 안 틀린다.
// 상세: docs/features/trip-daylock.md
const SAFE_FROM_MIN = 7 * 60 + 30;    // KST 07:30 — 안전창 시작
const SAFE_TO_MIN   = 17 * 60 + 30;   // KST 17:30 — 안전창 끝 (17:59:59 잠금 전)
const LOCK_FROM_MIN = 18 * 60;        // KST 18:00 — 자물쇠 ②
const LOCK_TO_MIN   = 18 * 60 + 10;   // KST 18:10 — 크론 지연 여유

const ymdStr = (y, m, d) => `${y}${String(m + 1).padStart(2, '0')}${String(d).padStart(2, '0')}`;
const ymdMs  = s => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));

// todayKST + 자정부터 지난 분
function kstNow() {
  const n = new Date(Date.now() + 9 * 3600 * 1000);
  return {
    y: n.getUTCFullYear(), m: n.getUTCMonth(), d: n.getUTCDate(),
    min: n.getUTCHours() * 60 + n.getUTCMinutes(),
  };
}

// 밤 [ms, ms+1일) 이 조각에 덮이는가. cout는 exclusive이므로 cin <= ms < cout.
const coversNight = (segs, ms) => (segs || []).some(b =>
  dayMs(b.cinY, b.cinM, b.cinD) <= ms && ms < dayMs(b.coutY, b.coutM, b.coutD));

// 그 밤 하나만 빼고 앞뒤 조각을 남긴다. 빈 조각은 버린다.
//   [9/1,9/11) − 9/1밤  = [9/2,9/11)                입실 쪽
//   [8/10,8/13) − 8/12밤 = [8/10,8/12)               퇴실 쪽
//   [8/10,8/15) − 8/12밤 = [8/10,8/12)+[8/13,8/15)   양쪽 (경계 복원)
//   [9/1,9/2)  − 9/1밤  = (사라짐)                   홀로
function subtractNight(segs, ms) {
  const next = ms + 86400000;
  const mk = (a, z, b) => {
    const A = new Date(a), Z = new Date(z);
    return {
      cinY: A.getUTCFullYear(), cinM: A.getUTCMonth(), cinD: A.getUTCDate(),
      coutY: Z.getUTCFullYear(), coutM: Z.getUTCMonth(), coutD: Z.getUTCDate(),
      platform: b.platform, summary: b.summary,
    };
  };
  const out = [];
  for (const b of segs || []) {
    const s = dayMs(b.cinY, b.cinM, b.cinD), e = dayMs(b.coutY, b.coutM, b.coutD);
    if (!(s <= ms && next <= e)) { out.push(b); continue; }   // 그 밤을 안 덮음 → 그대로
    if (s < ms)   out.push(mk(s, ms, b));
    if (next < e) out.push(mk(next, e, b));
  }
  return out;
}

// 매 sync 뒤 호출. 상태를 갱신하고 판정 결과를 돌려준다.
// ⚠ fake 는 '오늘'이 아니라 '잠긴 밤'을 기억한다. 잠금은 18:00에 생겨 다음날 07:00까지 살아 있어서,
//   '오늘' 기준으로 만들면 자정에 초기화돼 새벽 0~7시가 다시 틀린다 (사용자가 본 시각이 01:11이었다).
async function updateDaylock(env, synced) {
  const t = kstNow();
  const today = ymdStr(t.y, t.m, t.d);
  const raw = await env.HANA_KV.get('tr_daylock');
  let st; try { st = JSON.parse(raw || '{}'); } catch (e) { st = {}; }
  if (!st || typeof st !== 'object') st = {};
  st.seen = st.seen || {};
  st.fake = st.fake || {};
  if (st.day !== today) { st.day = today; st.seen = {}; }   // fake 는 이월한다 (자정 넘김)

  const inSafe = t.min >= SAFE_FROM_MIN && t.min <= SAFE_TO_MIN;
  const inLock = t.min >= LOCK_FROM_MIN;   // 18:00~자정. LOCK_TO_MIN 은 소급 청소(알림 도장)용
  const todayMs = dayMs(t.y, t.m, t.d);
  const oldest  = dayMs(t.y, t.m, t.d - 1);   // 잠긴 밤이 어제보다 오래되면 버린다

  for (const [room, data] of Object.entries(synced || {})) {
    const tr = (data && data.tr) || [];
    if (inSafe) {
      st.seen[room] = coversNight(tr, todayMs);   // 낮 관측 갱신
      delete st.fake[room];                       // 낮에는 잠금이 없다
      continue;
    }
    // 이미 판정된 건: 그 밤이 지날 때까지 유지한다 (다음 날 07:30 안전창이 지운다).
    // ⚠ 피드에서 사라졌다고 지우지 않는다 — 트립 피드는 하루에도 여러 번 5~15분씩 통째로 빈다
    //   (9/22~10/26 실측: 사라졌다 돌아온 406회 중 403회가 16분 안에 복귀).
    //   옛날엔 그때 지웠다가, 다시 나타난 걸 진짜로 오인해 장부에 적었다
    //   → 402호 10/25 밤이 10/26 아침 '1박 오늘 퇴실' 유령으로 떴다.
    // 유지해도 되는 이유: 18시 이후엔 트립이 그날 밤 판매를 막는다. 사장님이 손으로 풀지 않는 한
    //   그 밤에 트립 진짜 예약이 들어올 길이 없다 (사용자 확인 2026-10-26 — 손으로 풀지 않음).
    const f = st.fake[room];
    if (f) {
      if (ymdMs(f.night) < oldest) delete st.fake[room];
      continue;
    }
    // 자물쇠 ① 안전창에 비어 있었다  +  ② 18:00 이후(자정 전) 그날 밤이 막혔다
    // ②는 원래 '18:00~18:10 차례에 처음 나타남'이었다. 그 10분에 피드가 비어 있으면 놓쳤다.
    // 자정이 지나면 seen 이 초기화돼(undefined) 새 판정은 안 생긴다 — 새벽 예약은 진짜로 둔다.
    if (st.seen[room] === false && inLock && coversNight(tr, todayMs)) {
      st.fake[room] = { night: today, min: t.min };
    }
  }

  const next = JSON.stringify(st);
  if (next !== (raw || '')) await env.HANA_KV.put('tr_daylock', next);   // 내용 바뀔 때만 write
  return st;
}

// 판정 결과를 호실별 예약 묶음에 적용한다. tr 만 건드린다.
function applyDaylock(rooms, st) {
  if (!st || !st.fake || !Object.keys(st.fake).length) return rooms;
  const out = {};
  for (const [room, data] of Object.entries(rooms || {})) {
    const f = st.fake[room];
    out[room] = (f && data && data.tr)
      ? { ...data, tr: subtractNight(data.tr, ymdMs(f.night)) }
      : data;
  }
  return out;
}

// 읽기 경로(/bookings, /?url=&fix=tr)용 — KV에서 판정을 읽기만 한다. 쓰지 않는다.
async function readDaylock(env) {
  try { return JSON.parse(await env.HANA_KV.get('tr_daylock') || '{}'); } catch (e) { return {}; }
}

// ══════════════════════════════════════════════════════════════════════════
// 앞잘림 되돌리기 (untrim)
// ══════════════════════════════════════════════════════════════════════════
// 왜: 부킹닷컴·트립닷컴은 iCal 로 '예약'이 아니라 '지금부터 못 파는 날'을 보낸다.
//     제목이 그 차이를 그대로 말한다 — 부킹 'CLOSED - Not available' / 트립 'RoomStatus Fully booked'
//     (재고 표현) vs 에어비앤비 'Reserved' (예약 표현).
//     그래서 두 채널은 투숙 중인 손님이라도 지나간 밤을 목록에서 빼버린다.
//     실측 2026-09-04: 601호 부킹 9/3~9/5 예약이 피드엔 9/4~9/5
//                      402호 트립 9/2~9/11 예약이 피드엔 9/3~9/11
//                      501호 에어비앤비 8/26 입실은 9일째 8/26 그대로 (안 자름)
//     앱은 '막힘이 시작하는 칸'을 체크인으로 읽는다 → **어제 들어온 손님이 오늘 또 체크인으로 보인다.**
// 무엇: 아카이브(매일 받아 적어둔 기록)에 '끝 날짜가 같고 시작만 더 이른' 조각이 있으면 시작일을 되돌린다.
// 안전한 이유:
//   - 되살아나는 건 **지난 밤뿐** → 팔 수 있는 날이 안 바뀐다 → 오버부킹이 날 길이 없다
//   - exportIcal 은 synced_bookings 원본만 읽는다 → 내보내기 무영향. 이 교정은 화면 전용
//   - 취소된 예약은 피드에 아예 없어 짝지을 상대가 없다 → 유령 부활 없음 (05-known-issues #16)
//   - 조기 퇴실·연장은 cout 이 바뀌므로 짝이 안 맞는다 → 안 건드린다
//   - 시작일이 오늘·어제일 때만 본다 → 판매 오픈 기간 '꼬리'(402호 12/1→1/1 롤오버)는 자동 제외
// 상세: docs/features/untrim.md
const UNTRIM_PLATFORMS = ['bk', 'tr', 'lv'];   // 앞잘림이 실측된 채널만. ab 는 안 자른다
// lv: 2026-12-21 실측 — 401호 12/20~1/10 이 자정에 12/21~1/10 으로 잘려 '오늘 체크인'·비밀번호 서랍 어긋남

// ── 입실일 되살리기 재료: 어제 원장 (2026-09-23) ──────────────────────────
// 왜 수첩이 아니라 원장인가 — 실측:
//   수첩은 '끝날짜가 같은 줄'로 짝을 찾는다 → 투숙 중 연장·단축하면 짝이 사라진다.
//     · 연장 9/23→9/25 : 입실일이 2일 밀려 나옴
//     · 단축 9/25→9/24 : 복원 자체가 안 돼 **오늘 체크인**으로 보임 (3일째 손님인데)
//   원장은 '어제 이 방에 있던 손님'으로 찾는다 → 퇴실일이 어떻게 바뀌든 연결이 안 끊긴다.
// 원장에 어제 칸이 없으면 지금까지처럼 수첩(untrimSegs)으로 넘어간다 → 나빠지는 경우가 없다.
// ⛔ 내보내기(exportIcal)는 건드리지 않는다. 앞잘림은 지난 밤만 깎는데 지난 밤은 팔 수 없다 → 오버부킹 무관.
async function readPrevDayLedger(env, todayMs) {
  const prevMs = todayMs - DAY;
  const mk = msToMonthKey(prevMs), dayStr = msToYmd(prevMs);
  let month;
  try { month = JSON.parse(await env.HANA_KV.get('ledger_' + mk) || '{}'); } catch (e) { return {}; }
  const out = {};
  for (const [room, days] of Object.entries(month || {})) {
    const e = days && days[dayStr];
    if (e) out[room] = e;
  }
  return out;
}

// 어제 원장 조각 중 '어젯밤을 덮고 오늘 이후까지 이어지는' 것의 입실일. 없으면 null.
// ⚠ buildDaySegs 의 입실일 상속과 **같은 규칙**이다. 판정은 이 함수 한 곳에만 둔다 (#2).
// ⛔ 피드의 퇴실일과 비교하지 않는다 — 투숙 중 연장·단축에 연결이 끊기면 안 된다.
// ⛔ 어제 원장의 퇴실일이 '오늘'이면 잇지 않는다. '같은 손님의 당일 연장'과 '한 팀 나가고
//    새 팀 입실'은 날짜만으로 구분되지 않는다(실측 확인 — 두 경우의 입력이 완전히 같다).
//    잘못 이으면 그날 교대 청소가 일정에서 사라지므로 끊어 보는 쪽이 안전하다.
//    당일 연장은 수동 블락으로 잡는다 (사용자 결정 2026-09-23).
function ledgerCin(prevSegs, cinStr, todayStr, prevStr) {
  const p = (prevSegs || []).find(x =>
    x.cin <= prevStr && prevStr < x.cout && x.cout > todayStr && x.cin < cinStr);
  return p ? p.cin : null;
}

// 피드 조각들의 잘린 시작일을 어제 원장으로 되돌린다. 안 바뀌면 원본 배열 그대로.
function untrimByLedger(feed, prevSegs, todayMs) {
  if (!prevSegs || !prevSegs.length) return feed;
  const yesterdayMs = todayMs - DAY;
  const todayStr = msToYmd(todayMs), prevStr = msToYmd(yesterdayMs);
  let changed = false;
  const out = (feed || []).map(b => {
    const bs = dayMs(b.cinY, b.cinM, b.cinD);
    if (bs !== todayMs && bs !== yesterdayMs) return b;          // 잘림 자국이 아니다
    const cin = ledgerCin(prevSegs, ymdStr(b.cinY, b.cinM, b.cinD), todayStr, prevStr);
    if (!cin) return b;
    changed = true;
    return { ...b, cinY: +cin.slice(0, 4), cinM: +cin.slice(4, 6) - 1, cinD: +cin.slice(6, 8) };
  });
  return changed ? out : feed;
}

function untrimSegs(feed, arch, todayMs) {
  const yesterdayMs = todayMs - 86400000;
  let changed = false;
  const out = (feed || []).map(b => {
    const bs = dayMs(b.cinY, b.cinM, b.cinD), be = dayMs(b.coutY, b.coutM, b.coutD);
    if (bs !== todayMs && bs !== yesterdayMs) return b;      // 잘림 자국이 아니다
    let best = null;
    for (const a of arch || []) {
      if (dayMs(a.coutY, a.coutM, a.coutD) !== be) continue; // 끝 날짜가 같아야 같은 숙박
      const as = dayMs(a.cinY, a.cinM, a.cinD);
      if (as < bs && (best === null || as < best)) best = as;
    }
    if (best === null) return b;
    changed = true;
    const d = new Date(best);
    return { ...b, cinY: d.getUTCFullYear(), cinM: d.getUTCMonth(), cinD: d.getUTCDate() };
  });
  return changed ? out : feed;      // 안 바뀌었으면 원본 배열 그대로 (불필요한 복사 방지)
}

// 오늘 퇴실인 예약을 아카이브에서 되살린다.
// 왜: 채널이 '앞으로 못 파는 날'을 보내는데, 오늘 나가는 손님 때문에 막힐 날은 이제 없다
//     → 목록에서 **통째로** 사라진다 (601호 부킹 9/3~9/5, 2026-09-05 실측).
//     앱의 mergeArchiveIntoRooms 는 '퇴실 < 오늘'이라 하루 늦게 살아난다.
//     그 하루가 하필 **청소하는 날**이라, 같은 날 교대(아웃→인)가 화면에서 '인'만 보인다.
// 안전: 되살아나는 밤은 전부 지난 밤이고, 퇴실일은 cout-exclusive 라 안 막힌다 → 판매 무영향.
//       내일이면 앱이 어차피 같은 걸 복원한다 — 하루 앞당길 뿐 새 위험이 아니다.
// ⚠ 앞날 것은 절대 되살리지 않는다. 아카이브엔 취소분이 남아 있어 유령이 살아난다 (#16).
//
// ── 제외 조건 2개 (2026-09-21) ────────────────────────────────────────────
// 아카이브는 "한 번이라도 본 모든 모양"이 쌓이는 곳이라 옛 버전이 섞여 있다.
// 날짜 완전일치로만 "이미 있다"를 판정하니, 하루라도 줄어든 예약이 남남 취급돼 유령이 됐다.
//   601호 실측 — 진짜 ab 9/18~9/20 / 아카이브 9/18~9/21 (옛 버전) → 오늘(9/21) 주입됨
//   203호 실측 — 진짜 ab 9/19~9/21 / 아카이브 9/16~9/21 (옛 버전) → 오늘 주입됨
//   그 뒤 앱의 '포함 관계 정리'가 넓은 쪽(가짜)을 남기고 진짜를 지워 화면에서 진짜가 사라졌다.
//   2026-09-20 에는 진짜 ab 9/18~9/20 옆에 bk 9/17~9/20 · tr 9/9~9/20 이 같이 살아나
//   퇴실 도장이 한 칸에 3개 찍혔다 (두 조각 모두 원본 피드에는 이미 없음을 직접 받아 확인).
// (가) 그 방 어느 채널이든 겹치는 조각이 피드에 있으면 안 꺼낸다
//      — 한 방에 한 팀이다 (사용자 확인 2026-09-21). 채널이 달라도 같은 밤을 두 팀이 쓸 수 없으므로,
//        겹친다면 그 조각은 독립된 진짜 예약이 아니다 — 같은 숙박의 옛 버전이거나 채널 간 메아리다.
//        피드 쪽이 최신이다. 이 검사가 옛 '날짜 완전일치'를 대체한다 (같은 조각도 겹치므로).
//        ⚠ '같은 채널'로 좁히면 603호 사례를 놓친다 — bk 9/18~9/21(메아리)이 ab 9/15~9/20 과
//          채널을 가로질러 겹쳤다. 사용자 확인 결과 603호는 9/20 에 비었다 (퇴실 없음).
// (나) 그 방에 '오늘 퇴실'이 이미 표시돼 있으면 안 꺼낸다 (채널 무관)
//      — 이 규칙의 목적이 '퇴실 표시가 사라지는 것' 방지이므로, 이미 보이면 꺼낼 이유가 없다.
// ⚠ 같은 규칙이 청소앱 경로(fixIcalText ③)에도 있다. 판정은 shouldRestoreSeg 한 곳에만 둔다 (#2).
// 상세: docs/features/ghost-restore-guard.md

// 아카이브 조각 하나를 되살릴 것인가. 두 읽기 경로(/bookings, /?url=&fix=)가 같이 쓴다.
//   as, az        : 조각의 시작·끝 (ms)
//   roomSegs      : **그 방 네 채널 전부**의 [시작ms, 끝ms] 목록
//   checkoutShown : 그 방에 '오늘 퇴실'이 이미 표시돼 있는가 (채널 무관)
function shouldRestoreSeg(as, az, roomSegs, todayMs, checkoutShown) {
  if (az !== todayMs || as >= todayMs) return false;    // 오늘 퇴실 + 당일치기·꼬리 제외 (기존 조건)
  if (checkoutShown) return false;                      // (나)
  return !(roomSegs || []).some(([s, e]) => as < e && s < az);   // (가) 하룻밤이라도 겹치면 제외
}

// ⚠ roomSegs 를 **제자리에서 늘린다.** 되살린 조각끼리도 겹치지 않게 하려는 것이고,
//   호출부가 같은 배열을 네 채널에 걸쳐 넘기므로 채널을 가로지르는 누적도 이걸로 이뤄진다.
function restoreTodayCheckouts(feed, arch, todayMs, roomSegs, checkoutShown) {
  const add = [];
  for (const a of arch || []) {
    const as = dayMs(a.cinY, a.cinM, a.cinD), az = dayMs(a.coutY, a.coutM, a.coutD);
    if (!shouldRestoreSeg(as, az, roomSegs, todayMs, checkoutShown)) continue;
    roomSegs.push([as, az]);
    checkoutShown = true;
    add.push(a);
  }
  return add.length ? [...(feed || []), ...add] : feed;
}

// 읽기 경로 전용. synced_bookings 원본도 아카이브도 쓰지 않는다.
async function applyUntrim(env, rooms) {
  let arch;
  try { arch = JSON.parse(await env.HANA_KV.get('booking_archive') || '{}'); } catch (e) { return rooms; }
  const t = todayKST();
  const todayMs = dayMs(t.y, t.m, t.d);
  const prevLedger = await readPrevDayLedger(env, todayMs);
  const out = {};
  for (const [room, data] of Object.entries(rooms || {})) {
    const archR = arch[room] || {};
    // ① 시작일 되돌리기 — 앞잘림이 실측된 채널만 (에어비앤비는 안 자른다).
    //    되살리기 판단이 '그 방 전체'를 보므로, 네 채널을 먼저 다 펴 놓고 ②로 넘어간다.
    const fixed = {};
    for (const k of ['ab', 'bk', 'tr', 'lv']) {
      const feed = (data && data[k]) || [];
      // 입실일 되살리기 — ① 어제 원장 먼저, ② 원장에 없으면 수첩 (지금까지의 동작)
      fixed[k] = UNTRIM_PLATFORMS.includes(k)
        ? untrimSegs(untrimByLedger(feed, ((prevLedger[room] || {})[k]) || [], todayMs), archR[k], todayMs)
        : feed;
    }
    // ② 오늘 퇴실 되살리기 — 판단 재료는 그 방 네 채널 전부다 (한 방에 한 팀)
    const roomSegs = ['ab', 'bk', 'tr', 'lv'].flatMap(k =>
      fixed[k].map(b => [dayMs(b.cinY, b.cinM, b.cinD), dayMs(b.coutY, b.coutM, b.coutD)]));
    let checkoutShown = roomSegs.some(([, e]) => e === todayMs);
    // 순서는 ab → bk → tr → lv 그대로. 에어비앤비만 '예약'(Reserved)을 보내고
    // 나머지는 '재고 차단'이므로, 되살릴 자격은 에어비앤비가 먼저 갖는 게 맞다.
    // ⛔ 에어비앤비는 되살리지 않는다 (2026-10-04). 끝난 예약을 퇴실 이틀 뒤 09:00 에야 뺀다
    //    (feed_changes 실측 9건 전부) → 오늘 퇴실은 늘 피드에 있다. 피드에 없는데 수첩에만 있는
    //    에어비앤비 '오늘 퇴실'은 전부 유령이다 — 501호 9/28~10/2 (10/2), 401호 9/3~9/18 (#31).
    let next = data;
    for (const k of ['ab', 'bk', 'tr', 'lv']) {
      if (k === 'ab') continue;
      const feed = (data && data[k]) || [];
      const restored = restoreTodayCheckouts(fixed[k], archR[k], todayMs, roomSegs, checkoutShown);
      if (restored !== fixed[k]) { fixed[k] = restored; checkoutShown = true; }
      if (fixed[k] !== feed) next = { ...next, [k]: fixed[k] };
    }
    out[room] = next;
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════════
// 과거 확정 원장 (past-ledger) — 2026-09-19
// ══════════════════════════════════════════════════════════════════════════
// 왜: 채널은 지나간 예약을 피드에서 지운다(에어비앤비는 공식적으로 앞날만 내보낸다).
//     그래서 지난 달력을 그리려면 어딘가 적어둬야 하는데, 지금은 booking_archive 가 그 일을 한다.
//     아카이브는 '한 번이라도 본 모든 모양'이 쌓이는 곳이라 취소분·옛 버전·미오픈 꼬리가 섞여 있고,
//     어느 것이 사실인지 가릴 근거가 없다. 그걸 화면 보정에 쓰다가 401호에 없던 15박이 그려졌다(#31).
// 원장은 다르다 — **안전창에 '어제 하루'를 확정해 적고, 한 번 적은 날은 고치지 않는다.**
//   - 확정 시점에 피드가 아직 들고 있는 값을 적는다 → 나중에 추측으로 메울 일이 없다
//   - 취소는 확정 전에 피드에서 사라진다 → 애초에 안 들어온다 (#16)
//   - 트립·부킹이 투숙 중에 앞을 잘라도(#29) 그 밤은 이미 적혀 있다
// ⚠ 소급 채우기는 하지 않는다 (2026-09-19 사용자 결정) — 아카이브 오염을 원장에 영구히 굳히게 된다.
//   원장은 도입일부터 쌓이고, 그 이전 과거는 기존 경로(아카이브) 그대로 그린다.
// ⚠ 읽기 전용 소비자다. synced_bookings·booking_archive·tr_cuts 를 **쓰지 않는다.**
//   exportIcal 도 건드리지 않으므로 전 채널 내보내기 무영향.
// 저장: KV `ledger_YYYY-MM` = { 호실: { "YYYYMMDD": { ab:[{cin,cout}], bk:[], tr:[], lv:[] } } }
//       KV `ledger_state`   = { frozenThrough:"YYYYMMDD", updated:"ISO" }
// 상세: docs/features/DRAFT-past-ledger.md
const LEDGER_MAX_DAYS_PER_RUN = 7;    // 장기 미가동 후 폭주 방지
const LEDGER_MAX_MONTHS_READ  = 13;   // 조회 1회당 월 파일 상한

const DAY = 86400000;
const msToYmd = ms => { const d = new Date(ms); return ymdStr(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
const msToMonthKey = ms => { const d = new Date(ms); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };

// 원장에 담을 자격 — 아카이브 병합(syncAllRooms)의 필터와 같은 규칙을 쓴다.
//   ab: "not available"은 블락이라 제외 (블락은 manual_blocks·abBlocks 가 따로 다룬다)
//   bk: 실제 예약도 "CLOSED - Not available"로 오므로 전부 보존
//   tr·lv: 파서가 "not available"을 이미 걸렀고, 실제 예약은 제목이 빌 수 있다 → "closed"만 제외
function ledgerKeep(key, b) {
  const s = (b.summary || '').toLowerCase();
  if (key === 'ab') return !s.includes('not available');
  if (key === 'bk') return true;
  return s !== 'closed';
}

// 경계 적용 — 예약앱 applyCuts() 와 동일 규칙 (booking/index.html:943).
// 경계가 예약 한가운데(cin < 경계 < cout)일 때만 조각으로 치환. 양끝과 같으면 이미 나뉜 상태 → 무동작.
// ⚠ 예약앱·청소앱에 이은 세 번째 복제다. 규칙을 바꾸면 3곳 동시 수정 (05-known-issues #2)
function applyCutsForRoom(segs, cuts) {
  if (!cuts || !cuts.length) return segs || [];
  const out = [];
  for (const b of segs || []) {
    const bs = dayMs(b.cinY, b.cinM, b.cinD), be = dayMs(b.coutY, b.coutM, b.coutD);
    const inside = cuts.map(c => dayMs(c.y, c.m, c.d)).filter(t => t > bs && t < be).sort((a, z) => a - z);
    if (!inside.length) { out.push(b); continue; }
    const pts = [bs, ...inside, be];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = new Date(pts[i]), z = new Date(pts[i + 1]);
      out.push({
        cinY: a.getUTCFullYear(), cinM: a.getUTCMonth(), cinD: a.getUTCDate(),
        coutY: z.getUTCFullYear(), coutM: z.getUTCMonth(), coutD: z.getUTCDate(),
        platform: b.platform || 'trip', summary: b.summary || '',
      });
    }
  }
  return out;
}

// 그 날짜 칸에 걸친 조각을 호실×플랫폼별로 모은다.
// 걸침 판정은 `cin <= X <= cout` — cout 까지 포함해야 '체크아웃만 있는 날'을 잃지 않는다.
//
// ⛔ 재료에 booking_archive 를 쓰지 않는다.
//    아카이브엔 취소분·옛 버전·미오픈 꼬리가 섞여 있다(실측: 진짜 예약 8건이 더 넓은 조각에 먹혀
//    삭제돼 있고, 유령 63건이 퇴실일을 기다리고 있다). 보조 재료로 넣으면 그 오염이 원장에
//    **영구히** 굳는다. 401호 `9/3~9/18` 이 정확히 그 경로로 들어온다.
// 재료는 둘뿐 — **지금 피드** 와 **어제 원장**. 둘 다 확정된 사실이다.
//   ① 투숙 중·오늘 걸친 예약 → 피드에 있다
//   ② 어제 끝난 예약 → 채널이 이미 뺐지만 어제 원장에 적혀 있다 (cout == 오늘인 조각을 이어받는다)
//
// 입실일 고정 (#29) — 트립·부킹은 투숙 중에도 앞을 잘라 보낸다.
//   같은 방·같은 채널에 겹치는 예약은 존재할 수 없으므로, **어젯밤을 덮고 오늘까지 이어지는
//   어제 조각 = 같은 숙박**이다. 그 입실일을 물려받으면 매일 밀리는 일이 없다.
function buildDaySegs(dayMsVal, roomNames, synced, cuts, prevDay) {
  const dayStr = msToYmd(dayMsVal), prevStr = msToYmd(dayMsVal - DAY);
  const out = {};
  for (const name of roomNames) {
    const entry = {};
    for (const key of ['ab', 'bk', 'tr', 'lv']) {
      const covers = arr => (arr || []).filter(b =>
        dayMs(b.cinY, b.cinM, b.cinD) <= dayMsVal && dayMsVal <= dayMs(b.coutY, b.coutM, b.coutD));
      let picked = covers(((synced[name] || {})[key] || []).filter(b => ledgerKeep(key, b)));
      if (key === 'tr') {
        const mine = (cuts || []).filter(c => c.roomName === name && c.platform === 'tr');
        picked = covers(applyCutsForRoom(picked, mine));
      }
      const prevSegs = ((prevDay || {})[name] || {})[key] || [];
      const seen = new Set(), list = [];
      const add = (cin, cout) => {
        const uid = cin + '_' + cout;
        if (seen.has(uid)) return;
        seen.add(uid); list.push({ cin, cout });
      };
      for (const b of picked) {
        const cout = ymdStr(b.coutY, b.coutM, b.coutD);
        let cin = ymdStr(b.cinY, b.cinM, b.cinD);
        // 어젯밤(prevStr)을 덮고 오늘 이후까지 이어지는 어제 조각 = 같은 숙박 → 입실일 물려받기
        const same = prevSegs.find(p => p.cin <= prevStr && prevStr < p.cout && p.cout > dayStr && p.cin < cin);
        if (same) cin = same.cin;
        add(cin, cout);
      }
      // 어제까지 확정됐고 오늘 퇴실인 조각 — 채널이 목록에서 이미 뺐어도 체크아웃 표시를 잃지 않는다
      for (const p of prevSegs) {
        if (p.cout === dayStr && p.cin <= prevStr) add(p.cin, p.cout);
      }
      if (list.length) entry[key] = list;
    }
    if (Object.keys(entry).length) out[name] = entry;
  }
  return out;
}

// 매 cron 에서 호출. 안전창 밖이면 즉시 반환, 이미 굳은 날은 건너뛴다 → 정상 운영 시 KV write 하루 1회.
// 실패해도 5분 뒤 다음 tick 이 이어받는다 (멱등).
async function freezeLedger(env) {
  const now = kstNow();
  // #28 — 트립이 17:59:59 에 그날을 만실로 바꾸고 다음날 07:00 에 되돌린다.
  //   그 시간대 피드로 굳히면 틀린 상태가 영구 고착된다. 07:30 첫 tick 에 굳고 17:30 까지 재시도.
  if (now.min < SAFE_FROM_MIN || now.min > SAFE_TO_MIN) return { skipped: 'safe-window', min: now.min };

  const t = todayKST();
  const yesterdayMs = dayMs(t.y, t.m, t.d) - DAY;

  let state = {};
  try { state = JSON.parse(await env.HANA_KV.get('ledger_state') || '{}'); } catch (e) { state = {}; }
  // 소급 채우기 없음 — 처음 도는 날은 '어제' 하루만 굳힌다
  let fromMs = state.frozenThrough ? ymdMs(state.frozenThrough) + DAY : yesterdayMs;
  if (fromMs > yesterdayMs) return { skipped: 'up-to-date', frozenThrough: state.frozenThrough };
  const span = (yesterdayMs - fromMs) / DAY + 1;
  if (span > LEDGER_MAX_DAYS_PER_RUN) fromMs = yesterdayMs - (LEDGER_MAX_DAYS_PER_RUN - 1) * DAY;

  const rooms = JSON.parse(await env.HANA_KV.get('rooms') || '[]');
  if (!rooms.length) return { skipped: 'no-rooms' };
  const roomNames = rooms.map(r => r.name);
  const synced = JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}');
  let cuts = [];   try { cuts = JSON.parse(await env.HANA_KV.get('extra_tr_cuts') || '[]'); } catch (e) {}
  if (!Array.isArray(cuts)) cuts = [];

  const cache = {};                                   // "2026-09" → 그 달 원장
  const loadMonth = async mk => {
    if (!(mk in cache)) {
      try { cache[mk] = JSON.parse(await env.HANA_KV.get('ledger_' + mk) || '{}'); } catch (e) { cache[mk] = {}; }
    }
    return cache[mk];
  };

  const dirty = new Set(), frozen = [];
  for (let ms = fromMs; ms <= yesterdayMs; ms += DAY) {
    const dayStr = msToYmd(ms), mk = msToMonthKey(ms);
    const month = await loadMonth(mk);
    // 전날 원장 — 달을 넘길 수 있으므로 해당 월 파일에서 읽는다 (입실일 상속용)
    const prevMonth = await loadMonth(msToMonthKey(ms - DAY));
    const prevDay = {};
    for (const name of roomNames) {
      const e = (prevMonth[name] || {})[msToYmd(ms - DAY)];
      if (e) prevDay[name] = e;
    }
    const segs = buildDaySegs(ms, roomNames, synced, cuts, prevDay);
    for (const name of roomNames) {
      if (!month[name]) month[name] = {};
      // ⑤ 한 번 굳은 날은 안 바꾼다 — 이미 있으면 건너뛴다 (멱등)
      if (month[name][dayStr]) continue;
      if (segs[name]) { month[name][dayStr] = segs[name]; dirty.add(mk); }
      else            { month[name][dayStr] = {};          dirty.add(mk); }   // 빈 날도 '확정된 빈 날'로 적는다
    }
    frozen.push(dayStr);
  }

  if (!dirty.size) {
    // 이미 다 굳어 있었다 — state 만 앞당기고 월 파일은 안 쓴다
    if (state.frozenThrough !== msToYmd(yesterdayMs)) {
      await env.HANA_KV.put('ledger_state', JSON.stringify({ frozenThrough: msToYmd(yesterdayMs), updated: new Date().toISOString() }));
    }
    return { frozen: [], skipped: 'already-frozen' };
  }
  for (const mk of dirty) await env.HANA_KV.put('ledger_' + mk, JSON.stringify(cache[mk]));
  await env.HANA_KV.put('ledger_state', JSON.stringify({ frozenThrough: msToYmd(yesterdayMs), updated: new Date().toISOString() }));
  return { frozen, months: [...dirty] };
}

// 조회 — from/to 는 "YYYY-MM". 생략하면 최근 13개월.
async function readLedger(env, from, to) {
  let state = {};
  try { state = JSON.parse(await env.HANA_KV.get('ledger_state') || '{}'); } catch (e) {}
  const t = todayKST();
  const end = to && /^\d{4}-\d{2}$/.test(to) ? to : `${t.y}-${String(t.m + 1).padStart(2, '0')}`;
  const keys = [];
  let [ey, em] = end.split('-').map(Number);
  for (let i = 0; i < LEDGER_MAX_MONTHS_READ; i++) {
    const mk = `${ey}-${String(em).padStart(2, '0')}`;
    keys.push(mk);
    if (from && mk === from) break;
    em--; if (em === 0) { em = 12; ey--; }
  }
  const months = {};
  for (const mk of keys) {
    const raw = await env.HANA_KV.get('ledger_' + mk);
    if (raw) { try { months[mk] = JSON.parse(raw); } catch (e) {} }
  }
  return { frozenThrough: state.frozenThrough || null, updated: state.updated || null, months };
}

// 소급 청소 (1회성) — 8/25 재점화 이후 장부에 굳어버린 가짜를 교정한다.
// 알림 로그(PUSH_KV 'events')에 KST 18:00~18:10 도장이 찍힌 트립 이벤트가 곧 가짜다.
// ⚠ 삭제가 아니라 '그 밤만 빼기'다. 그냥 지우면 붙어 있던 진짜 숙박까지 사라진다.
//    실측 검증: 8/26~8/30 에서 8/26밤을 빼면 8/27~8/30 — 트립이 다음날 07:00:55 에 보낸 값과 같다.
// 멱등 — 이미 교정된 건은 장부에서 원본을 못 찾으므로 건너뛴다. 여러 번 눌러도 안전하다.
async function backfillDaylock(env, dryRun) {
  const evts = JSON.parse(await env.PUSH_KV.get('events') || '[]');
  const archRaw = await env.HANA_KV.get('booking_archive') || '{}';
  const archive = JSON.parse(archRaw);
  const applied = [], skipped = [];
  const same = (a, b) => a.cinY === b.cinY && a.cinM === b.cinM && a.cinD === b.cinD
                      && a.coutY === b.coutY && a.coutM === b.coutM && a.coutD === b.coutD;

  for (const ev of evts) {
    if (ev.platform !== 'Trip.com' || !ev.cin || !ev.cout || !ev.ts) continue;
    const k = new Date(ev.ts + 9 * 3600 * 1000);
    const min = k.getUTCHours() * 60 + k.getUTCMinutes();
    if (min < LOCK_FROM_MIN || min > LOCK_TO_MIN) continue;      // 18:00~18:10 도장만
    const nightMs = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate());
    const pd = s => s.split('/').map(Number);
    const [ay, am, ad] = pd(ev.cin), [zy, zm, zd] = pd(ev.cout);
    const target = { cinY: ay, cinM: am - 1, cinD: ad, coutY: zy, coutM: zm - 1, coutD: zd };
    const label = `${ev.room} ${ev.cin}~${ev.cout} (${ev.cin} 밤 잠금)`;

    const list = archive[ev.room] && archive[ev.room].tr;
    const idx = list ? list.findIndex(b => same(b, target)) : -1;
    if (idx < 0) { skipped.push(`${label} — 장부에 없음(이미 교정됨)`); continue; }

    const fixed = subtractNight([list[idx]], nightMs)
      .filter(f => !list.some((b, i) => i !== idx && same(b, f)));   // 중복 방지
    list.splice(idx, 1, ...fixed);
    applied.push(`${label} → ${fixed.length ? fixed.map(f =>
      `${ymdStr(f.cinY, f.cinM, f.cinD)}~${ymdStr(f.coutY, f.coutM, f.coutD)}`).join(' + ') : '(삭제)'}`);
  }
  if (!dryRun && applied.length) await env.HANA_KV.put('booking_archive', JSON.stringify(archive));
  return { dryRun: !!dryRun, count: applied.length, applied, skipped };
}

// 청소앱용 — iCal 원문을 예약앱과 같은 판으로 맞춘다.
//   ① 트립 당일잠금 가짜 하룻밤 도려내기 (key === 'tr' 일 때만)
//   ② 부킹·트립 앞잘림 복원 — 잘려나간 시작일을 아카이브 값으로 되돌린다
// ⚠ 다시 만들지 않고 해당 VEVENT 블록의 날짜만 바꾼다. 나머지 줄(UID·DTSTAMP·SUMMARY·헤더·꼬리)은
//   원문 그대로 지나간다. 청소앱 파서가 SUMMARY로 블락을 거르므로 제목이 바뀌면 안 된다.
// 걸리는 게 없으면 원문 그대로 돌려준다.
async function fixIcalText(env, text, roomName, key) {
  if (!roomName || !UNTRIM_PLATFORMS.includes(key)) return text;

  // ① 당일잠금 — 트립만
  let nightMs = null;
  if (key === 'tr') {
    const st = await readDaylock(env);
    const f = st && st.fake && st.fake[roomName];
    if (f) nightMs = ymdMs(f.night);
  }
  // ② 앞잘림 복원 재료
  let arch = [];
  try { arch = ((JSON.parse(await env.HANA_KV.get('booking_archive') || '{}')[roomName] || {})[key]) || []; } catch (e) {}
  const t = todayKST();
  const todayMs = dayMs(t.y, t.m, t.d), yesterdayMs = todayMs - 86400000;
  let prevSegs = [];
  try { prevSegs = ((await readPrevDayLedger(env, todayMs))[roomName] || {})[key] || []; } catch (e) {}
  if (nightMs === null && !arch.length && !prevSegs.length) return text;

  const fmt = ms => { const d = new Date(ms); return ymdStr(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  const setDates = (blk, a, z) => blk
    .replace(/(DTSTART(?:;[^:]*)?:)\d{8}/, `$1${a}`)
    .replace(/(DTEND(?:;[^:]*)?:)\d{8}/,   `$1${z}`);

  const parts = text.split('BEGIN:VEVENT');
  let out = parts[0], changed = false;
  const seenSegs = [];                    // 이 피드가 실제로 내보내는 [시작ms, 끝ms] 목록
  for (let i = 1; i < parts.length; i++) {
    // VEVENT 본문과 그 뒤 꼬리(END:VCALENDAR 등)를 나눠 둔다 — 마지막 블록을 지울 때 꼬리를 잃지 않게
    const m = parts[i].match(/^([\s\S]*?END:VEVENT\r?\n?)([\s\S]*)$/);
    const body = m ? m[1] : parts[i], tail = m ? m[2] : '';
    const ds = (body.match(/DTSTART(?:;[^:]*)?:(\d{8})/) || [])[1];
    const de = (body.match(/DTEND(?:;[^:]*)?:(\d{8})/)   || [])[1];
    if (!ds || !de) { out += 'BEGIN:VEVENT' + body + tail; continue; }
    let s = ymdMs(ds); const e = ymdMs(de);

    // ① 가짜 하룻밤을 먼저 걷어낸다 (조각이 둘로 갈릴 수 있다)
    let segs = [[s, e]];
    if (nightMs !== null && s <= nightMs && nightMs + 86400000 <= e) {
      segs = [];
      if (s < nightMs) segs.push([s, nightMs]);
      if (nightMs + 86400000 < e) segs.push([nightMs + 86400000, e]);
      changed = true;
    }
    // ② 남은 조각의 시작이 오늘·어제면 되돌린다 — 어제 원장 먼저, 없으면 수첩 (예약앱 경로와 같은 순서)
    segs = segs.map(([a, z]) => {
      if (a !== todayMs && a !== yesterdayMs) return [a, z];
      const lc = ledgerCin(prevSegs, fmt(a), fmt(todayMs), fmt(yesterdayMs));
      if (lc) { changed = true; return [ymdMs(lc), z]; }
      let best = null;
      for (const x of arch) {
        if (dayMs(x.coutY, x.coutM, x.coutD) !== z) continue;
        const xs = dayMs(x.cinY, x.cinM, x.cinD);
        if (xs < a && (best === null || xs < best)) best = xs;
      }
      if (best === null) return [a, z];
      changed = true;
      return [best, z];
    });

    // 겹침 판정을 해야 하므로 [시작, 끝] 그대로 모은다 (문자열 집합으로는 완전일치밖에 못 본다)
    for (const [a, z] of segs) { seenSegs.push([a, z]); out += 'BEGIN:VEVENT' + setDates(body, fmt(a), fmt(z)); }
    out += tail;                                            // segs 가 비면 블록 자체가 사라진다
  }

  // ③ 오늘 퇴실인데 목록에서 통째로 사라진 예약을 아카이브에서 되살린다
  //    판정은 shouldRestoreSeg 한 곳에만 둔다 — 예약앱 경로(/bookings)와 같은 규칙이다 (#2)
  // 판단 재료는 그 방 네 채널 전부다. 이 경로는 한 채널의 iCal 원문만 받으므로
  // 나머지 채널은 장부에서 읽는다 (읽기만. KV write 없음).
  let roomAll = null;
  try { roomAll = JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}')[roomName]; } catch (e) {}
  const roomSegs = ['ab', 'bk', 'tr', 'lv'].flatMap(p => ((roomAll && roomAll[p]) || [])
    .map(b => [dayMs(b.cinY, b.cinM, b.cinD), dayMs(b.coutY, b.coutM, b.coutD)]))
    .concat(seenSegs);                                // 이 피드가 실제로 내보내는 조각도 함께 본다
  let checkoutShown = roomSegs.some(([, z]) => z === todayMs);

  const summary = { bk: 'CLOSED - Not available', tr: 'RoomStatus Fully booked', lv: 'Reserved' }[key];
  let extra = '', n = 0;
  for (const a of arch) {
    const az = dayMs(a.coutY, a.coutM, a.coutD), as = dayMs(a.cinY, a.cinM, a.cinD);
    if (!shouldRestoreSeg(as, az, roomSegs, todayMs, checkoutShown)) continue;
    roomSegs.push([as, az]);                          // 되살린 것끼리도 겹치지 않게
    checkoutShown = true;
    extra += `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${fmt(as)}\r\nDTEND;VALUE=DATE:${fmt(az)}\r\n`
           + `UID:hana-restored-${fmt(as)}-${n++}@vagabond1984.workers.dev\r\nSUMMARY:${a.summary || summary}\r\nEND:VEVENT\r\n`;
    changed = true;
  }
  if (extra) out = out.replace('END:VCALENDAR', extra + 'END:VCALENDAR');

  return changed ? out : text;
}

// target = null                → 레거시 통합 주소 (/ical/<호실>). 동작을 절대 바꾸지 않는다
// target = 'ab'|'bk'|'tr'|'lv'  → 그 채널 전용 주소. 자기 예약을 돌려주지 않는다
async function exportIcal(env, roomName, target = null) {
  const lbl = { ab: 'Airbnb', bk: 'Booking.com', tr: 'Trip.com', lv: '리브애니웨어' };
  let events = '', uid = 1;
  const t = todayKST();
  const today   = dayMs(t.y, t.m, t.d);
  const horizon = dayMs(t.y, t.m + OPEN_MONTHS_BK_TR, t.d + GRACE_DAYS);  // Date.UTC가 월/일 넘침을 보정
  const data = await env.HANA_KV.get('synced_bookings');
  let roomBookings = data ? JSON.parse(data)[roomName] : null;
  if (!roomBookings) { try { await noteUnknownIcal(env, roomName, target); } catch (e) {} }   // 응답은 그대로 (알림만)

  // 트립 당일잠금 가짜 하룻밤 — 에어비앤비 전용 주소에서만 걷어낸다 (05-known-issues #28).
  // 왜 ab 하나만인가: 그 밤을 팔 수 있는 채널이 하나뿐이어야 두 채널이 같은 밤을 동시에 파는
  //   경쟁이 생기지 않는다. 트립은 자기가 잠갔고, 부킹·리브는 막힌 채로 둔다 (사용자 결정 2026-09-02).
  // ⛔ 레거시 주소(target === null)에는 절대 적용하지 않는다 — 누가 구독 중인지 모르는 공용 문서라
  //    한 줄만 바꿔도 전 채널이 동시에 영향받는다 (PLAN-per-channel-ical 경고).
  // ⛔ /bk · /tr · /lv 도 적용 안 함. 여기 조건을 넓히려면 별도 승인.
  // 수동 블락은 아래에서 별도 VEVENT로 나가므로 이 뺄셈이 닿지 않는다 → 사장님 블락이 항상 최종 결정권.
  if (target === 'ab' && roomBookings) {
    try {
      roomBookings = applyDaylock({ [roomName]: roomBookings }, await readDaylock(env))[roomName];
    } catch (e) { /* 교정 실패 시 원본 그대로 = 막은 채로 내보냄 (안전한 방향) */ }
  }

  if (roomBookings) {
    for (const [key, bks] of Object.entries(roomBookings)) {
      // ⓪ 채널 전용 주소: 그 채널 자기 예약은 돌려주지 않는다.
      //    돌려주면 채널이 "남의 달력에서 온 블락"으로 인식해 자기 iCal에서 빼버린다.
      //    2026-08-06 부킹닷컴 603호 9/8~9/12 실제 발생 (05-known-issues #26).
      if (target && key === target) continue;

      for (const bk of bks) {
        // ① 에어비앤비 "Not Available" 처리
        //    레거시 주소는 모두가 공유하므로 내보내면 에어비앤비가 되읽어 순환 → 제외 (현행 유지).
        //    채널 전용 주소는 ⓪에서 에어비앤비가 이미 걸러지므로 순환 위험이 없다 →
        //    블락을 내보내야 트립·부킹이 그 날짜를 막는다. (막았는데 안 나가던 구멍 해소)
        if (!target && key === 'ab' && bk.summary?.toLowerCase().includes('not available')) continue;

        // ② 부킹·트립: 판매 오픈 범위 밖에서 끝나면 실제 예약일 수 없다 → 제외
        if (HORIZON_ENABLED && (key === 'bk' || key === 'tr')
            && dayMs(bk.coutY, bk.coutM, bk.coutD) > horizon) continue;

        // ③ 이미 지난 예약은 오버부킹이 날 수 없다 → 내보내지 않음 (오늘 체크아웃은 유지)
        if (dayMs(bk.coutY, bk.coutM, bk.coutD) < today) continue;

        const ds = `${bk.cinY}${String(bk.cinM+1).padStart(2,'0')}${String(bk.cinD).padStart(2,'0')}`;

        // 에어비앤비 블락은 예약이 아니다. 채널 전용 주소에서만 나간다 (①에서 레거시는 걸러짐)
        const isBlk = key === 'ab' && bk.summary?.toLowerCase().includes('not available');

        // DTEND는 체크아웃일 그대로 — iCal에서 DTEND는 '포함 안 되는 날'이라 체크아웃 당일은
        // 이미 예약 가능일로 나간다. 여기서 하루를 더 빼면 마지막 숙박일까지 열려 오버부킹.
        //
        // ⚠ 단, 에어비앤비 블락만 예외다. parseIcal이 저장할 때 DTEND에서 하루를 빼
        //   cout = '막힌 마지막 날'(포함)로 바꿔놨다. 그대로 내보내면 길이 0이 되어 아무것도 안 막는다.
        //   → 하루를 도로 더해 exclusive 로 되돌린다. 수동 블락(아래)과 같은 처리.
        let deY = bk.coutY, deM = bk.coutM, deD = bk.coutD;
        if (isBlk) {
          const e = new Date(bk.coutY, bk.coutM, bk.coutD);
          e.setDate(e.getDate() + 1);
          deY = e.getFullYear(); deM = e.getMonth(); deD = e.getDate();
        }
        const de = `${deY}${String(deM+1).padStart(2,'0')}${String(deD).padStart(2,'0')}`;

        events += `BEGIN:VEVENT\r\nUID:hana-${roomName}-${key}-${uid++}@vagabond1984.workers.dev\r\nDTSTART;VALUE=DATE:${ds}\r\nDTEND;VALUE=DATE:${de}\r\nSUMMARY:${lbl[key]||key} ${isBlk ? '블락' : '예약'} (${roomName})\r\nEND:VEVENT\r\n`;
      }
    }
  }
  const blocksRaw = await env.HANA_KV.get('extra_manual_blocks');
  if (blocksRaw) {
    const blocks = JSON.parse(blocksRaw);
    const roomBlocks = Array.isArray(blocks) ? blocks.filter(b => b.roomName === roomName) : [];
    for (const bl of roomBlocks) {
      if (dayMs(bl.endY, bl.endM, bl.endD) < today) continue;   // 지난 수동 블락은 내보낼 이유가 없다
      const ds = `${bl.startY}${String(bl.startM+1).padStart(2,'0')}${String(bl.startD).padStart(2,'0')}`;
      const endDate = new Date(bl.endY, bl.endM, bl.endD);
      endDate.setDate(endDate.getDate() + 1);
      const de = `${endDate.getFullYear()}${String(endDate.getMonth()+1).padStart(2,'0')}${String(endDate.getDate()).padStart(2,'0')}`;
      events += `BEGIN:VEVENT\r\nUID:hana-${roomName}-block-${uid++}@vagabond1984.workers.dev\r\nDTSTART;VALUE=DATE:${ds}\r\nDTEND;VALUE=DATE:${de}\r\nSUMMARY:Blocked\r\nEND:VEVENT\r\n`;
    }
  }
  return new Response(`BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//HANA STAY//KO\r\nCALSCALE:GREGORIAN\r\nX-WR-CALNAME:${roomName} 예약현황\r\n${events}END:VCALENDAR\r\n`, { headers: { 'Content-Type': 'text/calendar; charset=utf-8' } });
}

function emptyIcal(n) {
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//HANA STAY//KO\r\nCALSCALE:GREGORIAN\r\nX-WR-CALNAME:${n} 예약현황\r\nEND:VCALENDAR\r\n`;
}
// ══════════════════════════════════════════════════════════════════════════
// 예약 메모 (memo-indicator, 2026-09-24)
// ══════════════════════════════════════════════════════════════════════════
// 서랍  extra_<호실>|<입실일>[_bk|_tr|_lv|_bl]   {passwords, memos}  — 두 앱이 같이 본다 (그대로)
// 목록  extra_memo_index  [{key, room, ch, cin, cout, uid?}]         — 메모가 있는 서랍만 한 줄
//   · 예약앱 달력 📝 는 이 목록 하나만 읽는다. 두 앱은 메모를 쓰고 지울 때 saveListMerged 로 고친다
//   · 판정(에어비앤비 날짜 이동·30일 정리)은 여기 한 곳에만 둔다 (#2)
// ⛔ 메모를 자동으로 지우는 길은 30일 정리 하나뿐. 예약이 피드에서 사라진 것만으로는 지우지 않는다 (#27)
// ⛔ 목록을 못 읽으면(null) 쓰지 않는다 — '못 읽음'을 '비어 있음'으로 보지 말 것 (#22·#26)
// 상세: docs/features/memo-indicator.md
const MEMO_INDEX_KEY   = 'extra_memo_index';
const MEMO_KEEP_DAYS   = 30;   // 퇴실 뒤 보관 일수
const MEMO_NOCOUT_DAYS = 90;   // 퇴실일을 모르는 옛 메모 — 입실 뒤 보관 일수
const MEMO_DRAWER_RE   = /^(.+)\|(\d{8})(?:_(bk|tr|lv|bl))?$/;

async function readMemoIndex(env) {
  const raw = await env.HANA_KV.get(MEMO_INDEX_KEY);
  if (raw === null) return [];
  try { const d = JSON.parse(raw); return Array.isArray(d) ? d : null; } catch (e) { return null; }
}

async function readDrawer(env, key) {
  const raw = await env.HANA_KV.get('extra_' + key);
  if (raw === null) return { passwords: [], memos: [] };
  const d = JSON.parse(raw);   // 깨진 서랍이면 던진다 → 호출부가 그 줄을 건너뛴다
  return { ...d, passwords: d.passwords || [], memos: d.memos || [] };
}
async function writeDrawer(env, key, d) {
  if (!d.memos.length && !d.passwords.length) await env.HANA_KV.delete('extra_' + key);
  else await env.HANA_KV.put('extra_' + key, JSON.stringify(d));
}
// 메모·비밀번호는 최신이 앞. 날짜 문자열 "YYYY.MM.DD HH:MM" 은 글자순 = 시간순
const byDateDesc = (a, b) => String(b.date || '').slice(0, 16).localeCompare(String(a.date || '').slice(0, 16));
function mergeList(a, b, max) {
  const seen = new Set(), out = [];
  for (const x of [...a, ...b].sort(byDateDesc)) {
    const k = JSON.stringify(x);
    if (!seen.has(k)) { seen.add(k); out.push(x); }
  }
  return max ? out.slice(0, max) : out;
}

// 서랍 A 의 메모를 B 로 옮긴다. 도착지를 먼저 쓴다 → 중간에 끊겨도 메모는 잃지 않는다
async function moveMemos(env, fromKey, toKey) {
  const from = await readDrawer(env, fromKey);
  if (!from.memos.length) return;
  const to = await readDrawer(env, toKey);
  to.memos = mergeList(to.memos, from.memos);
  await writeDrawer(env, toKey, to);
  from.memos = [];
  await writeDrawer(env, fromKey, from);
}

const bkCin  = b => ymdStr(b.cinY, b.cinM, b.cinD);
const bkCout = b => ymdStr(b.coutY, b.coutM, b.coutD);
const addDays = (s, n) => { const d = new Date(ymdMs(s) + n * DAY); return ymdStr(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
// 블락은 끝날 포함 → 퇴실일 = 끝날 다음날
const blockCout = b => addDays(ymdStr(b.endY, b.endM, b.endD), 1);

// 5분 동기화 끝에 호출. 바뀐 게 있을 때만 쓴다 (KV 한도 원칙)
async function upkeepMemos(env) {
  const idx = await readMemoIndex(env);
  if (!idx || !idx.length) return { skipped: true };
  const origKeys = new Set(idx.map(r => r.key));   // 아래에서 줄을 고치기 전의 서랍 이름
  const synced = JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}');
  let blocks = null;
  if (idx.some(r => r.ch === 'bl')) {
    try { blocks = JSON.parse(await env.HANA_KV.get('extra_manual_blocks') || '[]'); } catch (e) {}
  }
  let changed = false;
  const log = [];

  // ① 지금 피드와 맞춰 본다 — 퇴실일 갱신, 에어비앤비 날짜 이동
  for (const row of idx) {
    try {
      if (row.ch === 'bl') {
        const bl = Array.isArray(blocks) && blocks.find(b => b.roomName === row.room && ymdStr(b.startY, b.startM, b.startD) === row.cin);
        if (bl && blockCout(bl) !== row.cout) { row.cout = blockCout(bl); changed = true; }
        continue;
      }
      const feed = ((synced[row.room] || {})[row.ch]) || [];
      let bk = row.ch === 'ab' && row.uid ? feed.find(b => b.uid === row.uid) : null;
      if (!bk) bk = feed.find(b => bkCin(b) === row.cin);
      if (!bk) continue;   // 피드에 없다 → 그대로 둔다 (📝 만 안 뜬다)
      if (row.ch === 'ab' && bk.uid && !row.uid) { row.uid = bk.uid; changed = true; }
      if (bkCout(bk) !== row.cout) { row.cout = bkCout(bk); changed = true; }
      const nc = bkCin(bk);
      if (nc !== row.cin) {   // 같은 예약 번호가 다른 입실일로 나타났다 = 손님이 날짜를 바꿨다
        const toKey = `${row.room}|${nc}`;
        await moveMemos(env, row.key, toKey);
        log.push({ moved: row.key, to: toKey });
        row.key = toKey; row.cin = nc; changed = true;
      }
    } catch (e) {}
  }
  // 같은 서랍을 가리키는 줄이 둘이면 하나로
  const byKey = new Map();
  for (const r of idx) { if (byKey.has(r.key)) changed = true; byKey.set(r.key, { ...byKey.get(r.key), ...r }); }
  let rows = [...byKey.values()];

  // ② 30일 정리 — 하루 1회
  const t = todayKST(), today = ymdStr(t.y, t.m, t.d);
  if (await env.HANA_KV.get('memo_cleanup_day') !== today) {
    const keep = [];
    for (const r of rows) {
      const until = r.cout ? addDays(r.cout, MEMO_KEEP_DAYS) : addDays(r.cin, MEMO_NOCOUT_DAYS);
      if (until >= today) { keep.push(r); continue; }
      try {
        const d = await readDrawer(env, r.key);
        if (d.memos.length) { d.memos = []; await writeDrawer(env, r.key, d); }   // 비밀번호는 남긴다
        log.push({ cleaned: r.key });
        changed = true;
      } catch (e) { keep.push(r); }
    }
    rows = keep;
    await env.HANA_KV.put('memo_cleanup_day', today);
  }

  if (changed) {
    // 앱이 그 사이 줄을 더했을 수 있다 → 쓰기 직전에 다시 읽어 내가 모르는 줄은 살린다
    const latest = await readMemoIndex(env);
    if (!latest) return { skipped: true, log };
    const known = new Set(rows.map(r => r.key));
    for (const r of latest) if (!origKeys.has(r.key) && !known.has(r.key)) rows.push(r);
    await env.HANA_KV.put(MEMO_INDEX_KEY, JSON.stringify(rows));
  }
  return { changed, log };
}

// 1회 이관 — 기존 서랍을 훑어 ① 목록 등록 ② 예약앱이 꼬리표 없이 써둔 부킹·트립·리브·블락 서랍을
// 꼬리표 서랍으로 합친다 ③ 옛 메모 줄에 채널·날짜 머리표를 채운다. 실행 전 원본을 통째로 백업한다.
// 판단이 안 서는 서랍은 손대지 않고 unresolved 로 보고만 한다.
async function migrateMemos(env, dry) {
  const synced  = JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}');
  const archive = JSON.parse(await env.HANA_KV.get('booking_archive') || '{}');
  let blocks = [];
  try { blocks = JSON.parse(await env.HANA_KV.get('extra_manual_blocks') || '[]'); } catch (e) {}
  const idx = await readMemoIndex(env);
  if (!idx) return { error: '메모 목록을 읽지 못했어요 — 아무것도 바꾸지 않았어요' };

  const names = [];
  let cursor;
  do {
    const page = await env.HANA_KV.list({ prefix: 'extra_', cursor });
    for (const k of page.keys) names.push(k.name);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);

  // 그 방·그 입실일에 예약이 있는 채널들 (피드 먼저, 없으면 아카이브). 퇴실일은 피드 우선, 아카이브는 가장 늦은 것
  function lookup(room, cin) {
    const found = {};
    for (const ch of ['ab', 'bk', 'tr', 'lv']) {
      const f = (((synced[room] || {})[ch]) || []).find(b => bkCin(b) === cin);
      if (f) { found[ch] = { cout: bkCout(f), uid: f.uid }; continue; }
      const a = (((archive[room] || {})[ch]) || []).filter(b => bkCin(b) === cin).map(bkCout).sort();
      if (a.length) found[ch] = { cout: a[a.length - 1] };
    }
    const bl = Array.isArray(blocks) && blocks.find(b => b.roomName === room && ymdStr(b.startY, b.startM, b.startD) === cin);
    if (bl) found.bl = { cout: blockCout(bl) };
    return found;
  }

  const report = { dry, scanned: 0, indexed: [], moved: [], filled: 0, unresolved: [] };
  // 1단계: 서랍을 전부 읽어 둔다 (이후 작업은 이 사본 위에서 — 같은 서랍을 두 번 쓰다 덮어쓰는 일 방지)
  const raws = new Map(), drawers = new Map();
  for (const name of names) {
    const key = name.slice('extra_'.length);
    if (!MEMO_DRAWER_RE.test(key)) continue;
    report.scanned++;
    const raw = await env.HANA_KV.get(name);
    try {
      const d = JSON.parse(raw);
      raws.set(key, raw);
      drawers.set(key, { ...d, passwords: d.passwords || [], memos: d.memos || [] });
    } catch (e) { report.unresolved.push({ key, why: '깨진 서랍' }); }
  }
  const dirty = new Set(), gone = new Set(), chOf = new Map();

  // 2단계: 꼬리표 없는 서랍의 채널을 정한다. 에어비앤비 예약이 있으면 에어비앤비(그대로),
  //        다른 채널 하나뿐이면 그 꼬리표 서랍으로 합친다. 그 밖엔 손대지 않는다.
  for (const key of [...drawers.keys()]) {
    const [, room, cin, suffix] = key.match(MEMO_DRAWER_RE);
    if (suffix) { chOf.set(key, suffix); continue; }
    const d = drawers.get(key);
    if (!d.memos.length && !d.passwords.length) continue;
    const found = lookup(room, cin), chs = Object.keys(found);
    if (found.ab) { chOf.set(key, 'ab'); continue; }
    if (chs.length !== 1) {
      report.unresolved.push({ key, why: chs.length ? `채널 여러 개: ${chs.join(',')}` : '맞는 예약 없음', memos: d.memos.length, passwords: d.passwords.length });
      continue;
    }
    const ch = chs[0], target = `${key}_${ch}`;
    const to = drawers.get(target) || { passwords: [], memos: [] };
    drawers.set(target, { ...to, passwords: mergeList(to.passwords, d.passwords, 15), memos: mergeList(to.memos, d.memos) });
    drawers.delete(key);
    chOf.set(target, ch);
    dirty.add(target); gone.add(key);
    report.moved.push({ from: key, to: target, memos: d.memos.length, passwords: d.passwords.length });
  }

  // 3단계: 옛 메모 줄에 머리표(채널·예약 날짜)를 채우고 목록에 올린다
  const rows = new Map(idx.filter(r => !gone.has(r.key)).map(r => [r.key, r]));
  for (const [key, d] of drawers) {
    const ch = chOf.get(key);
    if (!ch) continue;
    const [, room, cin] = key.match(MEMO_DRAWER_RE);
    const info = lookup(room, cin)[ch] || {};
    let filled = 0;
    d.memos = d.memos.map(x => {
      if (x.ch && x.cin) return x;
      filled++;
      return { ...x, ch, cin, cout: x.cout || info.cout || '' };
    });
    if (filled) { dirty.add(key); report.filled += filled; }
    if (d.memos.length) {
      const old = rows.get(key) || {};
      rows.set(key, { ...old, key, room, ch, cin, cout: info.cout || old.cout || '', ...(info.uid ? { uid: info.uid } : {}) });
    } else rows.delete(key);
  }
  const writes = [...dirty].filter(k => !gone.has(k)).map(k => [k, drawers.get(k)]);
  for (const k of gone) writes.push([k, null]);
  const backup = {};
  for (const [k] of writes) if (raws.has(k)) backup[k] = raws.get(k);
  report.indexed = [...rows.values()];
  if (dry) return report;

  if (Object.keys(backup).length) await env.HANA_KV.put('memo_backup_' + Date.now(), JSON.stringify(backup));
  for (const [k, v] of writes) {
    if (v === null) await env.HANA_KV.delete('extra_' + k);
    else await env.HANA_KV.put('extra_' + k, JSON.stringify(v));
  }
  await env.HANA_KV.put(MEMO_INDEX_KEY, JSON.stringify(report.indexed));
  return report;
}

// ══════════════════════════════════════════════════════════════════════════
// 청소 전용 링크 (cleaner-link, 2026-10-20)
// ══════════════════════════════════════════════════════════════════════════
// 왜: 청소 인력(알바, 자주 바뀜)이 도어락 번호를 세팅한다. 번호를 외워 손님이 없을 때 들어가는 일을 막으려면
//     '누가 언제 어느 방 번호를 봤나'가 남아야 한다. 그리고 앱을 거치지 않는 뒷문(#38)도 같이 잠가야 기록이 의미가 있다.
// 열쇠 2종 — 머리글 X-Hana-Key
//   사장님 열쇠: KV access_owner(해시) 또는 워커 비밀값 OWNER_KEY(Cloudflare 설정 화면 — 분실 시 복구용)
//   청소 열쇠  : KV access_links 의 사람별 열쇠(해시). 처음 연 기기(X-Hana-Dev) 한 대에 묶인다. 다른 기기는 사장님 허용 후
// 모드 (accessMode)
//   full      사장님 — 전부 / 또는 열쇠 없음 + 잠금 꺼짐(예전 그대로, 전환 기간용)
//   clean     청소 열쇠 정상 — 비밀번호는 오늘 체크인·체크아웃 서랍만, 볼 때마다 기록
//   cleanNoPw 청소 열쇠가 대기·중지 + 잠금 꺼짐 — 달력은 보되 비밀번호는 없음
//   deny      잠금 켜짐 + (열쇠 없음 | 대기 | 중지) — 403
// ⛔ 잠금(access_enforce)이 꺼져 있으면 열쇠 없는 요청은 이전과 바이트 단위로 같아야 한다
// ⛔ '못 읽음'을 '비어 있음'으로 보지 말 것 — access_links 를 못 읽으면 쓰지 않는다 (#22·#26)
// ⛔ /ical 내보내기 · /sync · cron · /push · 진단 길은 건드리지 않는다
// 상세: docs/features/cleaner-link.md
const ACCESS_LINKS_KEY   = 'access_links';
const ACCESS_OWNER_KEY   = 'access_owner';
const ACCESS_LOG_KEY     = 'access_log';
const ACCESS_ENFORCE_KEY = 'access_enforce';
const ACCESS_LOG_MAX     = 5000;
const ACCESS_LOG_DAYS    = 90;
const ACCESS_VIEW_MERGE  = 10 * 60 * 1000;   // 같은 사람·같은 서랍 재열람은 10분 안이면 한 줄
const FEED_FIELD = { ab: 'url', bk: 'bkUrl', tr: 'trUrl', lv: 'lvUrl' };

async function sha256hex(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function randKey(n) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const kstDay = ms => { const d = new Date(ms + 9 * 3600 * 1000); return ymdStr(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
// 명단에 보여줄 폰 이름. 웹 앱은 전화번호·기기 주인을 알 수 없다 — 기종·브라우저까지만
function uaLabel(ua) {
  ua = ua || '';
  const dev = /iPhone/.test(ua) ? '아이폰' : /iPad/.test(ua) ? '아이패드' : /SM-|Galaxy|SAMSUNG/i.test(ua) ? '갤럭시'
    : /Android/.test(ua) ? '안드로이드' : /Windows/.test(ua) ? '윈도우 PC' : /Macintosh/.test(ua) ? '맥' : '기타';
  const br = /KAKAOTALK/i.test(ua) ? '카톡' : /SamsungBrowser/.test(ua) ? '삼성 인터넷' : /CriOS|Chrome/.test(ua) ? '크롬'
    : /Safari/.test(ua) ? '사파리' : '';
  return br ? `${dev} ${br}` : dev;
}

// 명단 — isolate 메모리에 30초 캐시 (요청마다 KV 를 읽지 않게). 중지가 반영되기까지 최대 30초
let _links = null, _linksAt = 0;
async function readLinks(env, fresh) {
  if (!fresh && _links && Date.now() - _linksAt < 30000) return _links;
  const raw = await env.HANA_KV.get(ACCESS_LINKS_KEY);
  const d = raw === null ? [] : JSON.parse(raw);   // 깨졌으면 던진다 — 호출부가 '못 읽음'으로 처리
  if (!Array.isArray(d)) throw new Error('access_links 모양 이상');
  _links = d; _linksAt = Date.now();
  return d;
}
// 한 사람만 고친다 — 매번 KV 에서 새로 읽고, 못 읽으면 쓰지 않는다
async function editLink(env, id, fn) {
  const links = await readLinks(env, true);
  const l = links.find(x => x.id === id);
  if (!l) return null;
  fn(l);
  await env.HANA_KV.put(ACCESS_LINKS_KEY, JSON.stringify(links));
  _links = links; _linksAt = Date.now();
  return l;
}
async function isEnforced(env) { return (await env.HANA_KV.get(ACCESS_ENFORCE_KEY)) === '1'; }

async function whoIs(env, request) {
  const key = request.headers.get('X-Hana-Key') || '';
  if (!key) return { role: 'none' };
  if (env.OWNER_KEY && key === env.OWNER_KEY) return { role: 'owner' };
  const kh = await sha256hex(key);
  if ((await env.HANA_KV.get(ACCESS_OWNER_KEY)) === kh) return { role: 'owner' };
  let links;
  try { links = await readLinks(env); } catch (e) { return { role: 'none', kh }; }
  const link = links.find(l => l.key === kh);
  if (!link) return { role: 'none', kh, unknown: true };
  if (!link.on) return { role: 'clean', link, state: 'stopped' };
  const dev = request.headers.get('X-Hana-Dev') || '';
  if (!dev) return { role: 'clean', link, state: 'pending' };
  const dh = await sha256hex(dev), ua = uaLabel(request.headers.get('User-Agent'));
  const today = kstDay(Date.now());
  const devs = link.devices || [];
  const d = devs.find(x => x.dev === dh);
  try {
    if (d && d.ok) {
      if (link.lastDay !== today) await editLink(env, link.id, l => { l.lastDay = today; l.lastUsed = Date.now(); });
      return { role: 'clean', link, state: 'ok' };
    }
    if (d) return { role: 'clean', link, state: 'rejected' };
    if (!devs.some(x => x.ok)) {   // 처음 연 기기 → 이 사람 폰으로 묶는다
      await editLink(env, link.id, l => {
        l.devices = [...(l.devices || []), { dev: dh, ua, first: Date.now(), ok: true }];
        l.pending = (l.pending || []).filter(p => p.dev !== dh);
        l.lastDay = today; l.lastUsed = Date.now();
      });
      return { role: 'clean', link, state: 'ok' };
    }
    if (!(link.pending || []).some(p => p.dev === dh)) {   // 다른 기기 → 사장님 확인 대기 (한 번만 올린다)
      await editLink(env, link.id, l => { l.pending = [...(l.pending || []), { dev: dh, ua, ts: Date.now() }].slice(-5); });
    }
  } catch (e) {}
  return { role: 'clean', link, state: 'pending' };
}

async function accessMode(env, who) {
  if (who.role === 'owner') return 'full';
  if (who.role === 'clean' && who.state === 'ok') return 'clean';
  if (await isEnforced(env)) return 'deny';
  return who.role === 'clean' ? 'cleanNoPw' : 'full';
}

// 기록 — 최신이 앞. 볼 때·바꿀 때·거절될 때만 쓴다 (KV 쓰기 한도)
async function logAccess(env, row) {
  let log;
  try { const raw = await env.HANA_KV.get(ACCESS_LOG_KEY); log = raw === null ? [] : JSON.parse(raw); } catch (e) { return; }
  if (!Array.isArray(log)) return;
  const now = Date.now();
  row = { ts: now, ...row };
  if (row.act === 'view' && log.some(e => e.act === 'view' && e.id === row.id && e.key === row.key && now - e.ts < ACCESS_VIEW_MERGE)) return;
  if (row.act === 'deny' && log.some(e => e.act === 'deny' && e.id === row.id && e.state === row.state && kstDay(e.ts) === kstDay(now))) return;
  const cut = now - ACCESS_LOG_DAYS * DAY;
  log = [row, ...log.filter(e => e.ts >= cut)].slice(0, ACCESS_LOG_MAX);
  await env.HANA_KV.put(ACCESS_LOG_KEY, JSON.stringify(log));
}
async function logDeny(env, who) {
  if (who.role === 'clean') await logAccess(env, { id: who.link.id, name: who.link.name, act: 'deny', state: who.state });
  else if (who.unknown) await logAccess(env, { id: 'k:' + who.kh.slice(0, 8), name: '모르는 링크', act: 'deny' });
}
const denyResp = (request, who) => json({ error: 'locked', state: who.role === 'clean' ? who.state : 'nokey' }, request, 403);

// 서랍(호실|입실일[_꼬리])이 오늘 체크인(in)·체크아웃(out) 인가. 재료는 /bookings 와 같은 교정본 —
// ⚠ 부킹·트립은 자정에 오늘 퇴실분을 피드에서 잘라내므로 원본만 보면 오늘 퇴실 서랍을 못 찾는다
async function todayDrawerRole(env, key) {
  const m = key.match(MEMO_DRAWER_RE);
  if (!m) return null;
  const [, room, cin, sfx] = m, ch = sfx || 'ab';
  const t = todayKST(), today = ymdStr(t.y, t.m, t.d);
  if (cin === today) return 'in';
  if (ch === 'bl') {
    let blocks = [];
    try { blocks = JSON.parse(await env.HANA_KV.get('extra_manual_blocks') || '[]'); } catch (e) {}
    const bl = Array.isArray(blocks) && blocks.find(b => b.roomName === room && ymdStr(b.startY, b.startM, b.startD) === cin);
    return bl && blockCout(bl) === today ? 'out' : null;
  }
  let fixed = applyDaylock(JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}'), await readDaylock(env));
  fixed = await applyUntrim(env, fixed);
  return (((fixed[room] || {})[ch]) || []).some(b => bkCin(b) === cin && bkCout(b) === today) ? 'out' : null;
}
// 에어비앤비 자동 번호 (airbnb-auto-pw 의 ph) — 서랍의 입실일로 찾는다
async function autoPhFor(env, key) {
  const m = key.match(MEMO_DRAWER_RE);
  if (!m || m[3]) return '';
  try {
    const ab = ((JSON.parse(await env.HANA_KV.get('synced_bookings') || '{}')[m[1]]) || {}).ab || [];
    const b = ab.find(x => bkCin(x) === m[2] && x.ph);
    return b ? b.ph : '';
  } catch (e) { return ''; }
}
const isDrawerKey = k => typeof k === 'string' && k.includes('|');

// GET /extra?key=<서랍> — 모드별
async function extraGet(env, request, key, mode, who) {
  const raw = await env.HANA_KV.get('extra_' + key);
  if (mode === 'full' || !isDrawerKey(key)) return raw || '{"passwords":[],"memos":[]}';
  let d = { passwords: [], memos: [] };
  try { d = { ...d, ...JSON.parse(raw || '{}') }; } catch (e) {}
  const role = mode === 'clean' ? await todayDrawerRole(env, key) : null;
  if (!role) return JSON.stringify({ ...d, passwords: [], open: false });
  const auto = await autoPhFor(env, key);
  const m = key.match(MEMO_DRAWER_RE);
  await logAccess(env, { id: who.link.id, name: who.link.name, room: m ? m[1] : key, key, role, act: 'view' });
  return JSON.stringify({ ...d, open: true, ...(auto ? { auto } : {}) });
}
// POST /extra — 비밀번호를 볼 수 없는 요청이면 서버의 비밀번호를 그대로 둔다 (빈칸으로 받은 앱이 메모만 고쳐도 번호가 안 지워지게)
async function extraPost(env, key, data, mode, who) {
  if (mode === 'full' || !isDrawerKey(key)) { await env.HANA_KV.put('extra_' + key, JSON.stringify(data)); return; }
  let cur = { passwords: [], memos: [] };
  try { cur = { ...cur, ...JSON.parse(await env.HANA_KV.get('extra_' + key) || '{}') }; } catch (e) {}
  const role = mode === 'clean' ? await todayDrawerRole(env, key) : null;
  const { open: _o, auto: _a, ...clean } = data || {};
  const next = { ...clean, passwords: role ? (clean.passwords || []) : cur.passwords };
  await env.HANA_KV.put('extra_' + key, JSON.stringify(next));
  if (role) {
    const before = (cur.passwords || [])[0]?.pw || '', after = (next.passwords || [])[0]?.pw || '';
    if (before !== after) {
      const m = key.match(MEMO_DRAWER_RE);
      await logAccess(env, { id: who.link.id, name: who.link.name, room: m ? m[1] : key, key, role, act: after ? 'set' : 'del', pw: after || before });
    }
  }
}

// GET /feed?room=&ch= — 청소앱이 원주소를 몰라도 달력을 받게. 에어비앤비는 설명 줄(전화 끝 4자리)을 전부 지운다
async function feedFor(env, room, ch) {
  const f = FEED_FIELD[ch];
  if (!f) return null;
  let rooms = [];
  try { rooms = JSON.parse(await env.HANA_KV.get('rooms') || '[]'); } catch (e) {}
  const r = rooms.find(x => x.name === room);
  if (!r || !r[f]) return null;
  const resp = await fetch(r[f].replace(/^webcal:\/\//i, 'https://'));
  if (!resp.ok) return null;
  let text = await resp.text();
  if (UNTRIM_PLATFORMS.includes(ch)) { try { text = await fixIcalText(env, text, room, ch); } catch (e) {} }
  if (ch === 'ab') text = text.replace(/\r?\n[ \t]/g, '').replace(/^DESCRIPTION[;:][^\r\n]*\r?\n/gm, '');
  return text;
}

// /access/* — 앱이 '나는 누구'를 묻는 길 · 사장님 열쇠 만들기 · 명단 관리 · 기록 보기
async function handleAccess(env, request, url, path, who) {
  const isOwner = who.role === 'owner';
  if (path === '/access/me' && request.method === 'GET') {
    const enforce = await isEnforced(env);
    if (isOwner) return json({ role: 'owner', enforce }, request);
    if (who.role === 'clean') return json({ role: 'clean', name: who.link.name, state: who.state, enforce }, request);
    return json({ role: 'none', unknown: !!who.unknown, claimed: (await env.HANA_KV.get(ACCESS_OWNER_KEY)) !== null, enforce }, request);
  }
  // 사장님 열쇠가 아직 없을 때 딱 한 번. 열쇠는 여기서 만들어 돌려주고 해시만 저장한다 (누구도 원문을 보관하지 않게)
  if (path === '/access/owner/claim' && request.method === 'POST') {
    if ((await env.HANA_KV.get(ACCESS_OWNER_KEY)) !== null) return json({ error: '이미 사장님 열쇠가 있어요' }, request, 409);
    const key = randKey(24);
    await env.HANA_KV.put(ACCESS_OWNER_KEY, await sha256hex(key));
    return json({ key }, request);
  }
  if (!isOwner) return json({ error: 'owner only' }, request, 403);
  if (path === '/access/links' && request.method === 'GET') {
    let links, log = [];
    try { links = await readLinks(env, true); } catch (e) { return json({ error: '명단을 못 읽었어요' }, request, 503); }
    try { log = JSON.parse(await env.HANA_KV.get(ACCESS_LOG_KEY) || '[]'); } catch (e) {}
    const month = kstDay(Date.now()).slice(0, 6);
    return json({
      enforce: await isEnforced(env),
      links: links.map(l => ({
        id: l.id, name: l.name, on: l.on, created: l.created, lastUsed: l.lastUsed || null,
        devices: (l.devices || []).map(d => ({ id: d.dev.slice(0, 12), ua: d.ua, first: d.first, ok: d.ok })),
        pending: (l.pending || []).map(p => ({ id: p.dev.slice(0, 12), ua: p.ua, ts: p.ts })),
        views: log.filter(e => e.id === l.id && e.act === 'view' && kstDay(e.ts).slice(0, 6) === month).length,
      })),
    }, request);
  }
  if (path === '/access/links' && request.method === 'POST') {
    const b = await request.json();
    try {
      if (b.op === 'enforce') {
        if (b.on) await env.HANA_KV.put(ACCESS_ENFORCE_KEY, '1'); else await env.HANA_KV.delete(ACCESS_ENFORCE_KEY);
        await logAccess(env, { id: 'owner', name: '사장님', act: b.on ? 'lock-on' : 'lock-off' });
        return json({ ok: true }, request);
      }
      if (b.op === 'add') {
        const name = String(b.name || '').trim().slice(0, 20);
        if (!name) return json({ error: '이름이 없어요' }, request, 400);
        const links = await readLinks(env, true);
        const key = randKey(18), id = randKey(6);
        links.push({ id, name, key: await sha256hex(key), on: true, created: Date.now(), devices: [], pending: [] });
        await env.HANA_KV.put(ACCESS_LINKS_KEY, JSON.stringify(links));
        _links = links; _linksAt = Date.now();
        await logAccess(env, { id, name, act: 'add' });
        return json({ id, key }, request);
      }
      const key = b.op === 'renew' ? randKey(18) : null;   // 새 링크 — 옛 링크·묶인 폰은 끊긴다
      const kh = key ? await sha256hex(key) : null;
      const l = await editLink(env, b.id, l => {
        const devMatch = x => x.dev.slice(0, 12) === b.dev;
        if (b.op === 'stop') l.on = false;
        else if (b.op === 'resume') l.on = true;
        else if (b.op === 'approve' || b.op === 'reject') {
          const p = (l.pending || []).find(devMatch);
          if (p) {
            l.pending = l.pending.filter(x => !devMatch(x));
            l.devices = [...(l.devices || []).filter(x => !devMatch(x)), { dev: p.dev, ua: p.ua, first: p.ts, ok: b.op === 'approve' }];
          }
        } else if (b.op === 'renew') {
          l.key = kh; l.devices = []; l.pending = [];
        }
      });
      if (!l) return json({ error: '없는 사람이에요' }, request, 404);
      await logAccess(env, { id: l.id, name: l.name, act: b.op });
      return json(key ? { ok: true, key } : { ok: true }, request);
    } catch (e) { return json({ error: '명단을 못 읽었어요. 다시 해 주세요' }, request, 503); }
  }
  if (path === '/access/log' && request.method === 'GET') {
    let log = [];
    try { log = JSON.parse(await env.HANA_KV.get(ACCESS_LOG_KEY) || '[]'); } catch (e) {}
    const q = url.searchParams.get('name'), lim = Math.min(+url.searchParams.get('limit') || 500, ACCESS_LOG_MAX);
    return json((q ? log.filter(e => e.name === q) : log).slice(0, lim), request);
  }
  return json({ error: 'not found' }, request, 404);
}

function json(data, request, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(request) } });
}
function cors(request) {
  const origin = (request && request.headers.get('Origin')) || '';
  const allowed = ALLOWED.some(d => origin === 'https://' + d || origin === 'http://' + d);
  return { 'Access-Control-Allow-Origin': allowed ? origin : '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Hana-Key, X-Hana-Dev', 'Access-Control-Max-Age': '86400' };   // 열쇠 머리글 (cleaner-link)
}
