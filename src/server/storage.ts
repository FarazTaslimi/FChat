import { createHmac, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, normalize, resolve } from 'node:path'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export type PresignedUpload = {
  url: string
  method: 'PUT'
  headers: Record<string, string>
}

/**
 * File storage. Production uses S3-compatible object storage (IranServer,
 * Liara, ArvanCloud, R2, MinIO). Development and tests use local disk.
 */
export interface Storage {
  driver: 's3' | 'local'
  presignPut(
    key: string,
    mimeType: string,
    sizeBytes: number,
    now: number,
  ): Promise<PresignedUpload>
  presignGet(
    key: string,
    mimeType: string,
    fileName: string | null,
    now: number,
  ): Promise<string>
  head(key: string): Promise<{ size: number } | null>
  delete(key: string): Promise<void>
  /** Reads the stored bytes on the server (used by AI transcription). */
  download?(key: string): Promise<Buffer | null>
}

export type StorageEnv = NodeJS.ProcessEnv

/* ------------------------------------------------------------------ S3 */

class S3Storage implements Storage {
  driver = 's3' as const
  private client: S3Client
  private bucket: string

  constructor(options: {
    endpoint: string
    region: string
    bucket: string
    accessKeyId: string
    secretAccessKey: string
    forcePathStyle: boolean
  }) {
    this.bucket = options.bucket
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
    })
  }

  async presignPut(
    key: string,
    mimeType: string,
    sizeBytes: number,
  ): Promise<PresignedUpload> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: mimeType,
      ContentLength: sizeBytes,
    })
    const url = await getSignedUrl(this.client, command, {
      expiresIn: 15 * 60,
    })
    return {
      url,
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
    }
  }

  async presignGet(
    key: string,
    mimeType: string,
    fileName: string | null,
  ): Promise<string> {
    const disposition = fileName
      ? `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
      : undefined
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentType: mimeType,
      ResponseContentDisposition: disposition,
    })
    return getSignedUrl(this.client, command, { expiresIn: 60 * 60 })
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      )
      return { size: Number(result.ContentLength ?? 0) }
    } catch {
      return null
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      )
    } catch {
      // Deleting an object that is already gone is fine.
    }
  }

  async download(key: string): Promise<Buffer | null> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      )
      const bytes = await result.Body?.transformToByteArray()
      return bytes ? Buffer.from(bytes) : null
    } catch {
      return null
    }
  }
}

/* --------------------------------------------------------------- Local */

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Local disk driver for development and tests. It signs upload and download
 * links with HMAC so the full "presigned URL" flow works without S3.
 */
export class LocalStorage implements Storage {
  driver = 'local' as const
  private root: string
  private secret: string

  constructor(
    directory: string,
    secret = 'fchat-local-storage-secret',
    private ttlGetMs = 60 * 60_000,
  ) {
    this.root = resolve(directory)
    this.secret = secret
  }

  private pathFor(key: string): string {
    const target = resolve(join(this.root, key))
    const root = this.root + '/'
    if (!target.startsWith(root)) throw new Error('Bad storage key.')
    return target
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('hex')
  }

  private verify(payload: string, signature: string): boolean {
    return safeEqual(this.sign(payload), signature)
  }

  /** URL the client PUTs the file body to. */
  async presignPut(
    key: string,
    mimeType: string,
    sizeBytes: number,
    now: number,
  ): Promise<PresignedUpload> {
    const expires = now + 15 * 60_000
    const payload = `put:${key}:${expires}:${sizeBytes}`
    const sig = this.sign(payload)
    const query = new URLSearchParams({
      key,
      expires: String(expires),
      size: String(sizeBytes),
      sig,
    })
    return {
      url: `/api/media/upload?${query.toString()}`,
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
    }
  }

  async presignGet(
    key: string,
    mimeType: string,
    fileName: string | null,
    now: number,
  ): Promise<string> {
    const expires = now + this.ttlGetMs
    const payload = `get:${key}:${expires}:${mimeType}:${fileName ?? ''}`
    const sig = this.sign(payload)
    const query = new URLSearchParams({
      key,
      expires: String(expires),
      type: mimeType,
      name: fileName ?? '',
      sig,
    })
    return `/api/media/file?${query.toString()}`
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const info = await stat(this.pathFor(key))
      return info.isFile() ? { size: info.size } : null
    } catch {
      return null
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key))
    } catch {
      // Already gone.
    }
  }

  async download(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.pathFor(key))
    } catch {
      return null
    }
  }

  /** Handles PUT /api/media/upload. Returns the stored byte count. */
  async upload(
    query: URLSearchParams,
    body: ArrayBuffer,
    now: number,
  ): Promise<{ status: number; error?: string; size?: number }> {
    const key = query.get('key') ?? ''
    const expires = Number(query.get('expires') ?? 0)
    const size = Number(query.get('size') ?? -1)
    const sig = query.get('sig') ?? ''
    if (!key || !Number.isFinite(expires) || size <= 0 || !sig)
      return { status: 400, error: 'Bad upload link.' }
    if (expires < now) return { status: 403, error: 'This upload link expired.' }
    if (!this.verify(`put:${key}:${expires}:${size}`, sig))
      return { status: 403, error: 'Bad upload link.' }
    if (body.byteLength !== size)
      return { status: 400, error: 'The file size does not match the upload request.' }
    const target = this.pathFor(key)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, Buffer.from(body))
    return { status: 200, size }
  }

  /** Handles GET /api/media/file. */
  async read(
    query: URLSearchParams,
    now: number,
  ): Promise<
    | { status: number; error: string }
    | { status: 200; data: Buffer; mimeType: string; fileName: string }
  > {
    const key = query.get('key') ?? ''
    const expires = Number(query.get('expires') ?? 0)
    const mimeType = query.get('type') ?? 'application/octet-stream'
    const fileName = query.get('name') ?? ''
    const sig = query.get('sig') ?? ''
    if (!key || !Number.isFinite(expires) || !sig)
      return { status: 400, error: 'Bad file link.' }
    if (expires < now) return { status: 403, error: 'This file link expired.' }
    if (!this.verify(`get:${key}:${expires}:${mimeType}:${fileName}`, sig))
      return { status: 403, error: 'Bad file link.' }
    try {
      const data = await readFile(this.pathFor(key))
      return { status: 200, data, mimeType, fileName }
    } catch {
      return { status: 404, error: 'File not found.' }
    }
  }
}

export function createStorage(env: StorageEnv = process.env): Storage {
  const bucket = env.S3_BUCKET?.trim()
  if (bucket) {
    return new S3Storage({
      endpoint: env.S3_ENDPOINT?.trim() ?? '',
      region: env.S3_REGION?.trim() || 'us-east-1',
      bucket,
      accessKeyId:
        env.S3_ACCESS_KEY?.trim() ||
        env.S3_ACCESS_KEY_ID?.trim() ||
        '',
      secretAccessKey:
        env.S3_SECRET_KEY?.trim() ||
        env.S3_SECRET_ACCESS_KEY?.trim() ||
        '',
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
    })
  }
  return new LocalStorage(
    env.LOCAL_UPLOAD_DIR?.trim() || './data/uploads',
    env.STORAGE_SECRET?.trim() || 'fchat-local-storage-secret',
  )
}

export { dirname, normalize }
