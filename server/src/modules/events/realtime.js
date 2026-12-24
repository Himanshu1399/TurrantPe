const clientsByUser = new Map();

export function subscribeUserEvents(userId, res) {
  res.socket?.setTimeout(0);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  if (!clientsByUser.has(userId)) {
    clientsByUser.set(userId, new Set());
  }
  const userClients = clientsByUser.get(userId);
  userClients.add(res);

  const heartbeat = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 25000);

  return () => {
    clearInterval(heartbeat);
    userClients.delete(res);
    if (userClients.size === 0) {
      clientsByUser.delete(userId);
    }
  };
}

export function notifyUser(userId, eventName, payload = {}) {
  if (!userId) return;
  const userClients = clientsByUser.get(userId);
  if (!userClients || userClients.size === 0) return;

  const message = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of userClients) {
    res.write(message);
  }
}
