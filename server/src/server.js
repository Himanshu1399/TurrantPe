import 'dotenv/config';
import { createApp } from './app.js';
import { pool } from './db/pool.js';
import { startRecoveryJob } from './modules/payment/recovery.js';

const port = Number(process.env.PORT) || 4000;
const app = createApp();

startRecoveryJob(pool);

app.listen(port, () => {
  console.log(`TurrantPe server listening on http://localhost:${port}`);
});
