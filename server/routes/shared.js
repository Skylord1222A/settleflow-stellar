'use strict';
// Shared HTTP helpers for route modules.

const fs = require('fs');
const path = require('path');

const MAX_BODY_BYTES = 1e6;
const RELAYER_NOT_CONFIGURED_MESSAGE =
  'Hosted cross-chain relayer not configured (CROSSCHAIN_RELAYER_SECRET is missing on the server). '
  + 'Your Base burn is saved on-chain — do not pay again. Contact the operator, then click "Resume interrupted payment" later.';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function writeJson(res, status, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(data);
}

function createSendJson(store) {
  return async function sendJson(res, status, body) {
    try {
      await store.flush();
    } catch (err) {
      console.error(`[storage] snapshot save failed (${err.code || err.name || 'error'})`);
      if (!res.headersSent) writeJson(res, 503, { error: 'persistence unavailable' });
      return;
    }
    writeJson(res, status, body);
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Accumulate raw Buffers and decode once at the end: decoding per chunk
    // would corrupt multi-byte UTF-8 sequences split across chunk boundaries.
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(message), { statusCode }));
    };

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      fail(413, 'body too large');
      req.resume();
      return;
    }

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        fail(413, 'body too large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (size === 0) {
        settled = true;
        return resolve({});
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch {
        fail(400, 'invalid JSON body');
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function decodeSegment(segment) {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function serveStatic(res, filePath, extraHeaders = {}) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      ...extraHeaders,
    });
    res.end(data);
  });
}

function sendMerchantPageAuthRequired(res, isHtml) {
  if (isHtml) {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body><h1>Merchant authentication required</h1>'
      + '<p>Open this dashboard with a valid token: <code>/?token=YOUR_TOKEN</code> '
      + '(or send Authorization: Bearer YOUR_TOKEN for API calls).</p></body></html>');
    return;
  }
  writeJson(res, 401, { error: 'merchant authentication required' });
}

module.exports = {
  MAX_BODY_BYTES,
  RELAYER_NOT_CONFIGURED_MESSAGE,
  MIME,
  writeJson,
  createSendJson,
  readBody,
  decodeSegment,
  isPlainObject,
  serveStatic,
  sendMerchantPageAuthRequired,
};
