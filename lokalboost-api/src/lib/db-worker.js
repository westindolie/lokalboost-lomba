/**
 * Worker tunggal pemilik koneksi Postgres (Supabase).
 *
 * Alasan ada berkas ini: seluruh backend memakai API sinkron ala
 * better-sqlite3 (`db.prepare().all/get/run`), sedangkan driver Postgres
 * (`pg`) bersifat asinkron. Worker ini menyembunyikan perbedaan itu — satu
 * koneksi dibuka di sini, permintaan datang lewat MessagePort, hasil
 * dikembalikan lewat port yang sama, dan utas utama menunggu dengan
 * Atomics.wait (lihat lib/db.js).
 *
 * Satu koneksi (bukan pool) sengaja dipertahankan supaya transaksi
 * `BEGIN … COMMIT` milik `transaksional()` hidup di sesi yang sama. Karena
 * itu URL koneksi wajib memakai SESSION pooler (port 5432), bukan
 * transaction pooler (6543) yang memecah transaksi antar-koneksi.
 */
import { parentPort, workerData } from 'node:worker_threads'
import pg from 'pg'

// pg mengembalikan int8 (BIGINT) dan numeric sebagai string demi presisi.
// Kolom uang kita semua integer rupiah, jadi cukup dikembalikan sebagai
// number agar aritmetika di JS tidak berubah menjadi penggabungan string.
pg.types.setTypeParser(20, (v) => parseInt(v, 10))
pg.types.setTypeParser(1700, (v) => parseFloat(v))

const client = new pg.Client({ connectionString: workerData.dbUrl })
let terhubung = false

parentPort.on('message', ({ port }) => {
  port.on('message', async ({ sql, params = [], sab }) => {
    try {
      if (!terhubung) {
        await client.connect()
        terhubung = true
      }
      const r = await client.query(sql, params)
      port.postMessage({ ok: true, rows: r.rows, rowCount: r.rowCount })
    } catch (e) {
      port.postMessage({ ok: false, error: String(e?.message || e) })
    } finally {
      Atomics.store(sab, 0, 1)
      Atomics.notify(sab, 0)
    }
  })
})
