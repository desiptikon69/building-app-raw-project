import express from 'express';
import cors from 'cors';
import * as dotenv from 'dotenv';

dotenv.config();

import authRouter from './routes/auth';
import shiftsRouter from './routes/shifts';
import './jobs/scheduler';

const app = express();

// Большинство хостов проксируют запросы — без trust proxy
// express-rate-limit считал бы все запросы пришедшими с одного IP
// и блокировал бы всех сразу.
app.set('trust proxy', 1);

app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.use('/api/auth', authRouter);
app.use('/api/shifts', shiftsRouter);

app.get('/health', (_req, res) => res.json({ ok: true, ts: new Date() }));

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`[OK] Backend running on :${PORT}`));

export default app;
