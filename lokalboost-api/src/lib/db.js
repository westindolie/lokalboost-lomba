import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads'
import { config } from '../config.js'
import { galat503 } from './util.js'

const dirIni = path.dirname(fileURLToPath(import.meta.url))
const schemaPath = path.join(dirIni, '..', 'schema.sql')

export const pakaiTurso = process.env.PAKAI_TURSO !== 'false' && Boolean(config.turso.url)
export const pakaiSupabase = Boolean(config.supabase.dbUrl)

// libsql hanya diimpor di mode SQLite. Di mode Postgres, mengimpornya justru
// membuat `receiveMessageOnPort` gagal membaca pesan dari worker (libsql
// memakai mekanisme threading sendiri yang bentrok), jadi ia sengaja dilewati.
const Database = pakaiSupabase ? null : (await import('libsql')).default

// =====================================================================
//  POSTGRES / SUPABASE — jembatan sinkron atas driver `pg`
// =====================================================================

function buatDbPostgres() {
  const schemaPostgres = path.join(dirIni, 'schema-postgres.sql')

  // Satu SharedArrayBuffer dipakai bergiliran: API kita sinkron, jadi tidak
  // pernah ada dua permintaan berjalan bersamaan.
  const sab = new Int32Array(new SharedArrayBuffer(4))

  const worker = new Worker(new URL('./db-worker.js', import.meta.url), {
    workerData: { dbUrl: config.supabase.dbUrl },
  })
  worker.on('error', (e) => console.error('[DB] worker Postgres galat:', e.message))
  worker.on('exit', (kode) => console.error(`[DB] worker Postgres keluar dengan kode ${kode}`))
  const { port1, port2 } = new MessageChannel()
  worker.postMessage({ port: port2 }, [port2])

  /** Kirim satu pernyataan ke worker, tunggu jawabannya secara sinkron. */
  function kirim(sql, params = []) {
    port1.postMessage({ sql, params, sab })
    const hasilTunggu = Atomics.wait(sab, 0, 0, 15000)
    if (hasilTunggu !== 'ok') {
      throw new Error(`Worker Postgres tidak membalas (${hasilTunggu}) untuk: ${sql.slice(0, 120)}`)
    }
    Atomics.store(sab, 0, 0)
    const terima = receiveMessageOnPort(port1)
    const message = terima?.message
    if (!message) throw new Error('Worker Postgres tidak membalas pesan hasil.')
    if (!message.ok) throw new Error(message.error || 'Galat basis data Postgres.')
    return message
  }

  /** `?` → `$1, $2, …` sambil melewati `?` di dalam string literal. */
  function tandaTanyaKeDolar(sql) {
    let hasil = ''
    let n = 0
    let dalamKutip = false
    for (let i = 0; i < sql.length; i++) {
      const c = sql[i]
      if (c === "'") {
        if (dalamKutip && sql[i + 1] === "'") {
          hasil += "''"
          i++
          continue
        }
        dalamKutip = !dalamKutip
        hasil += c
      } else if (c === '?' && !dalamKutip) {
        n++
        hasil += `$${n}`
      } else {
        hasil += c
      }
    }
    return hasil
  }

  /** Terjemahan SQLite → Postgres untuk pola yang muncul di kode aplikasi. */
  function terjemahkan(sql) {
    let s = sql
      .replace(/datetime\('now',\s*'([^']+)'\)/g, "to_char(now() + interval '$1', 'YYYY-MM-DD HH24:MI:SS')")
      .replace(/datetime\('now'\)/g, "to_char(now(), 'YYYY-MM-DD HH24:MI:SS')")
      .replace(/strftime\('%Y-%m-%d %H',\s*([^)]+)\)/g, "to_char($1::timestamp, 'YYYY-MM-DD HH24')")
      .replace(/BEGIN\s+IMMEDIATE/gi, 'BEGIN')
      // rowid = penanda urutan sisipan SQLite; Postgres punya ctid.
      .replace(/\browid\b/g, 'ctid')
    return tandaTanyaKeDolar(s)
  }

  function eksekusiBanyak(sql) {
    const pernyataan = sql
      .split(';')
      .map((p) =>
        p
          .split('\n')
          .filter((b) => !b.trim().startsWith('--'))
          .join('\n')
          .trim(),
      )
      .filter(Boolean)
    for (const p of pernyataan) kirim(terjemahkan(p), [])
  }

  const db = {
    prepare(sql) {
      const diterjemahkan = terjemahkan(sql)
      return {
        all: (...params) => kirim(diterjemahkan, params).rows,
        get: (...params) => kirim(diterjemahkan, params).rows[0],
        run: (...params) => {
          let perintah = diterjemahkan
          const insert = /^\s*INSERT\b/i.test(perintah)
          if (insert && !/RETURNING\b/i.test(perintah)) perintah += ' RETURNING *'
          const { rows, rowCount } = kirim(perintah, params)
          let lastInsertRowid = null
          if (insert && rows.length && 'id' in rows[0]) lastInsertRowid = rows[0].id
          return { changes: rowCount, lastInsertRowid }
        },
      }
    },
    exec: (sql) => eksekusiBanyak(sql),
    pragma: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0, lastInsertRowid: null }) }),
    sync: () => {},
    inTransaction: false,
  }

  // Muat skema sekali di awal.
  eksekusiBanyak(fs.readFileSync(schemaPostgres, 'utf8'))

  const SIBUK_PG = /deadlock|serialization|40001|40P01/i
  const jeda = new Int32Array(new SharedArrayBuffer(4))
  const tidur = (ms) => Atomics.wait(jeda, 0, 0, ms)

  function ulangiBilaSibuk(kerja, { percobaan = 5, anggaranMs = 8000, catat = () => {} } = {}) {
    const mulai = Date.now()
    for (let ke = 1; ; ke++) {
      try {
        return kerja()
      } catch (err) {
        if (!SIBUK_PG.test(String(err?.message || err))) throw err
        const tunggu = Math.min(1000, 50 * 2 ** (ke - 1)) + Math.floor(Math.random() * 50)
        if (ke >= percobaan || Date.now() - mulai + tunggu > anggaranMs) {
          catat(`menyerah setelah ${ke} percobaan`)
          throw galat503('Server sedang memproses transaksi lain. Coba lagi beberapa detik lagi.')
        }
        catat(`percobaan ke-${ke} ditolak, ulang dalam ${tunggu} ms`)
        tidur(tunggu)
      }
    }
  }

  const transaksional = (fn) => (...args) =>
    ulangiBilaSibuk(() => {
      db.exec('BEGIN')
      try {
        const hasil = fn(...args)
        db.exec('COMMIT')
        return hasil
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch (galatRollback) {
          console.warn(`[DB] ROLLBACK gagal: ${galatRollback.message}`)
        }
        throw err
      }
    })

  function kosongkanSemua() {
    const { rows } = kirim("SELECT tablename FROM pg_tables WHERE schemaname = 'public'", [])
    const nama = rows.map((r) => `"${r.tablename}"`).join(', ')
    if (nama) kirim(`TRUNCATE TABLE ${nama} RESTART IDENTITY CASCADE`, [])
  }

  return { db, segarkanReplika: () => {}, transaksional, ulangiBilaSibuk, kosongkanSemua }
}

// =====================================================================
//  SQLITE / TURSO — perilaku asli (tidak berubah)
// =====================================================================

function buatDbSqlite() {
  const db = pakaiTurso
    ? new Database(config.dbPath, { syncUrl: config.turso.url, authToken: config.turso.token })
    : new Database(config.dbPath)

  if (pakaiTurso) {
    db.sync()
  } else {
    db.pragma('journal_mode = WAL')
  }
  db.pragma('foreign_keys = ON')

  function segarkanReplika() {
    if (pakaiTurso) db.sync()
  }

  // Migrasi = jalankan schema.sql yang seluruhnya "CREATE TABLE IF NOT EXISTS".
  db.exec(fs.readFileSync(schemaPath, 'utf8'))

  function tambahKolomBila(tabel, kolom, definisi) {
    const ada = db.prepare(`PRAGMA table_info(${tabel})`).all().some((k) => k.name === kolom)
    if (!ada) db.exec(`ALTER TABLE ${tabel} ADD COLUMN ${kolom} ${definisi}`)
    return !ada
  }

  const sqlTerukur = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='statistik_terukur'").get()?.sql
  if (sqlTerukur && !sqlTerukur.includes("'youtube'")) {
    db.exec('ALTER TABLE statistik_terukur RENAME TO statistik_terukur_lama')
    db.exec(fs.readFileSync(schemaPath, 'utf8'))
    db.exec('INSERT INTO statistik_terukur SELECT * FROM statistik_terukur_lama')
    db.exec('DROP TABLE statistik_terukur_lama')
  }

  tambahKolomBila('video', 'moderasi', "TEXT NOT NULL DEFAULT 'menunggu'")
  tambahKolomBila('video', 'catatan_moderasi', 'TEXT')
  tambahKolomBila('otp', 'percobaan', 'INTEGER NOT NULL DEFAULT 0')
  tambahKolomBila('otp', 'tujuan', "TEXT NOT NULL DEFAULT 'verifikasi'")
  tambahKolomBila('tayangan', 'dipulihkan', 'INTEGER NOT NULL DEFAULT 0')
  tambahKolomBila('profil_kreator', 'foto', 'TEXT')
  tambahKolomBila('profil_umkm', 'foto', 'TEXT')
  tambahKolomBila('kampanye', 'gambar', 'TEXT')
  tambahKolomBila('kampanye', 'gambar_kredit', 'TEXT')
  tambahKolomBila('kampanye', 'moderasi_status', "TEXT NOT NULL DEFAULT 'belum'")
  tambahKolomBila('kampanye', 'moderasi_hasil', 'TEXT')
  tambahKolomBila('kampanye', 'moderasi_pada', 'TEXT')
  tambahKolomBila('kampanye', 'diterbitkan_pada', 'TEXT')
  tambahKolomBila('video', 'etika_hasil', 'TEXT')
  tambahKolomBila('pengguna', 'contoh', 'INTEGER NOT NULL DEFAULT 0')

  tambahKolomBila('kampanye', 'model_reward', "TEXT NOT NULL DEFAULT 'tunai'")
  tambahKolomBila('kampanye', 'skema_tarif', "TEXT NOT NULL DEFAULT 'per_view'")
  tambahKolomBila('kampanye', 'tarif_cpm', 'INTEGER')
  tambahKolomBila('kampanye', 'ambang_views_tunai', 'INTEGER NOT NULL DEFAULT 0')
  tambahKolomBila('kampanye', 'ambang_views_produk', 'INTEGER NOT NULL DEFAULT 0')
  tambahKolomBila('kampanye', 'mode_pencairan', "TEXT NOT NULL DEFAULT 'per_milestone'")
  tambahKolomBila('kampanye', 'kategori_lain', 'TEXT')
  const perluWaktuTerbit = db.prepare(
    `SELECT 1 FROM kampanye WHERE diterbitkan_pada IS NULL
     AND status IN ('terbuka','mencari_kreator','berjalan','selesai') LIMIT 1`,
  ).get()
  if (perluWaktuTerbit) {
    db.prepare(
      `UPDATE kampanye SET diterbitkan_pada = dibuat_pada
       WHERE diterbitkan_pada IS NULL AND status IN ('terbuka','mencari_kreator','berjalan','selesai')`,
    ).run()
  }
  const adaStatusLama = db.prepare("SELECT 1 FROM kampanye WHERE status IN ('terbuka','mencari_kreator') LIMIT 1").get()
  if (adaStatusLama) db.prepare("UPDATE kampanye SET status = 'berjalan' WHERE status IN ('terbuka','mencari_kreator')").run()
  for (const [kolom, def] of [
    ['sumber', "TEXT NOT NULL DEFAULT 'unggah'"],
    ['s3_key', 'TEXT'],
    ['ukuran_byte', 'INTEGER'],
    ['url', 'TEXT'],
    ['platform', 'TEXT'],
    ['platform_id', 'TEXT'],
    ['akun_penulis', 'TEXT'],
    ['views_awal', 'INTEGER'],
    ['views_platform', 'INTEGER'],
    ['views_diakui', 'INTEGER NOT NULL DEFAULT 0'],
    ['views_tertahan', 'INTEGER NOT NULL DEFAULT 0'],
    ['views_batas', 'INTEGER'],
    ['views_diukur_pada', 'TEXT'],
    ['kecocokan', 'TEXT'],
    ['kecocokan_hasil', 'TEXT'],
  ]) {
    tambahKolomBila('video', kolom, def)
  }
  tambahKolomBila('sengketa', 'video_id', 'TEXT')
  tambahKolomBila('pembayaran', 'jenis', "TEXT NOT NULL DEFAULT 'rekber'")
  db.exec('CREATE INDEX IF NOT EXISTS idx_pembayaran_jenis ON pembayaran (umkm_id, jenis, status)')

  let bukuBesarBaru = false
  for (const kolom of ['views_terhitung', 'bruto_akrual', 'komisi_akrual', 'bersih_dicairkan', 'milestone_dicairkan', 'hangus']) {
    bukuBesarBaru = tambahKolomBila('lamaran', kolom, 'INTEGER NOT NULL DEFAULT 0') || bukuBesarBaru
  }

  const pesertaHilang = db
    .prepare(
      `SELECT 1 FROM kampanye k WHERE k.kreator_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM lamaran l WHERE l.kampanye_id = k.id AND l.kreator_id = k.kreator_id AND l.status = 'disetujui')
       LIMIT 1`,
    )
    .get()
  if (pesertaHilang) {
    db.exec(
      `INSERT OR IGNORE INTO lamaran (kampanye_id, kreator_id, jenis, status)
       SELECT id, kreator_id, 'undangan', 'disetujui' FROM kampanye WHERE kreator_id IS NOT NULL`,
    )
    db.exec(
      `UPDATE lamaran SET status = 'disetujui'
       WHERE status != 'disetujui'
         AND EXISTS (SELECT 1 FROM kampanye k WHERE k.id = lamaran.kampanye_id AND k.kreator_id = lamaran.kreator_id)`,
    )
  }
  if (bukuBesarBaru) {
    db.exec(
      `UPDATE lamaran SET
         bruto_akrual = (SELECT e.jumlah_dicairkan FROM escrow e WHERE e.kampanye_id = lamaran.kampanye_id),
         komisi_akrual = (SELECT e.komisi_platform FROM escrow e WHERE e.kampanye_id = lamaran.kampanye_id),
         views_terhitung = (SELECT COUNT(*) FROM tayangan t WHERE t.kampanye_id = lamaran.kampanye_id AND t.valid = 1 AND t.dibayar = 1)
       WHERE status = 'disetujui'
         AND EXISTS (SELECT 1 FROM kampanye k JOIN escrow e ON e.kampanye_id = k.id
                     WHERE k.id = lamaran.kampanye_id AND k.kreator_id = lamaran.kreator_id)`,
    )
    db.exec(
      `UPDATE lamaran SET bersih_dicairkan = bruto_akrual - komisi_akrual
       WHERE status = 'disetujui'
         AND EXISTS (SELECT 1 FROM kampanye k WHERE k.id = lamaran.kampanye_id AND k.status = 'selesai')`,
    )
  }

  const sqlUlasan = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ulasan'").get()?.sql
  if (sqlUlasan && !/UNIQUE\s*\(\s*kampanye_id\s*,\s*penilai_id\s*,\s*dinilai_id\s*\)/.test(sqlUlasan)) {
    db.exec('ALTER TABLE ulasan RENAME TO ulasan_lama')
    db.exec(fs.readFileSync(schemaPath, 'utf8'))
    db.exec(
      `INSERT INTO ulasan (id, kampanye_id, penilai_id, dinilai_id, peran_penilai, bintang, komentar, dibuat_pada)
       SELECT id, kampanye_id, penilai_id, dinilai_id, peran_penilai, bintang, komentar, dibuat_pada FROM ulasan_lama`,
    )
    db.exec('DROP TABLE ulasan_lama')
  }

  const SIBUK = /SQLITE_BUSY|database is locked/i
  const jeda = new Int32Array(new SharedArrayBuffer(4))

  function ulangiBilaSibuk(kerja, { percobaan = 8, anggaranMs = 8000, tidur, catat = () => {} } = {}) {
    const tidurMs = tidur || ((ms) => Atomics.wait(jeda, 0, 0, ms))
    const mulai = Date.now()
    for (let ke = 1; ; ke++) {
      try {
        return kerja()
      } catch (err) {
        if (!SIBUK.test(String(err?.message || err))) throw err
        const tunggu = Math.min(1000, 50 * 2 ** (ke - 1)) + Math.floor(Math.random() * 50)
        if (ke >= percobaan || Date.now() - mulai + tunggu > anggaranMs) {
          catat(`menyerah setelah ${ke} percobaan (${Date.now() - mulai} ms)`)
          throw galat503('Server sedang memproses transaksi lain. Coba lagi beberapa detik lagi.')
        }
        catat(`percobaan ke-${ke} ditolak, ulang dalam ${tunggu} ms`)
        tidurMs(tunggu)
      }
    }
  }

  const transaksional = (fn) => (...args) =>
    ulangiBilaSibuk(
      () => {
        db.exec('BEGIN IMMEDIATE')
        try {
          const hasil = fn(...args)
          db.exec('COMMIT')
          return hasil
        } catch (err) {
          try {
            db.exec('ROLLBACK')
          } catch (galatRollback) {
            console.warn(`[SIBUK] ROLLBACK gagal (inTransaction=${db.inTransaction}): ${galatRollback.message}`)
          }
          throw err
        }
      },
      { catat: (pesan) => console.warn(`[SIBUK] ${pesan}`) },
    )

  function kosongkanSemua() {
    const tabel = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
    db.pragma('foreign_keys = OFF')
    for (const { name } of tabel) db.prepare(`DELETE FROM ${name}`).run()
    db.pragma('foreign_keys = ON')
  }

  return { db, segarkanReplika, transaksional, ulangiBilaSibuk, kosongkanSemua }
}

// =====================================================================
//  Pilih backend berdasarkan env; ekspor API yang sama untuk keduanya.
// =====================================================================

const aktif = pakaiSupabase ? buatDbPostgres() : buatDbSqlite()

export const db = aktif.db
export const segarkanReplika = aktif.segarkanReplika
export const transaksional = aktif.transaksional
export const ulangiBilaSibuk = aktif.ulangiBilaSibuk
export const kosongkanSemua = aktif.kosongkanSemua
