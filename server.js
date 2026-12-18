'use strict';

const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

const PORT = Number(process.env.PORT || 3000);
const SCRIPT_URL = process.env.GOOGLE_SCRIPT_URL;
const SHEET_SECRET = process.env.SHEET_API_SECRET;
const AUTH_SECRET = process.env.AUTH_SECRET || SHEET_SECRET;
const TIME_ZONE = process.env.TIME_ZONE || 'UTC';
const SYNC_INTERVAL_MS = Math.max(10000, Number(process.env.SYNC_INTERVAL_MS || 300000));
const allowedOrigins = [...new Set([
  'https://cp.ssplay.top',
  'http://cp.ssplay.top',
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
])];

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const state = { players: [], teams: [], votes: [], accounts: [], history: [], date: '', pendingVotes: [], pendingAccounts: [], pendingRollover: null, dirty: false, version: 0, lastSync: null, syncError: null };
let syncInProgress = false;
let syncPromise = null;
const countryCache = new Map();

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function cleanPlayer(p, i) {
  return { stt: Number(p.stt || i + 1), id: String(p.pid ?? p.id ?? '').trim(), name: String(p.name || '').trim(), birthday: String(p.birthday || '').trim(), team: String(p.team || '').trim(), country: String(p.country || '').trim() };
}
function cleanTeam(team, i) {
  return { stt: Number(team.stt || i + 1), id: String(team.team ?? team.id ?? '').trim(), name: String(team.name || '').trim(), league: String(team.league || '').trim() };
}
function cleanVote(v, i) {
  return { stt: Number(v.stt || i + 1), uid: String(v.uid || ''), playerId: String(v.pid ?? v.playerId ?? ''), country: String(v.country || '') };
}
function cleanAccount(a, i) {
  return { stt: Number(a.stt || i + 1), uid: String(a.uid || ''), username: String(a.username || a.name || ''), name: String(a.name || a.username || ''), country: String(a.country || ''), password: String(a.password || a.passwordHash || '') };
}
function parseHistory(rows) {
  const names = playerMap();
  return (rows || []).map(row => {
    const date = String(row.Day || row.day || '').slice(0, 10);
    const top = [];
    for (let rank = 1; rank <= 10; rank++) {
      const value = String(row[`No${rank}`] || '').trim();
      const match = value.match(/^(\d+)\((\d+)\)$/);
      if (!match) continue;
      const player = names.get(match[1]);
      top.push({ rank, pid: match[1], name: player?.name || `Player ${match[1]}`, votes: Number(match[2]) });
    }
    return { date, top, totalVotes: top.reduce((sum, item) => sum + item.votes, 0) };
  }).filter(day => day.date).sort((a, b) => b.date.localeCompare(a.date));
}
function playerMap() { return new Map(state.players.map(p => [p.id, p])); }
function voteSnapshot() {
  const counts = new Map(state.players.map(p => [p.id, 0]));
  for (const vote of state.votes) if (counts.has(vote.playerId)) counts.set(vote.playerId, counts.get(vote.playerId) + 1);
  return { date: state.date, totalVotes: state.votes.length, votes: [...counts.entries()].filter(([, votes]) => votes > 0).map(([pid, votes]) => ({ pid, votes })) };
}
function results() {
  const snapshot = voteSnapshot();
  const counts = new Map(snapshot.votes.map(item => [item.pid, item.votes]));
  return { date: snapshot.date, totalVotes: snapshot.totalVotes, players: state.players.map(p => ({ ...p, votes: counts.get(p.id) || 0 })).sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name)) };
}

async function sheetRequest(method, data) {
  if (!SCRIPT_URL || !SHEET_SECRET) throw new Error('Missing GOOGLE_SCRIPT_URL or SHEET_API_SECRET');
  const url = new URL(SCRIPT_URL);
  url.searchParams.set('key', SHEET_SECRET);
  const response = await fetch(url, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
    body: method === 'POST' ? JSON.stringify(data) : undefined, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error || `Google Apps Script returned ${response.status}`);
  return result;
}

async function loadFromSheet() {
  const data = await sheetRequest('GET');
  state.players = (data.players || []).map(cleanPlayer).filter(p => p.id && p.name);
  state.teams = (data.teams || []).map(cleanTeam).filter(team => team.id && team.name);
  state.history = parseHistory(data.history);
  state.votes = (data.votes || []).map(cleanVote).filter(v => v.uid && v.playerId);
  state.accounts = (data.accounts || []).map(cleanAccount).filter(a => a.uid && a.password);
  state.date = String(data.activeDay || today());
  state.pendingVotes = [];
  state.pendingAccounts = [];
  state.pendingRollover = null;
  state.dirty = false;
  state.version = 0;
  state.lastSync = new Date().toISOString();
  state.syncError = null;
}
async function flushToSheet() {
  if (syncInProgress) return syncPromise;
  if (!state.dirty && !state.pendingVotes.length && !state.pendingAccounts.length && !state.pendingRollover) return true;
  syncInProgress = true;
  const syncedDay = state.date;
  const voteBatch = state.pendingVotes.filter(item => item.day === syncedDay);
  const accountBatch = state.pendingAccounts.slice();
  const rolloverRef = state.pendingRollover;
  const rolloverBatch = rolloverRef ? { day: rolloverRef.day, activeDay: rolloverRef.activeDay, votes: rolloverRef.votes.slice() } : null;
  syncPromise = (async () => {
    try {
      await sheetRequest('POST', {
        activeDay: syncedDay,
        votes: voteBatch.map(item => item.vote),
        accounts: accountBatch,
        ...(rolloverBatch ? { rollover: rolloverBatch } : {})
      });
      const sentVotes = new Set(voteBatch);
      const sentAccounts = new Set(accountBatch);
      state.pendingVotes = state.pendingVotes.filter(item => !sentVotes.has(item));
      state.pendingAccounts = state.pendingAccounts.filter(account => !sentAccounts.has(account));
      if (rolloverRef && state.pendingRollover === rolloverRef) state.pendingRollover = null;
      state.dirty = Boolean(state.pendingVotes.length || state.pendingAccounts.length || state.pendingRollover);
      state.lastSync = new Date().toISOString();
      state.syncError = null;
      return true;
    } catch (error) {
      state.syncError = error.message;
      console.error('Google Sheets sync failed:', error.message);
      return false;
    } finally { syncInProgress = false; syncPromise = null; }
  })();
  return syncPromise;
}

function makeToken(uid) {
  const payload = Buffer.from(JSON.stringify({ uid, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function getUser(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const [payload, signature] = token.split('.');
  if (!payload || !signature || !AUTH_SECRET) return null;
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.exp > Date.now() ? state.accounts.find(a => a.uid === data.uid) || null : null;
  } catch { return null; }
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, expectedHex] = String(stored).split(':');
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
async function countryFromIp(ip) {
  const address = String(ip || '').replace(/^::ffff:/, '').trim();
  if (!address || !net.isIP(address)) return 'ZZ';
  const octets = address.split('.').map(Number);
  const privateV4 = net.isIPv4(address) && (octets[0] === 10 || octets[0] === 127 || octets[0] === 0 || (octets[0] === 169 && octets[1] === 254) || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
  const privateV6 = net.isIPv6(address) && (address === '::1' || /^(fc|fd|fe80):/i.test(address));
  if (privateV4 || privateV6) return 'ZZ';
  const cached = countryCache.get(address);
  if (cached && cached.expiresAt > Date.now()) return cached.country;
  let country = 'ZZ';
  try {
    const response = await fetch(`https://ipapi.co/${encodeURIComponent(address)}/country/`, { signal: AbortSignal.timeout(3500) });
    const code = (await response.text()).trim().toUpperCase();
    if (response.ok && /^[A-Z]{2}$/.test(code)) country = code;
  } catch {}
  if (country === 'ZZ') {
    try {
      const response = await fetch(`https://api.country.is/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(2500) });
      const data = await response.json();
      if (response.ok && /^[A-Z]{2}$/.test(String(data.country || '').toUpperCase())) country = String(data.country).toUpperCase();
    } catch {}
  }
  if (country !== 'ZZ') {
    if (countryCache.size > 2000) countryCache.clear();
    countryCache.set(address, { country, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
  }
  return country;
}

function uniqueUid() {
  const used = new Set(state.accounts.map(account => String(account.uid)));
  for (let attempt = 0; attempt < 10000; attempt++) {
    const uid = String(crypto.randomInt(100000, 1000000));
    if (!used.has(uid)) return uid;
  }
  throw new Error('Không tạo được UID 6 chữ số duy nhất.');
}
function getClientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(value => value.trim());
  const candidates = [req.headers['cf-connecting-ip'], req.headers['true-client-ip'], forwarded[0], req.ip];
  for (const candidate of candidates) {
    const ip = String(candidate || '').replace(/^::ffff:/, '').trim();
    if (!net.isIP(ip)) continue;
    const parts = ip.split('.').map(Number);
    const privateV4 = net.isIPv4(ip) && (parts[0] === 10 || parts[0] === 127 || parts[0] === 0 || (parts[0] === 169 && parts[1] === 254) || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31));
    const privateV6 = net.isIPv6(ip) && (ip === '::1' || /^(fc|fd|fe80):/i.test(ip));
    if (!privateV4 && !privateV6) return ip;
  }
  return '';
}

function summarizeDay(date, votes) {
  const counts = new Map();
  for (const vote of votes) counts.set(vote.playerId, (counts.get(vote.playerId) || 0) + 1);
  const players = playerMap();
  const top = [...counts.entries()].map(([pid, count]) => ({ pid, name: players.get(pid)?.name || `Player ${pid}`, votes: count }))
    .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name)).slice(0, 10)
    .map((item, index) => ({ rank: index + 1, pid: item.pid, name: item.name, votes: item.votes }));
  return { date, top, totalVotes: top.reduce((sum, item) => sum + item.votes, 0) };
}
function rolloverIfNeeded() {
  const current = today();
  if (!state.date || state.date === current) return;
  const previousDate = state.date;
  const daySummary = summarizeDay(previousDate, state.votes);
  const unflushedVotes = state.pendingVotes.filter(item => item.day === previousDate).map(item => item.vote);
  state.pendingVotes = state.pendingVotes.filter(item => item.day !== previousDate);
  state.pendingRollover = { day: previousDate, activeDay: current, votes: unflushedVotes };
  state.date = current;
  state.votes = [];
  state.dirty = true;
  state.version++;
  state.history = [daySummary, ...state.history.filter(day => day.date !== previousDate)].sort((a, b) => b.date.localeCompare(a.date));
  console.log(`Started in-memory vote day ${current}; queued archive for ${previousDate}`);
}
function requireLoaded(req, res, next) {
  rolloverIfNeeded();
  if (!state.date) return res.status(503).json({ error: 'Vote data is loading' });
  next();
}

app.get('/', (_req, res) => {
  const testPage = path.join(__dirname, 'index.html');
  if (fs.existsSync(testPage)) return res.sendFile(testPage);
  res.json({ name: 'GOAT Daily Vote API', health: '/api/health' });
});
app.get('/api/health', (_req, res) => res.json({ ok: true, loaded: Boolean(state.date), date: state.date, lastSync: state.lastSync, syncError: state.syncError }));
app.get('/api/players', requireLoaded, (_req, res) => res.json({ date: state.date, players: state.players, teams: state.teams }));
app.get('/api/results', requireLoaded, (_req, res) => res.json(results()));
app.get('/api/votes', requireLoaded, (_req, res) => res.json(voteSnapshot()));
app.get('/api/history', requireLoaded, (_req, res) => res.json({ days: state.history }));

app.post('/api/auth/signup', async (req, res) => {
  if (!state.date) return res.status(503).json({ error: 'Dữ liệu đang tải. Vui lòng thử lại sau.' });
  const username = String(req.body?.username || '').trim();
  const name = String(req.body?.name || username).trim();
  const password = String(req.body?.password || '');
  if (!/^[\p{L}\p{N}_.-]{3,30}$/u.test(username)) return res.status(400).json({ error: 'Username dài 3–30 ký tự, chỉ gồm chữ, số, dấu chấm, gạch dưới hoặc gạch ngang.' });
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'Tên hiển thị cần có từ 2 đến 60 ký tự.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Mật khẩu cần có ít nhất 8 ký tự.' });
  if (state.accounts.some(a => a.username.toLocaleLowerCase() === username.toLocaleLowerCase())) return res.status(409).json({ error: 'Username đã được sử dụng.' });
  const country = await countryFromIp(getClientIp(req));
  const account = { stt: state.accounts.length + 1, uid: uniqueUid(), username, password: hashPassword(password), name, country };
  state.accounts.push(account);
  state.pendingAccounts.push(account);
  state.dirty = true;
  state.version++;
  res.status(201).json({ token: makeToken(account.uid), account: { uid: account.uid, username: account.username, name: account.name, country: account.country }, votedToday: false });
});
app.post('/api/auth/login', (req, res) => {
  if (!state.date) return res.status(503).json({ error: 'Dữ liệu đang tải. Vui lòng thử lại sau.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const account = state.accounts.find(a => a.username.toLocaleLowerCase() === username.toLocaleLowerCase());
  if (!account || !verifyPassword(password, account.password)) return res.status(401).json({ error: 'Username hoặc mật khẩu không đúng.' });
  res.json({ token: makeToken(account.uid), account: { uid: account.uid, username: account.username, name: account.name, country: account.country }, votedToday: state.votes.some(v => v.uid === account.uid) });
});
app.get('/api/auth/me', (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });
  res.json({ account: { uid: user.uid, username: user.username, name: user.name, country: user.country }, votedToday: state.votes.some(v => v.uid === user.uid) });
});

app.post('/api/vote', requireLoaded, async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Bạn cần đăng nhập trước khi bình chọn.' });
  const pid = String(req.body?.pid ?? req.body?.playerId ?? '').trim();
  if (!playerMap().has(pid)) return res.status(400).json({ error: 'Cầu thủ không hợp lệ.' });
  if (state.votes.some(v => v.uid === user.uid)) return res.status(409).json({ error: 'Tài khoản đã bình chọn hôm nay rồi.' });
  const vote = { stt: state.votes.length + 1, uid: user.uid, playerId: pid, country: user.country };
  state.votes.push(vote);
  state.pendingVotes.push({ day: state.date, vote });
  state.dirty = true;
  state.version++;
  res.status(201).json({ ok: true, results: voteSnapshot() });
});

async function start() {
  try { await loadFromSheet(); console.log(`Loaded ${state.players.length} players, ${state.accounts.length} accounts, ${state.votes.length} today's votes for ${state.date}`); }
  catch (error) { state.syncError = error.message; console.error('Initial Google Sheets load failed:', error.message); }
  setInterval(async () => {
    if (!state.date || syncInProgress) return;
    rolloverIfNeeded();
    if (state.dirty) {
      const rollover = state.pendingRollover;
      const saved = await flushToSheet();
      if (saved && rollover && !state.pendingRollover) console.log(`Archived ${rollover.day} to Google Sheets`);
    }
  }, SYNC_INTERVAL_MS).unref();
  app.listen(PORT, () => console.log(`GOAT vote API listening on ${PORT}`));
}

start();
