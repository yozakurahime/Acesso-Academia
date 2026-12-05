import zlib from 'node:zlib';

const COMPRESSIBLE_CONTENT_TYPE_RE = /^(?:text\/(?!event-stream)|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml)|image\/svg\+xml)/i;

function isCompressibleResponse(req, res) {
  if (req.method === 'HEAD') return false;
  if (req.headers?.['x-no-compression']) return false;
  if (res.statusCode === 204 || res.statusCode === 304) return false;
  if (res.getHeader('Content-Encoding') || res.getHeader('Content-Range')) return false;
  const ct = String(res.getHeader('Content-Type') || '').split(';')[0].trim();
  if (!ct || !COMPRESSIBLE_CONTENT_TYPE_RE.test(ct)) return false;
  return true;
}

function appendVaryAcceptEncoding(res) {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  const list = String(existing).split(',').map((s) => s.trim().toLowerCase());
  if (!list.includes('accept-encoding')) {
    res.setHeader('Vary', `${existing}, Accept-Encoding`);
  }
}

function weakenStrongEtag(res) {
  const etag = res.getHeader('ETag');
  if (typeof etag === 'string' && !etag.startsWith('W/')) {
    res.setHeader('ETag', `W/${etag}`);
  }
}

/**
 * Lightweight gzip response compression middleware using built-in `node:zlib` (no external deps).
 * Skips SSE streams (`text/event-stream`), binary/image responses, and payloads smaller than `thresholdBytes`.
 */
export function gzipMiddleware({ thresholdBytes = 1024, level = 6 } = {}) {
  return (req, res, next) => {
    const accept = String(req.headers?.['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept)) return next();

    const origWrite = res.write;
    const origEnd = res.end;
    let decided = false;
    let gzipStream = null;
    let ended = false;
    let gzipNeedsDrain = false;

    const cleanup = () => {
      if (gzipStream) {
        try { gzipStream.destroy(); } catch {}
        gzipStream = null;
      }
    };
    res.on('close', cleanup);

    const startStream = () => {
      decided = true;
      appendVaryAcceptEncoding(res);
      if (!isCompressibleResponse(req, res)) {
        res.write = origWrite;
        res.end = origEnd;
        return false;
      }
      const cl = Number(res.getHeader('Content-Length') || 0);
      if (Number.isFinite(cl) && cl > 0 && cl < thresholdBytes) {
        res.write = origWrite;
        res.end = origEnd;
        return false;
      }

      res.removeHeader('Content-Length');
      weakenStrongEtag(res);
      res.setHeader('Content-Encoding', 'gzip');
      gzipStream = zlib.createGzip({ level });
      gzipStream.on('data', (outChunk) => {
        if (!res.destroyed) origWrite.call(res, outChunk);
      });
      gzipStream.on('drain', () => {
        if (gzipNeedsDrain && !res.destroyed) {
          gzipNeedsDrain = false;
          res.emit('drain');
        }
      });
      gzipStream.on('end', () => {
        if (!res.destroyed && !res.writableEnded) origEnd.call(res);
      });
      gzipStream.on('error', () => {
        cleanup();
        if (!res.destroyed && !res.writableEnded) origEnd.call(res);
      });
      return true;
    };

    res.write = function compressedWrite(chunk, encoding, cb) {
      if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      if (res.headersSent && !decided) {
        decided = true;
        res.write = origWrite;
        res.end = origEnd;
        return origWrite.call(res, chunk, encoding, cb);
      }
      if (!decided) {
        if (!startStream()) {
          return origWrite.call(res, chunk, encoding, cb);
        }
      }
      const ok = gzipStream.write(chunk, encoding, cb);
      if (!ok) gzipNeedsDrain = true;
      return ok;
    };

    res.end = function compressedEnd(chunk, encoding, cb) {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      if (ended) return res;
      ended = true;

      if (gzipStream) {
        return gzipStream.end(chunk, encoding, cb);
      }

      if (decided || res.headersSent || !isCompressibleResponse(req, res)) {
        res.write = origWrite;
        res.end = origEnd;
        return origEnd.call(res, chunk, encoding, cb);
      }

      const buf = chunk === undefined || chunk === null
        ? Buffer.alloc(0)
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');

      if (buf.length < thresholdBytes) {
        appendVaryAcceptEncoding(res);
        res.write = origWrite;
        res.end = origEnd;
        return origEnd.call(res, buf, cb);
      }

      zlib.gzip(buf, { level }, (err, compressed) => {
        res.write = origWrite;
        res.end = origEnd;
        if (res.destroyed) return;
        if (err) {
          return origEnd.call(res, buf, cb);
        }
        appendVaryAcceptEncoding(res);
        weakenStrongEtag(res);
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', compressed.length);
        return origEnd.call(res, compressed, cb);
      });
      return res;
    };

    next();
  };
}
