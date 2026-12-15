/**
 * Optional Supabase store for the local server.
 *
 * With SUPABASE_URL and SUPABASE_KEY_FILE set, the server keeps its in-memory
 * model but loads it from the Supabase project at boot and writes every change
 * through to it. That makes the running app use the real project without
 * rewriting the query layer.
 *
 * Limits, deliberately: one server instance only (the in-memory copy is the
 * read model), and writes are fire-and-forget with logged failures. A production
 * deployment with more than one instance needs the queries themselves to run
 * against Postgres — this is the step between "works on my machine" and that.
 */
const fs = require('node:fs')

function supabaseConfig () {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '')
  const keyFile = process.env.SUPABASE_KEY_FILE || ''
  if (!url || !keyFile || !fs.existsSync(keyFile)) return null
  return { url, key: fs.readFileSync(keyFile, 'utf8').trim() }
}

function createSupabaseStore ({ url, key, log = console.log }) {
  // New Supabase keys (sb_secret_…) are not JWTs: they go on `apikey` only.
  // Sending one as `Authorization: Bearer` makes the platform try to verify it
  // as a JWT and fail, so the header is deliberately left out.
  const H = { apikey: key, 'Content-Type': 'application/json' }

  async function page (table, query) {
    const out = []
    for (let from = 0; ; from += 1000) {
      const res = await fetch(`${url}/rest/v1/${table}?${query}&limit=1000&offset=${from}`, { headers: H })
      if (!res.ok) throw new Error(`${table}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
      const rows = await res.json()
      out.push(...rows)
      if (rows.length < 1000) break
    }
    return out
  }

  return {
    async load () {
      const records = await page('app_records', 'select=*')
      const users = await page('app_users', 'select=*')
      const byCollection = {}
      for (const r of records) {
        const c = r.collection
        if (!byCollection[c]) byCollection[c] = []
        byCollection[c].push({
          id: r.id,
          ownerId: r.owner_id && r.owner_id !== '00000000-0000-0000-0000-000000000000' ? r.owner_id : null,
          groupId: r.group_id || null,
          visibility: r.visibility || null,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          expiresAt: r.expires_at || null,
          data: r.data || {}
        })
      }
      log(`supabase: loaded ${records.length} records in ${Object.keys(byCollection).length} collections, ${users.length} accounts`)
      const ownerRow = users.find(u => (u.role || '') === 'owner') || users[0]
      return {
        ownerId: ownerRow ? ownerRow.id : null,
        records: byCollection,
        users: users.map(u => ({ id: u.id, email: u.email, displayName: u.name, passwordHash: null, external: true }))
      }
    },

    async put (collection, rec) {
      const row = {
        collection,
        id: rec.id,
        owner_id: rec.ownerId || '00000000-0000-0000-0000-000000000000',
        group_id: rec.groupId || null,
        visibility: rec.visibility || null,
        created_at: rec.createdAt,
        updated_at: rec.updatedAt,
        expires_at: rec.expiresAt || null,
        data: rec.data || {}
      }
      const res = await fetch(`${url}/rest/v1/app_records?on_conflict=collection,owner_id,id`, {
        method: 'POST',
        headers: { ...H, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(row)
      })
      if (!res.ok) log(`supabase write failed (${collection}/${rec.id}): HTTP ${res.status}`)
    },

    async remove (collection, id, ownerId) {
      const owner = ownerId || '00000000-0000-0000-0000-000000000000'
      const res = await fetch(`${url}/rest/v1/app_records?collection=eq.${encodeURIComponent(collection)}&id=eq.${encodeURIComponent(id)}&owner_id=eq.${owner}`, {
        method: 'DELETE', headers: H
      })
      if (!res.ok) log(`supabase delete failed (${collection}/${id}): HTTP ${res.status}`)
    },

    async putUser (u) {
      const res = await fetch(`${url}/rest/v1/app_users?on_conflict=id`, {
        method: 'POST',
        headers: { ...H, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ id: u.id, email: u.email, name: u.displayName || u.email, joined_at: u.createdAt || new Date().toISOString(), status: 'active' })
      })
      if (!res.ok) log(`supabase user write failed (${u.email}): HTTP ${res.status}`)
    }
  }
}

module.exports = { supabaseConfig, createSupabaseStore }
