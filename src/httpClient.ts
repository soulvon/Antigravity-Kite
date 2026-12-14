/** 安全 HTTP 客户端与文件下载原语（零 vscode 依赖） */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import * as zlib from 'zlib';
import { renameWithRetrySync } from './atomicFile';

export interface HttpRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxRedirects?: number;
  allowHttpRedirect?: boolean;
  freshConnection?: boolean;
}
export interface HttpResponse { status: number; headers: http.IncomingHttpHeaders; body: string; }

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function filterHeaders(headers: Record<string, string>, drop: Set<string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (!drop.has(k.toLowerCase())) next[k] = v;
  return next;
}

function resolveRedirectTarget(currentUrl: URL, location: string, allowHttpRedirect: boolean): URL {
  const nextUrl = new URL(location, currentUrl);
  if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') throw new Error(`Unsupported redirect protocol: ${nextUrl.protocol}`);
  if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:' && !allowHttpRedirect) {
    throw new Error(`Blocked insecure HTTPS -> HTTP redirect to ${nextUrl.origin}`);
  }
  return nextUrl;
}

function safeUnlink(filePath: string): void {
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`[httpClient] Failed to remove temp file ${filePath}:`, err instanceof Error ? err.message : String(err));
    }
  }
}

const CROSS_ORIGIN_DROP_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function destroyQuietly(res: http.IncomingMessage): void {
  res.on('error', () => {});
  res.destroy();
}

function withStream<T>(
  url: string,
  opts: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string | Buffer;
    timeoutMs: number;
    maxRedirects: number;
    allowHttpRedirect: boolean;
    freshConnection?: boolean;
    timeoutLabel: string;
  },
  consume: (
    res: http.IncomingMessage,
    ctx: { clearTimer: () => void; setOnAbort: (fn: (err: unknown) => void) => void },
    resolve: (val: T) => void,
    reject: (err: unknown) => void,
  ) => void,
): Promise<T> {
  const step = (targetUrl: URL, reqMethod: 'GET' | 'POST', reqHeaders: Record<string, string>, reqBody: string | Buffer | undefined, left: number): Promise<T> =>
    new Promise((resolve, reject) => {
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') { reject(new Error(`Unsupported protocol: ${targetUrl.protocol}`)); return; }
      const headersToSend: Record<string, string> = opts.freshConnection
        ? { ...filterHeaders(reqHeaders, new Set(['connection'])), Connection: 'close' }
        : { ...reqHeaders };
      let payloadBuf: Buffer | undefined;
      if (reqBody !== undefined && reqMethod === 'POST') {
        payloadBuf = Buffer.isBuffer(reqBody) ? reqBody : Buffer.from(reqBody, 'utf8');
        if (!Object.keys(headersToSend).some((k) => k.toLowerCase() === 'content-length')) {
          headersToSend['Content-Length'] = String(payloadBuf.length);
        }
      }
      let settled = false;
      let onAbort: ((err: unknown) => void) | null = null;
      let timer: NodeJS.Timeout | null = null;
      const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
      const fail = (err: unknown) => {
        if (!settled) { settled = true; clearTimer(); reject(err); }
        else onAbort?.(err);
      };

      const onResponse = (res: http.IncomingMessage) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (REDIRECT_STATUSES.has(status) && location) {
          clearTimer();
          res.on('error', () => {});
          res.resume();
          if (left <= 0) { fail(new Error('Too many redirects')); return; }
          let nextUrl: URL;
          try { nextUrl = resolveRedirectTarget(targetUrl, location, opts.allowHttpRedirect); }
          catch (err) { fail(err); return; }
          let nextHeaders = nextUrl.origin !== targetUrl.origin ? filterHeaders(reqHeaders, CROSS_ORIGIN_DROP_HEADERS) : { ...reqHeaders };
          const toGet = reqMethod === 'POST' && (status === 301 || status === 302 || status === 303);
          if (toGet) nextHeaders = filterHeaders(nextHeaders, new Set(['content-length', 'content-type']));
          settled = true;
          step(nextUrl, toGet ? 'GET' : reqMethod, nextHeaders, toGet ? undefined : reqBody, left - 1).then(resolve, reject);
          return;
        }
        settled = true;
        consume(res, { clearTimer, setOnAbort: (fn) => { onAbort = fn; } }, resolve, reject);
      };

      const mod = targetUrl.protocol === 'https:' ? https : http;
      const req = mod.request(targetUrl, { method: reqMethod, headers: headersToSend }, onResponse);
      timer = setTimeout(() => {
        const err = new Error(`${opts.timeoutLabel} timeout after ${opts.timeoutMs}ms`) as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        req.destroy(err);
        fail(err);
      }, opts.timeoutMs);
      req.on('error', fail);
      if (payloadBuf !== undefined) req.write(payloadBuf);
      req.end();
    });

  return step(new URL(url), opts.method, { ...opts.headers }, opts.body, opts.maxRedirects);
}

function decodeResponseBody(raw: Buffer, contentEncoding: string | string[] | undefined): string {
  if (raw.length === 0) return '';
  const encRaw = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
  const enc = typeof encRaw === 'string' ? encRaw.split(',')[0].trim().toLowerCase() : '';
  if (!enc || enc === 'identity') return raw.toString('utf8');
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(raw).toString('utf8');
    if (enc === 'br') return zlib.brotliDecompressSync(raw).toString('utf8');
    if (enc === 'deflate') {
      try { return zlib.inflateSync(raw).toString('utf8'); }
      catch { return zlib.inflateRawSync(raw).toString('utf8'); }
    }
  } catch (err) {
    console.warn(`[httpClient] Failed to decode ${enc} response body, falling back to utf8:`, err instanceof Error ? err.message : String(err));
  }
  return raw.toString('utf8');
}

export function httpRequest(url: string, opts: HttpRequestOptions = {}): Promise<HttpResponse> {
  return withStream<HttpResponse>(url, {
    method: opts.method ?? 'GET',
    headers: opts.headers ?? {},
    body: opts.body,
    timeoutMs: opts.timeoutMs ?? 15_000,
    maxRedirects: opts.maxRedirects ?? 5,
    allowHttpRedirect: opts.allowHttpRedirect ?? false,
    freshConnection: opts.freshConnection === true,
    timeoutLabel: 'Request',
  }, (res, { clearTimer, setOnAbort }, resolve, reject) => {
    let done = false;
    const chunks: Buffer[] = [];
    const fail = (err: unknown) => { if (!done) { done = true; clearTimer(); destroyQuietly(res); reject(err); } };
    setOnAbort(fail);
    res.on('data', (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    res.on('end', () => {
      if (!done) {
        done = true;
        clearTimer();
        const body = decodeResponseBody(Buffer.concat(chunks), res.headers['content-encoding']);
        resolve({ status: res.statusCode || 0, headers: res.headers, body });
      }
    });
    res.on('error', fail);
  });
}

export function downloadToFile(
  url: string,
  destPath: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; maxRedirects?: number; expectedSize?: number; allowHttpRedirect?: boolean } = {},
): Promise<{ bytes: number }> {
  return withStream<{ bytes: number }>(url, {
    method: 'GET',
    headers: opts.headers ?? {},
    timeoutMs: opts.timeoutMs ?? 60_000,
    maxRedirects: opts.maxRedirects ?? 5,
    allowHttpRedirect: opts.allowHttpRedirect ?? false,
    timeoutLabel: 'Download',
  }, (res, { clearTimer, setOnAbort }, resolve, reject) => {
    const status = res.statusCode || 0;
    if (status !== 200) { clearTimer(); destroyQuietly(res); reject(new Error(`Download failed: HTTP ${status}`)); return; }
    let settled = false;
    let tmpPath: string | null = null;
    let fileStream: fs.WriteStream | null = null;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimer();
      destroyQuietly(res);
      const cleanPath = tmpPath;
      tmpPath = null;
      if (fileStream) {
        const s = fileStream;
        fileStream = null;
        if (s.closed || s.destroyed) { if (cleanPath) safeUnlink(cleanPath); }
        else { s.once('close', () => { if (cleanPath) safeUnlink(cleanPath); }); s.destroy(); }
      } else if (cleanPath) safeUnlink(cleanPath);
      reject(err);
    };
    setOnAbort(fail);

    try { fs.mkdirSync(path.dirname(destPath), { recursive: true }); }
    catch (err) { fail(err); return; }

    tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    fileStream = fs.createWriteStream(tmpPath);
    let receivedBytes = 0;
    res.on('data', (c: Buffer | string) => { receivedBytes += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c); });
    res.on('error', fail);
    fileStream.on('error', fail);
    res.pipe(fileStream);

    fileStream.on('finish', () => {
      clearTimer();
      const s = fileStream;
      fileStream = null;
      const finalize = () => {
        if (settled) return;
        if (!tmpPath) { fail(new Error('Download temp path missing')); return; }
        if (receivedBytes <= 0) { fail(new Error('Downloaded file is empty (0 bytes)')); return; }
        if (typeof opts.expectedSize === 'number' && opts.expectedSize > 0 && receivedBytes !== opts.expectedSize) {
          fail(new Error(`Downloaded size mismatch: expected ${opts.expectedSize}, got ${receivedBytes}`)); return;
        }
        try {
          renameWithRetrySync(tmpPath, destPath);
          tmpPath = null;
          settled = true;
          resolve({ bytes: receivedBytes });
        } catch (err) { fail(err); }
      };
      if (s) s.close((err) => (err ? fail(err) : finalize()));
      else finalize();
    });
  });
}
