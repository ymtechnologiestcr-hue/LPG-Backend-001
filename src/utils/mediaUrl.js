const DEFAULT_BLOB_BASE_URL =
  "https://8uvirgh5sxynrn6o.public.blob.vercel-storage.com";

export const BLOB_BASE_URL = (
  process.env.BLOB_BASE_URL || DEFAULT_BLOB_BASE_URL
).replace(/\/+$/, "");

/**
 * Resolves stored or uploaded media paths into a full public URL.
 * Any relative path (e.g. `/uploads/supporting-documents/...` or
 * `uploads/...`) is joined onto the Vercel Blob base URL so mobile/web
 * clients always receive an immediately loadable URL.
 */
export function resolvePublicMediaUrl(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const trimmed = String(value).trim();
  if (!trimmed) {
    return null;
  }

  if (/^(https?:\/\/|data:|blob:|file:|content:)/i.test(trimmed)) {
    return trimmed;
  }

  const cleanPath = trimmed.replace(/^\/+/, "");
  return `${BLOB_BASE_URL}/${cleanPath}`;
}

export function resolveUploadedBlobUrl(blob) {
  if (!blob) {
    return null;
  }

  if (blob.url) {
    return resolvePublicMediaUrl(blob.url);
  }

  if (blob.pathname) {
    return resolvePublicMediaUrl(blob.pathname);
  }

  return null;
}

export function isAllowedMediaDownloadUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }

    const blobHost = new URL(BLOB_BASE_URL).hostname.toLowerCase();
    const targetHost = parsed.hostname.toLowerCase();

    return (
      targetHost === blobHost ||
      targetHost.endsWith(".public.blob.vercel-storage.com")
    );
  } catch {
    return false;
  }
}
