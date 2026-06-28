import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import * as path from 'path';
import { pool } from '../db/pool';
import { auth, AuthRequest } from '../middleware/auth';

const router = Router();

// Защита от перебора personal_code. 30 попыток за 10 минут с одного IP —
// этого хватает для бригады из 20-30 рабочих в одной Wi-Fi сети офиса
// (все логинятся утром, NAT шарит один IP), но всё ещё блокирует автомат-
// перебор. Считаем по IP даже за прокси (хост проставляет X-Forwarded-For),
// для этого app.ts вызывает trust proxy.
const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много попыток входа. Попробуйте через 10 минут.' },
});

// Аватары храним во внешнем объектном хранилище: локальный диск хоста
// эфемерный — после деплоя/рестарта ссылки в users.avatar_url становились мёртвыми.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    cb(null, file.mimetype.startsWith('image/'));
  },
});

// POST /api/auth/login — вход по личному коду
router.post('/login', loginLimiter, async (req: Request, res: Response) => {
  const { personal_code } = req.body;
  if (!personal_code) return res.status(400).json({ error: 'personal_code required' });

  const { rows } = await pool.query(
    'SELECT id, personal_code, full_name, role, specialization, avatar_url, push_token FROM users WHERE personal_code = $1 AND is_active = TRUE',
    [personal_code.trim().toUpperCase()]
  );
  if (!rows.length) return res.status(401).json({ error: 'Неверный код' });

  const user = rows[0];
  // 30 дней — компромисс: рабочие не логинятся слишком часто, но если
  // токен скомпрометирован, окно атаки ограничено. Раньше было 90 дней,
  // что для уволенного сотрудника означало 3 месяца возможного доступа.
  const token = jwt.sign(
    { id: user.id, role: user.role, full_name: user.full_name },
    process.env.JWT_SECRET!,
    { expiresIn: '30d' }
  );
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await pool.query(
    'INSERT INTO sessions (user_id, token, expires_at) VALUES ($1, $2, $3)',
    [user.id, token, expiresAt]
  );

  res.json({ token, user });
});

// POST /api/auth/update-profile — обновить аватар, специализацию, push-токен
router.post('/update-profile', auth, async (req: AuthRequest, res: Response) => {
  const { avatar_url, specialization, push_token } = req.body;
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  if (avatar_url !== undefined) { fields.push(`avatar_url = $${i++}`); values.push(avatar_url); }
  if (specialization !== undefined) { fields.push(`specialization = $${i++}`); values.push(specialization); }
  if (push_token !== undefined) { fields.push(`push_token = $${i++}`); values.push(push_token); }
  if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });
  values.push(req.user!.id);
  await pool.query(`UPDATE users SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${i}`, values);
  res.json({ ok: true });
});

// POST /api/auth/upload-avatar
router.post('/upload-avatar', auth, upload.single('avatar'), async (req: AuthRequest, res: Response) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const ext = path.extname(req.file.originalname) || '.jpg';
  // без слешей в имени — иначе прокси раздачи файлов вернёт 400
  const filename = `avatar-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
  // запись во внешнее объектное хранилище в этом фрагменте опущена:
  // здесь req.file.buffer сохранялся бы в хранилище, а клиенту возвращалась
  // бы публичная ссылка на файл
  res.json({ url: `/uploads/${filename}` });
});

// POST /api/auth/logout — отдельно от auth middleware, разрешаем и деактивированным
// пользователям выйти. Иначе админ деактивирует юзера → у того в приложении
// застрял токен, при попытке logout — 401, переход на экран входа не происходит.
router.post('/logout', async (req: AuthRequest, res: Response) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.json({ ok: true }); // и без токена логаут — всегда успех
  }
  const token = header.slice(7);
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as { id: string };
    await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
    // Чистим push_token, чтобы следующий юзер на этом же устройстве не
    // получал чужие уведомления (при следующем входе клиент запишет токен заново).
    await pool.query('UPDATE users SET push_token = NULL WHERE id = $1', [payload.id]);
  } catch {
    // Невалидный/протухший токен — клиент всё равно очистится, отдаём ok.
  }
  res.json({ ok: true });
});

export default router;
