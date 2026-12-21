/**
 * Minimal structured logger.
 * Keeps output consistent and easy to grep in logs.
 */
function timestamp() {
  return new Date().toISOString();
}

function formatMeta(meta) {
  if (!meta || typeof meta !== 'object' || Object.keys(meta).length === 0) return '';
  try {
    return ' ' + JSON.stringify(meta);
  } catch {
    return ' [unserializable-meta]';
  }
}

function info(message, meta) {
  console.log(`[${timestamp()}] [INFO] ${message}${formatMeta(meta)}`);
}

function warn(message, meta) {
  console.warn(`[${timestamp()}] [WARN] ${message}${formatMeta(meta)}`);
}

function error(message, meta) {
  // Accept Error objects as second arg for convenience.
  if (meta instanceof Error) {
    meta = { error: meta.message, stack: meta.stack };
  }
  console.error(`[${timestamp()}] [ERROR] ${message}${formatMeta(meta)}`);
}

module.exports = { info, warn, error };
