import { useState } from 'react'
import { api, useApi } from '../api.js'
import { MemuatBlok } from './Muat.jsx'
import { StatusChip } from './ui.jsx'
import { tanggal, waktuLalu } from '../format.js'
import { Sparkles, Check, Info, Eye, Shield, Clock, ChevronDown, Video } from './icons.jsx'

/**
 * Kartu "Laporan Verifikasi" (PRD F2/F3).
 *
 * Menampilkan bukti terstruktur hasil analisis AWS untuk satu video:
 * transkrip suara (Amazon Transcribe), objek & teks di layar dan moderasi
 * (Amazon Rekognition Video), serta skor kecocokan brief 0-100 dari AI Brief
 * Judge (Amazon Bedrock). Ini yang membuat keputusan bayar-per-view bisa
 * diaudit: UMKM dan admin melihat alasannya, bukan cuma angka.
 *
 * Komponen ini tidak memanggil analisis sendiri — hanya membaca laporan lewat
 * GET /api/video/:id/verifikasi. Tombol "Jalankan analisis" opsional muncul
 * bila `bolehJalankan` diisi (kreator pemilik video atau admin).
 */

const STATUS = {
  antre: { label: 'Antre', tone: 'info' },
  proses: { label: 'Menganalisis…', tone: 'info' },
  selesai: { label: 'Selesai', tone: 'success' },
  gagal: { label: 'Gagal', tone: 'danger' },
  perlu_tinjau_manual: { label: 'Perlu Tinjau', tone: 'warning' },
}

const PENYEDIA = {
  bedrock: 'Amazon Bedrock',
  gemini: 'Gemini',
  aturan: 'Aturan lokal',
}

function warnaLatarSkor(skor) {
  if (skor >= 75) return 'bg-success'
  if (skor >= 60) return 'bg-warning'
  return 'bg-danger'
}

function judulSkor(skor) {
  if (skor >= 75) return 'Sangat sesuai brief'
  if (skor >= 60) return 'Cukup sesuai brief'
  return 'Kurang sesuai brief'
}

/** Bagian bukti yang bisa dibuka-tutup (transkrip, label, teks layar, moderasi). */
function DaftarTemuan({ judul, ikon: Ikon, data, anak }) {
  const [buka, setBuka] = useState(false)
  const jumlah = data?.length
  if (!anak && !jumlah) return null
  return (
    <div className="rounded-lg bg-white/70 px-3 py-2.5">
      <button
        type="button"
        onClick={() => setBuka((b) => !b)}
        className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-navy"
      >
        <span className="flex items-center gap-1.5">
          <Ikon size={13} className="text-ink-muted" /> {judul}
          {!anak && <span className="rounded bg-cream-200 px-1.5 text-[10px] text-ink-muted">{jumlah}</span>}
        </span>
        <ChevronDown size={14} className={`shrink-0 transition-transform ${buka ? 'rotate-180' : ''}`} />
      </button>
      {buka && <div className="mt-2 text-xs text-ink-soft">{anak || <DaftarIsi data={data} />}</div>}
    </div>
  )
}

function DaftarIsi({ data }) {
  return (
    <ul className="space-y-1.5">
      {data.map((x, i) => (
        <li key={i} className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-ink-soft">{x.teks || (x.induk ? `${x.induk} — ${x.label}` : x.label)}</span>
          {x.detik != null && <span className="text-[10px] text-ink-muted">{x.detik}s</span>}
          {x.keyakinan != null && <span className="text-[10px] text-ink-muted">{Math.round(x.keyakinan)}%</span>}
        </li>
      ))}
    </ul>
  )
}

export default function LaporanVerifikasi({ videoId, bolehJalankan = false }) {
  const { data, galat, memuat, muatUlang } = useApi(
    () => api.verifikasiVideo(videoId),
    [videoId],
    { aktif: Boolean(videoId) },
  )
  const [sibuk, setSibuk] = useState(false)
  const [galatJalan, setGalatJalan] = useState('')

  if (!videoId) return null

  const jalankan = async () => {
    setSibuk(true)
    setGalatJalan('')
    try {
      await api.jalankanVerifikasiVideo(videoId)
      muatUlang()
    } catch (e) {
      setGalatJalan(e.message)
    } finally {
      setSibuk(false)
    }
  }

  const v = data?.verifikasi || null

  if (memuat) {
    return (
      <div className="mt-3 rounded-xl bg-white/70 px-4 py-3">
        <MemuatBlok tinggi="h-3" jumlah={2} />
      </div>
    )
  }

  if (galat) {
    // Video tanpa s3_key atau analisis belum aktif → jangan tampil apa-apa,
    // ini bukan kesalahan yang perlu mengganggu layar.
    return null
  }

  if (!v) {
    if (!bolehJalankan) return null
    return (
      <div className="mt-3 rounded-xl bg-white/70 px-4 py-3 text-xs text-ink-soft">
        <p className="flex items-center gap-1.5 font-semibold text-navy">
          <Shield size={13} /> Laporan Verifikasi belum dibuat
        </p>
        <p className="mt-1">
          Jalankan analisis AWS (Transcribe + Rekognition + Bedrock) untuk melihat bukti terstruktur video ini.
        </p>
        {galatJalan && <p role="alert" className="mt-2 text-danger">{galatJalan}</p>}
        <button type="button" onClick={jalankan} disabled={sibuk} className="btn-outline mt-2 px-3 py-1.5 text-xs disabled:opacity-60">
          {sibuk ? 'Menganalisis…' : 'Jalankan analisis'}
        </button>
      </div>
    )
  }

  const st = STATUS[v.status] || STATUS.antre
  const alasan = v.alasan || {}
  const skor = Number(v.skor)
  const adaSkor = Number.isFinite(skor) && skor >= 0

  return (
    <div className="mt-3 overflow-hidden rounded-xl border border-black/5 bg-cream-100/70">
      {/* Kepala: status + skor */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/5 px-4 py-3">
        <p className="flex items-center gap-1.5 text-sm font-bold text-navy">
          <Shield size={15} className="text-gold" /> Laporan Verifikasi
        </p>
        <div className="flex items-center gap-2">
          {v.penyedia && (
            <span className="rounded bg-white px-2 py-0.5 text-[10px] font-medium text-ink-muted">
              {PENYEDIA[v.penyedia] || v.penyedia}
            </span>
          )}
          <StatusChip status={st.label} tone={st.tone} denyut={v.status === 'proses'} />
        </div>
      </div>

      <div className="space-y-3 px-4 py-3">
        {/* Skor Brief Judge */}
        {adaSkor && (
          <div className="flex items-center gap-3 rounded-lg bg-white px-3 py-2.5">
            <span className={`grid h-12 w-12 shrink-0 place-items-center rounded-full text-lg font-extrabold text-white ${warnaLatarSkor(skor)}`}>
              {skor}
            </span>
            <div className="min-w-0">
              <p className="text-sm font-bold text-navy">{judulSkor(skor)}</p>
              <p className="text-xs text-ink-muted">Skor kecocokan brief 0–100 oleh AI Brief Judge</p>
            </div>
          </div>
        )}

        {/* Catatan (gagal / perlu tinjau) */}
        {v.catatan && (
          <p className="rounded-lg bg-white px-3 py-2 text-xs text-ink-soft">
            <b className="text-navy">{v.status === 'perlu_tinjau_manual' ? 'Perlu tinjau: ' : 'Catatan: '}</b>
            {v.catatan}
          </p>
        )}

        {/* Alasan singkat */}
        {alasan.alasan && (
          <p className="flex items-start gap-1.5 text-xs text-ink-soft">
            <Sparkles size={13} className="mt-0.5 shrink-0 text-gold" />
            <span>{alasan.alasan}</span>
          </p>
        )}

        {/* Poin terpenuhi & kurang */}
        {(alasan.poin_terpenuhi?.length > 0 || alasan.poin_kurang?.length > 0) && (
          <div className="space-y-2">
            {alasan.poin_terpenuhi?.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold text-success">Terbukti dipenuhi</p>
                <ul className="mt-1 space-y-1">
                  {alasan.poin_terpenuhi.map((p) => (
                    <li key={p} className="flex gap-1.5 text-xs text-ink-soft">
                      <Check size={12} className="mt-0.5 shrink-0 text-success" /> {p}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {alasan.poin_kurang?.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold text-ink-muted">Belum terbukti</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-ink-soft">
                  {alasan.poin_kurang.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* Bukti terstruktur: transkrip, label, teks layar, moderasi */}
        {v.status === 'selesai' || v.status === 'perlu_tinjau_manual' ? (
          <div className="space-y-2 border-t border-black/5 pt-2">
            {v.transkrip?.teks && (
              <DaftarTemuan
                judul="Transkrip ucapan"
                ikon={Video}
                data={[]}
                anak={<p className="leading-relaxed">{v.transkrip.teks}</p>}
              />
            )}
            {v.teksLayar?.length > 0 && <DaftarTemuan judul="Teks di layar" ikon={Eye} data={v.teksLayar} />}
            {v.label?.length > 0 && <DaftarTemuan judul="Objek terdeteksi" ikon={Info} data={v.label} />}
            {v.moderasi?.length > 0 && <DaftarTemuan judul="Moderasi konten" ikon={Shield} data={v.moderasi} />}
          </div>
        ) : v.status === 'proses' || v.status === 'antre' ? (
          <p className="flex items-center gap-1.5 text-xs text-ink-muted">
            <Clock size={13} /> Analisis sedang berjalan. Muat ulang halaman beberapa saat lagi.
          </p>
        ) : null}

        {/* Meta */}
        <p className="flex items-center gap-1.5 text-[11px] text-ink-muted">
          <Clock size={12} />
          {v.selesaiPada ? `Selesai ${waktuLalu(v.selesaiPada)}` : v.dibuatPada ? `Dibuat ${tanggal(v.dibuatPada)}` : 'Belum dianalisis'}
        </p>

        {bolehJalankan && v.status !== 'proses' && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink-muted">Jalankan ulang untuk hasil terbaru.</span>
            {galatJalan && <p role="alert" className="text-[11px] text-danger">{galatJalan}</p>}
            <button type="button" onClick={jalankan} disabled={sibuk} className="btn-outline px-3 py-1.5 text-xs disabled:opacity-60">
              {sibuk ? 'Menganalisis…' : 'Jalankan ulang'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
