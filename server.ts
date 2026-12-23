import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { createServer as createViteServer } from 'vite';
import { GOOGLE_APPS_SCRIPT_WEB_APP_URL } from './src/config/appConfig.ts';

interface CachedSyncPayload {
  json: string;
  fetchedAt: number;
}

const CACHE_TTL_MS = 2000;
const UPSTREAM_TIMEOUT_MS = 45000;

const syncCache = new Map<string, CachedSyncPayload>();
const inFlightFetches = new Map<string, Promise<string>>();

function isAllowedAppsScriptUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'script.google.com' &&
      parsed.pathname.startsWith('/macros/s/')
    );
  } catch {
    return false;
  }
}

function sanitizeBastPayload(payload: any): any {
  if (!payload || typeof payload !== 'object' || !payload.data) {
    return payload;
  }
  const bastRows = payload.data.bast;
  if (!Array.isArray(bastRows)) {
    return payload;
  }

  const sanitizedBast = bastRows.map((row: any) => {
    if (!Array.isArray(row)) return row;
    const copy = [...row];
    if (copy.length > 9 && typeof copy[9] === 'string' && copy[9].length > 500 && !copy[9].startsWith('http')) {
      copy[9] = copy[9].startsWith('data:image') ? '[Gambar BAST HO]' : '[Dokumen BAST HO]';
    }
    if (copy.length > 10 && typeof copy[10] === 'string' && copy[10].length > 500 && !copy[10].startsWith('http')) {
      copy[10] = copy[10].startsWith('data:image') ? '[Gambar BAST Site]' : '[Dokumen BAST Site]';
    }
    return copy;
  });

  return {
    ...payload,
    data: {
      ...payload.data,
      bast: sanitizedBast
    }
  };
}

async function fetchSpreadsheetJson(targetUrl: string): Promise<string> {
  const cached = syncCache.get(targetUrl);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.json;
  }

  const existing = inFlightFetches.get(targetUrl);
  if (existing) {
    return existing;
  }

  const task = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const upstreamUrl = new URL(targetUrl);
      upstreamUrl.searchParams.set('_t', Date.now().toString());

      const response = await fetch(upstreamUrl.toString(), {
        method: 'GET',
        redirect: 'follow',
        cache: 'no-store',
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const parsed = await response.json();
      const sanitized = sanitizeBastPayload(parsed);
      const serialized = JSON.stringify(sanitized);

      syncCache.set(targetUrl, {
        json: serialized,
        fetchedAt: Date.now()
      });
      return serialized;
    } finally {
      clearTimeout(timeoutId);
      inFlightFetches.delete(targetUrl);
    }
  })();

  inFlightFetches.set(targetUrl, task);
  return task;
}

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT) || 3000;

  // Same-origin proxy for Google Apps Script GET pulls:
  // - Eliminates browser CORS / 302 redirect / extension blockers
  // - Strips multi-MB raw base64 BAST attachments (~5x smaller payload)
  // - Shares a short 2s cache & in-flight dedup across all connected devices
  app.get('/api/sheets-sync', async (req, res) => {
    const requestedUrl = typeof req.query.url === 'string' && req.query.url.trim()
      ? req.query.url.trim()
      : GOOGLE_APPS_SCRIPT_WEB_APP_URL;

    if (!isAllowedAppsScriptUrl(requestedUrl)) {
      res.status(400).json({
        status: 'error',
        message: 'URL Google Apps Script tidak valid.'
      });
      return;
    }

    try {
      const payloadJson = await fetchSpreadsheetJson(requestedUrl);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(200).send(payloadJson);
    } catch (err: any) {
      const isTimeout = err?.name === 'AbortError';
      console.error('[ESF Proxy Sync Error]', err?.message || err);
      res.status(isTimeout ? 504 : 502).json({
        status: 'error',
        message: isTimeout
          ? 'Timeout menghubungi Google Apps Script'
          : (err?.message || 'Gagal menghubungi Google Apps Script')
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get(/.*/, (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`ESF Monitoring server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
