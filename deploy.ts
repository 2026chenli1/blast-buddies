import { handleWerewolf } from './werewolf.ts';

// ============================================================
// Blast Buddies 联机服务器（Deno Deploy 版）
// 作用：静态文件 + WebSocket 房间转发（host-authoritative）
// 协议与 Cloudflare 版一致：
//   create           -> { t:'created', room }
//   join             -> { t:'joined', room } / { t:'error', msg }
//   input (guest->host) { t:'input', d }
//   state (host->guest) { t:'state', d }
//   peer (在线状态)      { t:'peer', state:'connected'|'disconnected' }
// 免费额度：1M 请求/月 + 20GB 流量，双人游戏绰绰有余
// ============================================================

// ---------- 全局状态 ----------
// 每个 isolate 维护自己的连接表；跨 isolate 用 BroadcastChannel 转发
let connSeq = 0;
const conns = new Map(); // connId -> { ws, room, role, slot, spectate }  spectate = 管理员隐身观战的房间（不计入成员）
const rooms = new Map(); // room -> { host, guests: [{slot, id}], created, cap, mode }
// cap: 0 = 不限人数；mode: 'public'（房间列表可见）| 'private'（凭房间号加入）

// 在线人数统计：ip -> 最近活跃时间（大厅轮询 /api/online 时更新，70 秒未活跃剔除）
const lastSeen = new Map<string, number>();

// 大厅玩家：connId -> { x, y, angle, name, skin, lastSeen, ip }
// 所有未进入房间的 WebSocket 连接默认都在大厅，可在大厅里自由移动、看见彼此
const lobbyPlayers = new Map<string, Record<string, any>>();
const LOBBY_BROADCAST_MS = 150; // 大厅位置广播间隔（ms）。过大：位置滞后；过小：流量爆炸（免费额度 20GB/月）

// ---------- 排位赛匹配 ----------
const MATCH_PLAYERS = 16; // 16 人陆续匹配，凑齐即开局
const matchLocal = new Set<string>(); // 本 isolate 正在匹配的连接（跨 isolate 队列存 KV）

async function getMatchQueue(): Promise<any[]> {
  const e = await kv.get(['matchqueue']);
  const q = (e?.value as any[]) || [];
  return Array.isArray(q) ? q.filter((x) => x && x.id && Date.now() - x.ts < 90000) : [];
}

async function saveMatchQueue(q: any[]) {
  await kv.set(['matchqueue'], q);
}

async function removeFromMatchQueue(id: string) {
  try {
    const q = await getMatchQueue();
    const nq = q.filter((x) => x.id !== id);
    if (nq.length !== q.length) {
      await saveMatchQueue(nq);
      broadcast({ type: 'match', action: 'count', n: nq.length });
    }
  } catch (_) {}
}

// 匹配队列互斥锁：并发 'match' 消息同时读改写 KV 会互相覆盖（15 人同时排队只留 1 人）
let matchLock: Promise<unknown> = Promise.resolve();
function withMatchLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = matchLock.then(fn, fn);
  matchLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const bc = new BroadcastChannel('blast-relay');

// ---------- 战斗通行证 ----------

// ---------- 盲盒 ----------

// ---------- 大厅聊天 ----------
const CHAT_MAX = 300;         // 条数硬上限（防 KV 无限膨胀），正常情况下 7 天时间窗先到
const CHAT_TTL_MS = 7 * 86400000; // 聊天记录保留 7 天
const CHAT_TEXT_MAX = 120;    // 单条最长字数
const chatLog: any[] = [];    // { name, text, skin, ts }
const CHAT_KV_KEY = ['chat'];
const CHAT_SYNC_MS = 15000;   // 每 15 秒从 KV 拉一次，跨 isolate 兜底（降低 KV 读取频率）
const chatCids = new Set<string>(); // 去重，避免 KV 同步/BC 广播重复入队

function chatKey(m: any): string { return (m.cid ? 'c:' + m.cid : m.ts + '|' + (m.name || '') + '|' + (m.text || '')); }
// 裁剪：超过 7 天或超过条数上限的旧消息出队（chatLog 按时间有序，从队头删）
function pruneChat() {
  const cutoff = Date.now() - CHAT_TTL_MS;
  while (chatLog.length && (chatLog[0].ts < cutoff || chatLog.length > CHAT_MAX)) chatLog.shift();
}
async function mergeChatFromKv(): Promise<any[]> {
  const merged: any[] = [];
  try {
    const r = await kv.get(CHAT_KV_KEY);
    const arr = Array.isArray(r.value) ? r.value : [];
    for (const item of arr) {
      const k = chatKey(item);
      if (chatCids.has(k)) continue;
      chatCids.add(k);
      chatLog.push(item);
      merged.push(item);
    }
    pruneChat();
  } catch (_e) { /* KV 读失败不影响本地广播 */ }
  return merged;
}
async function saveChatToKv(item: any) {
  try {
    const r = await kv.get(CHAT_KV_KEY);
    const arr = Array.isArray(r.value) ? r.value : [];
    arr.push(item);
    // KV 里也按 7 天 + 条数上限裁剪，与新连接推送的历史保持一致
    const cutoff = Date.now() - CHAT_TTL_MS;
    while (arr.length && (arr[0].ts < cutoff || arr.length > CHAT_MAX)) arr.shift();
    await kv.set(CHAT_KV_KEY, arr);
  } catch (_e) { /* KV 写失败仅丢历史，不影响实时 */ }
}
// 定期把 KV 里的聊天拉进本地并广播给本 isolate 客户端，解决跨 isolate/新平台 BC 不可靠问题
function startChatKvSync() {
  if ((globalThis as any).__chatKvSyncStarted) return;
  (globalThis as any).__chatKvSyncStarted = true;
  setInterval(async () => {
    if (conns.size === 0) return;
    const merged = await mergeChatFromKv();
    if (!merged.length) return;
    for (const item of merged) {
      broadcast({ type: 'chat', name: item.name, text: item.text, skin: item.skin, ts: item.ts, cid: item.cid });
    }
  }, CHAT_SYNC_MS);
}

const BOX_COST = 6;          // 抽一次消耗 6 B币
const KILLS_PER_BCOIN = 300; // 累计击杀 300 个敌人得 1 B币
// 奖池概率（合计 100）：空奖 8 / 技能 62 / 金币 12 / 盲盒专属皮肤 18
// 空奖原本 20% 太挫败（抽一次要 6 B 币 = 累计击杀 1800），降到 8%，
// 让出来的份额主要给盲盒皮肤（玩家最想要的），其次金币。
// 注意：改这里要同步改客户端盲盒面板里的概率文案（index.html 搜「奖池」）。
// 另注意：BOX_SKIN_IDS 依赖 SHOP_ITEMS，必须放在 SHOP_ITEMS 声明之后（见文件下方）
const BOX_RATE = { none: 8, skill: 62, coins: 12, skin: 18 };


// 全部技能 id → 名称（盲盒「技能」奖从这里面随机给一个玩家还没有的）
const SKILL_NAMES: Record<string, string> = {
  skin_default: '战术冲刺', skin_green: '生命绽放', skin_pink: '樱花弹幕', skin_gold: '黄金圣裁',
  skin_purple: '闪电链', skin_dark: '暗影隐身', skin_fire: '烈焰火墙', skin_ice: '冰霜陷阱',
  skin_mecha: '能量护盾', skin_rainbow: '彩虹狂暴', skin_void: '虚空坍缩', skin_crimson: '裁决天罚',
  skin_astral: '星辰崩解', skin_phoenix: '涅槃重生', skin_abyss: '深海漩涡', skin_storm: '天雷审判',
  skin_necro: '亡者行军', skin_celestial: '圣光裁决', skin_chaos: '混沌崩坏', skin_eternal: '永恒领域',
  skin_jester: '诡术扑克', skin_ghost: '灵体穿梭', skin_robot: '过载自毁', skin_candy: '糖霜爆破',
  skin_samurai: '拔刀术', skin_alien: '母舰召唤', skin_mummy: '亡者诅咒', skin_dragon: '龙息吐焰',
  skin_glitch: '数据错乱',
};
const ALL_SKILL_IDS = Object.keys(SKILL_NAMES);

const PASS_KILLS = 300; // 累计击杀 300 个敌人获得战斗通行证（与客户端 index.html 保持一致）
const PASS_GUNS = new Set(['gun_laser', 'gun_dual', 'gun_plasma']); // 通行证专属武器
const PASS_SKINS = new Set(['skin_void', 'skin_crimson', 'skin_astral']); // 通行证专属皮肤

function send(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch (_) {}
}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

// ---------- 跨 isolate 消息 ----------
// 注意：Deno 的 BroadcastChannel 不会把消息投递给发送者自己，
// 所以每次 postMessage 后要同步调用 dispatch() 处理本 isolate 的连接，
// BC 仅负责把消息投递给其他 isolate。
// 事件类型：
//   relay     -> 转发游戏消息 { type:'relay', room, from, payload }
//   created   -> 房间创建   { type:'room', action:'created', room, host, created }
//   joined    -> guest 加入 { type:'room', action:'joined', room, host, guest, slot, created, cap, mode }
//   left      -> guest 离开 { type:'room', action:'left',   room, host, guest, slot, created, cap, mode }
//   destroyed -> host 断开  { type:'room', action:'destroyed', room }
function dispatch(m) {
  if (!m) return;

  if (m.type === 'relay') {
    // 转发给本 isolate 中同房间、非来源的连接；
    // 管理员「隐身观战」连接（c.spectate === room）同样收快照，但不进 guests、不广播自己的存在，
    // 因此房主/其他玩家的人数、玩家列表、聊天里都不会出现观战者。
    for (const [id, c] of conns) {
      if (id === m.from) continue;
      if (c.room === m.room || c.spectate === m.room) send(c.ws, m.payload);
    }
    return;
  }

  if (m.type === 'chat') {
    // 聊天广播：broadcast 已在各 isolate 触发本函数，这里发给本进程的所有连接
    const payload = { t: 'chat', name: m.name, text: m.text, skin: m.skin, ts: m.ts, cid: m.cid };
    // 入本地历史（去重），这样本 isolate 后进来的玩家也能看到跨 isolate 消息
    const item = { name: m.name, text: m.text, skin: m.skin, ts: m.ts, cid: m.cid };
    if (item.text) {
      const k = chatKey(item);
      if (!chatCids.has(k)) {
        chatCids.add(k);
        chatLog.push(item);
        if (chatLog.length > CHAT_MAX) chatLog.shift();
      }
    }
    for (const [, cc] of conns) {
      if (cc.ws && cc.ws.readyState === 1) { try { send(cc.ws, payload); } catch (_e) { /* 已断开 */ } }
    }
    return;
  }

  if (m.type === 'pm') {
    // 私信：按昵称路由到本 isolate 中的目标连接（在线即时送达）
    const payload = { t: 'pm', from: m.from, text: m.text, ts: m.ts, gift: m.gift || null };
    for (const [id, lp] of lobbyPlayers) {
      if (lp.name === m.toName) {
        const c = conns.get(id);
        if (c && c.ws && c.ws.readyState === 1) send(c.ws, payload);
      }
    }
    return;
  }

  if (m.type === 'lobby') {
    if (m.action === 'pos') {
      // 同步其他 isolate 的大厅玩家位置
      const lp = lobbyPlayers.get(m.id);
      if (lp) {
        lp.x = m.x; lp.y = m.y; lp.angle = m.angle; lp.lastSeen = Date.now();
      }
    } else if (m.action === 'join') {
      lobbyPlayers.set(m.id, {
        x: m.x, y: m.y, angle: m.angle, name: m.name, skin: m.skin, lastSeen: Date.now(), ip: m.ip,
      });
    } else if (m.action === 'leave') {
      lobbyPlayers.delete(m.id);
    } else if (m.action === 'list') {
      // 全量同步：用发送方 isolate 的玩家覆盖本 isolate（用于启动/定时对齐）
      for (const [id, data] of Object.entries(m.players || {})) {
        lobbyPlayers.set(id, { ...data, lastSeen: Date.now() });
      }
    }
    return;
  }

  // 排位匹配事件：count（队列人数变化）/ found（凑齐 16 人，各 isolate 通知本地连接）
  if (m.type === 'match') {
    if (m.action === 'count') {
      for (const id of matchLocal) {
        const c = conns.get(id);
        // size / wait 必须透传：客户端按 size 过滤（自由匹配别被排位赛计数干扰），
        // 并按 wait 显示「N 秒后自动开始」。早期版本这里只发 n，倒计时永远不显示。
        if (c && !c.room && c.ws && c.ws.readyState === 1) {
          send(c.ws, { t: 'match_status', n: m.n, size: m.size, wait: m.wait });
        }
      }
    } else if (m.action === 'found') {
      for (const p of m.players || []) {
        const c = conns.get(p.id);
        // 房主的 c.room 已由 createRoom 设置（且值相同），其余玩家此时才设置
        if (c && (!c.room || c.room === m.room)) {
          if (!c.room) {
            c.room = m.room;
            c.role = p.slot === 1 ? 'host' : 'guest';
            c.slot = p.slot;
            if (p.slot === 1) c.hostSince = Date.now();
          }
          matchLocal.delete(p.id);
          lobbyPlayers.delete(p.id);
          send(c.ws, { t: 'matched', room: m.room, slot: p.slot, n: (m.players || []).length });
          // 标记已送达：KV 兜底巡检就不会再补发一次（客户端重复收到 matched 会重复挂处理器）
          foundDone.add(m.room + ':' + p.id);
        }
      }
    }
    return;
  }

  if (m.type !== 'room') return;

  switch (m.action) {
    case 'created': {
      if (!rooms.has(m.room)) {
        rooms.set(m.room, { host: m.host, guests: [], created: m.created, cap: m.cap || 0, mode: m.mode || 'public', gm: m.gm || 'coop' });
      }
      break;
    }
    case 'joined': {
      let r = rooms.get(m.room);
      if (!r) {
        rooms.set(m.room, { host: m.host, guests: [], created: m.created, cap: m.cap || 0, mode: m.mode || 'public', gm: m.gm || 'coop' });
        r = rooms.get(m.room);
      }
      if (!r.guests.some(g => g.id === m.guest)) {
        r.guests.push({ slot: m.slot, id: m.guest, name: m.name || '', skin: m.skin || '' });
      }
      // 通知 host：某 slot 的玩家加入（带昵称/皮肤，开局即显示）
      const h = m.host ? conns.get(m.host) : null;
      if (h && h.role === 'host' && h.room === m.room) {
        send(h.ws, { t: 'peer', state: 'connected', slot: m.slot, name: m.name || '', skin: m.skin || '' });
      }
      break;
    }
    case 'left': {
      const r = rooms.get(m.room);
      if (r) {
        r.guests = r.guests.filter(g => g.id !== m.guest);
        // 通知 host：某 slot 的玩家离开
        const h = m.host ? conns.get(m.host) : null;
        if (h && h.role === 'host' && h.room === m.room) {
          send(h.ws, { t: 'peer', state: 'disconnected', slot: m.slot });
        }
      }
      break;
    }
    case 'destroyed': {
      rooms.delete(m.room);
      // host 断开解散房间：通知本 isolate 中该房间的所有 guest
      for (const [id, c] of conns) {
        if (c.role === 'guest' && c.room === m.room) {
          send(c.ws, { t: 'peer', state: 'disconnected' });
          c.room = null;
          c.role = null;
          c.slot = null;
        }
      }
      break;
    }
    default:
      break;
  }
}

function broadcast(m) {
  bc.postMessage(m);
  dispatch(m); // 本 isolate 立即处理（BC 不投给自己）
}

// 大厅广播：把本 isolate 所有大厅玩家快照发给每个大厅连接（含跨 isolate 同步）
function broadcastLobbyList() {
  const now = Date.now();
  // 省流量：没有大厅玩家或没有任何大厅连接时完全跳过（避免空转广播耗尽免费额度）
  let hasLobbyConn = false;
  for (const [, c] of conns) {
    if (c.ws && !c.room && c.ws.readyState === 1) { hasLobbyConn = true; break; }
  }
  if (!hasLobbyConn || lobbyPlayers.size === 0) return;
  const players: Record<string, any> = {};
  for (const [id, p] of lobbyPlayers) {
    players[id] = { x: p.x, y: p.y, angle: p.angle, name: p.name, skin: p.skin };
  }
  for (const [id, c] of conns) {
    if (c.ws && !c.room && c.ws.readyState === 1) {
      // me：告知该连接自己的 id，前端据此过滤自己（自己位置以本地为准）
      send(c.ws, { t: 'lobby_list', me: id, d: players });
    }
  }
  // 同步给其他 isolate：每 5 秒广播一次全量，保持 isolate 间大厅玩家一致
  if (Math.floor(now / 5000) % 2 === 0) {
    broadcast({ type: 'lobby', action: 'list', players });
  }
}

// 清理超过 10 秒未更新位置的大厅玩家（视为断线/离开）
function cleanLobby() {
  const now = Date.now();
  const stale: string[] = [];
  for (const [id, p] of lobbyPlayers) {
    if (!conns.has(id) || now - p.lastSeen > 10000) stale.push(id);
  }
  for (const id of stale) {
    lobbyPlayers.delete(id);
    broadcast({ type: 'lobby', action: 'leave', id });
  }
}

bc.onmessage = (ev) => dispatch(ev.data);

// 大厅定时广播 + 清理
setInterval(() => {
  cleanLobby();
  broadcastLobbyList();
}, LOBBY_BROADCAST_MS);

// 每秒巡检：匹配队列 + 跨 isolate 兜底投递（成团通知 / WebRTC 信令 / 房主成员公告）
setInterval(() => {
  sweepMatchQueue().catch(() => {});
  drainMatchFound().catch(() => {});
  drainSig().catch(() => {});
  sweepRoomPeers().catch(() => {});
}, 1000);

// ---------- 房间管理（KV 持久化注册表 + 内存镜像） ----------
// Deno Deploy 的 isolate 会被回收/重建：仅靠进程内 rooms Map 时，新 isolate 里
// 看不到已存在的公开房间、也加不进跨 isolate 的房间（表现为「公开房间列表为空」
// 「不限人数也最多进 2 人」）。方案：KV ['room', code] 存房间注册表（跨 isolate
// 持久可见），内存 rooms 仅作同 isolate 快速转发与 host 查找的镜像。
const KV_ROOM_TTL = 30 * 60 * 1000; // 房间 30 分钟无活动视为废弃
const roomLastTouch = new Map();    // room -> 上次活跃时间（限频 KV 写）

async function roomReg(room: string) {
  const r = await kv.get(['room', room]);
  return (r.value as any) || null;
}
async function setRoomReg(reg: any) {
  await kv.set(['room', reg.room], reg);
}
async function delRoomReg(room: string) {
  await kv.delete(['room', room]);
}

// 活跃房间防过期：有输入/快照流转时调用（每分钟最多写一次 KV）
async function touchRoom(room: string) {
  const now = Date.now();
  if (now - (roomLastTouch.get(room) || 0) < 60 * 1000) return;
  roomLastTouch.set(room, now);
  const reg = await roomReg(room);
  if (reg) {
    reg.ts = now;
    await setRoomReg(reg);
  }
}

function genRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// 登录 token → 玩家内部 key（用于把房间成员对应到账号，供管理员观战识别）
async function keyOfToken(tok: string): Promise<string> {
  const t = String(tok || '').trim();
  if (!t) return '';
  const s = await kv.get(['session', t]);
  return (s.value as string) || '';
}

// 房间成员（含账号）：{ slot, key, name, account, skin }
async function roomMembers(reg: any): Promise<any[]> {
  const out: any[] = [];
  const push = async (slot: number, id: string, name: string, skin: string, keyHint?: string) => {
    const key = String(keyHint || '');
    const ur = key ? await kv.get<any>(['user', key]) : null;
    const p = (ur && ur.value) || {};
    out.push({
      slot, key,
      name: String(name || p.name || '').slice(0, 12),
      account: p.account || (key.startsWith('g_') ? key.slice(2) : key) || '—',
      skin: skin || '',
    });
  };
  await push(1, reg.host, (reg.hostName || ''), (reg.hostSkin || ''), reg.hostKey || '');
  for (const g of (reg.guests || [])) await push(g.slot, g.id, g.name, g.skin, g.key || '');
  return out;
}

async function createRoom(connId: string, cap: number, mode: string, gm: string, hostKey = '', hostName = '', hostSkin = '') {
  let room = genRoomCode();
  let tries = 0;
  while ((rooms.has(room) || await roomReg(room)) && tries < 50) {
    room = genRoomCode();
    tries++;
  }
  const now = Date.now();
  await setRoomReg({
    room, host: connId, cap, mode, gm: gm || 'coop', created: now, ts: now, guests: [],
    hostKey: String(hostKey || ''), hostName: String(hostName || '').slice(0, 12), hostSkin: String(hostSkin || ''),
  });
  rooms.set(room, { host: connId, guests: [], created: now, cap, mode, gm: gm || 'coop' });
  const c = conns.get(connId);
  if (c) {
    c.room = room;
    c.role = 'host';
    c.slot = 1;
    c.hostSince = Date.now();   // 用于「成员公告兜底巡检」的时间窗
  }
  broadcast({ type: 'room', action: 'created', room, host: connId, created: now, cap, mode, gm: gm || 'coop' });
  return room;
}

async function joinRoom(connId: string, room: string, name: string, skin: string, key = '') {
  const reg = await roomReg(room);
  if (!reg) return { ok: false, msg: '房间不存在，请检查房间号' };
  if (Date.now() - reg.ts > KV_ROOM_TTL) {
    await delRoomReg(room);
    rooms.delete(room);
    return { ok: false, msg: '房间已过期，请房主重新创建' };
  }
  if (reg.cap > 0 && reg.guests.length >= reg.cap - 1) {
    return { ok: false, msg: `房间已满（${reg.guests.length + 1}/${reg.cap} 人）` };
  }
  // 分配最小可用玩家位（P2 起）
  const used = new Set(reg.guests.map((g: any) => g.slot));
  let slot = 2;
  while (used.has(slot)) slot++;
  reg.guests.push({ slot, id: connId, name: name || '', skin: skin || '', key: String(key || '') });
  reg.ts = Date.now();
  await setRoomReg(reg);
  // 本 isolate 同步内存镜像（保证消息转发与 host 查询一致）
  let lr = rooms.get(room);
  if (!lr) {
    lr = { host: reg.host, guests: [], created: reg.created, cap: reg.cap, mode: reg.mode };
    rooms.set(room, lr);
  }
  if (!lr.guests.some((g: any) => g.id === connId)) {
    lr.guests.push({ slot, id: connId, name: name || '', skin: skin || '', key: String(key || '') });
  }
  const c = conns.get(connId);
  if (c) {
    c.room = room;
    c.role = 'guest';
    c.slot = slot;
  }
  broadcast({
    type: 'room',
    action: 'joined',
    room,
    host: reg.host,
    guest: connId,
    slot,
    name: name || '',
    skin: skin || '',
    created: reg.created,
    cap: reg.cap,
    mode: reg.mode,
    gm: reg.gm || 'coop',
  });
  return { ok: true, slot, gm: reg.gm || 'coop' };
}

async function leaveRoom(connId: string) {
  const c = conns.get(connId);
  if (!c || !c.room) return;
  const room = c.room;
  const wasHost = c.role === 'host';
  const slot = c.slot;
  const lr = rooms.get(room);
  const reg = await roomReg(room);

  if (wasHost) {
    rooms.delete(room);
    await delRoomReg(room);
    broadcast({ type: 'room', action: 'destroyed', room });
  } else {
    if (lr) lr.guests = lr.guests.filter((g: any) => g.id !== connId);
    if (reg) {
      reg.guests = reg.guests.filter((g: any) => g.id !== connId);
      reg.ts = Date.now();
      await setRoomReg(reg);
    }
    const host = lr ? lr.host : (reg ? reg.host : '');
    const created = lr ? lr.created : (reg ? reg.created : Date.now());
    const cap = lr ? lr.cap : (reg ? reg.cap : 0);
    const mode = lr ? lr.mode : (reg ? reg.mode : 'public');
    broadcast({ type: 'room', action: 'left', room, host, guest: connId, slot, created, cap, mode });
  }
  c.room = null;
  c.role = null;
  c.slot = null;
  // 离开房间后从大厅移除（客户端回主界面时会重新走 lobby_join）
  lobbyPlayers.delete(connId);
  broadcast({ type: 'lobby', action: 'leave', id: connId });
}

// ---------- 消息处理 ----------
async function handleWsMessage(ws: WebSocket, connId: string, raw: string) {
  startChatKvSync();
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_) {
    send(ws, { t: 'error', msg: '消息格式错误' });
    return;
  }

  const c = conns.get(connId);
  switch (msg.t) {
    case 'lobby_join': {
      if (!c) return;
      // 条目可能不存在（首次加入 / 被超时清理后重新加入），先补建
      const lp = lobbyPlayers.get(connId) || {
        x: 0.45 + Math.random() * 0.1,
        y: 0.5 + Math.random() * 0.1,
        angle: 0,
        name: '',
        skin: '',
        lastSeen: 0,
        ip: c.ip,
      };
      lp.name = String(msg.name || '').slice(0, 12);
      lp.skin = String(msg.skin || '');
      lp.lastSeen = Date.now();
      lobbyPlayers.set(connId, lp);
      // 立即广播一次大厅全量玩家
      const players: Record<string, any> = {};
      for (const [id, p] of lobbyPlayers) {
        players[id] = { x: p.x, y: p.y, angle: p.angle, name: p.name, skin: p.skin };
      }
      send(ws, { t: 'lobby_list', me: connId, d: players });
      // 先发送当前历史（7 天内），再在后台合并 KV 里的跨 isolate 消息（避免 KV 慢时阻塞新人）
      pruneChat();
      if (chatLog.length) send(ws, { t: 'chat_history', d: chatLog });
      void mergeChatFromKv();
      broadcast({ type: 'lobby', action: 'join', id: connId, x: lp?.x, y: lp?.y, angle: lp?.angle, name: lp?.name, skin: lp?.skin, ip: c.ip });
      break;
    }
    case 'lobby_pos': {
      if (!c || c.room) return;
      const lp = lobbyPlayers.get(connId);
      if (!lp) return;
      const nx = Number(msg.x);
      const ny = Number(msg.y);
      const na = Number(msg.angle);
      if (isFinite(nx) && isFinite(ny) && isFinite(na)) {
        lp.x = clamp(nx, 0, 1);
        lp.y = clamp(ny, 0, 1);
        lp.angle = na;
        lp.lastSeen = Date.now();
        broadcast({ type: 'lobby', action: 'pos', id: connId, x: lp.x, y: lp.y, angle: lp.angle });
      }
      break;
    }
    case 'create': {
      if (c && c.room) {
        send(ws, { t: 'error', msg: '你已经在房间里了' });
        return;
      }
      // 进入房间后离开大厅
      lobbyPlayers.delete(connId);
      broadcast({ type: 'lobby', action: 'leave', id: connId });
      // 最多人数：不填/非法 = 0（不限）；模式：public 公开 / private 私有
      let cap = Math.floor(Number(msg.max));
      if (!isFinite(cap) || cap < 0) cap = 0;
      if (cap > 99) cap = 99;
      const mode = msg.mode === 'private' ? 'private' : 'public';
      const gm = ['coop', 'stronghold', 'tdm'].includes(msg.gm) ? msg.gm : 'coop';
      // 记录房主账号：管理员观战时要显示房间里到底是谁
      const hkey = await keyOfToken(String(msg.tok || ''));
      const room = await createRoom(connId, cap, mode, gm, hkey, String(msg.name || ''), String(msg.skin || ''));
      send(ws, { t: 'created', room, cap, mode, gm });
      break;
    }
    case 'join': {
      if (c && c.room) {
        send(ws, { t: 'error', msg: '你已经在房间里了' });
        return;
      }
      // 进入房间后离开大厅
      lobbyPlayers.delete(connId);
      broadcast({ type: 'lobby', action: 'leave', id: connId });
      // 封禁拦截：客户端进房会带上登录 token（没登录就放行，单游客客观存在，不误伤）
      const jtok = String(msg.tok || '').trim();
      if (jtok) {
        const js = await kv.get(['session', jtok]);
        const jkey = js.value as string;
        if (jkey) {
          const ju = await kv.get<any>(['user', jkey]);
          if (ju.value && banInfo(ju.value).banned && !isAdminUser(ju.value)) {
            send(ws, { t: 'error', msg: bannedMsg(ju.value) });
            return;
          }
        }
      }
      const room = String(msg.room || '').trim();
      const gkey = await keyOfToken(String(msg.tok || ''));
      const res = await joinRoom(
        connId,
        room,
        String(msg.name || '').slice(0, 12),
        String(msg.skin || ''),
        gkey,
      );
      if (!res.ok) {
        send(ws, { t: 'error', msg: res.msg });
        return;
      }
      send(ws, { t: 'joined', room, slot: res.slot, gm: res.gm || 'coop' });
      break;
    }
    case 'spectate': {
      // 管理员隐身观战：只订阅该房间的快照，不加入 guests、不广播 joined/left。
      // 校验走登录 token：必须是 role=admin 的账号，普通玩家一律拒绝。
      if (!c) return;
      const stok = String(msg.tok || '').trim();
      let isAdm = false;
      if (stok) {
        const ss = await kv.get(['session', stok]);
        const skey = ss.value as string;
        if (skey) {
          const su = await kv.get<any>(['user', skey]);
          if (su.value && su.value.role === 'admin') isAdm = true;
        }
      }
      if (!isAdm) { send(ws, { t: 'error', msg: '没有权限' }); return; }
      const sroom = String(msg.room || '').trim();
      const sreg = await roomReg(sroom);
      if (!sreg) { send(ws, { t: 'error', msg: '房间不存在' }); return; }
      c.spectate = sroom;
      // 让房主知道有人在观战：房主平时只在「还有 guest 走中转」时才发 WS 快照，
      // 全员 P2P 直连时不发，观战者就收不到画面了。
      broadcast({ type: 'relay', room: sroom, from: connId, payload: { t: 'spec_join' } });
      send(ws, {
        t: 'spectate_ok',
        room: sroom,
        gm: sreg.gm || 'coop',
        cap: sreg.cap || 0,
        members: await roomMembers(sreg),
      });
      break;
    }
    case 'spectate_stop': {
      if (c) c.spectate = null;
      send(ws, { t: 'spectate_stopped' });
      break;
    }
    case 'list': {
      // 房间大厅：遍历 KV 注册表（跨 isolate 持久），返回公开且未满员的房间
      const list = [];
      const now = Date.now();
      const iter = kv.list({ prefix: ['room'] });
      for await (const e of iter) {
        const reg = e.value as any;
        if (!reg || reg.mode !== 'public') continue;
        if (reg.cap > 0 && reg.guests.length >= reg.cap - 1) continue; // 满员不再展示
        if (now - reg.ts > KV_ROOM_TTL) {
          await kv.delete(e.key);
          rooms.delete(reg.room);
          continue;
        }
        // 普通玩家的房间列表：绝不暴露账号，只给房号/人数/模式
        list.push({ room: reg.room, n: reg.guests.length + 1, cap: reg.cap });
      }
      list.sort((a, b) => (a.room < b.room ? -1 : 1));
      send(ws, { t: 'rooms', d: list });
      break;
    }
    case 'chat': {
      const lp = lobbyPlayers.get(connId);
      const text = String(msg.text || '').trim().slice(0, CHAT_TEXT_MAX);
      if (!text) return;                                   // 空消息不广播
      const name = (lp && lp.name) || String(msg.name || '游客').slice(0, 12);
      const skin = (lp && lp.skin) || '';
      const ts = Date.now();
      // cid 由发送方生成并原样广播：发送端已本地上屏，收到回环时靠它去重
      const cid = String(msg.cid || '').slice(0, 24);
      const item = { name, text, skin, ts, cid };
      chatLog.push(item);
      pruneChat();
      chatCids.add(chatKey(item));
      broadcast({ type: 'chat', name, text, skin, ts, cid });
      // 同时持久化到 KV：新平台 BroadcastChannel 跨 isolate 不可靠，用 KV 兜底
      void saveChatToKv(item);
      break;
    }
    case 'chat_history': {
      pruneChat();
      send(ws, { t: 'chat_history', d: chatLog });
      break;
    }
    case 'chat_sync': {
      // 客户端按时间戳拉增量；先从 KV 合并，再返回比 after 新的消息
      const after = Number(msg.after) || 0;
      await mergeChatFromKv();
      const newer = chatLog.filter((m: any) => m.ts > after);
      if (newer.length) send(ws, { t: 'chat_history', d: newer });
      break;
    }
    case 'friend_req': {
      // 转发加好友请求给目标连接（connId 由客户端从大厅列表拿到）
      const to = String(msg.to || '');
      const name = String(msg.name || '游客').slice(0, 12);
      const target = conns.get(to);
      if (!target || !target.ws || target.ws.readyState !== 1) {
        send(ws, { t: 'friend_fail', msg: '对方已离开' });
        return;
      }
      send(target.ws, { t: 'friend_req', from: connId, name });
      break;
    }
    case 'friend_accept': {
      // 同意：通知请求方双方已成好友
      const to = String(msg.to || '');
      const name = String(msg.name || '游客').slice(0, 12);
      const target = conns.get(to);
      if (target && target.ws && target.ws.readyState === 1) {
        send(target.ws, { t: 'friend_ok', id: connId, name });
      }
      send(ws, { t: 'friend_ok', id: to, name: String(msg.toName || '').slice(0, 12), accepted: true });
      break;
    }
    case 'pm': {
      // 私信实时转发：按昵称路由（broadcast 会送达所有 isolate，各自匹配本地的目标连接）
      const from = String(msg.name || '游客').slice(0, 12);
      const toName = String(msg.toName || '').slice(0, 12);
      const text = String(msg.text || '').slice(0, CHAT_TEXT_MAX);
      const gift = msg.gift && typeof msg.gift === 'object' ? msg.gift : null;
      if (!toName || toName === from) return;
      broadcast({ type: 'pm', toName, from, text, ts: Date.now(), gift });
      break;
    }
    case 'match': {
      // 匹配：加入队列，凑齐目标人数后自动建房开局。
      // size = 想要的房间人数（自由匹配 2~16 自选，排位赛固定 MATCH_PLAYERS）。
      // 队列里每人记下自己的 size，只有「同样 size」的人才会被凑到一起。
      if (c && c.room) {
        send(ws, { t: 'error', msg: '你已经在房间里了' });
        return;
      }
      if (matchLocal.has(connId)) return;
      const want = Math.max(2, Math.min(MATCH_PLAYERS, (msg.size as number) | 0 || MATCH_PLAYERS));
      await withMatchLock(async () => {
        matchLocal.add(connId);
        lobbyPlayers.delete(connId);
        broadcast({ type: 'lobby', action: 'leave', id: connId });
        const q = await getMatchQueue();
        if (q.some((x) => x.id === connId)) {
          matchLocal.delete(connId);
          return;
        }
        q.push({ id: connId, name: String(msg.name || '').slice(0, 12), skin: String(msg.skin || ''), size: want, ts: Date.now() });
        // 只和「想要同样人数」的人凑在一起（排位赛固定 16，自由匹配按各自选择）
        const sameSize = q.filter((x: any) => (x.size || MATCH_PLAYERS) === want);
        if (sameSize.length >= want) {
          // 凑齐：取前 want 人成团，立刻开局
          await beginMatch(sameSize.slice(0, want), want);
        } else {
          await saveMatchQueue(q);
          // 计数只报「同样人数」的队列长度，否则自由匹配会看到排位赛的人数
          broadcast({ type: 'match', action: 'count', n: sameSize.length, size: want, wait: MATCH_WAIT_SEC });
        }
      });
      break;
    }
    case 'match_cancel': {
      await withMatchLock(async () => {
        matchLocal.delete(connId);
        const q = await getMatchQueue();
        const nq = q.filter((x) => x.id !== connId);
        await saveMatchQueue(nq);
        send(ws, { t: 'match_cancelled' });
        broadcast({ type: 'match', action: 'count', n: nq.length });
      });
      break;
    }
    case 'sig': {
      // WebRTC P2P 信令转发（offer/answer/ICE 候选）：只在同房间成员间传递，
      // 客户端按 payload.to === 自己的 slot 过滤。打通后 host↔guest 直连传输快照/输入，
      // 绕过海外中转（国内玩家间 RTT 从 ~600ms 降到几十 ms）。WS 本体保留作信令 + 回退通道。
      if (c && c.room) {
        void touchRoom(c.room);
        broadcast({
          type: 'relay',
          room: c.room,
          from: connId,
          payload: { t: 'sig', from: c.slot || 1, to: msg.to || 0, d: msg.d || null },
        });
        // 跨 isolate 兜底：信令丢了 WebRTC 就打不通，只能一直走服务器中转（跨 isolate 同样不通）
        await pushSig(c.room, c.slot || 1, msg.to || 0, msg.d || null);
      }
      break;
    }
    case 'input': {
      if (c && c.role === 'guest' && c.room) {
        void touchRoom(c.room);
        broadcast({
          type: 'relay',
          room: c.room,
          from: connId,
          payload: { t: 'input', d: msg.d || {}, slot: c.slot },
        });
      }
      break;
    }
    case 'state': {
      if (c && c.role === 'host' && c.room) {
        void touchRoom(c.room);
        broadcast({
          type: 'relay',
          room: c.room,
          from: connId,
          payload: { t: 'state', d: msg.d || null },
        });
      }
      break;
    }
    case 'vote': {
      // 房间准备阶段的投票（游戏模式 / 装备）：广播给房间内所有人（含房主），
      // 每个客户端按 slot 本地汇总，房主开局时取票数最多的选项。
      // 服务器只做转发，不存票数状态——和 input/state 一样保持纯中转，重启也不丢状态。
      if (c && c.room) {
        void touchRoom(c.room);
        broadcast({
          type: 'relay',
          room: c.room,
          from: connId,
          payload: { t: 'vote', kind: String(msg.kind || 'gm'), choice: String(msg.choice || ''), slot: c.slot },
        });
      }
      break;
    }
    case 'ping': {
      // 服务器直接回 pong 给发送者：测的是 客户端↔服务器 的真实网络 RTT。
      // 旧方案绕经对方浏览器（ping→guest→pong→host），对方标签页一旦被
      // 后台节流（Chrome 最低降到每分钟 1 次回调），RTT 就飙到几万毫秒。
      send(ws, { t: 'pong', d: msg.d });
      break;
    }
    // 'pong' 不再需要转发（客户端不回 pong 了），收到直接忽略
    default:
      break;
  }
}

function getClientIp(req?: Request, connInfo?: Deno.ServeHandlerInfo): string {
  let ip = (connInfo && connInfo.remoteAddr && (connInfo.remoteAddr as any).hostname) || '';
  if (!ip && req) ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || '';
  return String(ip).replace(/^::ffff:/, '');
}

function setupSocket(ws: WebSocket, ip: string) {
  const connId = 'c' + (++connSeq) + '-' + Math.random().toString(36).slice(2, 8);
  conns.set(connId, { ws, room: null, role: null, slot: null, spectate: null, ip });

  ws.onmessage = (ev: MessageEvent) => {
    handleWsMessage(ws, connId, String(ev.data)).catch((e) => console.error('ws msg err', e));
  };
  ws.onclose = () => {
    const cc0 = conns.get(connId);
    if (cc0 && cc0.spectate) {
      // 观战者走了：告诉房主不必再额外维护一条 WS 快照
      broadcast({ type: 'relay', room: cc0.spectate, from: connId, payload: { t: 'spec_leave' } });
    }
    void leaveRoom(connId);
    lobbyPlayers.delete(connId);
    conns.delete(connId);
    peerAnnounced.delete(connId);
    broadcast({ type: 'lobby', action: 'leave', id: connId });
    // 匹配中断开：从排位队列移除
    if (matchLocal.has(connId)) {
      matchLocal.delete(connId);
      void removeFromMatchQueue(connId);
    }
  };
  ws.onerror = () => {
    try {
      ws.close();
    } catch (_) {}
  };
}

// ---------- 用户系统（Deno KV 持久化） ----------
const kv = await Deno.openKv();

// 商城目录：皮肤 + 枪（价格单位：金币；price=0 为初始赠送；lv 为枪械解锁等级）
// 皮肤体系重构：主商店只卖「蓝色（免费）/ 绿色」两款，
// 其余官方皮肤全部移入「特殊商店」，需 SPECIAL_SKIN_LV 级解锁（技能普遍更强，作为后期追求目标）。
// 盲盒专属与排行榜专属不走等级门禁——它们各有各的获取方式（B 币抽取 / 每日结算前三）。
const SPECIAL_SKIN_LV = 2000;
const SHOP_ITEMS: Record<string, { type: 'skin' | 'gun'; name: string; price: number; lv?: number; pass?: number; box?: number; killReq?: number; rank?: number; special?: number }> = {
  skin_default: { type: 'skin', name: '蓝色战士', price: 0 },
  skin_green:   { type: 'skin', name: '翠绿战士', price: 200 },
  // ↓ 特殊商店：2000 级解锁
  skin_pink:    { type: 'skin', name: '樱花甜心', price: 200,  special: 1, lv: SPECIAL_SKIN_LV },
  skin_gold:    { type: 'skin', name: '黄金武士', price: 500,  special: 1, lv: SPECIAL_SKIN_LV },
  skin_purple:  { type: 'skin', name: '紫电幻影', price: 500,  special: 1, lv: SPECIAL_SKIN_LV },
  skin_dark:    { type: 'skin', name: '暗夜行者', price: 1000, special: 1, lv: SPECIAL_SKIN_LV },
  skin_fire:    { type: 'skin', name: '烈焰战神', price: 1500, special: 1, lv: SPECIAL_SKIN_LV },
  skin_ice:     { type: 'skin', name: '寒冰射手', price: 1500, special: 1, lv: SPECIAL_SKIN_LV },
  skin_mecha:   { type: 'skin', name: '机甲武装', price: 3000, special: 1, lv: SPECIAL_SKIN_LV },
  skin_rainbow: { type: 'skin', name: '彩虹独角兽', price: 5000, special: 1, lv: SPECIAL_SKIN_LV },
  // 战斗通行证：每款独立击杀门槛 killReq（与客户端 SKIN_DEFS 保持一致）
  skin_void:     { type: 'skin', name: '虚空行者', price: 6000,   special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 1000 },
  skin_crimson:  { type: 'skin', name: '猩红裁决', price: 9000,   special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 3000 },
  skin_astral:   { type: 'skin', name: '星辰主宰', price: 15000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 4000 },
  skin_phoenix:  { type: 'skin', name: '不死凤凰', price: 22000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 8000 },
  skin_abyss:    { type: 'skin', name: '深渊泰坦', price: 28000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 10000 },
  skin_storm:    { type: 'skin', name: '雷霆之主', price: 36000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 15000 },
  skin_necro:    { type: 'skin', name: '亡灵君主', price: 45000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 20000 },
  skin_celestial:{ type: 'skin', name: '天界圣骑', price: 60000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 30000 },
  skin_chaos:    { type: 'skin', name: '混沌魔神', price: 80000,  special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 50000 },
  skin_eternal:  { type: 'skin', name: '永恒至尊', price: 120000, special: 1, lv: SPECIAL_SKIN_LV, pass: 1, killReq: 80000 },
  // 排行榜专属：商城不卖、盲盒抽不到，只能靠「每日结算进前三」拿到（rank = 对应名次）
  skin_champion: { type: 'skin', name: '至尊冠军', price: 0, special: 1, rank: 1 },
  skin_runnerup: { type: 'skin', name: '星辰亚军', price: 0, special: 1, rank: 2 },
  skin_third:    { type: 'skin', name: '荣耀季军', price: 0, special: 1, rank: 3 },
  // 盲盒专属：商城不卖，只能抽（price 0 表示非卖品）
  skin_jester:   { type: 'skin', name: '诡笑小丑',   price: 0, special: 1, box: 1 },
  skin_ghost:    { type: 'skin', name: '幽灵旅者',   price: 0, special: 1, box: 1 },
  skin_robot:    { type: 'skin', name: '报废机器人', price: 0, special: 1, box: 1 },
  skin_candy:    { type: 'skin', name: '糖果恶魔',   price: 0, special: 1, box: 1 },
  skin_samurai:  { type: 'skin', name: '浪人剑客',   price: 0, special: 1, box: 1 },
  skin_alien:    { type: 'skin', name: '异星来客',   price: 0, special: 1, box: 1 },
  skin_mummy:    { type: 'skin', name: '诅咒木乃伊', price: 0, special: 1, box: 1 },
  skin_dragon:   { type: 'skin', name: '幼龙术士',   price: 0, special: 1, box: 1 },
  skin_glitch:   { type: 'skin', name: '故障幻影',   price: 0, special: 1, box: 1 },
  gun_pistol:   { type: 'gun', name: '标准手枪', price: 0,   lv: 1 },
  gun_rapid:    { type: 'gun', name: '冲锋枪',   price: 300, lv: 2 },
  gun_shotgun:  { type: 'gun', name: '散弹枪',   price: 600, lv: 4 },
  gun_sniper:   { type: 'gun', name: '狙击枪',   price: 800, lv: 6 },
  gun_laser:    { type: 'gun', name: '激光枪',   price: 1200, lv: 8 },
  gun_cannon:   { type: 'gun', name: '榴弹炮',   price: 1800, lv: 10 },
  gun_dual:     { type: 'gun', name: '双管机枪', price: 2500, lv: 12 },
  gun_plasma:   { type: 'gun', name: '等离子炮', price: 4000, lv: 15 },
};
// ---------- 玩家创作皮肤（UGC）常量与工具 ----------
const SKIN_CREATE_COST = 1;        // 创建一款自定义皮肤花费的 B 币
const CREATOR_REWARD_B = 0.02;     // 每有一个玩家使用，创作者获得的 B 币
const SKIN_IMG_MAX = 60000;        // dataURL 字符数上限（Deno KV 单值上限 64KB，留足余量）
const SKIN_LIST_MAX = 30;          // 公共列表最多返回多少款（含图片，控制响应体积）
const SKIN_NAME_MAX = 12;          // 皮肤名最长字数
function newSkinId(): string {
  const cs = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += cs[Math.floor(Math.random() * cs.length)];
  return 'sk_' + s;
}
async function loadSkin(id: string): Promise<Record<string, any> | null> {
  const r = await kv.get<any>(['skin', id]);
  return (r.value && r.value.id) ? r.value : null;
}
function pubSkin(s: Record<string, any>) {
  return {
    id: s.id,
    name: s.name,
    img: s.img,
    creator: s.creatorName || '匿名',
    users: Object.keys(s.usedBy || {}).length,
    createdAt: s.createdAt || 0,
  };
}

// 盲盒专属皮肤 id 列表（必须在 SHOP_ITEMS 声明之后才能取到）
const BOX_SKIN_IDS = Object.keys(SHOP_ITEMS).filter((k) => SHOP_ITEMS[k].box);
// 排行榜专属皮肤：名次 → 皮肤 id（与客户端 RANK_SKINS 保持一致）
const RANK_SKINS: Record<number, string> = { 1: 'skin_champion', 2: 'skin_runnerup', 3: 'skin_third' };
const RANK_SKIN_IDS = Object.values(RANK_SKINS);

// ---------- 排行榜前三奖励：每日结算 ----------
// 每天结算一次（按 UTC+8 日期）：给线上排行榜前三名发放专属皮肤，
// 掉出前三的会收回皮肤（所以这是"保持排名才一直拥有"的限时奖励）。
// 幂等：同一天重复调用只会命中缓存的结算记录，不会反复写库。
let rankSettleRunning: Promise<void> | null = null;
function todayStr() {
  // 统一用东八区日期，和玩家体感的"今天"一致
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
async function settleRankRewards() {
  const run = async () => {
    const today = todayStr();
    const rec = await kv.get(['rank_reward']);
    const state = (rec.value as { date?: string; top?: string[] } | null) || {};
    if (state.date === today) return;                 // 今天已结算
    // 1) 收回上一批不再应得的奖励皮肤
    const prevTop: string[] = state.top || [];
    for (let i = 0; i < prevTop.length; i++) {
      const phone = prevTop[i];
      if (!phone) continue;
      const e = await kv.get(['user', phone]);
      const u = e.value as Record<string, any> | null;
      if (!u) continue;
      const skinId = RANK_SKINS[i + 1];
      let owned: string[] = (u.ownedSkins as string[]) || [];
      if (owned.includes(skinId)) owned = owned.filter((s) => s !== skinId);
      // 正在穿的被收回 → 退回初始皮肤，避免穿着不存在于背包的皮肤
      if (u.skin === skinId) u.skin = 'skin_default';
      u.ownedSkins = owned;
      u.rankTitle = 0;
      await kv.set(['user', phone], u);
    }
    // 2) 计算今日前三并发放（管理员不参与排行）
    const list: { phone: string; u: Record<string, any> }[] = [];
    for await (const e of kv.list({ prefix: ['user'] })) {
      const u = e.value as Record<string, any>;
      if (!u) continue;
      if (u.role === 'admin' || String(e.key[1]) === '__admin__') continue;
      list.push({ phone: String(e.key[1]), u });
    }
    list.sort((a, b) => (b.u.exp || 0) - (a.u.exp || 0) || (b.u.coins || 0) - (a.u.coins || 0));
    const top = list.slice(0, 3);
    const topPhones: string[] = [];
    for (let i = 0; i < top.length; i++) {
      const { phone, u } = top[i];
      const skinId = RANK_SKINS[i + 1];
      const owned: string[] = (u.ownedSkins as string[]) || [];
      if (!owned.includes(skinId)) owned.push(skinId);
      u.ownedSkins = owned;
      u.rankTitle = i + 1;
      await kv.set(['user', phone], u);
      topPhones.push(phone);
    }
    await kv.set(['rank_reward'], { date: today, top: topPhones, ts: Date.now() });
  };
  // 同一 isolate 内合并并发调用，避免重复结算
  rankSettleRunning = (rankSettleRunning || Promise.resolve()).then(run, run);
  await rankSettleRunning;
}

// ---------- 匹配：凑齐即开，等太久就「少人开局」 ----------
// 在线人少时，死等凑齐等于永远开不了局。等满 MATCH_WAIT_SEC 后只要凑够 MATCH_MIN
// 就直接开局（人数不够目标也不补机器人，按实际人数建房）。
const MATCH_WAIT_SEC = 15;                       // 最长等待秒数
const MATCH_MIN = 2;                             // 最少几人就能开局（1 人没对手，继续等）
async function beginMatch(batch: any[], want: number) {
  if (!batch.length) return;
  const batchIds = new Set(batch.map((b: any) => b.id));
  const q = await getMatchQueue();
  await saveMatchQueue(q.filter((x: any) => !batchIds.has(x.id)));
  for (const b of batch) matchLocal.delete(b.id);
  // 房间容量按实际人数：少人开局时 cap 就是实际人数，避免房间里永远显示「还差 N 人」
  const cap = batch.length;
  const room = await createRoom(batch[0].id, cap, 'public', 'tdm');
  // 先通知成团玩家（本 isolate 直接发 + 跨 isolate 广播）：客户端收到 matched 才会挂 host/guest 处理器，
  // 必须在 joined 之前，否则发给房主的 peer 消息会被「匹配弹窗的旧处理器」丢弃，房主 peers 永远为空 →
  // guest 永远收不到状态快照，卡在「等待房主开始」。
  const players = batch.map((b: any, i: number) => ({ id: b.id, slot: i + 1 }));
  broadcast({ type: 'match', action: 'found', room, players });
  // 跨 isolate 兜底：BroadcastChannel 不投递到别的 isolate 时，靠 KV 队列补发 matched
  await pushMatchFound(room, players);
  // KV 注册表补上其余玩家（guest），并广播 joined 让各 isolate 的 rooms 镜像同步、房主收到 peer
  const reg = await roomReg(room);
  for (let i = 1; i < batch.length; i++) {
    if (reg && !reg.guests.some((g: any) => g.id === batch[i].id)) {
      reg.guests.push({ slot: i + 1, id: batch[i].id, name: batch[i].name, skin: batch[i].skin });
    }
    broadcast({
      type: 'room',
      action: 'joined',
      room,
      host: batch[0].id,
      guest: batch[i].id,
      slot: i + 1,
      name: batch[i].name,
      skin: batch[i].skin,
      created: Date.now(),
      cap,
      mode: 'public',
    });
  }
  if (reg) await setRoomReg(reg);
  // 成团后队列里剩下的人要看到新计数，否则数字一直停在旧值，玩家以为没人来
  const rest = q.filter((x: any) => !batchIds.has(x.id));
  const bySize = new Map<number, number>();
  for (const p of rest) {
    const s = (p.size || MATCH_PLAYERS) as number;
    bySize.set(s, (bySize.get(s) || 0) + 1);
  }
  for (const [s, n] of bySize) {
    broadcast({ type: 'match', action: 'count', n, size: s, wait: MATCH_WAIT_SEC });
  }
}

// 每秒巡检：把「等太久但已经够 MATCH_MIN 人」的队列提前开局
async function sweepMatchQueue() {
  await withMatchLock(async () => {
    const q = await getMatchQueue();
    if (!q.length) return;
    const groups = new Map<number, any[]>();
    for (const p of q) {
      const sz = (p.size || MATCH_PLAYERS) as number;
      if (!groups.has(sz)) groups.set(sz, []);
      (groups.get(sz) as any[]).push(p);
    }
    for (const [sz, list] of groups) {
      if (list.length < MATCH_MIN) continue;   // 1 人不开局：没对手，继续等真人
      const oldest = Math.min(...list.map((p: any) => p.ts || Date.now()));
      if (Date.now() - oldest < MATCH_WAIT_SEC * 1000) continue;
      // 超时：按实际人数开（最多 sz 人），不用机器人补齐
      await beginMatch(list.slice(0, sz), sz);
    }
  });
}

// ---------- 跨 isolate 消息兜底 ----------
// 实测：新平台 BroadcastChannel 跨 isolate 不可靠（两个连接互相收不到即时广播，只能靠 KV 同步
// 15 秒后补到）。匹配成团通知、WebRTC 信令、房主的 guest 公告都是「错过一次就永远卡住」的
// 一次性事件 —— 漏掉就表现为「匹配不上」「匹配成功但进不去」「等待房主开始」。
// 所以这些事件除了 broadcast，还要写进 KV 队列，各 isolate 每秒巡检拉取并投递给本地连接。
const KV_MATCH_FOUND = ['matchfound'];
const KV_SIG_Q = ['sigq'];
const RELAY_TTL_MS = 60000;      // 兜底事件最长保留时间（超时丢弃，防止 KV 无限膨胀）

async function pushMatchFound(room: string, players: any[]) {
  try {
    const r = await kv.get(KV_MATCH_FOUND);
    const arr = Array.isArray(r.value) ? r.value : [];
    arr.push({ room, players, ts: Date.now() });
    await kv.set(KV_MATCH_FOUND, arr.filter((x: any) => Date.now() - (x.ts || 0) < RELAY_TTL_MS));
  } catch (_) {}
}

// 已补发过的成团通知（room:connId）——避免每秒重复给同一连接发 matched
const foundDone = new Set<string>();

async function drainMatchFound() {
  await withMatchLock(async () => {
    let arr: any[] = [];
    try {
      const r = await kv.get(KV_MATCH_FOUND);
      arr = Array.isArray(r.value) ? r.value : [];
    } catch (_) { return; }
    if (!arr.length) return;
    const now = Date.now();
    const keep: any[] = [];
    for (const ev of arr) {
      if (now - (ev.ts || 0) > RELAY_TTL_MS) continue;      // 过期：丢弃
      const ps: any[] = ev.players || [];
      for (const p of ps) {
        const key = ev.room + ':' + p.id;
        if (foundDone.has(key)) continue;
        const c = conns.get(p.id);
        if (!c) continue;                                    // 不在本 isolate，留给它的 isolate
        if (c.room && c.room !== ev.room) { foundDone.add(key); continue; }
        if (!c.room) {
          c.room = ev.room;
          c.role = p.slot === 1 ? 'host' : 'guest';
          c.slot = p.slot;
          if (p.slot === 1) c.hostSince = Date.now();
        }
        matchLocal.delete(p.id);
        lobbyPlayers.delete(p.id);
        send(c.ws, { t: 'matched', room: ev.room, slot: p.slot, n: ps.length });
        foundDone.add(key);
      }
      // 全部玩家都送达后才能从队列移除；有人掉线就等 TTL 自然过期
      if (!ps.every((p: any) => foundDone.has(ev.room + ':' + p.id))) keep.push(ev);
    }
    if (keep.length !== arr.length) {
      try { await kv.set(KV_MATCH_FOUND, keep); } catch (_) {}
    }
  });
}

async function pushSig(room: string, from: number, to: number, d: any) {
  try {
    const r = await kv.get(KV_SIG_Q);
    const arr = Array.isArray(r.value) ? r.value : [];
    arr.push({ room, from, to, d, ts: Date.now() });
    await kv.set(KV_SIG_Q, arr.filter((x: any) => Date.now() - (x.ts || 0) < RELAY_TTL_MS).slice(-300));
  } catch (_) {}
}

// 信令兜底投递：WebRTC 打不通就永远回退不到 P2P，游戏数据全靠服务器中转（跨 isolate 又不通），
// 所以信令必须送达目标 slot 所在 isolate。
async function drainSig() {
  await withMatchLock(async () => {
    let arr: any[] = [];
    try {
      const r = await kv.get(KV_SIG_Q);
      arr = Array.isArray(r.value) ? r.value : [];
    } catch (_) { return; }
    if (!arr.length) return;
    const now = Date.now();
    const keep: any[] = [];
    for (const ev of arr) {
      if (now - (ev.ts || 0) > RELAY_TTL_MS) continue;
      let hit = false;
      for (const [, c] of conns) {
        if (c.room !== ev.room) continue;
        if ((c.slot || 0) !== ev.to) continue;
        send(c.ws, { t: 'sig', from: ev.from, to: ev.to, d: ev.d });
        hit = true;
      }
      if (!hit) keep.push(ev);     // 目标还没进房间（或不在本 isolate）：留着下轮再试
    }
    if (keep.length !== arr.length) {
      try { await kv.set(KV_SIG_Q, keep); } catch (_) {}
    }
  });
}

// 房主的 guest 公告兜底：跨 isolate 时 joined 广播到不了房主，房主 peers 永远为空 →
// 不会发起 WebRTC、guest 也收不到快照（卡在「等待房主开始」）。按 KV 注册表补发 peer。
const peerAnnounced = new Map<string, Set<string>>();
let peerSweepTick = 0;
async function sweepRoomPeers() {
  if (++peerSweepTick % 2) return;    // 每 2 秒一次，省 KV 读
  for (const [id, c] of conns) {
    if (c.role !== 'host' || !c.room) continue;
    // 开局 40 秒后成员已稳定，不再查（省 KV 读，也避免房间列表房主一直轮询）
    if (c.hostSince && Date.now() - c.hostSince > 40000) continue;
    let sent = peerAnnounced.get(id);
    if (!sent) { sent = new Set(); peerAnnounced.set(id, sent); }
    let reg: any = null;
    try { reg = await roomReg(c.room); } catch (_) { continue; }
    for (const g of (reg && reg.guests) || []) {
      if (sent.has(g.id)) continue;
      sent.add(g.id);
      send(c.ws, { t: 'peer', state: 'connected', slot: g.slot, name: g.name || '', skin: g.skin || '' });
    }
  }
}

// 可升级物品（武器/皮肤技能/手榴弹），每项最高 5 级；升级花费经验（不影响等级/排行）
const UPGRADE_MAX_LV = 5;
function upgCost(lv: number) { return 100 + lv * 100; } // 0→1 级花 100，递增
const UPGRADE_ITEMS: Record<string, { type: 'gun' | 'skin' | 'grenade'; name: string }> = {
  gun_pistol:  { type: 'gun', name: '标准手枪' },
  gun_rapid:   { type: 'gun', name: '冲锋枪' },
  gun_shotgun: { type: 'gun', name: '散弹枪' },
  gun_sniper:  { type: 'gun', name: '狙击枪' },
  gun_laser:   { type: 'gun', name: '激光枪' },
  gun_cannon:  { type: 'gun', name: '榴弹炮' },
  gun_dual:    { type: 'gun', name: '双管机枪' },
  gun_plasma:  { type: 'gun', name: '等离子炮' },
  skin_default: { type: 'skin', name: '战术冲刺' },
  skin_green:   { type: 'skin', name: '生命绽放' },
  skin_pink:    { type: 'skin', name: '樱花弹幕' },
  skin_gold:    { type: 'skin', name: '点石成金' },
  skin_purple:  { type: 'skin', name: '闪电链' },
  skin_dark:    { type: 'skin', name: '暗影突袭' },
  skin_fire:    { type: 'skin', name: '烈焰新星' },
  skin_ice:     { type: 'skin', name: '冰霜新星' },
  skin_mecha:   { type: 'skin', name: '能量护盾' },
  skin_rainbow: { type: 'skin', name: '彩虹狂暴' },
  grenade_frag:       { type: 'grenade', name: '破片雷' },
  grenade_freeze:     { type: 'grenade', name: '冰冻雷' },
  grenade_incendiary: { type: 'grenade', name: '燃烧雷' },
  grenade_cluster:    { type: 'grenade', name: '集束雷' },
};

function jsonResp(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) || {};
  } catch (_) {
    return {};
  }
}

// ---------- 免费模型并发竞速：解决「排队时链式回退越等越慢」 ----------
const ZHIPU_API = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
type ZhipuHit = { text: string; model: string };
async function zhipuOnce(key: string, model: string, bodyObj: unknown, timeoutMs: number): Promise<ZhipuHit> {
  const resp = await fetch(ZHIPU_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(bodyObj),
  });
  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) throw new Error('empty response');
  return { text: String(text), model };
}
// 用户自填的 OpenAI 兼容接口（OpenRouter / 硅基流动 / Gemini / Groq 等）
// Key 只随本次请求过来，不落服务器；仅允许 https，避免明文传输密钥
async function customOpenAI(
  baseUrl: string, apiKey: string, model: string, messages: unknown[], timeoutMs: number,
): Promise<ZhipuHit> {
  if (!/^https:\/\//i.test(baseUrl)) throw new Error('baseUrl must be https');
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ model, messages }),
  });
  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) throw new Error('empty response');
  return { text: String(text), model: 'custom:' + model };
}

// smart 模型享有 headStartMs 优先窗口（更聪明）；超时后谁先成功就用谁，耗时≈最快的模型
// perCallMs / hardLimitMs 可按场景调：问答要快，复杂试卷图必须给足时间，否则会识别成 0 题
async function zhipuRace(
  key: string,
  smartModel: string,
  fastModel: string,
  makeBody: (model: string) => unknown,
  headStartMs = 2000,
  perCallMs = 12000,
  hardLimitMs = 9000,
): Promise<ZhipuHit | null> {
  const smart = zhipuOnce(key, smartModel, makeBody(smartModel), perCallMs).catch(() => null);
  const fast = zhipuOnce(key, fastModel, makeBody(fastModel), perCallMs).catch(() => null);
  const early = await Promise.race([
    smart,
    new Promise<null>((r) => setTimeout(() => r(null), headStartMs)),
  ]);
  if (early) return early;
  const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), hardLimitMs));
  return await Promise.any([
    smart.then((v) => { if (!v) throw new Error('empty'); return v; }),
    fast.then((v) => { if (!v) throw new Error('empty'); return v; }),
    timeout,
  ]).catch(() => null);
}

// 从 Authorization: Bearer <token> 解析用户
async function authUser(req: Request) {
  const h = req.headers.get('authorization') || '';
  const token = h.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const phone = await kv.get(['session', token]);
  if (!phone.value) return null;
  const u = await kv.get(['user', phone.value as string]);
  if (!u.value) return null;
  const rec = u.value as Record<string, any>;
  // 封禁：管理员例外（防止把自己锁死），普通玩家一被封就失去所有已登录会话
  if (banInfo(rec).banned && !isAdminUser(rec)) return null;
  return { phone: phone.value as string, user: rec };
}

// 系统默认名（还没起名的账号）：形如 玩家1234
function isDefaultName(n: string) {
  return /^玩家\d{4}$/.test(n || '');
}

// 用户名全局唯一检查（排除自己）
async function nameTaken(name: string, excludeKey: string): Promise<boolean> {
  for await (const e of kv.list({ prefix: ['user'] })) {
    const u = e.value as Record<string, any>;
    if (u && u.name === name && String(e.key[1]) !== excludeKey) return true;
  }
  return false;
}

// 按昵称找用户（全表扫描；用户量级小，可接受）
async function findUserByName(name: string) {
  for await (const e of kv.list({ prefix: ['user'] })) {
    const u = e.value as Record<string, any>;
    if (u && u.name === name) return { phone: String(e.key[1]), user: u };
  }
  return null;
}

// ---------- 私信收件箱（KV，按昵称存，最多 100 条，拉取即清空） ----------
async function pmInboxPush(name: string, msg: Record<string, any>) {
  if (!name) return;
  const key = ['pm', name];
  const cur = await kv.get(key);
  const arr: any[] = (cur.value as any[]) || [];
  arr.push(msg);
  if (arr.length > 100) arr.splice(0, arr.length - 100);
  await kv.set(key, arr);
}

// 下发给前端的用户数据（不含手机号）；等级由经验实时计算（升级曲线放缓：180 经验/级）
function pubUser(u: Record<string, any>) {
  return {
    name: u.name,
    role: u.role || 'player',
    coins: u.coins,
    exp: u.exp,
    level: 1 + Math.floor((u.exp || 0) / 180),
    ownedSkins: u.ownedSkins,
    ownedGuns: u.ownedGuns,
    skin: u.skin,
    gun: u.gun,
    kills: (u.kills as number) || 0,
    pass: u.pass ? 1 : 0,
    bcoin: (u.bcoin as number) || 0,          // B 币：盲盒抽奖货币
    skills: (u.skills as string[]) || [],      // 盲盒抽到的额外技能（可装到皮肤上）
    friends: (u.friends as string[]) || [],     // 好友昵称列表
    upgrades: u.upgrades || {},
    expSpent: u.expSpent || 0,
    spendableExp: Math.max(0, (u.exp || 0) - (u.expSpent || 0)),
    mapPlays: (u.mapPlays as number) || 0, // 自己的地图被别人玩过的次数
    account: u.account || null,           // 跨设备登录用的账号名（设备账号=6 位 ID，手机号账号=手机号）
    hasPwd: u.pwdHash ? 1 : 0,            // 是否已设置密码（设过才能在别的设备切换过来）
  };
}

// ======================= 账号体系：设备账号自动注册 + 密码跨设备切换 =======================
// 账号名：6 位大写字母数字（去掉易混淆的 0/1/I/O），账号 key = 'g_<ID>'；
// 历史手机号账号沿用手机号本身作为账号名，key 即手机号，两者都能用「账号 + 密码」登录。
const ACCT_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newAccountId(): string {
  let s = '';
  for (let i = 0; i < 6; i++) s += ACCT_CHARS[Math.floor(Math.random() * ACCT_CHARS.length)];
  return s;
}
// 账号名 → 用户 key；格式不合法返回 null
function accountKeyOf(account: string): string | null {
  const a = String(account || '').trim().toUpperCase().replace(/[\s-]/g, '');
  if (a === ADMIN_ACCOUNT.toUpperCase()) return ADMIN_KEY; // 管理员账号
  if (/^1\d{10}$/.test(a)) return a;            // 手机号账号
  if (/^[A-Z2-9]{6}$/.test(a)) return 'g_' + a; // 设备账号
  return null;
}
// 密码哈希：SHA-256(pwd + salt)，salt 用用户 key（绝不存明文密码）
async function hashPwd(pwd: string, salt: string): Promise<string> {
  const data = new TextEncoder().encode(pwd + '::bb::' + salt);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function newUserRecord(kind?: string): Record<string, any> {
  return {
    name: '玩家' + String(Math.floor(1000 + Math.random() * 9000)),
    coins: 0,
    exp: 0,
    level: 1,
    ownedSkins: ['skin_default'],
    ownedGuns: ['gun_pistol'],
    skin: 'skin_default',
    gun: 'gun_pistol',
    kills: 0,
    bcoin: 0,          // B 币：累计击杀每 300 个得 1 枚，用于抽盲盒
    bcoinGiven: 0,     // 已发放过的 B 币数（按累计击杀算，防止重复发）
    skills: [],        // 盲盒抽到的额外技能
    friends: [],
    kind: kind || 'guest',
    created: Date.now(),
  };
}

// ======================= 管理员账号 + 封禁 =======================
// 固定管理员：账号 guanliyuan、密码 1@3$。走普通「账号 + 密码」登录通道，
// 登录成功后因为 u.role === 'admin' 才获得管理权限，服务端不做任何 IP/白名单之外的放行。
const ADMIN_KEY = '__admin__';
const ADMIN_ACCOUNT = 'guanliyuan';
const ADMIN_PWD = '1@3$';
function isAdminUser(u: Record<string, any> | null | undefined): boolean {
  return !!u && u.role === 'admin';
}
// 保障管理员账号存在且口令正确（每次登录都校正一次：口令是写死的，不接受修改）
async function ensureAdminUser(): Promise<Record<string, any>> {
  const r = await kv.get<any>(['user', ADMIN_KEY]);
  const u: Record<string, any> = r.value || {};
  if (!r.value) {
    u.name = '管理员';
    u.coins = 999999;
    u.exp = 0;
    u.level = 1;
    u.ownedSkins = Object.keys(SHOP_ITEMS).filter((k) => SHOP_ITEMS[k].type === 'skin');
    u.ownedGuns = Object.keys(SHOP_ITEMS).filter((k) => SHOP_ITEMS[k].type === 'gun');
    u.skin = 'skin_rainbow';
    u.gun = 'gun_plasma';
    u.created = Date.now();
  }
  u.role = 'admin';
  u.account = ADMIN_ACCOUNT;
  u.pwdHash = await hashPwd(ADMIN_PWD, ADMIN_KEY);
  u.banned = 0;
  await kv.set(['user', ADMIN_KEY], u);
  return u;
}
// 封禁判定 / 文案（支持「限时封禁」：banUntil 为 0 或缺失 = 永久）
function banLeftText(ms: number): string {
  if (!ms || ms <= 0) return '';
  let s = Math.ceil(ms / 1000);              // 向上取整，封 1 小时不会显示成「59分钟」
  let d = Math.floor(s / 86400); s -= d * 86400;
  let h = Math.floor(s / 3600); s -= h * 3600;
  let m = Math.ceil(s / 60);
  if (m >= 60) { m = 0; h += 1; if (h >= 24) { h = 0; d += 1; } }
  if (d > 0) return `${d}天${h ? h + '小时' : ''}`;
  if (h > 0) return `${h}小时${m ? m + '分' : ''}`;
  return `${Math.max(1, m)}分钟`;
}
function banInfo(u: Record<string, any>): { banned: boolean; reason: string; until: number; leftMs: number; leftText: string } {
  const until = Number(u.banUntil || 0);
  if (!u.banned) return { banned: false, reason: '', until: 0, leftMs: 0, leftText: '' };
  // 到期自动失效（惰性判断，不回写 KV）
  if (until > 0 && Date.now() >= until) return { banned: false, reason: '', until, leftMs: 0, leftText: '' };
  const reason = String(u.banReason || '').trim();
  const leftMs = until > 0 ? until - Date.now() : 0;
  return { banned: true, reason, until, leftMs, leftText: banLeftText(leftMs) };
}
function bannedMsg(u: Record<string, any>): string {
  const b = banInfo(u);
  const dur = b.until > 0 ? `（剩余 ${b.leftText}）` : '（永久）';
  const why = b.reason ? `：${b.reason}` : '';
  return `账号已被封禁${dur}${why}，如有疑问请联系管理员`;
}

// ======================= 腾讯云短信（可选，未配置环境变量时回退测试模式） =======================
// 需要在 Deno Deploy 项目设置里配置 5 个环境变量：
//   TENCENT_SECRET_ID / TENCENT_SECRET_KEY / SMS_SDK_APPID / SMS_SIGN_NAME / SMS_TEMPLATE_ID
const SMS_CFG = {
  secretId: Deno.env.get('TENCENT_SECRET_ID') || '',
  secretKey: Deno.env.get('TENCENT_SECRET_KEY') || '',
  sdkAppId: Deno.env.get('SMS_SDK_APPID') || '',
  signName: Deno.env.get('SMS_SIGN_NAME') || '',
  templateId: Deno.env.get('SMS_TEMPLATE_ID') || '',
};
const smsEnabled = !!(SMS_CFG.secretId && SMS_CFG.secretKey && SMS_CFG.sdkAppId && SMS_CFG.signName && SMS_CFG.templateId);

const _enc = new TextEncoder();
const _hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b: number) => b.toString(16).padStart(2, '0')).join('');
async function _sha256Hex(data: string): Promise<string> {
  return _hex(await crypto.subtle.digest('SHA-256', _enc.encode(data)));
}
async function _hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = key instanceof Uint8Array ? key : new Uint8Array(key);
  const ck = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return await crypto.subtle.sign('HMAC', ck, _enc.encode(msg));
}

// 调用腾讯云 SendSms 发送验证码（TC3-HMAC-SHA256 签名）
// 模板正文需为单参数：如「您的登录验证码为{1}，5分钟内有效，请勿泄露。」
async function sendSmsCode(phone: string, code: string): Promise<{ ok: boolean; msg?: string }> {
  const host = 'sms.tencentcloudapi.com';
  const service = 'sms';
  const ts = Math.floor(Date.now() / 1000);
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const payload = JSON.stringify({
    PhoneNumberSet: ['+86' + phone],
    SmsSdkAppId: SMS_CFG.sdkAppId,
    SignName: SMS_CFG.signName,
    TemplateId: SMS_CFG.templateId,
    TemplateParamSet: [code],
  });
  const canonicalRequest =
    'POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:' + host +
    '\n\ncontent-type;host\n' + (await _sha256Hex(payload));
  const credentialScope = date + '/' + service + '/tc3_request';
  const stringToSign =
    'TC3-HMAC-SHA256\n' + ts + '\n' + credentialScope + '\n' + (await _sha256Hex(canonicalRequest));
  const kDate = await _hmac(_enc.encode('TC3' + SMS_CFG.secretKey), date);
  const kService = await _hmac(kDate, service);
  const kCred = await _hmac(kService, 'tc3_request');
  const signature = _hex(await _hmac(kCred, stringToSign));
  const authorization =
    'TC3-HMAC-SHA256 Credential=' + SMS_CFG.secretId + '/' + credentialScope +
    ', SignedHeaders=content-type;host, Signature=' + signature;
  let data: any = null;
  try {
    const resp = await fetch('https://' + host + '/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-TC-Action': 'SendSms',
        'X-TC-Timestamp': String(ts),
        'X-TC-Version': '2021-01-11',
        'X-TC-Region': 'ap-guangzhou',
        'Authorization': authorization,
      },
      body: payload,
    });
    data = await resp.json();
  } catch (_e) {
    return { ok: false, msg: '网络错误' };
  }
  if (data?.Response?.Error) {
    return { ok: false, msg: data.Response.Error.Message || data.Response.Error.Code };
  }
  const st = data?.Response?.SendStatusSet?.[0];
  if (st && st.Code === 'Ok') return { ok: true };
  return { ok: false, msg: st?.Message || '未知错误' };
}

// ==================== 课后帮（after-school）独立账户系统 ====================
// 与游戏账户隔离：用 hk_ 前缀 KV key，账户存云端，跨设备可用。
const HK_SESSION_TTL = 365 * 24 * 3600 * 1000;
function hkHash(pwd: string, name: string): Promise<string> {
  return hashPwd(pwd, 'hk::' + name);
}
async function hkAuthed(req: Request): Promise<string | null> {
  const h = req.headers.get('authorization') || '';
  const token = h.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const r = await kv.get(['hk_session', token]);
  if (!r.value) return null;
  return r.value as string;
}

async function handleApi(req: Request, url: URL, connInfo?: Deno.ServeHandlerInfo): Promise<Response> {
  const path = url.pathname;

  // ---------- 课后帮账户 API ----------
  if (path === '/api/hk/register' && req.method === 'POST') {
    const { name, pwd } = await readBody(req);
    const nm = String(name || '').trim();
    const pw = String(pwd || '');
    if (nm.length < 1 || nm.length > 20) return jsonResp({ ok: false, msg: '姓名需 1-20 字' }, 400);
    if (pw.length < 4) return jsonResp({ ok: false, msg: '密码至少 4 位' }, 400);
    const ex = await kv.get(['hk_user', nm]);
    if (ex.value) return jsonResp({ ok: false, msg: '这个名字已被注册，请直接登录' }, 409);
    await kv.set(['hk_user', nm], { name: nm, pwdHash: await hkHash(pw, nm), created: Date.now() });
    const token = crypto.randomUUID();
    await kv.set(['hk_session', token], nm, { expireIn: HK_SESSION_TTL });
    return jsonResp({ ok: true, token, name: nm });
  }
  if (path === '/api/hk/login' && req.method === 'POST') {
    const { name, pwd } = await readBody(req);
    const nm = String(name || '').trim();
    const pw = String(pwd || '');
    const r = await kv.get<any>(['hk_user', nm]);
    if (!r.value) return jsonResp({ ok: false, msg: '没有找到这个账户，请先创建' }, 404);
    if (r.value.pwdHash !== await hkHash(pw, nm)) return jsonResp({ ok: false, msg: '密码错误' }, 401);
    const token = crypto.randomUUID();
    await kv.set(['hk_session', token], nm, { expireIn: HK_SESSION_TTL });
    return jsonResp({ ok: true, token, name: nm });
  }
  if (path === '/api/hk/me' && req.method === 'GET') {
    const nm = await hkAuthed(req);
    if (!nm) return jsonResp({ ok: false, msg: '未登录' }, 401);
    return jsonResp({ ok: true, name: nm });
  }
  if (path === '/api/hk/logout' && req.method === 'POST') {
    const h = req.headers.get('authorization') || '';
    const token = h.replace(/^Bearer\s+/i, '').trim();
    if (token) await kv.delete(['hk_session', token]);
    return jsonResp({ ok: true });
  }

  // ---------- 跨设备同步：同一账号的错题 / 聊天 / 设置存云端 ----------
  // GET  /api/hk/sync → 取回该账号最新快照
  // POST /api/hk/sync → 上传本机快照（整体覆盖，带服务端时间戳）
  if (path === '/api/hk/sync' && req.method === 'GET') {
    const nm = await hkAuthed(req);
    if (!nm) return jsonResp({ ok: false, msg: '未登录' }, 401);
    const r = await kv.get(['hk_sync', nm]);
    return jsonResp({ ok: true, data: r.value || null });
  }
  if (path === '/api/hk/sync' && req.method === 'POST') {
    const nm = await hkAuthed(req);
    if (!nm) return jsonResp({ ok: false, msg: '未登录' }, 401);
    const body = await readBody(req);
    const payload = {
      q: body.q ?? [],
      freq: body.freq ?? 'daily',
      act: body.act ?? {},
      free: body.free ?? [],
      updatedAt: Date.now(),
      device: String(body.device ?? '').slice(0, 40),
    };
    // 控制体积，避免把异常大的数据写进 KV
    if (JSON.stringify(payload).length > 900_000) {
      return jsonResp({ ok: false, msg: '数据过大' }, 413);
    }
    await kv.set(['hk_sync', nm], payload);
    return jsonResp({ ok: true, updatedAt: payload.updatedAt });
  }

  // ---------- 金小助视觉 AI 代理（密钥藏后端，前端不暴露） ----------
  // 环境变量：HK_AI_KEY（智谱 API Key）、可选 HK_AI_MODEL（默认 glm-4v-flash）
  // 未配置 Key 时返回 configured:false，前端自动回退到免 Key 方案。
  if (path === '/api/hk/ai/config' && req.method === 'GET') {
    return jsonResp({ ok: true, configured: !!(Deno.env.get('HK_AI_KEY') || '') });
  }
  if (path === '/api/hk/vision' && req.method === 'POST') {
    const key = Deno.env.get('HK_AI_KEY') || '';
    const body = await readBody(req);
    const image = body.image, prompt = body.prompt;
    if (!image || !prompt) return jsonResp({ ok: false, msg: '缺少图片或问题' }, 400);
    // 试卷图（尤其高考数学题）识别要 6–15 秒，超时必须给足，否则会识别成 0 道题
    const pickedVision = String(body.visionModel || 'auto');
    const smartVision = pickedVision !== 'auto' ? pickedVision : (Deno.env.get('HK_AI_MODEL') || 'glm-4.1v-thinking-flash');
    const makeBody = (model: string) => ({ model, messages: [{ role: 'user', content: [
      { type: 'text', text: String(prompt) },
      { type: 'image_url', image_url: { url: String(image) } }
    ]}] });
    // 用户自填的 OpenAI 兼容视觉模型（失败自动回退内置智谱）
    const customVision = body.custom === true ? String(body.customVision || '') : '';
    if (customVision && String(body.apiKey || '')) {
      try {
        const hit = await customOpenAI(String(body.baseUrl || ''), String(body.apiKey), customVision, makeBody(customVision).messages, 30000);
        if (hit) return jsonResp({ ok: true, text: hit.text, model: hit.model });
        return jsonResp({ ok: false, msg: '自定义识图模型「' + customVision + '」没有返回内容，请在「模型设置」里清空视觉模型名以用内置识图' }, 502);
      } catch (e) {
        return jsonResp({ ok: false, msg: '自定义识图模型「' + customVision + '」调用失败：' + String((e as Error).message || '').slice(0, 140) + '。建议清空视觉模型名，改用内置识图。' }, 502);
      }
    }
    if (!key) return jsonResp({ ok: false, msg: '视觉 AI 尚未配置密钥', configured: false }, 503);
    // 整张试卷 / 挑错题：快版模型在长提示词下会写坏 JSON、还会漏题，改用推理视觉模型求稳
    if (body.accurate === true || pickedVision !== 'auto') {
      for (const model of [smartVision, 'glm-4v-flash']) {
        try {
          const hit = await zhipuOnce(key, model, makeBody(model), 30000);
          if (hit) return jsonResp({ ok: true, text: hit.text, model: hit.model });
        } catch (_) { /* 换下一个 */ }
      }
      return jsonResp({ ok: false, msg: 'AI 识别这张图超时了，请重试或换张更清晰的图片' }, 502);
    }
    const hit = await zhipuRace(key, smartVision, 'glm-4v-flash', makeBody, 2000, 28000, 24000);
    if (hit) return jsonResp({ ok: true, text: hit.text, model: hit.model });
    // 竞速全失败时顺序重试一次，避免复杂卷子直接变成 0 题
    for (const model of ['glm-4v-flash', smartVision]) {
      try {
        const retry = await zhipuOnce(key, model, makeBody(model), 28000);
        if (retry) return jsonResp({ ok: true, text: retry.text, model: retry.model });
      } catch (_) { /* 继续下一个 */ }
    }
    return jsonResp({ ok: false, msg: 'AI 识别这张图超时了，请重试或换张更清晰的图片' }, 502);
  }

  // ---------- 金小助文本 AI 代理（同一个 Key，解除免费接口限流） ----------
  // POST /api/hk/ai/chat { prompt } 或 { messages: [...] }
  if (path === '/api/hk/ai/chat' && req.method === 'POST') {
    const key = Deno.env.get('HK_AI_KEY') || '';
    const body = await readBody(req);
    const messages = Array.isArray(body.messages) && body.messages.length
      ? body.messages
      : [{ role: 'user', content: String(body.prompt || '') }];
    if (!messages[0] || !messages[0].content) return jsonResp({ ok: false, msg: '缺少问题' }, 400);
    // 用户自填的 OpenAI 兼容接口：不依赖本站内置 Key，失败自动回退内置智谱
    const customText = body.custom === true ? String(body.customText || '') : '';
    // 明确配置了自定义接口却失败时直接报错，不再静默用内置智谱冒充，避免用户以为在用自己的模型
    if (customText && String(body.apiKey || '')) {
      try {
        const hit = await customOpenAI(String(body.baseUrl || ''), String(body.apiKey), customText, messages, 30000);
        if (hit) return jsonResp({ ok: true, text: hit.text, model: hit.model });
        return jsonResp({ ok: false, msg: '自定义模型「' + customText + '」没有返回内容，请在「模型设置」换成当前可用的模型' }, 502);
      } catch (e) {
        return jsonResp({ ok: false, msg: '自定义模型「' + customText + '」调用失败：' + String((e as Error).message || '').slice(0, 140) + '。可能已下架或额度用尽，请到「模型设置」换一个。' }, 502);
      }
    }
    if (!key) return jsonResp({ ok: false, msg: 'AI 尚未配置密钥', configured: false }, 503);
    const pickedText = String(body.textModel || 'auto');
    const smart = pickedText !== 'auto' ? pickedText : (Deno.env.get('HK_AI_TEXT_MODEL') || 'glm-4.5-flash');
    // 指定单一模型时直接调用，失败再回退到自动竞速 / 顺序链
    if (pickedText !== 'auto') {
      try {
        const one = await zhipuOnce(key, pickedText, { model: pickedText, messages }, 25000);
        if (one) return jsonResp({ ok: true, text: one.text, model: one.model });
      } catch (_) { /* 回退 */ }
    }
    // 问答（fast）走并发竞速：4.5 聪明版 2 秒优先窗口，超时立刻用先返回的 4-flash
    if (body.fast === true) {
      const hit = await zhipuRace(key, smart, 'glm-4-flash', (model) => ({ model, messages }), 1200);
      if (hit) return jsonResp({ ok: true, text: hit.text, model: hit.model });
      return jsonResp({ ok: false, msg: 'AI 调用失败，请重试' }, 502);
    }
    // 判卷 / 拆题等结构化任务保持顺序链，优先用聪明的 4.5，失败快速回退
    const models = [smart, 'glm-4-flash', 'glm-4-flash-250414'];
    let lastErr = '';
    for (const model of models) {
      try {
        const resp = await fetch(ZHIPU_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          signal: AbortSignal.timeout(9000),
          body: JSON.stringify({ model, messages })
        });
        const data = await resp.json();
        const text = data?.choices?.[0]?.message?.content;
        if (text) return jsonResp({ ok: true, text: String(text), model });
        lastErr = JSON.stringify(data).slice(0, 200);
      } catch (e) { lastErr = (e as Error).message; }
    }
    return jsonResp({ ok: false, msg: 'AI 调用失败: ' + lastErr }, 502);
  }

  // POST /api/auth/send-code { phone } —— 生成 10 位验证码并（可选）发送短信
  if (path === '/api/auth/send-code' && req.method === 'POST') {
    const { phone } = await readBody(req);
    const p = String(phone || '').trim();
    if (!/^1\d{10}$/.test(p)) return jsonResp({ ok: false, msg: '请输入正确的 11 位手机号' }, 400);
    // 频率限制：同一手机号 60 秒内只能发一次（真短信按条计费）
    const cd = await kv.get(['codeCd', p]);
    if (cd.value) return jsonResp({ ok: false, msg: '发送太频繁，请 1 分钟后再试' }, 429);
    const code = String(Math.floor(1e9 + Math.random() * 9e9)); // 10 位数字
    await kv.set(['code', p], code, { expireIn: 5 * 60 * 1000 }); // 5 分钟有效
    if (smsEnabled) {
      const r = await sendSmsCode(p, code);
      if (!r.ok) return jsonResp({ ok: false, msg: '短信发送失败：' + (r.msg || '请稍后重试') }, 502);
      await kv.set(['codeCd', p], 1, { expireIn: 60 * 1000 });
      return jsonResp({ ok: true, sms: true });
    }
    // 未配置短信渠道：测试模式，验证码直接返回页面显示
    await kv.set(['codeCd', p], 1, { expireIn: 60 * 1000 });
    return jsonResp({ ok: true, sms: false, code });
  }

  // POST /api/auth/verify { phone, code } —— 校验并登录/注册
  if (path === '/api/auth/verify' && req.method === 'POST') {
    const { phone, code } = await readBody(req);
    const p = String(phone || '').trim();
    const c = String(code || '').trim();
    // ---------- 旧管理员入口兼容：手机号和验证码都输口令，也能进管理员账号 ----------
    // 新入口是「账号 guanliyuan + 密码」走 /api/auth/login-pwd，两条路等价。
    const ADMIN_PASS_KEY = ADMIN_PWD;
    if (p === ADMIN_PASS_KEY && c === ADMIN_PASS_KEY) {
      const au = await ensureAdminUser();
      const atoken = crypto.randomUUID();
      await kv.set(['session', atoken], ADMIN_KEY, { expireIn: 365 * 24 * 3600 * 1000 });
      return jsonResp({ ok: true, token: atoken, user: pubUser(au) });
    }
    const saved = await kv.get(['code', p]);
    if (!saved.value || saved.value !== c) {
      return jsonResp({ ok: false, msg: '验证码错误或已过期' }, 400);
    }
    await kv.delete(['code', p]);
    let u = await kv.get(['user', p]);
    if (!u.value) {
      u.value = {
        name: '玩家' + String(Math.floor(1000 + Math.random() * 9000)),
        coins: 0,
        exp: 0,
        level: 1,
        ownedSkins: ['skin_default'],
        ownedGuns: ['gun_pistol'],
        skin: 'skin_default',
        gun: 'gun_pistol',
        kills: 0,
        bcoin: 0,          // B 币：累计击杀每 300 个得 1 枚，用于抽盲盒
        bcoinGiven: 0,     // 已发放过的 B 币数（按累计击杀算，防止重复发）
        skills: [],        // 盲盒抽到的额外技能
        created: Date.now(),
      };
      await kv.set(['user', p], u.value);
    }
    const token = crypto.randomUUID();
    await kv.set(['session', token], p, { expireIn: 365 * 24 * 3600 * 1000 });
    return jsonResp({ ok: true, token, user: pubUser(u.value as Record<string, any>) });
  }

  // POST /api/auth/guest —— 首次进入自动建号：无需手机号/扫码，进游戏就有已保存进度的账号。
  // 客户端只在本地没有 token 时调用一次；后续可在设置里设密码，用「账号 + 密码」在别的设备切回来。
  if (path === '/api/auth/guest' && req.method === 'POST') {
    const ip = getClientIp(req, connInfo);
    const ck = ['gcount', ip || 'unknown'];
    const gc = await kv.get(ck);
    const made = (gc.value as number) || 0;
    if (made >= 60) return jsonResp({ ok: false, msg: '本网络新建账号过多，请稍后再试' }, 429);
    let key = '';
    let id = '';
    for (let i = 0; i < 8 && !key; i++) {
      id = newAccountId();
      const ex = await kv.get(['user', 'g_' + id]);
      if (!ex.value) key = 'g_' + id;
    }
    if (!key) return jsonResp({ ok: false, msg: '账号创建失败，请重试' }, 500);
    const rec = newUserRecord('guest');
    rec.account = id;
    await kv.set(['user', key], rec);
    await kv.set(ck, made + 1, { expireIn: 3600 * 1000 });
    const token = crypto.randomUUID();
    await kv.set(['session', token], key, { expireIn: 365 * 24 * 3600 * 1000 });
    return jsonResp({ ok: true, token, user: pubUser(rec) });
  }

  // POST /api/auth/login-pwd { account, pwd } —— 账号 + 密码登录（切换账号用）
  // 只签发新会话，不删除任何旧会话：已在其它设备登录着的账号不会被踢下线。
  if (path === '/api/auth/login-pwd' && req.method === 'POST') {
    const { account, pwd } = await readBody(req);
    const key = accountKeyOf(String(account || ''));
    if (!key) return jsonResp({ ok: false, msg: '账号格式不对：6 位账号或 11 位手机号' }, 400);
    // 管理员账号不存在时自动建好，保证 guanliyuan / 1@3$ 在任何环境都能登进去
    if (key === ADMIN_KEY) await ensureAdminUser();
    const rec = await kv.get(['user', key]);
    const uu = rec.value as Record<string, any> | null;
    if (!uu) return jsonResp({ ok: false, msg: '账号不存在，请检查账号是否输错' }, 404);
    if (!uu.pwdHash) {
      return jsonResp({ ok: false, msg: '该账号还没设置密码，请在原设备「账号 → 设置密码」后再切换' }, 400);
    }
    const h = await hashPwd(String(pwd || ''), key);
    if (h !== uu.pwdHash) return jsonResp({ ok: false, msg: '密码错误' }, 401);
    if (!isAdminUser(uu) && banInfo(uu).banned) return jsonResp({ ok: false, msg: bannedMsg(uu) }, 403);
    const token = crypto.randomUUID();
    await kv.set(['session', token], key, { expireIn: 365 * 24 * 3600 * 1000 });
    return jsonResp({ ok: true, token, user: pubUser(uu) });
  }

  // ---------- 自建扫码登录（免资质）：电脑出码 → 手机扫 → 手机确认 → 电脑自动登录 ----------
  // 票据流：PC POST /api/auth/qr 拿 ticket+secret（secret 只留在电脑，防止旁人拍码抢登）
  //        → 手机打开 /qr/<ticket>（已登录则直接确认，未登录先手机号登录）
  //        → PC 轮询 /api/auth/qr/status 拿到会话 token，一次性消费

  // POST /api/auth/qr —— 电脑生成扫码票据（5 分钟有效）
  if (path === '/api/auth/qr' && req.method === 'POST') {
    const ticket = crypto.randomUUID().replace(/-/g, '');
    const secret = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await kv.set(['qrt', ticket], { s: secret, state: 0, t: Date.now() }, { expireIn: 5 * 60 * 1000 });
    return jsonResp({ ok: true, ticket, secret, url: 'https://' + url.host + '/qr/' + ticket });
  }

  // GET /api/auth/qr/status?ticket=&s= —— 电脑轮询：state 0=等待 1=已确认(返回 token)
  if (path === '/api/auth/qr/status' && req.method === 'GET') {
    const ticket = String(url.searchParams.get('ticket') || '');
    const s = String(url.searchParams.get('s') || '');
    if (!ticket || !s) return jsonResp({ ok: false, msg: '参数错误' }, 400);
    const q = await kv.get(['qrt', ticket]);
    if (!q.value) return jsonResp({ ok: false, state: -1, msg: '二维码已过期，请刷新' });
    const rec = q.value as any;
    if (rec.s !== s) return jsonResp({ ok: false, msg: '校验失败' }, 403); // 防拍码抢登
    if (rec.state === 1) {
      await kv.delete(['qrt', ticket]); // 一次性，防止重复领取
      return jsonResp({ ok: true, state: 1, token: rec.token });
    }
    return jsonResp({ ok: true, state: 0 });
  }

  // POST /api/auth/captcha —— 防AI验证码：数学题（2 分钟有效，一次性）
  if (path === '/api/auth/captcha' && req.method === 'POST') {
    const a = 3 + Math.floor(Math.random() * 8);
    const b = 1 + Math.floor(Math.random() * 9);
    const op = Math.random() < 0.5 ? '+' : '\u00d7';
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const ans = op === '+' ? a + b : a * b;
    await kv.set(['cap', id], String(ans), { expireIn: 2 * 60 * 1000 });
    return jsonResp({ ok: true, id, q: `${a} ${op} ${b} = ?` });
  }

  // GET /api/online —— 真实在线人数（最近 70 秒活跃的独立访客数）
  if (path === '/api/online' && req.method === 'GET') {
    const now = Date.now();
    // 优先取 TCP 连接的真实客户端 IP（Deno 边缘注入），x-forwarded-for 兜底
    let ip = (connInfo && connInfo.remoteAddr && (connInfo.remoteAddr as any).hostname) || '';
    if (!ip) ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || '';
    ip = String(ip).replace(/^::ffff:/, '');
    if (ip) lastSeen.set(ip, now);
    let stale: string[] = [];
    for (const [k, v] of lastSeen) if (now - v > 70000) stale.push(k);
    for (const k of stale) lastSeen.delete(k);
    return jsonResp({ ok: true, online: lastSeen.size });
  }

  // GET /api/rank —— 线上排行（公开，按经验值降序，Top 50；管理员不出现在榜单）
  if (path === '/api/rank' && req.method === 'GET') {
    // 顺带做一次每日结算：前三名发放/收回专属皮肤（每天只跑一次）
    try { await settleRankRewards(); } catch (e) { console.error('[rank settle]', e); }
    const list = [];
    for await (const e of kv.list({ prefix: ['user'] })) {
      const u = e.value as Record<string, any>;
      if (!u) continue;
      if (u.role === 'admin' || String(e.key[1]) === '__admin__') continue; // 管理员不参与排行
      list.push({
        name: u.name || '玩家',
        level: 1 + Math.floor((u.exp || 0) / 180),
        exp: u.exp || 0,
        coins: u.coins || 0,
      });
    }
    list.sort((a, b) => (b.exp || 0) - (a.exp || 0) || (b.coins || 0) - (a.coins || 0));
    return jsonResp({ ok: true, list: list.slice(0, 50) });
  }

  // GET /api/maps/daily —— 今日地图：按日期确定性随机挑选一张玩家分享的地图（每天更换）
  // ?author=xxx —— 优先挑选「别人」的地图（排除该作者自己的），池子里只有自己的地图时才回退
  // 下发前用 pubMap() 剔除 authorId（作者身份属于内部字段，不能暴露给客户端）
  function pubMap(m: any) {
    if (!m) return m;
    const { authorId, ...rest } = m;
    return rest;
  }
  if (path === '/api/maps/daily' && req.method === 'GET') {
    const e = await kv.get(['maps']);
    const list = (e.value as any[]) || [];
    const date = new Date().toISOString().slice(0, 10);
    if (!list.length) return jsonResp({ ok: true, map: null, date });
    const u = new URL(req.url);
    const author = (u.searchParams.get('author') || '').trim();
    let pool = list;
    if (author) {
      const others = list.filter((m: any) => m && m.author !== author);
      if (others.length) pool = others; // 有别人的地图就优先展示别人的
    }
    let h = 0;
    for (let i = 0; i < date.length; i++) h = (h * 31 + date.charCodeAt(i)) >>> 0;
    const map = pool[h % pool.length];
    return jsonResp({ ok: true, map: pubMap(map), date });
  }

  // GET /api/ban/check —— 客户端自查自己是否被封（只回答持有者本人，不泄露他人信息）
  // authUser() 会把封禁玩家挡在所有业务接口之外，因此需要这个独立入口给出明确提示，
  // 否则客户端只会看到「请先登录」而以为 token 过期，转头又自动建了个新号。
  if (path === '/api/ban/check' && req.method === 'GET') {
    const h2 = req.headers.get('authorization') || '';
    const tk = h2.replace(/^Bearer\s+/i, '').trim();
    if (!tk) return jsonResp({ ok: true, banned: 0 });
    const sr = await kv.get(['session', tk]);
    const key2 = sr.value as string;
    if (!key2) return jsonResp({ ok: true, banned: 0, expired: 1 });
    const ur2 = await kv.get<any>(['user', key2]);
    if (!ur2.value) return jsonResp({ ok: true, banned: 0, expired: 1 });
    const b2 = banInfo(ur2.value);
    return jsonResp({
      ok: true,
      banned: b2.banned ? 1 : 0,
      reason: b2.reason,
      until: b2.until || 0,
      leftText: b2.leftText || '',
      msg: b2.banned ? bannedMsg(ur2.value) : '',
    });
  }

  // GET /api/maps/list —— 分享地图池列表（游玩别人的地图）
  if (path === '/api/maps/list' && req.method === 'GET') {
    const e = await kv.get(['maps']);
    const list = ((e.value as any[]) || [])
      .filter((m: any) => m && Array.isArray(m.cells))
      .sort((a: any, b: any) => (b.ts || 0) - (a.ts || 0))
      .slice(0, 100);
    return jsonResp({ ok: true, list: list.map(pubMap), total: list.length });
  }

  // POST /api/maps/publish —— 分享自定义地图进「每日地图池」
  if (path === '/api/maps/publish' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 12) || '未命名地图';
    const author = String(body.author || '').trim().slice(0, 12) || '玩家';
    const cols = Math.max(4, Math.min(40, body.cols | 0));
    const rows = Math.max(4, Math.min(40, body.rows | 0));
    const cells = body.cells;
    if (!Array.isArray(cells) || cells.length !== rows) {
      return jsonResp({ ok: false, msg: '地图数据错误' }, 400);
    }
    for (const row of cells) {
      if (!Array.isArray(row) || row.length !== cols) {
        return jsonResp({ ok: false, msg: '地图数据错误' }, 400);
      }
      for (const v of row) {
        if (![0, 1, 2, 3].includes(v)) return jsonResp({ ok: false, msg: '地图数据错误' }, 400);
      }
    }
    const filled = (cells as number[][]).flat().filter((v) => v > 0).length;
    if (filled < 1) return jsonResp({ ok: false, msg: '先画点东西再分享吧' }, 400);
    // 生命数（可选）：1~10 的有限值，不接受无限
    const livesRaw = body.lives | 0;
    const lives = (livesRaw >= 1 && livesRaw <= 10) ? livesRaw : 1;
    const e = await kv.get(['maps']);
    const list = (e.value as any[]) || [];
    // 同作者同名地图覆盖，防止刷屏
    const idx = list.findIndex((m: any) => m && m.author === author && m.name === name);
    // 作者身份（登录时记录）：用于「别人玩你的地图 → 给你加钱加经验」。内部字段，不下发客户端
    const am = await authUser(req);
    const rec = { id: crypto.randomUUID(), name, author, cols, rows, cells, lives, ts: Date.now(), authorId: am ? am.phone : null };
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    while (list.length > 200) list.shift(); // 池子上限 200 张，超出淘汰最旧的
    await kv.set(['maps'], list);
    return jsonResp({ ok: true, total: list.length });
  }

  // 以下接口均需登录
  const auth = await authUser(req);
  if (!auth) return jsonResp({ ok: false, msg: '请先登录' }, 401);
  const u = auth.user;

  // ======================= 管理员后台（role === 'admin' 才可访问） =======================
  // GET /api/admin/players —— 全服玩家列表（不含管理员自己），按最近活跃排序
  if (path === '/api/admin/players' && req.method === 'GET') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const rows: any[] = [];
    for await (const e of kv.list<any>({ prefix: ['user'] })) {
      const p = e.value as Record<string, any>;
      if (!p) continue;
      const key = String(e.key[1]);
      if (key === ADMIN_KEY || p.role === 'admin') continue;
      const bi = banInfo(p);
      rows.push({
        key,
        name: p.name || '',
        account: p.account || (key.startsWith('g_') ? key.slice(2) : key),
        level: 1 + Math.floor((p.exp || 0) / 180),
        exp: p.exp || 0,
        coins: p.coins || 0,
        bcoin: Math.round((Number(p.bcoin) || 0) * 100) / 100,
        kills: p.kills || 0,
        mapPlays: p.mapPlays || 0,
        skin: p.skin || '',
        gun: p.gun || '',
        skins: (p.ownedSkins || []).length,
        guns: (p.ownedGuns || []).length,
        friends: (p.friends || []).length,
        skills: (p.skills || []).length,
        hasPwd: p.pwdHash ? 1 : 0,
        kind: p.kind || '',
        banned: bi.banned ? 1 : 0,
        banReason: bi.reason || '',
        banAt: p.banAt || 0,
        banUntil: bi.until || 0,
        banLeft: bi.leftText || '',
        created: p.created || 0,
      });
    }
    rows.sort((a, b) => (b.created || 0) - (a.created || 0));
    return jsonResp({ ok: true, list: rows, total: rows.length });
  }

  // GET /api/admin/player?key= —— 单个玩家详细信息（含地图发布数、创作皮肤数、最近聊天数）
  if (path === '/api/admin/player' && req.method === 'GET') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const key = String(url.searchParams.get('key') || '');
    const r = await kv.get<any>(['user', key]);
    if (!r.value) return jsonResp({ ok: false, msg: '玩家不存在' }, 404);
    const p = r.value as Record<string, any>;
    const bi = banInfo(p);
    // 创作了多少皮肤 + 被多少人使用
    let skinMade = 0, skinUsed = 0;
    for await (const e of kv.list<any>({ prefix: ['skin'] })) {
      const s = e.value as Record<string, any>;
      if (!s || s.creatorId !== key) continue;
      skinMade++;
      skinUsed += Object.keys(s.usedBy || {}).length;
    }
    // 分享了几张地图、被玩了多少次
    let maps = 0;
    for (const m of ((await kv.get<any[]>(['maps'])).value || [])) {
      if (m && m.authorId === key) maps++;
    }
    // 最近友好/clan？这里给最近的聊天条数（私信留存在 ['chat', kA, kB] 结构）
    let chatRooms = 0, chatMsgs = 0;
    for await (const e of kv.list<any>({ prefix: ['chat'] })) {
      if (!e.value) continue;
      const kk = String(e.key[1] || '');
      const kk2 = String(e.key[2] || '');
      if (kk !== key && kk2 !== key) continue;
      chatRooms++;
      chatMsgs += Array.isArray(e.value) ? e.value.length : 0;
    }
    return jsonResp({
      ok: true,
      player: {
        key,
        name: p.name || '',
        account: p.account || (key.startsWith('g_') ? key.slice(2) : key),
        role: p.role || 'player',
        level: 1 + Math.floor((p.exp || 0) / 180),
        exp: p.exp || 0,
        expSpent: p.expSpent || 0,
        coins: p.coins || 0,
        bcoin: Math.round((Number(p.bcoin) || 0) * 100) / 100,
        kills: p.kills || 0,
        mapPlays: p.mapPlays || 0,
        skin: p.skin || '',
        gun: p.gun || '',
        ownedSkins: p.ownedSkins || [],
        ownedGuns: p.ownedGuns || [],
        skills: p.skills || [],
        upgrades: p.upgrades || {},
        friends: p.friends || [],
        pass: p.pass ? 1 : 0,
        hasPwd: p.pwdHash ? 1 : 0,
        kind: p.kind || '',
        created: p.created || 0,
        banned: bi.banned ? 1 : 0,
        banReason: bi.reason || '',
        banAt: p.banAt || 0,
        banUntil: bi.until || 0,
        banLeft: bi.leftText || '',
        banBy: p.banBy || '',
        stats: { skinMade, skinUsed, maps, chatRooms, chatMsgs },
      },
    });
  }

  // POST /api/admin/ban { key, reason?, hours? } —— 封禁玩家（hours<=0 或省略 = 永久）
  // hours 支持小数（前端档位：0.5/1/6/24/72/168/720），上限 1 年
  if (path === '/api/admin/ban' && req.method === 'POST') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const { key, reason, hours } = await readBody(req);
    const kk = String(key || '');
    if (!kk || kk === ADMIN_KEY) return jsonResp({ ok: false, msg: '不能封禁管理员账号' }, 400);
    const r = await kv.get<any>(['user', kk]);
    if (!r.value) return jsonResp({ ok: false, msg: '玩家不存在' }, 404);
    const p = r.value as Record<string, any>;
    if (p.role === 'admin') return jsonResp({ ok: false, msg: '不能封禁管理员账号' }, 400);
    let h = Number(hours);
    if (!isFinite(h) || h <= 0) h = 0;                 // 0 = 永久
    h = Math.min(h, 24 * 365);                          // 最多 1 年
    p.banned = 1;
    p.banReason = String(reason || '').trim().slice(0, 60);
    p.banAt = Date.now();
    p.banUntil = h > 0 ? Date.now() + Math.round(h * 3600_000) : 0;
    p.banHours = h;
    p.banBy = String(u.name || '管理员');
    await kv.set(['user', kk], p);
    // 不删会话：authUser() 已统一拦截，业务能力等于立刻下线。
    // 保留会话是为了让 /api/ban/check 还能认出他是谁——删了的话客户端只会当成 token 过期，
    // 转头调 /api/auth/guest 自动建个新号，封禁就被绕过去了。
    return jsonResp({ ok: true, banned: 1 });
  }

  // POST /api/admin/unban { key } —— 解封（此人需要重新登录）
  if (path === '/api/admin/unban' && req.method === 'POST') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const { key } = await readBody(req);
    const kk = String(key || '');
    const r = await kv.get<any>(['user', kk]);
    if (!r.value) return jsonResp({ ok: false, msg: '玩家不存在' }, 404);
    const p = r.value as Record<string, any>;
    p.banned = 0;
    p.banReason = '';
    p.banAt = 0;
    p.banUntil = 0;
    p.banHours = 0;
    p.banBy = '';
    await kv.set(['user', kk], p);
    return jsonResp({ ok: true, banned: 0 });
  }

  // ======================= 外挂检测（客户端上报 + 服务端聚合评分） =======================
  // 判定放服务端：客户端只上报「证据」，不自己下结论，避免被本地篡改后自证清白。
  // 权重：越不可能在正常游玩中出现的信号，权重越高。
  const CHEAT_W: Record<string, number> = {
    speed: 15,       // 位移速度超过理论上限（含增益叠乘）
    fire_rate: 20,   // 开火间隔短于武器射速上限
    damage: 20,      // 单发伤害高于武器/升级理论上限
    hp: 25,          // 血量越界（超过上限 / 负数）
    resource: 30,    // 金币/经验增速超产出上限
    tamper: 25,      // 快照数值非法（NaN / 越界）——别人视角看到的异常
    stat: 25,        // 对局统计异常（击杀效率 / 秒伤离谱）
  };
  const CHEAT_DEDUPE_MS = 30_000;   // 同一账号同一信号 30 秒内只记一次
  const CHEAT_AUTO_SCORE = 60;      // 自动封禁阈值
  const CHEAT_AUTO_KINDS = 2;       // 且至少命中 2 种不同信号，防单点误判
  const CHEAT_AUTO_HOURS = 24;      // 自动封禁时长（小时）
  const CHEAT_MAX_NOTE = 240;

  // POST /api/cheat/report { code, slot, room, detail? } —— 只有房间内的人能上报
  // 被举报者由「服务端记录的房间成员表 + slot」定位，绝不信客户端传来的 key：
  // 否则任何人都能伪造 key 把别人刷上黑名单。
  if (path === '/api/cheat/report' && req.method === 'POST') {
    const body4 = await readBody(req);
    const detail: any = body4.detail || {};
    const code = body4.code;
    const room = body4.room;
    const slot = body4.slot;
    const c = String(code || '').trim();
    const w = CHEAT_W[c];
    if (!w) return jsonResp({ ok: false, msg: '未知的检测类型' }, 400);
    const rroom = String(room || '').trim();
    const sslot = Math.floor(Number(slot));
    if (!rroom || !isFinite(sslot)) return jsonResp({ ok: true, ignored: 1 });
    const rreg = await roomReg(rroom);
    if (!rreg) return jsonResp({ ok: true, ignored: 1 });
    // 上报者必须本人就在这间房里（host 或 guest），防止场外人诬告
    const myKey = String(u.key || auth.phone || '');
    const inRoom = myKey && (rreg.hostKey === myKey || (rreg.guests || []).some((g: any) => g.key === myKey));
    if (!inRoom) return jsonResp({ ok: false, msg: '不在该房间内' }, 403);
    let tkey = '';
    if (sslot <= 1) tkey = String(rreg.hostKey || '');
    else {
      const gg = (rreg.guests || []).find((g: any) => Number(g.slot) === sslot);
      tkey = String((gg && gg.key) || '');
    }
    if (!tkey || tkey === ADMIN_KEY) return jsonResp({ ok: true, ignored: 1 });
    const ur = await kv.get<any>(['user', tkey]);
    if (!ur.value) return jsonResp({ ok: true, ignored: 1 });
    const now = Date.now();
    const rec: any = (await kv.get<any>(['cheat', tkey])).value || { score: 0, codes: {}, first: now, last: 0, notes: [] };
    const lastAt = Number(rec.codes[c] || 0);
    if (lastAt && now - lastAt < CHEAT_DEDUPE_MS) return jsonResp({ ok: true, dedup: 1 });
    rec.codes[c] = now;
    rec.score = Math.min(999, Number(rec.score || 0) + w);
    rec.last = now;
    rec.notes = Array.isArray(rec.notes) ? rec.notes : [];
    rec.notes.unshift({
      t: now, c,
      by: String(u.key || u.phone || ''),
      room: String(room || '').slice(0, 12),
      d: String((detail && detail.msg) || '').slice(0, CHEAT_MAX_NOTE),
    });
    rec.notes = rec.notes.slice(0, 20);
    await kv.set(['cheat', tkey], rec);

    // 自动处罚：分数够高且信号种类够多，才自动限时封禁（只执行一次，误判可后台解封）
    const kinds = Object.keys(rec.codes).length;
    let auto = 0;
    if (Number(rec.score) >= CHEAT_AUTO_SCORE && kinds >= CHEAT_AUTO_KINDS && !banInfo(ur.value).banned) {
      const p = ur.value as Record<string, any>;
      p.banned = 1;
      p.banReason = '系统自动检测：外挂嫌疑';
      p.banAt = now;
      p.banUntil = now + CHEAT_AUTO_HOURS * 3600_000;
      p.banHours = CHEAT_AUTO_HOURS;
      p.banBy = 'anti-cheat';
      await kv.set(['user', tkey], p);
      auto = 1;
    }
    return jsonResp({ ok: true, score: rec.score, kinds, auto });
  }

  // GET /api/admin/cheaters —— 可疑玩家列表（管理员）
  if (path === '/api/admin/cheaters' && req.method === 'GET') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const rows: any[] = [];
    for await (const e of kv.list<any>({ prefix: ['cheat'] })) {
      const r = e.value as any; if (!r) continue;
      const key = String(e.key[1]);
      const ur2 = await kv.get<any>(['user', key]);
      const p = (ur2.value || {}) as Record<string, any>;
      if (p.role === 'admin') continue;
      const b = banInfo(p);
      rows.push({
        key, name: p.name || '', account: p.account || (key.startsWith('g_') ? key.slice(2) : key),
        score: Number(r.score || 0), kinds: Object.keys(r.codes || {}).length,
        codes: r.codes || {}, first: r.first || 0, last: r.last || 0,
        notes: (r.notes || []).slice(0, 6), banned: b.banned ? 1 : 0,
        banUntil: b.until || 0, banLeft: b.leftText || '', banReason: b.reason || '',
      });
    }
    rows.sort((a, b) => b.score - a.score || b.last - a.last);
    return jsonResp({ ok: true, list: rows, autoScore: CHEAT_AUTO_SCORE, autoKinds: CHEAT_AUTO_KINDS });
  }

  // POST /api/admin/cheat-clear { key } —— 清除误判记录（管理员）
  if (path === '/api/admin/cheat-clear' && req.method === 'POST') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const { key } = await readBody(req);
    const kk = String(key || '');
    await kv.delete(['cheat', kk]);
    return jsonResp({ ok: true });
  }

  // GET /api/admin/rooms —— 全服房间列表（含私有房，管理员可隐身进入观战）
  if (path === '/api/admin/rooms' && req.method === 'GET') {
    if (!isAdminUser(u)) return jsonResp({ ok: false, msg: '没有权限' }, 403);
    const list: any[] = [];
    const now = Date.now();
    for await (const e of kv.list<any>({ prefix: ['room'] })) {
      const reg = e.value as any; if (!reg) continue;
      if (now - reg.ts > KV_ROOM_TTL) continue;
      list.push({
        room: reg.room, n: (reg.guests || []).length + 1, cap: reg.cap || 0,
        mode: reg.mode || 'public', gm: reg.gm || 'coop',
        created: reg.created || 0, age: Math.round((now - (reg.created || now)) / 1000),
        host: reg.host || '',
        members: await roomMembers(reg),   // 含账号：管理员观战时要认人
      });
    }
    list.sort((a, b) => b.created - a.created);
    // spectators：正在隐身观战的管理员连接数（本 isolate 视图，跨 isolate 只显示 0）
    for (const r of list) {
      let sp = 0;
      for (const [, cc] of conns) if (cc.spectate === r.room) sp++;
      r.spectators = sp;
    }
    return jsonResp({ ok: true, list });
  }

  // POST /api/maps/delete { id } —— 从分享池删除地图（管理员，或该地图的发布者本人）
  if (path === '/api/maps/delete' && req.method === 'POST') {
    const { id } = await readBody(req);
    const e = await kv.get(['maps']);
    const list = (e.value as any[]) || [];
    const idx = list.findIndex((m: any) => m && m.id === id);
    if (idx < 0) return jsonResp({ ok: false, msg: '地图不存在' }, 404);
    const m = list[idx];
    const isAdmin = u.role === 'admin';
    const isAuthor = !!(m.authorId && m.authorId === u.phone);
    if (!isAdmin && !isAuthor) return jsonResp({ ok: false, msg: '只能删除自己发布的地图' }, 403);
    list.splice(idx, 1);
    await kv.set(['maps'], list);
    return jsonResp({ ok: true, total: list.length });
  }

  // POST /api/auth/qr/confirm { ticket, name?, captcha?, captchaId? } —— 手机确认登录
  // 新账号（还是默认名 玩家XXXX）必须先创建全局唯一的用户名，并过数学验证码（防AI刷号）
  if (path === '/api/auth/qr/confirm' && req.method === 'POST') {
    const body = await readBody(req);
    const ticket = String(body.ticket || '');
    if (!ticket) return jsonResp({ ok: false, msg: '参数错误' }, 400);
    const q = await kv.get(['qrt', ticket]);
    if (!q.value) return jsonResp({ ok: false, msg: '二维码已过期，请刷新重试' }, 410);
    const rec = q.value as any;
    if (isDefaultName(String(u.name || ''))) {
      // 首次起名：必须过验证码（防AI）
      const capId = String(body.captchaId || '');
      const capAns = String(body.captcha || '').trim();
      const saved = await kv.get(['cap', capId]);
      if (!saved.value || String(saved.value) !== capAns) {
        return jsonResp({ ok: false, msg: '验证码错误，请重试' }, 400);
      }
      await kv.delete(['cap', capId]);
      const n = String(body.name || '').trim().slice(0, 12);
      if (!/^[\u4e00-\u9fa5A-Za-z0-9_]{2,12}$/.test(n)) {
        return jsonResp({ ok: false, msg: '用户名需 2-12 位中文/字母/数字/下划线' }, 400);
      }
      if (await nameTaken(n, auth.phone)) {
        return jsonResp({ ok: false, msg: '该用户名已被使用，换一个吧' }, 409);
      }
      u.name = n;
      await kv.set(['user', auth.phone], u);
    }
    // 确认：把手机端会话 token 交给电脑（同一账号，token 复用，一年有效）
    const h = req.headers.get('authorization') || '';
    const token = h.replace(/^Bearer\s+/i, '').trim();
    if (!token) return jsonResp({ ok: false, msg: '会话异常' }, 401);
    rec.state = 1;
    rec.token = token;
    await kv.set(['qrt', ticket], rec);
    return jsonResp({ ok: true });
  }

  // POST /api/auth/logout —— 退出登录（仅删除服务端会话，保留账号数据）
  if (path === '/api/auth/logout' && req.method === 'POST') {
    const h = req.headers.get('authorization') || '';
    const token = h.replace(/^Bearer\s+/i, '').trim();
    if (token) await kv.delete(['session', token]);
    return jsonResp({ ok: true });
  }

  // POST /api/user/delete —— 注销账号（删除用户数据 + 会话，不可恢复）
  if (path === '/api/user/delete' && req.method === 'POST') {
    await kv.delete(['user', auth.phone]);
    const h = req.headers.get('authorization') || '';
    const token = h.replace(/^Bearer\s+/i, '').trim();
    if (token) await kv.delete(['session', token]);
    return jsonResp({ ok: true });
  }

  // GET /api/user/me
  if (path === '/api/user/me' && req.method === 'GET') {
    // 登录后也触发一次结算：进了前三就能立刻拿到皮肤，不用等打开排行榜
    try { await settleRankRewards(); } catch (e) { console.error('[rank settle]', e); }
    const fresh = await kv.get(['user', auth.phone]);
    return jsonResp({ ok: true, user: pubUser((fresh.value as Record<string, any>) || u) });
  }

  // POST /api/user/name { name } —— 修改用户名（全局唯一，重名拒绝）
  if (path === '/api/user/name' && req.method === 'POST') {
    const { name } = await readBody(req);
    const n = String(name || '').trim().slice(0, 12);
    if (!n) return jsonResp({ ok: false, msg: '名字不能为空' }, 400);
    if (/^玩家\d{4}$/.test(n)) return jsonResp({ ok: false, msg: '这个名字不能使用' }, 400);
    if (await nameTaken(n, auth.phone)) {
      return jsonResp({ ok: false, msg: '该用户名已被使用，换一个吧' }, 409);
    }
    u.name = n;
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }

  // POST /api/user/password { pwd } —— 设置 / 修改密码（登录态）。
  // 设过密码后，别的设备点「切换账号」输入账号 + 密码即可切到这个账号。
  if (path === '/api/user/password' && req.method === 'POST') {
    const { pwd } = await readBody(req);
    const p = String(pwd || '');
    if (p.length < 6 || p.length > 20) return jsonResp({ ok: false, msg: '密码需 6-20 位' }, 400);
    // 老账号（手机号注册）补一个登录名：手机号账号就用手机号登录
    if (!u.account) {
      u.account = /^1\d{10}$/.test(auth.phone) ? auth.phone : null;
    }
    u.pwdHash = await hashPwd(p, auth.phone);
    u.pwdSetAt = Date.now();
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }

  // POST /api/user/buy { item } —— 购买皮肤/枪（枪械需达到解锁等级）
  if (path === '/api/user/buy' && req.method === 'POST') {
    const { item } = await readBody(req);
    const def = SHOP_ITEMS[String(item || '')];
    if (!def) return jsonResp({ ok: false, msg: '商品不存在' }, 400);
    if ((def.lv || 1) > (u.level as number)) {
      return jsonResp({ ok: false, msg: `需要 Lv.${def.lv} 才能解锁该武器` }, 400);
    }
    // 盲盒专属皮肤：商城不卖，只能用 B 币抽
    if (def.box) {
      return jsonResp({ ok: false, msg: '这款是盲盒专属，请在盲盒里用 B 币抽取' }, 400);
    }
    // 排行榜专属皮肤：非卖品，只能靠每天结算进前三拿到
    if (def.rank) {
      return jsonResp({ ok: false, msg: `这款是排行榜第 ${def.rank} 名专属，冲进前三即可获得` }, 400);
    }
    // 通行证皮肤：每款有独立的累计击杀门槛（原本统一 PASS_KILLS，现在分档）
    if (def.pass) {
      const req2 = def.killReq || PASS_KILLS;
      if ((u.kills as number) < req2) {
        return jsonResp({
          ok: false,
          msg: `需要累计击杀 ${req2} 个敌人才解锁「${def.name}」（当前 ${u.kills || 0}）`,
        }, 400);
      }
    }
    // 通行证武器仍按「是否已获得战斗通行证」判断
    if (def.type === 'gun' && PASS_GUNS.has(String(item)) && !u.pass) {
      return jsonResp({ ok: false, msg: `需要战斗通行证（累计击杀 ${PASS_KILLS} 个敌人）才能解锁` }, 400);
    }
    const owned: string[] = def.type === 'skin' ? u.ownedSkins : u.ownedGuns;
    if (owned.includes(item as string)) return jsonResp({ ok: false, msg: '已拥有该物品' }, 400);
    if ((u.coins as number) < def.price) return jsonResp({ ok: false, msg: '金币不足' }, 400);
    u.coins = (u.coins as number) - def.price;
    owned.push(item as string);
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }

  // ---------- 每日商店：每天刷新一批折扣商品，每人每款每日限购一次 ----------
  // 商品按「日期 + 商品 id」确定性生成：同一天所有人看到的是同一批，跨天自动换新，
  // 不需要额外的定时任务或后台写入（Deno Deploy 上最省事也最可靠）。
  function dailyShop(date: string) {
    const pool = Object.keys(SHOP_ITEMS).filter((k) => {
      const d = SHOP_ITEMS[k];
      return d.price > 0 && !d.box && !d.pass && !d.rank;   // 非卖品（盲盒/通行证/排行奖励）不进每日商店
    });
    const hash = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; };
    // 确定性洗牌：按 hash(date + id) 排序。皮肤、枪械各取 2 件（池子不够就少取），
    // 免得某天刷出来的全是皮肤（纯按全池排序时实测会出现 4 连皮肤）。
    const byType = (t: 'skin' | 'gun', n: number) =>
      pool.filter((id) => SHOP_ITEMS[id].type === t)
        .map((id) => ({ id, h: hash(date + '#' + id) }))
        .sort((a, b) => a.h - b.h)
        .slice(0, n);
    const scored = [...byType('skin', 2), ...byType('gun', 2)];
    const picked = scored.map(({ id, h }) => {
      const d = SHOP_ITEMS[id];
      const offs = [50, 60, 70, 80];                       // 5~8 折
      const off = offs[h % offs.length];
      return {
        id, type: d.type, name: d.name,
        price: Math.max(1, Math.round(d.price * off / 100)),
        orig: d.price, off, lv: d.lv || 1,
      };
    });
    return picked;
  }
  // GET /api/shop/daily —— 今日商品 + 我已买过哪些 + 距下次刷新秒数
  if (path === '/api/shop/daily' && req.method === 'GET') {
    const date = todayStr();
    const ds = (u.dailyShop as { date?: string; bought?: string[] } | null) || {};
    const bought = ds.date === date ? (ds.bought || []) : [];
    // 距东八区次日 0 点的秒数
    const now = Date.now();
    const next = new Date(date + 'T00:00:00+08:00').getTime() + 86400000;
    return jsonResp({
      ok: true, date, items: dailyShop(date), bought,
      level: 1 + Math.floor((u.exp || 0) / 180),   // 给客户端判断「等级够不够」
      refreshIn: Math.max(0, Math.round((next - now) / 1000)),
    });
  }
  // POST /api/shop/buy { item } —— 以每日折扣价购买（每款每日限购 1 次）
  if (path === '/api/shop/buy' && req.method === 'POST') {
    const { item } = await readBody(req);
    const id = String(item || '');
    const date = todayStr();
    const goods = dailyShop(date).find((g) => g.id === id);
    if (!goods) return jsonResp({ ok: false, msg: '这件商品今天不在特惠列表里' }, 400);
    const ds = (u.dailyShop as { date?: string; bought?: string[] } | null) || {};
    const bought: string[] = ds.date === date ? (ds.bought || []) : [];
    if (bought.includes(id)) return jsonResp({ ok: false, msg: '今天已经买过这件了，明天再来看看' }, 400);
    const def = SHOP_ITEMS[id];
    if ((def.lv || 1) > (u.level as number)) {
      return jsonResp({ ok: false, msg: `需要 Lv.${def.lv} 才能解锁该武器` }, 400);
    }
    const owned: string[] = def.type === 'skin' ? u.ownedSkins : u.ownedGuns;
    if (owned.includes(id)) return jsonResp({ ok: false, msg: '已拥有该物品' }, 400);
    if ((u.coins as number) < goods.price) return jsonResp({ ok: false, msg: '金币不足' }, 400);
    u.coins = (u.coins as number) - goods.price;
    owned.push(id);
    u.dailyShop = { date, bought: bought.concat([id]) };
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u), price: goods.price });
  }

  // POST /api/user/equip { item } —— 装备
  if (path === '/api/user/equip' && req.method === 'POST') {
    const { item } = await readBody(req);
    const def = SHOP_ITEMS[String(item || '')];
    if (!def) return jsonResp({ ok: false, msg: '物品不存在' }, 400);
    const owned: string[] = def.type === 'skin' ? u.ownedSkins : u.ownedGuns;
    if (!owned.includes(item as string)) return jsonResp({ ok: false, msg: '尚未拥有' }, 400);
    if (def.type === 'skin') u.skin = item;
    else u.gun = item;
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }

  // ======================= 玩家创作皮肤（UGC） =======================
  // 花 1B 创建一款自定义皮肤（80x80 透明 PNG，可图库导入也可手绘），进公共列表；
  // 别人每装备一次（每个玩家只计一次），创作者得 CREATOR_REWARD_B 枚 B 币。
  // GET /api/skin/list —— 公共自定义皮肤，按使用人数降序（同人数时新的在前）
  if (path === '/api/skin/list' && req.method === 'GET') {
    const out: any[] = [];
    const it = kv.list<any>({ prefix: ['skin'] });
    for await (const e of it) if (e.value && e.value.id) out.push(e.value);
    out.sort((a, b) =>
      (Object.keys(b.usedBy || {}).length - Object.keys(a.usedBy || {}).length) ||
      ((b.createdAt || 0) - (a.createdAt || 0)));
    const top = out.slice(0, SKIN_LIST_MAX);
    // 自己正穿着的皮肤即使掉出前 30 也要带回来，否则刷新后客户端找不到它的贴图会退回默认皮肤
    const my = String(u.skin || '');
    if (my.startsWith('sk_') && !top.some((s) => s.id === my)) {
      const mine = await loadSkin(my);
      if (mine) top.push(mine);
    }
    return jsonResp({ ok: true, list: top.map(pubSkin) });
  }

  // POST /api/skin/create { name, img } —— 花 1B 发布一款自定义皮肤
  if (path === '/api/skin/create' && req.method === 'POST') {
    const { name, img } = await readBody(req);
    const nm = String(name || '').trim().slice(0, SKIN_NAME_MAX);
    if (!nm) return jsonResp({ ok: false, msg: '请给皮肤起个名字' }, 400);
    const im = String(img || '');
    if (!im.startsWith('data:image/png;base64,')) {
      return jsonResp({ ok: false, msg: '皮肤图片格式不对（需要 PNG）' }, 400);
    }
    if (im.length > SKIN_IMG_MAX) {
      return jsonResp({ ok: false, msg: '皮肤图片太大了，请画得简单一点再试' }, 400);
    }
    const bc = Number(u.bcoin) || 0;
    if (bc < SKIN_CREATE_COST) {
      return jsonResp({ ok: false, msg: `B 币不足（需要 ${SKIN_CREATE_COST} 枚，当前 ${bc}）` }, 400);
    }
    // 8 次重试生成不冲突的 id（撞库概率极低，但也别死循环）
    let id = newSkinId();
    for (let i = 0; i < 8; i++) { if (!(await loadSkin(id))) break; id = newSkinId(); }
    const s = {
      id, name: nm, img: im,
      creatorId: auth.phone,
      creatorName: String(u.name || '').trim() || '匿名',
      usedBy: {} as Record<string, number>,
      createdAt: Date.now(),
    };
    u.bcoin = Math.round((bc - SKIN_CREATE_COST) * 100) / 100;
    await kv.set(['skin', id], s);
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, skin: pubSkin(s), user: pubUser(u) });
  }

  // POST /api/skin/equip { id } —— 免费装备自定义皮肤；首次使用给创作者发 0.02B
  if (path === '/api/skin/equip' && req.method === 'POST') {
    const { id } = await readBody(req);
    const s = await loadSkin(String(id || ''));
    if (!s) return jsonResp({ ok: false, msg: '皮肤不存在' }, 400);
    u.skin = String(s.id);
    if (!s.usedBy) s.usedBy = {};
    let rewarded = 0;
    if (!s.usedBy[auth.phone]) {
      s.usedBy[auth.phone] = Date.now();
      // 每个玩家只计一次：换下再换上不会重复发奖励
      const cr = await kv.get<any>(['user', s.creatorId]);
      if (cr.value) {
        cr.value.bcoin = Math.round(((Number(cr.value.bcoin) || 0) + CREATOR_REWARD_B) * 100) / 100;
        await kv.set(['user', s.creatorId], cr.value);
        rewarded = CREATOR_REWARD_B;
      }
    }
    await kv.set(['skin', String(s.id)], s);
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u), skin: pubSkin(s), rewarded });
  }

  // POST /api/user/upgrade { item } —— 花经验升级武器/皮肤技能/手榴弹
  // 经验只是「消耗品」：等级与排行仍按累计 exp 计算，不受 expSpent 影响
  if (path === '/api/user/upgrade' && req.method === 'POST') {
    const { item } = await readBody(req);
    const def = UPGRADE_ITEMS[String(item || '')];
    if (!def) return jsonResp({ ok: false, msg: '升级项不存在' }, 400);
    // 只有已拥有的物品才能升级
    if (def.type === 'gun' && !(u.ownedGuns as string[]).includes(item as string))
      return jsonResp({ ok: false, msg: '尚未拥有该武器' }, 400);
    if (def.type === 'skin' && !(u.ownedSkins as string[]).includes(item as string))
      return jsonResp({ ok: false, msg: '尚未拥有该皮肤' }, 400);
    const ups: Record<string, number> = u.upgrades || {};
    const lv = ups[item as string] || 0;
    if (lv >= UPGRADE_MAX_LV) return jsonResp({ ok: false, msg: '已满级' }, 400);
    if (u.role === 'admin') {
      // 管理员：免费升级，不消耗经验
      ups[item as string] = lv + 1;
      u.upgrades = ups;
      await kv.set(['user', auth.phone], u);
      return jsonResp({ ok: true, user: pubUser(u) });
    }
    const cost = upgCost(lv);
    const spendable = Math.max(0, (u.exp as number) - ((u.expSpent as number) || 0));
    if (spendable < cost) return jsonResp({ ok: false, msg: `经验不足（可花 ${spendable}，需 ${cost}）` }, 400);
    u.expSpent = ((u.expSpent as number) || 0) + cost;
    ups[item as string] = lv + 1;
    u.upgrades = ups;
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }



  // POST /api/friend/add { name } —— 加好友（双方各自调用一次，互为好友）
  if (path === '/api/friend/add' && req.method === 'POST') {
    const { name } = await readBody(req);
    const friend = String(name || '').trim().slice(0, 12);
    if (!friend) return jsonResp({ ok: false, msg: '好友昵称为空' }, 400);
    const friends: string[] = (u.friends as string[]) || [];
    if (!friends.includes(friend)) friends.push(friend);
    u.friends = friends;
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }
  // POST /api/friend/remove { name }
  if (path === '/api/friend/remove' && req.method === 'POST') {
    const { name } = await readBody(req);
    const friend = String(name || '').trim().slice(0, 12);
    const friends: string[] = ((u.friends as string[]) || []).filter((f) => f !== friend);
    u.friends = friends;
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u) });
  }

  // POST /api/pm/send { toName, text } —— 私信：写入对方收件箱 + 在线时 WS 实时投递
  if (path === '/api/pm/send' && req.method === 'POST') {
    const { toName, text } = await readBody(req);
    const to = String(toName || '').trim().slice(0, 12);
    const t = String(text || '').trim().slice(0, CHAT_TEXT_MAX);
    if (!to) return jsonResp({ ok: false, msg: '接收方为空' }, 400);
    if (!t) return jsonResp({ ok: false, msg: '内容为空' }, 400);
    if (to === u.name) return jsonResp({ ok: false, msg: '不能给自己发私信' }, 400);
    const msgItem = { from: u.name, text: t, ts: Date.now() };
    await pmInboxPush(to, msgItem);
    // 在线实时投递（broadcast 覆盖所有 isolate）
    broadcast({ type: 'pm', toName: to, from: u.name, text: t, ts: msgItem.ts, gift: null });
    return jsonResp({ ok: true });
  }

  // GET /api/pm/history —— 拉取并清空自己的私信收件箱（离线期间收到的私信）
  if (path === '/api/pm/history' && req.method === 'GET') {
    const key = ['pm', u.name];
    const cur = await kv.get(key);
    const arr: any[] = (cur.value as any[]) || [];
    if (arr.length) await kv.set(key, []);
    return jsonResp({ ok: true, d: arr });
  }

  // POST /api/gift/send { toName, kind, item } —— 赠送皮肤/枪械/技能（转移后自己失去）
  if (path === '/api/gift/send' && req.method === 'POST') {
    const { toName, kind, item } = await readBody(req);
    const to = String(toName || '').trim().slice(0, 12);
    const it = String(item || '');
    const k = String(kind || '');
    if (!to || !it || !['skin', 'gun', 'skill'].includes(k)) {
      return jsonResp({ ok: false, msg: '参数错误' }, 400);
    }
    if (to === u.name) return jsonResp({ ok: false, msg: '不能送给自己' }, 400);
    // 只能送给好友（客户端私信列表本来就只有好友，这里再兜底校验）
    const friends: string[] = (u.friends as string[]) || [];
    if (!friends.includes(to)) return jsonResp({ ok: false, msg: '只能赠送给好友' }, 400);
    // 校验持有 & 装备状态
    if (k === 'skin') {
      const owned: string[] = (u.ownedSkins as string[]) || [];
      if (it === 'skin_default') return jsonResp({ ok: false, msg: '初始皮肤不能赠送' }, 400);
      if (!owned.includes(it)) return jsonResp({ ok: false, msg: '你没有这个皮肤' }, 400);
      if (u.skin === it) return jsonResp({ ok: false, msg: '装备中的皮肤不能赠送，先换一个' }, 400);
    } else if (k === 'gun') {
      const owned: string[] = (u.ownedGuns as string[]) || [];
      if (it === 'gun_pistol') return jsonResp({ ok: false, msg: '初始手枪不能赠送' }, 400);
      if (!owned.includes(it)) return jsonResp({ ok: false, msg: '你没有这把枪' }, 400);
      if (u.gun === it) return jsonResp({ ok: false, msg: '装备中的武器不能赠送，先换一把' }, 400);
    } else {
      const skills: string[] = (u.skills as string[]) || [];
      if (!skills.includes(it)) return jsonResp({ ok: false, msg: '你没有这个技能' }, 400);
    }
    const target = await findUserByName(to);
    if (!target) return jsonResp({ ok: false, msg: '找不到该好友（对方可能已改名）' }, 404);
    const tu = target.user;
    // 所有权转移：从我这删，给对方加（对方已有时跳过，但仍扣除我的）
    let giftName = it;
    if (k === 'skin') {
      u.ownedSkins = ((u.ownedSkins as string[]) || []).filter((s) => s !== it);
      const tOwned: string[] = (tu.ownedSkins as string[]) || [];
      if (!tOwned.includes(it)) tOwned.push(it);
      tu.ownedSkins = tOwned;
      giftName = (SHOP_ITEMS[it] && SHOP_ITEMS[it].name) || it;
    } else if (k === 'gun') {
      u.ownedGuns = ((u.ownedGuns as string[]) || []).filter((s) => s !== it);
      const tOwned: string[] = (tu.ownedGuns as string[]) || [];
      if (!tOwned.includes(it)) tOwned.push(it);
      tu.ownedGuns = tOwned;
      giftName = (SHOP_ITEMS[it] && SHOP_ITEMS[it].name) || it;
    } else {
      u.skills = ((u.skills as string[]) || []).filter((s) => s !== it);
      const tSkills: string[] = (tu.skills as string[]) || [];
      if (!tSkills.includes(it)) tSkills.push(it);
      tu.skills = tSkills;
      giftName = SKILL_NAMES[it] || it;
    }
    // 升级记录不跟着转移（升级是个人的），清掉发送方的残留记录
    const ups: Record<string, number> = u.upgrades || {};
    if (ups[it]) { delete ups[it]; u.upgrades = ups; }
    await kv.set(['user', auth.phone], u);
    await kv.set(['user', target.phone], tu);
    // 给对方收件箱塞一条礼物消息 + 在线实时通知
    const giftMsg = { from: u.name, text: '', ts: Date.now(), gift: { kind: k, name: giftName } };
    await pmInboxPush(to, giftMsg);
    broadcast({ type: 'pm', toName: to, from: u.name, text: '', ts: giftMsg.ts, gift: giftMsg.gift });
    return jsonResp({ ok: true, user: pubUser(u), giftName });
  }

  // POST /api/box/draw —— 抽一次盲盒（消耗 BOX_COST 枚 B 币）
  // 奖池：空奖 20% / 额外技能 60% / 金币 10% / 盲盒专属皮肤 10%
  if (path === '/api/box/draw' && req.method === 'POST') {
    if ((u.bcoin as number || 0) < BOX_COST) {
      return jsonResp({ ok: false, msg: `B 币不足（需要 ${BOX_COST} 枚，当前 ${u.bcoin || 0}）` }, 400);
    }
    u.bcoin = (u.bcoin as number) - BOX_COST;
    const roll = Math.random() * 100;
    let prize: any = { type: 'none' };
    if (roll < BOX_RATE.none) prize = { type: 'none' };
    else if (roll < BOX_RATE.none + BOX_RATE.skill) prize = { type: 'skill' };
    else if (roll < BOX_RATE.none + BOX_RATE.skill + BOX_RATE.coins) prize = { type: 'coins' };
    else prize = { type: 'skin' };

    if (prize.type === 'skill') {
      // 额外技能：随机给一个还没拥有的技能（可装到任意皮肤上）
      const ownedSkills: string[] = (u.skills as string[]) || [];
      const pool = ALL_SKILL_IDS.filter((k) => !ownedSkills.includes(k));
      if (!pool.length) {
        // 技能已全收集：折算成金币，不让玩家白抽
        prize = { type: 'coins', fallback: 'skills_full' };
      } else {
        const got = pool[Math.floor(Math.random() * pool.length)];
        ownedSkills.push(got);
        u.skills = ownedSkills;
        prize = { type: 'skill', id: got, name: SKILL_NAMES[got] || got };
      }
    }
    if (prize.type === 'coins') {
      const amount = 800 + Math.floor(Math.random() * 700); // 800~1500 金币
      u.coins = (u.coins as number) + amount;
      prize.amount = amount;
    }
    if (prize.type === 'skin') {
      const owned: string[] = (u.ownedSkins as string[]) || [];
      const pool = BOX_SKIN_IDS.filter((k) => !owned.includes(k));
      if (!pool.length) {
        // 盲盒皮肤已集齐：折算成金币
        const amount = 3000;
        u.coins = (u.coins as number) + amount;
        prize = { type: 'coins', amount, fallback: 'skins_full' };
      } else {
        const got = pool[Math.floor(Math.random() * pool.length)];
        owned.push(got);
        u.ownedSkins = owned;
        prize = { type: 'skin', id: got, name: SHOP_ITEMS[got].name };
      }
    }
    // 注意：必须用 auth.phone。用户对象 u 里并没有 phone 字段（phone 是 KV 的 key，
    // 不在 value 里），写 u.phone 会得到 undefined，Deno KV 直接抛异常 → 500。
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, prize, user: pubUser(u) });
  }

  // POST /api/user/result { score, kills, wave } —— 局后结算金币/经验/击杀（累计击杀达标发战斗通行证）
  if (path === '/api/user/result' && req.method === 'POST') {
    const b = await readBody(req);
    const { score, wave, kills } = b;
    const s = Math.max(0, Math.min(1000000, Math.floor(Number(score) || 0)));
    const w = Math.max(0, Math.min(999, Math.floor(Number(wave) || 0)));
    const k = Math.max(0, Math.min(9999, Math.floor(Number(kills) || 0)));
    let gainedCoins = Math.floor(s / 10) + w * 5;
    let gainedExp = Math.floor(s / 2);
    // ---------- 地图收益规则 ----------
    // 1) 玩自己创造的地图：收益降为 1/3（防止自己刷自己的图刷分）
    // 2) 玩别人分享的地图：给该地图作者分成（作者被动增收）
    const mapId = String(b.mapId || '').slice(0, 64);
    let ownMap = !!b.ownMap;
    let authorBonus: { coins: number; exp: number } | null = null;
    if (mapId) {
      const me = await kv.get(['maps']);
      const list = (me.value as any[]) || [];
      const map = list.find((m: any) => m && m.id === mapId);
      if (map) {
        if (map.authorId && map.authorId === auth.phone) {
          ownMap = true;
        } else if (map.authorId && map.authorId !== auth.phone) {
          const ab = {
            coins: Math.max(1, Math.floor(gainedCoins / 4)),
            exp: Math.max(1, Math.floor(gainedExp / 5)),
          };
          const ae = await kv.get(['user', map.authorId as string]);
          const au = ae.value as Record<string, any> | null;
          if (au) {
            au.coins = ((au.coins as number) || 0) + ab.coins;
            au.exp = ((au.exp as number) || 0) + ab.exp;
            au.level = 1 + Math.floor(((au.exp as number) || 0) / 180);
            au.mapPlays = ((au.mapPlays as number) || 0) + 1;
            await kv.set(['user', map.authorId as string], au);
            authorBonus = ab;
          }
        }
      }
    }
    if (ownMap) {
      gainedCoins = Math.floor(gainedCoins / 3);
      gainedExp = Math.floor(gainedExp / 3);
    }
    u.coins = (u.coins as number) + gainedCoins;
    u.exp = (u.exp as number) + gainedExp;
    u.kills = ((u.kills as number) || 0) + k;
    u.level = 1 + Math.floor((u.exp as number) / 180); // 升级放缓：180 经验/级
    let passGained = false;
    // B 币：累计击杀每满 KILLS_PER_BCOIN 发 1 枚（bcoinGiven 记录已发过多少，避免重复发）
    const bcoinShould = Math.floor((u.kills as number) / KILLS_PER_BCOIN);
    const bcoinEarned = Math.max(0, bcoinShould - ((u.bcoinGiven as number) || 0));
    if (bcoinEarned > 0) {
      u.bcoinGiven = bcoinShould;
      u.bcoin = ((u.bcoin as number) || 0) + bcoinEarned;
    }
    if (!u.pass && (u.kills as number) >= PASS_KILLS) {
      u.pass = 1;
      passGained = true;
    }
    await kv.set(['user', auth.phone], u);
    return jsonResp({ ok: true, user: pubUser(u), gainedCoins, gainedExp, passGained, ownMap, authorBonus, bcoinEarned });
  }

  return jsonResp({ ok: false, msg: 'Not Found' }, 404);
}

// ---------- 静态文件 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

async function serveStatic(url) {
  let p = url.pathname;
  if (p === '/' || p === '') p = '/index.html';
  const rel = p.replace(/^\/+/, '');
  const fileUrl = new URL('./' + rel, import.meta.url);
  try {
    const data = await Deno.readFile(fileUrl);
    const ext = (p.match(/\.\w+$/) || [''])[0].toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    return new Response(data, {
      headers: {
        'content-type': type,
        'cache-control': 'no-cache',
      },
    });
  } catch (_) {
    return new Response('Not Found', { status: 404 });
  }
}

// ---------- 扫码登录手机确认页（/qr/<ticket>） ----------
function qrPage(ticket: string): string {
  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>确认登录 Blast Buddies</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:linear-gradient(180deg,#14263c,#0d1b2a); min-height:100vh; color:#eef4ff;
         font-family:'Segoe UI','Microsoft YaHei',sans-serif; display:flex; flex-direction:column; align-items:center; padding:32px 20px; }
  .card { width:min(92vw,420px); background:rgba(255,255,255,.06); border:1px solid rgba(255,255,255,.14);
          border-radius:16px; padding:24px; text-align:center; }
  h1 { font-size:20px; font-weight:900; letter-spacing:1px; margin-bottom:6px; }
  .sub { font-size:13px; color:#9fb3c8; margin-bottom:18px; }
  input { width:100%; background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.18);
          border-radius:10px; color:#fff; font-size:16px; padding:11px 12px; outline:none; text-align:center; margin-bottom:10px; }
  input:focus { border-color:#ffb703; }
  .row { display:flex; gap:8px; }
  .row input { flex:1; }
  button { width:100%; background:#ffb703; border:none; border-radius:10px; color:#14263c; font-size:16px;
           font-weight:800; padding:12px; cursor:pointer; }
  button:disabled { opacity:.5; }
  .small { font-size:12.5px; color:#9fb3c8; line-height:1.7; margin-bottom:10px; }
  .err { color:#ff6b6b; font-size:13px; min-height:18px; margin-bottom:8px; }
  .ok { color:#7ce38b; font-size:16px; font-weight:800; margin:14px 0; }
  .code-hint { font-size:13px; color:#9fb3c8; margin-bottom:10px; }
  .code-hint b { color:#ffd166; font-size:17px; letter-spacing:2px; }
</style>
</head>
<body>
  <div class="card">
    <h1>Blast Buddies</h1>
    <div class="sub">确认在电脑上登录</div>
    <div id="view"></div>
  </div>
<script>
const TICKET = ${JSON.stringify(ticket)};
const $ = (id) => document.getElementById(id);
const API = (p, body) => fetch(p, { method: body ? 'POST' : 'GET', headers: { 'content-type':'application/json', ...(localStorage.getItem('bb_token') ? { authorization: 'Bearer ' + localStorage.getItem('bb_token') } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(r => r.json());
let CAP = null; // {id, q}
let phone = '';

function esc(s){ return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

async function getCap() {
  const r = await API('/api/auth/captcha', {});
  if (r.ok) { CAP = r; return r.q; }
  return '验证码服务暂不可用';
}

function isDefault(n){ return /^玩家\\d{4}$/.test(n || ''); }

// 已登录：展示用户名 + 确认（新账号需先起名）
async function showConfirm(u) {
  const capQ = await getCap();
  if (isDefault(u.name)) {
    $('view').innerHTML = '<div class="small">首次登录，请创建你的用户名（全局唯一）：</div>' +
      '<input id="name" maxlength="12" placeholder="2-12 位中文/字母/数字/下划线">' +
      '<div class="err" id="err"></div>' +
      '<div class="small">防AI验证：<b>' + esc(capQ) + '</b></div>' +
      '<input id="cap" inputmode="numeric" maxlength="4" placeholder="输入答案">' +
      '<button id="ok">创建并确认登录</button>';
    $('ok').onclick = async () => {
      $('ok').disabled = true;
      const r = await API('/api/auth/qr/confirm', { ticket: TICKET, name: $('name').value, captcha: $('cap').value, captchaId: CAP.id });
      if (!r.ok) { $('err').textContent = r.msg || '失败'; $('ok').disabled = false; return; }
      done();
    };
  } else {
    $('view').innerHTML = '<div class="small">将登录账号</div><div style="font-size:20px;font-weight:900;color:#ffd166;margin-bottom:14px;">' + esc(u.name) + '</div>' +
      '<button id="ok">确认登录</button><div class="err" id="err"></div>';
    $('ok').onclick = async () => {
      $('ok').disabled = true;
      const r = await API('/api/auth/qr/confirm', { ticket: TICKET });
      if (!r.ok) { $('err').textContent = r.msg || '失败'; $('ok').disabled = false; return; }
      done();
    };
  }
}

function done() {
  $('view').innerHTML = '<div class="ok">已确认！</div><div class="small">请回到电脑查看，页面将自动登录。</div>';
}

// 未登录：先手机号登录
function showLogin() {
  $('view').innerHTML =
    '<input id="ph" maxlength="11" inputmode="numeric" placeholder="输入 11 位手机号">' +
    '<div class="err" id="err"></div>' +
    '<div class="row"><input id="code" maxlength="10" inputmode="numeric" placeholder="验证码"><button id="send" style="flex:0 0 120px;font-size:14px;">发验证码</button></div>' +
    '<div class="code-hint" id="hint"></div>' +
    '<button id="login">登录并确认</button>';
  $('send').onclick = async () => {
    phone = $('ph').value.trim();
    if (!/^1\\d{10}$/.test(phone)) { $('err').textContent = '请输入正确的手机号'; return; }
    $('send').disabled = true;
    const r = await API('/api/auth/send-code', { phone });
    if (!r.ok) { $('err').textContent = r.msg || '发送失败'; $('send').disabled = false; return; }
    $('hint').innerHTML = r.sms ? ('验证码已发送至 <b>' + esc(phone) + '</b>') : ('测试模式验证码：<b>' + esc(r.code || '') + '</b>');
    $('send').disabled = false;
  };
  $('login').onclick = async () => {
    const code = $('code').value.trim();
    if (!phone) phone = $('ph').value.trim();
    if (!code) { $('err').textContent = '请输入验证码'; return; }
    $('login').disabled = true;
    const r = await API('/api/auth/verify', { phone, code });
    if (!r.ok) { $('err').textContent = r.msg || '登录失败'; $('login').disabled = false; return; }
    localStorage.setItem('bb_token', r.token);
    await showConfirm(r.user);
  };
}

(async () => {
  const tok = localStorage.getItem('bb_token');
  if (tok) {
    const r = await API('/api/user/me');
    if (r.ok) { await showConfirm(r.user); return; }
    localStorage.removeItem('bb_token');
  }
  showLogin();
})();
</script>
</body>
</html>`;
}

// ---------- 入口 ----------
Deno.serve(async (req, connInfo) => {
  const url = new URL(req.url);

  // 狼人杀联机（独立模块，未命中时返回 null 交回游戏主逻辑）
  if (url.pathname.startsWith('/werewolf')) {
    const wwRes = await handleWerewolf(req, url);
    if (wwRes) return wwRes;
  }
  const upgrade = (req.headers.get('upgrade') || '').toLowerCase();

  if (upgrade === 'websocket') {
    try {
      // 注意：必须在 upgradeWebSocket 之前读取 remoteAddr ——
      // 升级后 Request 已关闭，再访问 connInfo.remoteAddr 会抛 "Request closed"
      const ip = getClientIp(req, connInfo);
      const { socket, response } = Deno.upgradeWebSocket(req);
      setupSocket(socket, ip);
      return response;
    } catch (err) {
      console.error('WS setup error:', err);
      return new Response('WebSocket upgrade failed', { status: 400 });
    }
  }

  // 用户系统 API（登录/商城/结算）
  if (url.pathname.startsWith('/api/')) {
    return handleApi(req, url, connInfo);
  }

  // 扫码登录手机确认页（/qr/<ticket>）
  if (url.pathname.startsWith('/qr/')) {
    const ticket = decodeURIComponent(url.pathname.replace(/^\/qr\//, ''));
    if (!/^[a-f0-9]{32}$/.test(ticket)) return new Response('Not Found', { status: 404 });
    return new Response(qrPage(ticket), {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
    });
  }

  return serveStatic(url);
});
