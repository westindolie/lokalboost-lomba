/**
 * Integrasi AWS (PRD "Integrasi AWS untuk LokalBoost").
 * ------------------------------------------------------------------
 * Tiga layanan yang membentuk satu alur verifikasi video:
 *
 *   F1 — Amazon S3 (presigned URL) + CloudFront  : gudang video > 4,5 MB
 *   F2 — Amazon Rekognition Video + Transcribe   : bukti terstruktur (label,
 *        moderasi, teks layar, transkrip + timestamp)
 *   F3 — Amazon Bedrock (Brief Judge)            : skor kecocokan brief 0-100
 *
 * Semua OPTIONAL lewat env var, persis pola penyedia AI yang sudah ada:
 * bila kunci/bucket kosong, fitur mati dan backend tetap jalan memakai
 * perilaku lama. SDK dimuat lewat import dinamis di dalam fungsi (bukan di
 * atas berkas) supaya pemasangan tanpa AWS tidak terbebani paket yang tidak
 * dipakai — sama seperti @vercel/blob di lib/penyimpanan-video.js.
 *
 * Keamanan (PRD §7):
 *   - Bucket private, Block Public Access aktif; presigned URL berumur pendek.
 *   - Pemutaran lewat CloudFront signed URL (hanya UMKM/kreator/admin).
 *   - Kunci AWS hanya di backend. IAM user wajib berizin minimum:
 *     s3:PutObject/GetObject/DeleteObject pada bucket ini saja,
 *     transcribe:StartTranscriptionJob/GetTranscriptionJob,
 *     rekognition: Start/Get untuk moderasi, label, dan teks,
 *     bedrock:InvokeModel (atau Converse) pada model yang dipilih.
 */
import { config } from '../config.js'
import { buatId } from '../lib/util.js'

// ---------------------------------------------------------------------
//  Keaktifan & kredensial
// ---------------------------------------------------------------------

const kredensial = () =>
  config.aws.accessKeyId && config.aws.secretAccessKey
    ? {
        accessKeyId: config.aws.accessKeyId,
        secretAccessKey: config.aws.secretAccessKey,
        ...(config.aws.sessionToken ? { sessionToken: config.aws.sessionToken } : {}),
      }
    : undefined

/** F1 aktif: bucket S3 sudah diatur. */
export const s3Aktif = () => Boolean(config.aws.s3Bucket)

/** F2 aktif: butuh bucket S3 (media Transcribe/Rekognition ada di sana). */
export const analisisAktif = () => Boolean(config.aws.s3Bucket && config.aws.accessKeyId)

/** F3 aktif: model Bedrock sudah dipilih. */
export const bedrockAktif = () => Boolean(config.bedrock.modelId)

export const awsAktif = () => s3Aktif() || analisisAktif() || bedrockAktif()

/** Anggaran waktu total analisis (F2), dalam detik. Bawaan ketat supaya muat di bawah maxDuration Vercel 30 dtk. */
const BATAS_ANALISIS_DETIK = Number(process.env.AWS_ANALISIS_BATAS_DETIK || 25)

// ---------------------------------------------------------------------
//  Klien malas (singleton, dibuat saat pertama dipakai)
// ---------------------------------------------------------------------

let _s3
let _rekognisi
let _transcribe
let _bedrock

async function klienS3() {
  if (!_s3) {
    const { S3Client } = await import('@aws-sdk/client-s3')
    _s3 = new S3Client({ region: config.aws.region, credentials: kredensial() })
  }
  return _s3
}

async function klienRekognisi() {
  if (!_rekognisi) {
    const { RekognitionClient } = await import('@aws-sdk/client-rekognition')
    _rekognisi = new RekognitionClient({ region: config.aws.regionAnalisis, credentials: kredensial() })
  }
  return _rekognisi
}

async function klienTranscribe() {
  if (!_transcribe) {
    const { TranscribeClient } = await import('@aws-sdk/client-transcribe')
    _transcribe = new TranscribeClient({ region: config.aws.regionAnalisis, credentials: kredensial() })
  }
  return _transcribe
}

async function klienBedrock() {
  if (!_bedrock) {
    const { BedrockRuntimeClient } = await import('@aws-sdk/client-bedrock-runtime')
    _bedrock = new BedrockRuntimeClient({ region: config.bedrock.region, credentials: kredensial() })
  }
  return _bedrock
}

// ---------------------------------------------------------------------
//  F1 — S3 presigned upload + CloudFront pemutaran
// ---------------------------------------------------------------------

/** MIME yang diizinkan untuk unggahan langsung (PRD F1). */
export const MIME_VIDEO_AWS = new Set(['video/mp4', 'video/quicktime', 'video/webm'])

/**
 * Buat presigned PUT URL ke bucket private. Key sudah memuat hierarki
 * `video/{kampanyeId}/{kreatorId}/{uuid}.{ext}` supaya objek mudah diisolasi
 * dan nama tidak pernah diambil mentah dari klien.
 */
export async function presignUpload({ kampanyeId, kreatorId, contentType, ekstensi }) {
  if (!s3Aktif()) throw new Error('AWS_S3_BUCKET belum diatur')
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3')
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner')

  const key = `video/${kampanyeId}/${kreatorId}/${buatId('aws')}.${ekstensi}`
  // Pakai S3Client yang sama dengan kredensial bucket (bukan klienS3() yang
  // bisa berbeda region) — presign dan HeadObject harus satu region.
  const klien = new S3Client({ region: config.aws.region, credentials: kredensial() })
  const url = await getSignedUrl(
    klien,
    new PutObjectCommand({ Bucket: config.aws.s3Bucket, Key: key, ContentType: contentType }),
    { expiresIn: config.aws.umurTautanDetik },
  )
  return { url, key, bucket: config.aws.s3Bucket }
}

/** Pastikan objek benar-benar ada setelah unggahan selesai (HeadObject). */
export async function headObject(key) {
  const { HeadObjectCommand } = await import('@aws-sdk/client-s3')
  const respons = await (await klienS3()).send(new HeadObjectCommand({ Bucket: config.aws.s3Bucket, Key: key }))
  return {
    ukuran: Number(respons.ContentLength || 0),
    contentType: respons.ContentType || '',
  }
}

/** Hapus objek video dari S3. */
export async function hapusObject(key) {
  if (!key) return
  const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
  await (await klienS3()).send(new DeleteObjectCommand({ Bucket: config.aws.s3Bucket, Key: key }))
}

/** CloudFront signed URL untuk memutar video private. */
export function cloudfrontSignedUrl(key) {
  if (!config.aws.cloudfrontDomain) return null
  // getSignedUrl dari cloudfront-signer sinkron; import dinamis tetap aman.
  return import('@aws-sdk/cloudfront-signer').then(({ getSignedUrl }) =>
    getSignedUrl({
      url: `https://${config.aws.cloudfrontDomain}/${key}`,
      keyPairId: config.aws.cloudfrontKeyPairId,
      privateKey: config.aws.cloudfrontPrivateKey,
      dateLessThan: new Date(Date.now() + config.aws.umurTautanDetik * 1000).toISOString(),
    }),
  )
}

/**
 * URL pemutaran video private. CloudFront dipakai bila dikonfigurasi;
 * tanpa CloudFront (mis. Learner Lab yang tidak punya distribusi) kita
 * memakai presigned GET S3 berumur pendek — bucket tetap private dan
 * tautan tidak bisa dipakai selamanya.
 */
export async function tautanPutar(key) {
  if (!key) return null
  const cloudfront = await cloudfrontSignedUrl(key)
  if (cloudfront) return cloudfront
  if (!s3Aktif()) return null

  const { GetObjectCommand } = await import('@aws-sdk/client-s3')
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner')
  return getSignedUrl(
    await klienS3(),
    new GetObjectCommand({ Bucket: config.aws.s3Bucket, Key: key }),
    { expiresIn: config.aws.umurTautanDetik },
  )
}

// ---------------------------------------------------------------------
//  F2 — Transcribe + Rekognition Video
// ---------------------------------------------------------------------

const S3_URI = (key) => `s3://${config.aws.s3Bucket}/${key}`

/** Tunggu sebuah job sampai selesai; melempar bila gagal atau kehabisan waktu. */
async function tungguJob(pemeriksa, mulai, batasDetik, label) {
  const sisa = () => mulai + batasDetik * 1000 - Date.now()
  for (;;) {
    if (sisa() <= 0) throw new Error(`${label} belum selesai dalam ${batasDetik} detik`)
    const hasil = await pemeriksa()
    if (hasil.status === 'SUCCEEDED' || hasil.status === 'COMPLETED') return hasil.hasil
    if (hasil.status === 'FAILED' || hasil.status === 'ERROR') throw new Error(`${label} gagal: ${hasil.alasan || 'tanpa sebab'}`)
    await new Promise((r) => setTimeout(r, Math.min(4000, Math.max(1500, sisa()))))
  }
}

/**
 * Transkripsi suara video (Amazon Transcribe, bahasa id-ID) → transkrip
 * lengkap + segmen bertimestamp. Mengembalikan `{ teksLengkap, segmen[] }`.
 */
export async function transkripsiVideoAws({ key }) {
  const { StartTranscriptionJobCommand, GetTranscriptionJobCommand } = await import('@aws-sdk/client-transcribe')
  const nama = `lokb-${Date.now()}-${key.replace(/[^a-zA-Z0-9_-]/g, '')}`.slice(0, 200)
  const klien = await klienTranscribe()

  await klien.send(
    new StartTranscriptionJobCommand({
      TranscriptionJobName: nama,
      LanguageCode: 'id-ID',
      MediaFormat: ekstensiKeMediaFormat(key),
      Media: { MediaFileUri: S3_URI(key) },
    }),
  )

  const mulai = Date.now()
  const ambil = async () => {
    const { TranscriptionJob } = await klien.send(new GetTranscriptionJobCommand({ TranscriptionJobName: nama }))
    if (TranscriptionJob.TranscriptionJobStatus === 'COMPLETED') {
      const uri = TranscriptionJob.Transcript?.TranscriptFileUri
      if (!uri) return { status: 'FAILED', alasan: 'Transcribe tidak mengembalikan transkrip' }
      const muatan = await fetch(uri, { signal: AbortSignal.timeout(8000) }).then((r) => r.json())
      const transkrip = muatan.results?.transcripts?.map((t) => t.transcript).join(' ') || ''
      const segmen = (muatan.results?.items || [])
        .filter((i) => i.type === 'pronunciation')
        .map((i) => ({
          mulai: Number(i.start_time || 0),
          selesai: Number(i.end_time || 0),
          teks: String(i.alternatives?.[0]?.content || '').trim(),
        }))
        .filter((s) => s.teks)
      return { status: 'COMPLETED', hasil: { teksLengkap: transkrip, segmen } }
    }
    return {
      status: TranscriptionJob.TranscriptionJobStatus,
      alasan: TranscriptionJob.FailureReason,
    }
  }

  return tungguJob(ambil, mulai, BATAS_ANALISIS_DETIK, 'Transcribe')
}

/** Jalankan tiga job Rekognition Video sekaligus lalu kumpulkan hasilnya. */
export async function rekognisiVideoAws({ key }) {
  const {
    StartContentModerationCommand,
    StartLabelDetectionCommand,
    StartTextDetectionCommand,
    GetContentModerationCommand,
    GetLabelDetectionCommand,
    GetTextDetectionCommand,
  } = await import('@aws-sdk/client-rekognition')
  const klien = await klienRekognisi()
  const video = { S3Object: { Bucket: config.aws.s3Bucket, Name: key } }

  const [moderasiJob, labelJob, teksJob] = await Promise.all([
    klien.send(new StartContentModerationCommand({ Video: video, MinConfidence: 60 })),
    klien.send(new StartLabelDetectionCommand({ Video: video, MinConfidence: 60 })),
    klien.send(new StartTextDetectionCommand({ Video: video })),
  ])

  const mulai = Date.now()

  const kumpulModerasi = async () => {
    const job = await klien.send(new GetContentModerationCommand({ JobId: moderasiJob.JobId }))
    if (job.JobStatus === 'SUCCEEDED') {
      return {
        status: 'SUCCEEDED',
        hasil: (job.ModerationLabels || []).map((m) => ({
          label: m.ModerationLabel?.Name,
          induk: m.ModerationLabel?.ParentName,
          keyakinan: Number(m.ModerationLabel?.Confidence || 0),
          detik: Math.round(Number(m.Timestamp || 0) / 1000),
        })),
      }
    }
    return { status: job.JobStatus, alasan: job.StatusMessage }
  }

  const kumpulLabel = async () => {
    const job = await klien.send(new GetLabelDetectionCommand({ JobId: labelJob.JobId }))
    if (job.JobStatus === 'SUCCEEDED') {
      return {
        status: 'SUCCEEDED',
        hasil: (job.Labels || []).map((l) => ({
          label: l.Label?.Name,
          keyakinan: Number(l.Label?.Confidence || 0),
          detik: Math.round(Number(l.Timestamp || 0) / 1000),
        })),
      }
    }
    return { status: job.JobStatus, alasan: job.StatusMessage }
  }

  const kumpulTeks = async () => {
    const job = await klien.send(new GetTextDetectionCommand({ JobId: teksJob.JobId }))
    if (job.JobStatus === 'SUCCEEDED') {
      return {
        status: 'SUCCEEDED',
        hasil: (job.TextDetections || [])
          .filter((t) => t.TextDetection?.Type === 'WORD' || t.TextDetection?.Type === 'LINE')
          .map((t) => ({
            teks: t.TextDetection?.DetectedText,
            keyakinan: Number(t.TextDetection?.Confidence || 0),
            detik: Math.round(Number(t.Timestamp || 0) / 1000),
          })),
      }
    }
    return { status: job.JobStatus, alasan: job.StatusMessage }
  }

  const [moderasi, label, teksLayar] = await Promise.all([
    tungguJob(kumpulModerasi, mulai, BATAS_ANALISIS_DETIK, 'Rekognition moderasi'),
    tungguJob(kumpulLabel, mulai, BATAS_ANALISIS_DETIK, 'Rekognition label'),
    tungguJob(kumpulTeks, mulai, BATAS_ANALISIS_DETIK, 'Rekognition teks layar'),
  ])

  return { label, moderasi, teksLayar }
}

// ---------------------------------------------------------------------
//  F3 — Amazon Bedrock (Converse + tool use = structured output)
// ---------------------------------------------------------------------

/**
 * Panggil Bedrock Converse dan paksa keluaran JSON sesuai `skema` lewat
 * tool use. Mengembalikan objek hasil yang sudah sesuai skema, atau melempar.
 * `toolChoice: { tool: { name } }` membuat model WAJIB memanggil tool, jadi
 * jawabannya selalu JSON terstruktur — bukan prosa yang harus di-parse manual.
 */
export async function bedrockConverse({ sistem, permintaan, skema, namaSkema, maksToken = 2000 }) {
  if (!bedrockAktif()) throw new Error('BEDROCK_MODEL_ID belum diatur')
  const { ConverseCommand } = await import('@aws-sdk/client-bedrock-runtime')
  const klien = await klienBedrock()

  const respons = await klien.send(
    new ConverseCommand({
      modelId: config.bedrock.modelId,
      system: [{ text: sistem }],
      messages: [{ role: 'user', content: [{ text: permintaan }] }],
      inferenceConfig: { maxTokens: maksToken, temperature: 0 },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: namaSkema,
              description: 'Kembalikan hasil penilaian sebagai argumen tool ini.',
              inputSchema: { json: skema },
            },
          },
        ],
        toolChoice: { tool: { name: namaSkema } },
      },
    }),
  )

  const toolUse = respons.output?.message?.content?.find((b) => b.toolUse)?.toolUse
  if (!toolUse?.input) throw new Error('Bedrock tidak mengembalikan tool use terstruktur')
  return toolUse.input
}

/** Ekstensi berkas → media format yang dikenali Transcribe. */
function ekstensiKeMediaFormat(key) {
  const ext = String(key || '').split('.').pop()?.toLowerCase()
  return { mov: 'mp4', m4a: 'mp4', webm: 'webm' }[ext] || 'mp4'
}
