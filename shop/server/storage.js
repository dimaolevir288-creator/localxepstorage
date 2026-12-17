// Хранилище файлов ресурсов и обложек — любое S3-совместимое:
// Cloudflare R2, Supabase Storage, Backblaze B2, MinIO и т.п.
// Настраивается переменными S3_* (или старыми R2_*).
// Если ничего не настроено, файлы остаются в базе данных (BYTEA).

// SDK грузится лениво: если S3-хранилище не настроено, пакет вообще не нужен.
let s3Sdk = null;
function getSdk() {
  if (!s3Sdk) {
    s3Sdk = require('@aws-sdk/client-s3');
  }
  return s3Sdk;
}

// Старый формат переменных Cloudflare R2 поддерживаем как алиас.
const r2Endpoint = process.env.R2_ACCOUNT_ID
  ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
  : '';

const endpoint = (process.env.S3_ENDPOINT || r2Endpoint || '').replace(/\/$/, '');
const accessKeyId = process.env.S3_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID || '';
const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY || '';
const bucket = process.env.S3_BUCKET || process.env.R2_BUCKET || '';
const region = process.env.S3_REGION || 'auto';
// По умолчанию path-style: его понимают все S3-совместимые хранилища (R2, B2, Supabase, MinIO).
const forcePathStyle =
  String(process.env.S3_FORCE_PATH_STYLE || 'true').toLowerCase() !== 'false';

const configured = Boolean(endpoint && accessKeyId && secretAccessKey && bucket);

let client = null;

function getClient() {
  if (!configured) return null;
  if (!client) {
    const { S3Client } = getSdk();
    client = new S3Client({
      region,
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle,
    });
  }
  return client;
}

function isConfigured() {
  return configured;
}

function getBucket() {
  return bucket;
}

async function putObject(key, buffer, contentType) {
  const s3 = getClient();
  const { PutObjectCommand } = getSdk();
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: buffer,
      ContentType: contentType || 'application/octet-stream',
      ContentLength: buffer.length,
    })
  );
  return key;
}

async function getObjectStream(key) {
  const s3 = getClient();
  const { GetObjectCommand } = getSdk();
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return {
    stream: response.Body,
    contentLength: response.ContentLength,
    contentType: response.ContentType,
  };
}

async function deleteObject(key) {
  if (!configured || !key) return;
  try {
      const s3 = getClient();
      const { DeleteObjectCommand } = getSdk();
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    console.warn('Storage delete error:', err.message || err);
  }
}

module.exports = {
  isConfigured,
  getBucket,
  putObject,
  getObjectStream,
  deleteObject,
};
