import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

test('GET /health checks the database and returns ok when connected', async () => {
  let queried = false;
  const fakePool = {
    async query(sql) {
      assert.equal(sql, 'SELECT 1');
      queried = true;
      return { rows: [{ '?column?': 1 }] };
    },
  };

  const app = createApp({ dbPool: fakePool });
  const server = app.listen(0);

  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(queried, true);
    assert.deepEqual(body, {
      status: 'ok',
      database: 'connected',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
