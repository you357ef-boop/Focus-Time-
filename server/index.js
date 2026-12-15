/**
 * FocusTime local server — replaces the Whacka platform API for local testing.
 *
 * It speaks the same HTTP contract the app's SDK (src/lib/db.js, auth.js) already
 * calls, so the app itself is unchanged:
 *
 *   POST /api/app/:projectId/data      { action, ...params }   -> JSON
 *   POST /api/auth/signup|signin|reset-password|guest-token
 *   GET  /api/auth/app-credentials                            -> 404 (no platform frame)
 *   GET  /*                                                     -> the built app (web/dist)
 *
 * Storage: not implemented yet (uploads answer 501). Realtime: liveChannels answers
 * {} so the SDK disables realtime and the app falls back to plain reads.
 *
 * Store: one JSON file. This is a development backend, not the production one —
 * the production path is Postgres/Supabase with sql/schema.sql + sql/seed.sql.
 *
 * Run: node server/index.js   (PORT=8787 by default)
 */
'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { supabaseConfig, createSupabaseStore } = require('./store-supabase.js')
const webpush = require('web-push')

const ROOT = path.resolve(__dirname, '..')
// the bundle ships the built app as web-dist/; the working tree keeps it in web/dist
const WEB = fs.existsSync(path.join(ROOT, 'web-dist')) ? path.join(ROOT, 'web-dist') : path.join(ROOT, 'web', 'dist')
const STORE_FILE = process.env.STORE_FILE || path.join(__dirname, 'store.json')
const UPLOADS = path.join(__dirname, 'uploads')
const PUBLIC_BASE = process.env.PUBLIC_BASE || ''
const PORT = Number(process.env.PORT || 8787)
const SECRET = process.env.SESSION_SECRET || 'local-dev-secret-change-me'
const OWNER_ID = process.env.OWNER_ID || '11111111-1111-4111-8111-111111111111'
// The app owner is whoever the account list marks as owner; the constant is the
// fallback for the synthetic local seed.
let currentOwner = OWNER_ID
const ownerIs = (uid) => uid === currentOwner
// collections only the app owner may read or write
const OWNER_ONLY = new Set(['_audit', '_entitlement', '_notifLog', '_backups', '_aiConfig', '_appConfig',
  '_ownerAuth', '_ownerConfig', '_keyUsage', '_trial', 'emailVerify', 'premiumRequests', '_studyBotConfig'])
// collections scoped to one camp: membership required
const CAMP_PRIVATE = new Set(['campMembers', 'campMessages', 'campSessions', 'campAttendance', 'campTimer'])
const PROJECT = process.env.PROJECT_ID || 'demo-project'

// ─────────────────────────────────────────────────────────── store ──
let db = { users: [], records: {}, files: [] }

const SB = supabaseConfig()
const sbStore = SB ? createSupabaseStore({ url: SB.url, key: SB.key, log: console.log }) : null

async function loadFromSupabase () {
  const loaded = await sbStore.load()
  if (!Object.keys(loaded.records).length) {
    console.log('supabase: empty project — seeding synthetic data')
    seed()
    for (const [c, rows] of Object.entries(db.records)) for (const r of rows) sbStore.put(c, r)
    for (const u of db.users) sbStore.putUser(u)
    return
  }
  db.records = loaded.records
  // accounts live in Supabase auth; the local password hash does not exist there
  db.users = loaded.users.length ? loaded.users : db.users
  const ownerRow = loaded.ownerId
  if (ownerRow) currentOwner = ownerRow
  console.log('supabase: serving from the project')
}

function load () {
  if (fs.existsSync(STORE_FILE)) {
    db = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
  } else {
    seed()
    save()
  }
}
let saveTimer = null
function save () {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    fs.writeFileSync(STORE_FILE, JSON.stringify(db))
  }, 50)
}
function persist (collection, rec) { if (sbStore) sbStore.put(collection, rec) }
function persistDelete (collection, id, ownerId) { if (sbStore) sbStore.remove(collection, id, ownerId) }

function col (name) {
  if (!db.records[name]) db.records[name] = []
  return db.records[name]
}

// ─────────────────────────────────────────────────────────── auth ──
function hashPassword (password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex')
  const h = crypto.scryptSync(password, s, 32).toString('hex')
  return `scrypt$${s}$${h}`
}
function verifyPassword (password, stored) {
  const [kind, salt, h] = String(stored).split('$')
  if (kind !== 'scrypt') return false
  const test = crypto.scryptSync(password, salt, 32).toString('hex')
  return crypto.timingSafeEqual(Buffer.from(test, 'hex'), Buffer.from(h, 'hex'))
}
function sign (payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url')
  return `${body}.${mac}`
}
function readToken (token) {
  if (!token || !token.includes('.')) return null
  const [body, mac] = token.split('.')
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url')
  if (mac !== expect) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString())
    if (payload.exp && payload.exp < Date.now()) return null
    return payload
  } catch { return null }
}
function caller (req) {
  const auth = req.headers.authorization || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  return readToken(token)
}
function publicUser (u) {
  return { id: u.id, email: u.email, displayName: u.displayName || u.email.split('@')[0], avatarUrl: u.avatarUrl || '' }
}

// ───────────────────────────────────────────────────── record shape ──
function flatten (r) {
  const out = Object.assign({}, r.data || {})
  out.id = r.id
  out.createdAt = r.createdAt
  out.updatedAt = r.updatedAt
  if (r.ownerId) out.ownerId = r.ownerId
  if (r.groupId) out.groupId = r.groupId
  if (r.visibility) out.visibility = r.visibility
  if (r.expiresAt) out.expiresAt = r.expiresAt
  return out
}
function now () { return new Date().toISOString() }
function live (r) { return !r.expiresAt || Date.parse(r.expiresAt) > Date.now() }

function getPath (obj, dotted) {
  return String(dotted).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
}

function matches (row, filters) {
  if (!filters) return true
  for (const [k, v] of Object.entries(filters)) {
    const val = getPath(row, k)
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('gte' in v && !(val >= v.gte)) return false
      if ('gt' in v && !(val > v.gt)) return false
      if ('lte' in v && !(val <= v.lte)) return false
      if ('lt' in v && !(val < v.lt)) return false
      if ('ne' in v && !(val !== v.ne)) return false
      if ('in' in v && !v.in.includes(val)) return false
      if ('between' in v && !(val >= v.between[0] && val <= v.between[1])) return false
    } else if (val !== v) return false
  }
  return true
}

function sortRows (rows, order) {
  if (!order) return rows
  const desc = String(order).startsWith('-')
  const key = String(order).replace(/^-/, '')
  return rows.slice().sort((a, b) => {
    const x = getPath(a, key), y = getPath(b, key)
    if (x === y) return 0
    if (x == null) return 1
    if (y == null) return -1
    return (x > y ? 1 : -1) * (desc ? -1 : 1)
  })
}

// ─────────────────────────────────────────────── access control ──
function myGroups (uid) {
  const g = new Set()
  for (const r of col('campMembers')) if ((r.data || {}).userId === uid && r.groupId) g.add(r.groupId)
  for (const r of col('camps')) if ((r.data || {}).ownerId === uid && r.groupId) g.add(r.groupId)
  return g
}
function isMember (uid, groupId) {
  return myGroups(uid).has(groupId)
}

// ────────────────────────────────────────────────────── email ──
// One seam with two modes. With RESEND_API_KEY + EMAIL_FROM set, mail goes out
// through Resend; without them every message is written to a local outbox and
// logged, so verification codes still work (the owner reads them) and nothing
// pretends to have been delivered.
const EMAIL_FROM = process.env.EMAIL_FROM || ''
const RESEND_KEY = process.env.RESEND_API_KEY || ''
const emailOutbox = []

function makeCode () { return String(Math.floor(100000 + Math.random() * 900000)) }

async function sendEmail (to, subject, text) {
  const entry = { to, subject, text, at: now(), delivered: false, mode: RESEND_KEY ? 'resend' : 'outbox' }
  if (RESEND_KEY && EMAIL_FROM) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, text })
      })
      entry.delivered = r.ok
      if (!r.ok) entry.error = (await r.text()).slice(0, 200)
    } catch (e) { entry.error = e.message }
  }
  emailOutbox.push(entry)
  if (!entry.delivered) console.log(`email (not delivered, ${entry.mode}): to=${to} subject=${subject}`)
  return entry
}

// ─────────────────────────────────────────────────────── push ──
// Web Push without a third party: we make the VAPID pair, the browser subscribes,
// and the server signs each message. The pair lives in a file next to the store.
const VAPID_FILE = path.join(__dirname, 'vapid.json')
let vapid = null
function loadVapid () {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT || 'mailto:owner@example.test' }
    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey)
    console.log('push: using the VAPID pair from the environment')
    return
  }
  try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')) } catch { vapid = null }
  if (!vapid || !vapid.publicKey || !vapid.privateKey) {
    vapid = webpush.generateVAPIDKeys()
    vapid.subject = process.env.VAPID_SUBJECT || 'mailto:owner@example.test'
    fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid), { mode: 0o600 })
    console.log('push: generated a new VAPID key pair')
  }
  webpush.setVapidDetails(vapid.subject || 'mailto:owner@example.test', vapid.publicKey, vapid.privateKey)
}
loadVapid()

const pushSubs = [] // { userId, subscription, at }
const pushJobs = [] // { id, at, payload, target }

async function sendPush (payload, target = {}) {
  let sent = 0
  const dead = []
  for (const s of pushSubs) {
    if (target.userId && s.userId !== target.userId) continue
    if (target.groupId && s.groupId && s.groupId !== target.groupId) continue
    try {
      await webpush.sendNotification(s.subscription, JSON.stringify(payload))
      sent += 1
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) dead.push(s)
    }
  }
  for (const d of dead) { const i = pushSubs.indexOf(d); if (i >= 0) pushSubs.splice(i, 1) }
  return { sent, subscribers: pushSubs.length }
}

setInterval(async () => {
  const nowMs = Date.now()
  for (const job of [...pushJobs]) {
    if (Date.parse(job.at) > nowMs) continue
    const i = pushJobs.indexOf(job)
    if (i >= 0) pushJobs.splice(i, 1)
    await sendPush(job.payload, job.target)
  }
}, 20000)

// ─────────────────────────────────────────────────── live (SSE) ──
// Stands in for the platform's realtime stream: one event per write, with the
// same { type, data } shape the app's own listener produces.
const sseClients = new Set()

function emit (collection, groupId, type, record) {
  if (!sseClients.size) return
  const payload = JSON.stringify({ collection, groupId: groupId || null, type, data: flatten(record) })
  for (const c of sseClients) {
    try { c.res.write(`data: ${payload}\n\n`) } catch { /* gone */ }
  }
}

// ─────────────────────────────────────────────────────── data API ──
function makeRecord (collection, data, id, ownerId, groupId, expiresAt) {
  const t = now()
  return {
    id: id || crypto.randomUUID(),
    collection,
    ownerId: ownerId || null,
    groupId: groupId || null,
    visibility: null,
    createdAt: t,
    updatedAt: t,
    expiresAt: expiresAt || null,
    data: Object.assign({}, data)
  }
}

function run (action, p, uid) {
  const shared = action.endsWith('Shared')
  const base = shared ? action.slice(0, -6) : action
  const name = p.collection
  const rows = name ? col(name) : []
  const groups = uid ? myGroups(uid) : new Set()

  // Shared = app-wide, except the camp-private collections, which follow membership,
  // and the owner-only internals, which only the app owner may read or write.
  const visible = (r) => {
    if (!live(r)) return false
    if (!shared) return r.ownerId === uid
    if (OWNER_ONLY.has(name)) return ownerIs(uid)
    if (CAMP_PRIVATE.has(name)) return !!r.groupId && groups.has(r.groupId)
    return true
  }
  const canWriteShared = () => {
    if (name === '_audit') return true            // append-only activity trail
    if (OWNER_ONLY.has(name)) return ownerIs(uid)
    if (CAMP_PRIVATE.has(name)) return !!p.groupId && groups.has(p.groupId)
    return true
  }
  const readable = () => rows.filter(visible)

  switch (base) {
    case 'select': {
      let list = readable().filter(r => matches(flatten(r), p.filters))
      list = sortRows(list, p.order)
      const offset = p.offset || 0
      const limit = Math.min(p.limit || 100, 1000)
      return list.slice(offset, offset + limit).map(flatten)
    }
    case 'selectAll': {
      let list = readable().filter(r => matches(flatten(r), p.filters))
      list = sortRows(list, p.order || 'createdAt')
      return list.slice(0, p.max || 20000).map(flatten)
    }
    case 'get': {
      const r = rows.find(x => x.id === p.id && visible(x))
      return r ? flatten(r) : null
    }
    case 'count':
      return readable().filter(r => matches(flatten(r), p.filters)).length
    case 'sum':
    case 'avg': {
      const list = readable().filter(r => matches(flatten(r), p.filters))
      const vals = list.map(r => Number(getPath(flatten(r), p.field)) || 0)
      const total = vals.reduce((a, b) => a + b, 0)
      return base === 'sum' ? total : (vals.length ? total / vals.length : 0)
    }
    case 'groupBy': {
      const fields = Array.isArray(p.field) || Array.isArray(p.by) ? (p.field || p.by) : [p.field || p.by]
      const list = readable().filter(r => matches(flatten(r), p.filters))
      const buckets = new Map()
      for (const r of list) {
        const f = flatten(r)
        const key = fields.length === 1 ? getPath(f, fields[0]) : fields.map(x => getPath(f, x))
        const k = JSON.stringify(key)
        if (!buckets.has(k)) buckets.set(k, { key, count: 0, value: 0 })
        const b = buckets.get(k)
        b.count += 1
        if (p.agg === 'sum' || p.agg === 'avg') b.value += Number(getPath(f, p.field)) || 0
      }
      let out = [...buckets.values()]
      if (p.agg === 'avg') out = out.map(b => ({ ...b, value: b.count ? b.value / b.count : 0 }))
      out.sort((a, b) => b.count - a.count)
      return out.slice(0, p.limit || 100)
    }
    case 'search': {
      const q = String(p.query || '').toLowerCase()
      const list = readable().filter(r => {
        const f = flatten(r)
        const hay = p.fields && p.fields.length ? p.fields.map(x => String(getPath(f, x) ?? '')).join(' ') : JSON.stringify(f)
        return hay.toLowerCase().includes(q)
      })
      return sortRows(list, p.order).slice(0, p.limit || 100).map(flatten)
    }
    case 'insert': {
      const r = makeRecord(name, p.data, p.id, shared ? null : uid, p.groupId || null, p.expiresAt)
      if (shared) {
        r.groupId = p.groupId || (p.data && p.data._groupId) || null
        if (!canWriteShared()) { const e = new Error('not allowed in that group'); e.status = 403; throw e }
      }
      rows.push(r); save(); persist(name, r); emit(name, r.groupId, 'INSERT', r); return flatten(r)
    }
    case 'insertMany': {
      const out = []
      for (const row of (p.rows || [])) {
        const id = p.idField ? row[p.idField] : undefined
        const r = makeRecord(name, row, id, shared ? null : uid, p.groupId || null, p.expiresAt)
        rows.push(r); persist(name, r); out.push(flatten(r)); emit(name, r.groupId, 'INSERT', r)
      }
      save(); return out
    }
    case 'update': {
      const r = rows.find(x => x.id === p.id && visible(x))
      if (!r) { const e = new Error('not found'); e.status = 404; throw e }
      Object.assign(r.data, p.data || {})
      r.updatedAt = now()
      save(); persist(name, r); emit(name, r.groupId, 'UPDATE', r); return flatten(r)
    }
    case 'upsert': {
      let r = rows.find(x => x.id === p.id && visible(x))
      if (!r) {
        r = makeRecord(name, p.data, p.id, shared ? null : uid, p.groupId || null, p.expiresAt)
        if (shared) {
          r.groupId = p.groupId || (p.data && p.data._groupId) || null
          if (!canWriteShared()) { const e = new Error('not allowed in that group'); e.status = 403; throw e }
        }
        rows.push(r)
      } else {
        Object.assign(r.data, p.data || {})
        r.updatedAt = now()
      }
      save(); persist(name, r); emit(name, r.groupId, 'UPDATE', r); return flatten(r)
    }
    case 'delete': {
      const i = rows.findIndex(x => x.id === p.id && visible(x))
      if (i === -1) return { deleted: false }
      const gone = rows[i]
      rows.splice(i, 1); save(); persistDelete(name, gone.id, gone.ownerId); emit(name, gone.groupId, 'DELETE', gone); return { deleted: true }
    }
    case 'increment': {
      const r = rows.find(x => x.id === p.id && visible(x))
      if (!r) return null
      const cur = Number(r.data[p.field]) || 0
      r.data[p.field] = cur + (Number(p.by) || 1)
      r.updatedAt = now(); save(); persist(name, r); emit(name, r.groupId, 'UPDATE', r); return flatten(r)
    }
    case 'history':
      return { entries: [], next: null }
    case 'batch': {
      const out = []
      for (const op of (p.ops || [])) out.push(run(op.action, op, uid))
      return out
    }
    case 'setSecret': {
      const r = rows.find(x => x.id === p.id && visible(x))
      if (!r) return false
      r.secret = hashPassword(String(p.value))
      if (p.options && p.options.ownerCanRead) r.secretReadable = true
      save(); return true
    }
    case 'checkSecret': {
      const r = rows.find(x => x.id === p.id && visible(x))
      if (!r || !r.secret) return false
      return verifyPassword(String(p.value), r.secret)
    }
    case 'readSecret': {
      const r = rows.find(x => x.id === p.id && visible(x))
      return r && r.secretReadable ? (r.secretPlain || null) : null
    }
    case 'clearSecret': {
      const r = rows.find(x => x.id === p.id && visible(x))
      if (!r) return false
      delete r.secret; save(); return true
    }
    case 'migrateSharedToGroup':
      return { moved: 0 }
    case 'liveChannels':
      return {}
    default: {
      const e = new Error('unknown action: ' + action)
      e.status = 400
      throw e
    }
  }
}

// ─────────────────────────────────────────────────────────── seed ──
function seed () {
  const mk = (id, email, name) => ({ id, email, displayName: name, passwordHash: hashPassword('demo1234'), createdAt: now() })
  const owner = mk(OWNER_ID, 'owner@example.test', 'يوسف (تجريبي)')
  const s1 = mk('22222222-2222-4222-8222-222222222222', 'student1@example.test', 'طالب تجريبي ١')
  const s2 = mk('33333333-3333-4333-8333-333333333333', 'student2@example.test', 'طالب تجريبي ٢')
  db.users = [owner, s1, s2]
  db.records = {}

  const put = (collection, data, opts = {}) => {
    const r = makeRecord(collection, data, opts.id, opts.ownerId || null, opts.groupId || null)
    col(collection).push(r)
    return r
  }

  const day = (n) => new Date(Date.now() - n * 86400000).toISOString()

  // app-level settings
  put('_appConfig', { banner: '', maintenance: false, maintenanceText: '', sections: {} }, { id: 'config', groupId: '99999999-9999-4999-8999-999999999999' })
  put('_aiConfig', { model: 'gemini-2.5-pro', plans: [{ id: 'monthly', name: 'اشتراك شهري', days: 30 }], geminiEnabled: false, trialDays: 7, trialEnabled: true }, { id: 'config', groupId: '99999999-9999-4999-8999-999999999999' })
  put('_ownerAuth', { email: owner.email, hasPassword: true }, { id: 'owner', groupId: '99999999-9999-4999-8999-999999999999' })

  const camps = [
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'كامب مذاكرة برمجة', focusMin: 25, breakMin: 5 },
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'كامب مذاكرة اللغة الانجليزية', focusMin: 60, breakMin: 10 }
  ]
  for (const c of camps) {
    put('camps', {
      name: c.name, ownerId: OWNER_ID, ownerName: owner.displayName, description: 'كامب تجريبي للتشغيل المحلي',
      focusMin: c.focusMin, breakMin: c.breakMin, isPublic: true, membersCanStart: true
    }, { id: c.id, groupId: c.id, ownerId: OWNER_ID })
    for (const u of [owner, s1, s2]) {
      put('campMembers', { campId: c.id, userId: u.id, name: u.displayName, state: 'ready', stateAt: day(0) }, { groupId: c.id })
    }
    put('campSessions', { campId: c.id, minutes: c.focusMin, mode: 'focus', round: 1, startedByName: s1.displayName, endedAt: day(1) }, { groupId: c.id })
    put('campMessages', { campId: c.id, userId: s1.id, name: s1.displayName, body: 'يلا نبدأ الجلسة الجاية', at: day(1) }, { groupId: c.id })
    // the app treats the camp's timer row as id === campId, so seed it that way
    put('campTimer', { campId: c.id, running: false, mode: 'focus', minutes: c.focusMin, breakMin: c.breakMin, startedAt: null, round: 0 }, { id: c.id, groupId: c.id })
    put('campAttendance', { campId: c.id, userId: s1.id, name: s1.displayName, minutes: 25, sessionKey: 'ab12cd34ef56' }, { groupId: c.id })
  }

  const subjects = ['رياضيات', 'لغة عربية', 'إنجليزي', 'علوم', 'برمجة']
  subjects.forEach((name, i) => {
    for (const u of [owner, s1, s2]) {
      put('subjects', { name, color: ['#2563eb', '#16a34a', '#db2777', '#f59e0b', '#7c3aed'][i] }, { ownerId: u.id })
    }
  })

  for (const u of [owner, s1, s2]) {
    put('profile', { name: u.displayName, theme: 'light', dailyGoalMin: 120, weeklyGoalMin: 600, focusMin: 25, breakMin: 5, preset: '25/5' }, { id: 'profile', ownerId: u.id })
    put('focusTimer', { running: false, startedAt: null, minutes: 25 }, { id: 'current', ownerId: u.id })
    for (let i = 0; i < 3; i++) put('tasks', { title: `مهمة تجريبية ${i + 1}`, done: i === 0, day: day(i).slice(0, 10) }, { ownerId: u.id })
    for (let i = 0; i < 4; i++) put('sessions', { day: i, start: '16:00', end: '17:00', subjectName: subjects[i % subjects.length], weekly: true }, { ownerId: u.id })
    put('goals', { title: '١٢٠ دقيقة تركيز يوميًا', target: 120, kind: 'daily' }, { ownerId: u.id })
    for (let i = 0; i < 2; i++) put('habits', { name: i ? 'مراجعة يومية' : 'قراءة ٢٠ دقيقة' }, { ownerId: u.id })
    put('logs', { kind: 'session_completed', minutes: 25, day: day(0).slice(0, 10), subject: subjects[0] }, { ownerId: u.id })
    put('_entitlement', { plan: 'trial', active: true, note: 'تجريبي' }, { ownerId: u.id })
  }
  put('announcements', { title: 'نسخة تجريبية', body: 'التطبيق شغّال على سيرفر محلي ببيانات تجريبية.', author: 'النظام' }, { groupId: '99999999-9999-4999-8999-999999999999' })
}

// ──────────────────────────────────────────────────────── http ──
function json (res, code, body) {
  const data = JSON.stringify(body)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  })
  res.end(data)
}

function rawBody (req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => { size += c.length; if (size > limit) return reject(Object.assign(new Error('file too large'), { status: 413 })); chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// One file field ("file"), as storage.js sends it.
function parseMultipart (buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '')
  if (!m) return null
  const boundary = '--' + (m[1] || m[2])
  const parts = []
  let start = buf.indexOf(boundary)
  while (start !== -1) {
    const next = buf.indexOf(boundary, start + boundary.length)
    if (next === -1) break
    const chunk = buf.slice(start + boundary.length + 2, next - 2)
    const sep = chunk.indexOf('\r\n\r\n')
    if (sep !== -1) {
      const head = chunk.slice(0, sep).toString()
      const data = chunk.slice(sep + 4)
      const name = /name="([^"]+)"/.exec(head)
      const filename = /filename="([^"]*)"/.exec(head)
      const type = /Content-Type:\s*([^\r\n]+)/i.exec(head)
      parts.push({ field: name && name[1], filename: filename && filename[1], type: type && type[1], data })
    }
    start = next
  }
  return parts
}

async function storeFileSupabase (data, filename, type) {
  const bucket = process.env.SUPABASE_BUCKET || 'app-files'
  // make the bucket once; public read so a stored URL opens for anyone with it
  try {
    await fetch(`${SB.url}/storage/v1/bucket`, {
      method: 'POST',
      headers: { apikey: SB.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bucket, name: bucket, public: true })
    })
  } catch { /* already there, or no rights: the upload below will say so */ }
  const key = crypto.randomUUID().slice(0, 8) + '-' + String(filename || 'file').replace(/[^\w.\-]+/g, '_').slice(-80)
  const res = await fetch(`${SB.url}/storage/v1/object/${bucket}/${key}`, {
    method: 'POST',
    headers: { apikey: SB.key, 'Content-Type': type || 'application/octet-stream', 'x-upsert': 'true' },
    body: data
  })
  if (!res.ok) throw Object.assign(new Error('storage upload failed: HTTP ' + res.status), { status: 502 })
  return { url: `${SB.url}/storage/v1/object/public/${bucket}/${key}` }
}

function storeFile (data, filename, type) {
  fs.mkdirSync(UPLOADS, { recursive: true })
  const safe = String(filename || 'file').replace(/[^\w.\-\u0600-\u06FF]+/g, '_').slice(-80)
  const key = crypto.randomUUID().slice(0, 8) + '-' + safe
  fs.writeFileSync(path.join(UPLOADS, key), data)
  db.files = db.files || []
  db.files.push({ key, filename: safe, type: type || 'application/octet-stream', size: data.length, at: now() })
  save()
  const base = PUBLIC_BASE || ('http://127.0.0.1:' + PORT)
  return { url: `${base}/uploads/${key}` }
}

function body (req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', c => { raw += c; if (raw.length > 5e6) reject(new Error('too large')) })
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2' }

function serveStatic (req, res, urlPath) {
  let p = path.join(WEB, decodeURIComponent(urlPath.split('?')[0]))
  if (!p.startsWith(WEB)) { res.writeHead(403); return res.end('forbidden') }
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(WEB, 'index.html')
  if (!fs.existsSync(p)) { res.writeHead(404); return res.end('build the app first: cd web && npm run build') }
  const ext = path.extname(p).toLowerCase()
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
  fs.createReadStream(p).pipe(res)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const p = url.pathname

  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end() }

  try {
    if (p === '/api/auth/signup' && req.method === 'POST') {
      const b = await body(req)
      const email = String(b.email || '').trim().toLowerCase()
      if (!email || !b.password) return json(res, 400, { message: 'email and password required' })
      if (db.users.find(u => u.email === email)) return json(res, 409, { code: 'email_taken', message: 'هذا البريد مسجّل بالفعل' })
      const u = { id: crypto.randomUUID(), email, displayName: b.displayName || email.split('@')[0], passwordHash: hashPassword(b.password), createdAt: now() }
      db.users.push(u); save(); if (sbStore) sbStore.putUser(u)
      const token = sign({ uid: u.id, exp: Date.now() + 30 * 86400000 })
      return json(res, 200, { token, supabaseToken: null, user: publicUser(u) })
    }

    if (p === '/api/auth/signin' && req.method === 'POST') {
      const b = await body(req)
      const email = String(b.email || '').trim().toLowerCase()
      const u = db.users.find(x => x.email === email)
      if (!u) return json(res, 401, { reason: 'no_account', message: 'لا يوجد حساب بهذا البريد' })
      if (u.external && SB) {
        // accounts live in Supabase auth; the password is checked there, never here
        const r = await fetch(`${SB.url}/auth/v1/token?grant_type=password`, {
          method: 'POST',
          headers: { apikey: SB.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: String(b.password || '') })
        })
        if (!r.ok) return json(res, 401, { reason: 'wrong_password', message: 'كلمة المرور غير صحيحة' })
      } else if (!verifyPassword(String(b.password || ''), u.passwordHash)) {
        return json(res, 401, { reason: 'wrong_password', message: 'كلمة المرور غير صحيحة' })
      }
      const token = sign({ uid: u.id, exp: Date.now() + 30 * 86400000 })
      return json(res, 200, { token, supabaseToken: null, user: publicUser(u) })
    }

    if (p === '/api/auth/reset-password' && req.method === 'POST') {
      return json(res, 200, { ok: true, message: 'في النسخة المحلية لا يُرسل بريد. غيّر كلمة السر من الإعدادات.' })
    }
    if (p === '/api/auth/guest-token') return json(res, 200, { token: null })
    if (p.startsWith('/api/auth/app-')) return json(res, 404, { message: 'not available in the local server' })

    const dataMatch = p.match(/^\/api\/app\/([^/]+)\/data$/)
    if (dataMatch && req.method === 'POST') {
      const b = await body(req)
      const me = caller(req)
      // a visitor is a real identity on the platform: reads work, writes land under it
      const uid = me ? me.uid : (req.headers['x-whacka-uid'] || 'guest')
      const action = b.action
      const params = Object.assign({}, b)
      delete params.action
      let out
      try {
        out = run(action, params, uid)
        console.log('DATA', action, params.collection || '', 'uid=' + String(uid).slice(0, 8), 'rows=' + (Array.isArray(out) ? out.length : typeof out))
      } catch (e) {
        console.log('DATA-ERR', action, params.collection, e.status, e.message, 'groupId=', params.groupId)
        throw e
      }
      return json(res, 200, out)
    }

    const emailMatch = p.match(/^\/api\/app\/[^/]+\/email\/(send-code|check-code|send)$/)
    if (emailMatch && req.method === 'POST') {
      const b = await body(req)
      if (emailMatch[1] === 'send-code') {
        const code = makeCode()
        const body = String(b.body || 'رمز التحقق: {code}').replace('{code}', code)
        const out = await sendEmail(b.to, b.subject || 'رمز التحقق', body)
        db.records._emailCodes = db.records._emailCodes || []
        col('_emailCodes').push({ id: 'code-' + crypto.randomUUID(), ownerId: null, groupId: null, createdAt: now(), updatedAt: now(), data: { to: b.to, code, at: now(), tries: 0 } })
        save()
        return json(res, 200, { ok: true, sent: out.delivered, mode: out.mode })
      }
      if (emailMatch[1] === 'check-code') {
        const rows = col('_emailCodes').filter(r => r.data.to === b.to && r.data.code === String(b.code))
        const fresh = rows.filter(r => Date.now() - Date.parse(r.data.at) < 10 * 60 * 1000)
        if (fresh.length) {
          const i = col('_emailCodes').indexOf(fresh[fresh.length - 1])
          col('_emailCodes').splice(i, 1); save()
          return json(res, 200, { valid: true })
        }
        return json(res, 200, { valid: false })
      }
      const out = await sendEmail(b.to, b.subject || 'FocusTime', String(b.body || ''))
      return json(res, 200, { ok: true, sent: out.delivered, mode: out.mode })
    }

    const pushMatch = p.match(/^\/api\/app\/[^/]+\/push\/(vapid|subscribe|send|schedule|cancel)$/)
    if (p === '/api/app/push/vapid' || (pushMatch && pushMatch[1] === 'vapid')) {
      return json(res, 200, { publicKey: vapid.publicKey })
    }
    if (pushMatch && req.method === 'POST') {
      const b = await body(req)
      const me = caller(req)
      const uid = me ? me.uid : (req.headers['x-whacka-uid'] || null)
      if (pushMatch[1] === 'subscribe') {
        const sub = b.subscription
        if (!sub || !sub.endpoint) return json(res, 400, { code: 'BAD_REQUEST', message: 'subscription required' })
        const existing = pushSubs.find(x => x.subscription.endpoint === sub.endpoint)
        if (existing) { existing.userId = b.userId || existing.userId }
        else pushSubs.push({ userId: b.userId || uid, groupId: b.groupId || null, subscription: sub, at: now() })
        return json(res, 200, { ok: true, subscribers: pushSubs.length })
      }
      if (pushMatch[1] === 'send') {
        const payload = { title: b.title || 'FocusTime', body: b.body || '', icon: b.icon, url: b.url, badge: b.badge, tag: b.tag }
        const out = await sendPush(payload, { userId: b.broadcast ? null : (b.userId || uid), groupId: b.groupId })
        return json(res, 200, { ok: true, ...out })
      }
      if (pushMatch[1] === 'schedule') {
        const id = 'pj-' + crypto.randomUUID()
        pushJobs.push({ id, at: b.at, payload: { title: b.title || 'FocusTime', body: b.body || '', icon: b.icon, url: b.url }, target: { userId: b.broadcast ? null : (b.userId || uid), groupId: b.groupId } })
        return json(res, 200, { ok: true, id })
      }
      if (pushMatch[1] === 'cancel') {
        const i = pushJobs.findIndex(j => j.id === b.id)
        if (i >= 0) pushJobs.splice(i, 1)
        return json(res, 200, { ok: i >= 0 })
      }
    }

    const liveMatch = p.match(/^\/api\/app\/[^/]+\/live$/)
    if (liveMatch) {
      const me = caller(req) || readToken(url.searchParams.get('token') || '')
      if (!me) {
        console.log('LIVE-401 token=', JSON.stringify(String(url.searchParams.get('token') || '')).slice(0, 40))
        if (process.env.ALLOW_ANON_LIVE !== '0') {
          // dev fallback: the stream carries collection change notices, no secrets
        } else {
          return json(res, 401, { code: 'NO_SESSION', message: 'sign in first' })
        }
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'X-Accel-Buffering': 'no'
      })
      res.write(': connected\n\n')
      const client = { res }
      sseClients.add(client)
      const beat = setInterval(() => { try { res.write(': ping\n\n') } catch { /* gone */ } }, 25000)
      req.on('close', () => { clearInterval(beat); sseClients.delete(client) })
      return
    }

    const upMatch = p.match(/^\/api\/app\/[^/]+\/storage\/upload$/)
    if (upMatch && req.method === 'POST') {
      const buf = await rawBody(req)
      const parts = parseMultipart(buf, req.headers['content-type'])
      const file = parts && parts.find(x => x.field === 'file' && x.filename)
      if (!file) return json(res, 400, { code: 'BAD_REQUEST', message: 'no file in the request' })
      const saved = sbStore ? await storeFileSupabase(file.data, file.filename, file.type) : storeFile(file.data, file.filename, file.type)
      return json(res, 200, saved)
    }

    const fromUrlMatch = p.match(/^\/api\/app\/[^/]+\/storage\/from-url$/)
    if (fromUrlMatch && req.method === 'POST') {
      const b = await body(req)
      if (!b.url) return json(res, 400, { code: 'BAD_REQUEST', message: 'url required' })
      const r = await fetch(b.url)
      if (!r.ok) return json(res, 502, { code: 'UPSTREAM_FAILED', message: 'could not fetch ' + b.url })
      const data = Buffer.from(await r.arrayBuffer())
      const name = b.filename || decodeURIComponent(new URL(b.url).pathname.split('/').pop() || 'file')
      const saved = sbStore ? await storeFileSupabase(data, name, r.headers.get('content-type')) : storeFile(data, name, r.headers.get('content-type'))
      return json(res, 200, saved)
    }

    if (p.startsWith('/uploads/')) {
      const f = path.join(UPLOADS, path.basename(decodeURIComponent(p)))
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found') }
      const ext = path.extname(f).toLowerCase()
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' })
      return fs.createReadStream(f).pipe(res)
    }

    // small platform endpoints the SDK probes at boot
    if (/^\/api\/app\/[^/]+\/badge$/.test(p)) return json(res, 200, { hideBadge: true, brand: null })
    if (/^\/api\/app\/[^/]+\/gate\/status$/.test(p)) return json(res, 200, { gated: false, locked: false, unlocked: true, ok: true })
    if (/^\/api\/app\/[^/]+\/client-error$/.test(p)) { res.writeHead(204); return res.end() }
    if (/^\/api\/app\/[^/]+\/session$/.test(p)) return json(res, 200, { ok: true, user: null })
    if (p.startsWith('/api/app/')) return json(res, 501, { code: 'NOT_IMPLEMENTED', message: 'هذا الجزء (رفع الملفات) لم يُنقل بعد' })

    if (p === '/owner/email-outbox') {
      const me = caller(req)
      if (!me || !ownerIs(me.uid)) return json(res, 403, { message: 'owner only' })
      const codes = col('_emailCodes').slice(-20).map(r => ({ to: r.data.to, code: r.data.code, at: r.data.at }))
      return json(res, 200, {
        messages: emailOutbox.slice(-50).map(m => ({ to: m.to, subject: m.subject, at: m.at, delivered: m.delivered })),
        codes
      })
    }

    if (p === '/healthz') return json(res, 200, { ok: true, users: db.users.length, collections: Object.keys(db.records).length })

    return serveStatic(req, res, p)
  } catch (e) {
    return json(res, e.status || 500, { code: e.code || 'ERROR', message: e.message })
  }
});

(async () => {
  if (sbStore) { try { await loadFromSupabase() } catch (e) { console.error('supabase load failed:', e.message); load() } }
  else load()
  server.listen(PORT, () => {
    console.log(`FocusTime local server on http://127.0.0.1:${PORT}`)
    console.log(`  store: ${sbStore ? 'supabase ' + SB.url : STORE_FILE}`)
    console.log(`  users: ${db.users.map(u => u.email).join(', ')}`)
  })
})()
