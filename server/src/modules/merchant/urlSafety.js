import net from 'node:net';

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local fe80::/10
    }
    return false;
  }

  return false;
}

export function isPrivateOrLocalHost(hostname) {
  const lower = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  return isPrivateIp(lower);
}

export function validateWebhookUrl(rawUrl, { nodeEnv = process.env.NODE_ENV } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, error: 'Invalid webhook URL' };
  }

  const isProd = nodeEnv === 'production';
  if (isProd && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Webhook URL must use https:// in production' };
  }
  if (!isProd && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Webhook URL must use http:// or https://' };
  }

  if (isProd && isPrivateOrLocalHost(parsed.hostname)) {
    return { valid: false, error: 'Webhook URL cannot point to localhost or a private network in production' };
  }

  // Always block cloud metadata & non-loopback private IPs even in dev
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!isProd && net.isIP(bareHost) && bareHost !== '127.0.0.1' && bareHost !== '::1' && isPrivateIp(bareHost)) {
    return { valid: false, error: 'Webhook URL cannot point to a private network IP' };
  }

  return { valid: true, url: parsed.toString() };
}

export function validateRedirectUrl(rawUrl, { merchant, nodeEnv = process.env.NODE_ENV } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, error: 'Invalid redirectUrl' };
  }

  const isProd = nodeEnv === 'production';
  if (isProd && parsed.protocol !== 'https:') {
    return { valid: false, error: 'redirectUrl must use https:// in production' };
  }
  if (!isProd && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'redirectUrl must use http:// or https://' };
  }

  if (isProd && isPrivateOrLocalHost(parsed.hostname)) {
    return { valid: false, error: 'redirectUrl cannot point to localhost or a private network in production' };
  }

  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bareHost) && bareHost !== '127.0.0.1' && bareHost !== '::1' && isPrivateIp(bareHost)) {
    return { valid: false, error: 'redirectUrl cannot point to a private network IP' };
  }

  // Must match an origin registered by the merchant (redirect_url or webhook_url)
  const allowedOrigins = [];
  for (const registered of [merchant?.redirect_url, merchant?.webhook_url]) {
    if (registered) {
      try {
        allowedOrigins.push(new URL(registered).origin);
      } catch {
        // Ignore invalid stored URL
      }
    }
  }

  if (allowedOrigins.length === 0 || !allowedOrigins.includes(parsed.origin)) {
    return {
      valid: false,
      error: 'redirectUrl origin must match the merchant registered redirectUrl or webhookUrl',
    };
  }

  return { valid: true, url: parsed.toString() };
}
