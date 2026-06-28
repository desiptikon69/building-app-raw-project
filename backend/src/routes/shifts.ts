import { Router, Response } from 'express';
import { pool } from '../db/pool';
import { auth, adminOnly, AuthRequest } from '../middleware/auth';
import { logActivity } from '../utils/activity';

const PUSH_API_URL = process.env.PUSH_API_URL ?? '';

async function sendPush(token: string | null, title: string, body: string) {
  if (!token) return;
  try {
    await fetch(PUSH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: token, title, body, sound: 'default', priority: 'high', channelId: 'default' }),
    });
  } catch (err) {
    console.warn('[shifts push]', err instanceof Error ? err.message : err);
  }
}

const router = Router();
router.use(auth);

// Текущая геопозиция сотрудника на карте (только последняя точка, без истории).
pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cur_lat DOUBLE PRECISION`).catch(() => {});
pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cur_lng DOUBLE PRECISION`).catch(() => {});
pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS loc_updated_at TIMESTAMPTZ`).catch(() => {});

// Рабочие часы-норма: все дни месяца кроме воскресений × 9
function calcNormHours(year: number, month: number): number {
  const daysInMonth = new Date(year, month, 0).getDate();
  let sundays = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (new Date(year, month - 1, d).getDay() === 0) sundays++;
  }
  return (daysInMonth - sundays) * 9;
}

// Геокоординаты валидируем по диапазонам Земли. Иначе на карте появлялись
// точки типа lat=-9999, lng=999 — мусор от багов GPS-провайдеров.
function validCoord(n: unknown, min: number, max: number): boolean {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
}

function parseMonthParam(raw: string | undefined): { ok: true; year: number; mon: number } | { ok: false; error: string } {
  const value = raw || new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(value)) {
    return { ok: false, error: 'month должен быть в формате YYYY-MM' };
  }
  const [yearStr, monStr] = value.split('-');
  const year = parseInt(yearStr, 10);
  const mon = parseInt(monStr, 10);
  if (year < 2000 || year > 2100 || mon < 1 || mon > 12) {
    return { ok: false, error: 'Некорректный месяц' };
  }
  return { ok: true, year, mon };
}

// POST /api/shifts/start
router.post('/start', async (req: AuthRequest, res: Response) => {
  const { lat, lng } = req.body;
  const userId = req.user!.id;
  if (lat != null && !validCoord(lat, -90, 90)) {
    return res.status(400).json({ error: 'Некорректная широта (lat) — должна быть от -90 до 90' });
  }
  if (lng != null && !validCoord(lng, -180, 180)) {
    return res.status(400).json({ error: 'Некорректная долгота (lng) — должна быть от -180 до 180' });
  }

  // Закрываем незакрытые старые сессии
  await pool.query(
    `UPDATE work_shifts SET end_time = NOW(), auto_closed = TRUE
     WHERE user_id = $1 AND end_time IS NULL AND start_time < NOW() - INTERVAL '12 hours'`,
    [userId]
  );

  // Полагаемся на partial unique index idx_work_shifts_one_active.
  // Атомарная защита от двойного старта — пара быстрых тапов не откроет 2 смены.
  try {
    const { rows } = await pool.query(
      `INSERT INTO work_shifts (user_id, start_time, start_lat, start_lng)
       VALUES ($1, NOW(), $2, $3) RETURNING *`,
      [userId, lat ?? null, lng ?? null]
    );
    // Сразу ставим точку на карте при старте смены (зелёный маркер).
    if (lat != null && lng != null) {
      await pool.query(
        `UPDATE users SET cur_lat = $2, cur_lng = $3, loc_updated_at = NOW() WHERE id = $1`,
        [userId, lat, lng],
      );
    }
    return res.status(201).json(rows[0]);
  } catch (e: unknown) {
    if ((e as { code?: string })?.code === '23505') {
      return res.status(409).json({ error: 'Смена уже активна' });
    }
    throw e;
  }
});

// POST /api/shifts/end
router.post('/end', async (req: AuthRequest, res: Response) => {
  const { lat, lng } = req.body;
  const userId = req.user!.id;
  if (lat != null && !validCoord(lat, -90, 90)) {
    return res.status(400).json({ error: 'Некорректная широта (lat)' });
  }
  if (lng != null && !validCoord(lng, -180, 180)) {
    return res.status(400).json({ error: 'Некорректная долгота (lng)' });
  }

  const { rows } = await pool.query(
    `UPDATE work_shifts SET end_time = NOW(), end_lat = $2, end_lng = $3
     WHERE user_id = $1 AND end_time IS NULL
     RETURNING *`,
    [userId, lat ?? null, lng ?? null]
  );
  if (!rows.length) return res.status(404).json({ error: 'Нет активной смены' });
  // Фиксируем последнюю точку (после конца смены маркер станет красным).
  if (lat != null && lng != null) {
    await pool.query(
      `UPDATE users SET cur_lat = $2, cur_lng = $3, loc_updated_at = NOW() WHERE id = $1`,
      [userId, lat, lng],
    );
  }
  res.json(rows[0]);
});

// POST /api/shifts/location — периодическое обновление текущей точки (раз в ~30 мин).
// Принимаем только пока у сотрудника открыта смена — после конца не двигаем маркер.
router.post('/location', async (req: AuthRequest, res: Response) => {
  const { lat, lng } = req.body;
  if (!validCoord(lat, -90, 90) || !validCoord(lng, -180, 180)) {
    return res.status(400).json({ error: 'Некорректные координаты' });
  }
  const { rows } = await pool.query(
    `SELECT 1 FROM work_shifts WHERE user_id = $1 AND end_time IS NULL LIMIT 1`,
    [req.user!.id],
  );
  if (!rows.length) return res.status(409).json({ error: 'Нет активной смены' });
  await pool.query(
    `UPDATE users SET cur_lat = $2, cur_lng = $3, loc_updated_at = NOW() WHERE id = $1`,
    [req.user!.id, lat, lng],
  );
  res.json({ ok: true });
});

// GET /api/shifts/locations — карта сотрудников (admin). on_shift=TRUE → зелёный,
// FALSE → красный (последняя точка после завершения смены).
router.get('/locations', adminOnly, async (_req, res: Response) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.avatar_url, u.cur_lat AS lat, u.cur_lng AS lng,
            u.loc_updated_at,
            EXISTS (SELECT 1 FROM work_shifts ws WHERE ws.user_id = u.id AND ws.end_time IS NULL) AS on_shift
     FROM users u
     WHERE u.is_active = TRUE AND u.cur_lat IS NOT NULL AND u.cur_lng IS NOT NULL`,
  );
  res.json(rows);
});

// GET /api/shifts/active
router.get('/active', async (req: AuthRequest, res: Response) => {
  const { rows } = await pool.query(
    'SELECT * FROM work_shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY start_time DESC LIMIT 1',
    [req.user!.id]
  );
  res.json(rows[0] || null);
});

// GET /api/shifts/my?month=2025-05
router.get('/my', async (req: AuthRequest, res: Response) => {
  const parsed = parseMonthParam(req.query.month as string | undefined);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  const { rows } = await pool.query(
    `SELECT * FROM work_shifts
     WHERE user_id = $1
       AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Europe/Moscow') = $2
       AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Europe/Moscow') = $3
     ORDER BY start_time DESC`,
    [req.user!.id, parsed.year, parsed.mon]
  );
  res.json(rows);
});

// GET /api/shifts/stats?month=2025-05
router.get('/stats', async (req: AuthRequest, res: Response) => {
  const parsed = parseMonthParam(req.query.month as string | undefined);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  const { year: y, mon: m } = parsed;

  const { rows } = await pool.query(
    `SELECT
       COUNT(DISTINCT DATE(start_time AT TIME ZONE 'Europe/Moscow')) AS shifts_count,
       ROUND(SUM(EXTRACT(EPOCH FROM (COALESCE(end_time, NOW()) - start_time)) / 3600)::numeric, 2) AS worked_hours
     FROM work_shifts
     WHERE user_id = $1
       AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Europe/Moscow') = $2
       AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Europe/Moscow') = $3
       AND end_time IS NOT NULL`,
    [req.user!.id, y, m]
  );

  // Приоритет: персональная норма пользователя > формула (рабочие дни × 9)
  const userRes = await pool.query('SELECT work_hours_norm FROM users WHERE id = $1', [req.user!.id]);
  const personalNorm = userRes.rows[0]?.work_hours_norm;
  const norm_hours = personalNorm != null ? Number(personalNorm) : calcNormHours(y, m);
  const worked_hours = parseFloat(rows[0]?.worked_hours ?? '0');
  const shifts_count = parseInt(rows[0]?.shifts_count ?? '0', 10);

  res.json({
    shifts_count,
    worked_hours,
    norm_hours,
    norm_reached: worked_hours >= norm_hours,
    // backward compat
    days_worked: String(shifts_count),
    hours_total: String(worked_hours),
  });
});

// GET /api/shifts/all?month=2025-05 (admin)
router.get('/all', adminOnly, async (req, res: Response) => {
  const month = (req.query.month as string) || new Date().toISOString().slice(0, 7);
  const [year, mon] = month.split('-');
  const { rows } = await pool.query(
    `SELECT ws.*, u.full_name, u.avatar_url, u.specialization
     FROM work_shifts ws
     JOIN users u ON ws.user_id = u.id
     WHERE EXTRACT(YEAR FROM ws.start_time AT TIME ZONE 'Europe/Moscow') = $1
       AND EXTRACT(MONTH FROM ws.start_time AT TIME ZONE 'Europe/Moscow') = $2
     ORDER BY ws.start_time DESC`,
    [year, mon]
  );
  res.json(rows);
});

// GET /api/shifts/currently-active (admin) — все открытые смены прямо сейчас
router.get('/currently-active', adminOnly, async (_req, res: Response) => {
  const { rows } = await pool.query(
    `SELECT ws.id, ws.user_id, ws.start_time, ws.start_lat, ws.start_lng,
            u.full_name, u.avatar_url, u.role
     FROM work_shifts ws
     JOIN users u ON ws.user_id = u.id
     WHERE ws.end_time IS NULL
     ORDER BY ws.start_time ASC`
  );
  res.json(rows);
});

// POST /api/shifts/force-close/:shiftId (admin) — принудительно закрыть смену
router.post('/force-close/:shiftId', adminOnly, async (req: AuthRequest, res: Response) => {
  // Свою смену админ должен закрывать обычной кнопкой «Закончить работу»,
  // иначе сам себе шлёт push «Ваша смена закрыта администратором» — путаница.
  const { rows: pre } = await pool.query(
    'SELECT user_id FROM work_shifts WHERE id = $1 AND end_time IS NULL',
    [req.params.shiftId],
  );
  if (!pre.length) return res.status(404).json({ error: 'Смена не найдена или уже закрыта' });
  if (pre[0].user_id === req.user!.id) {
    return res.status(400).json({ error: 'Свою смену закрывайте через «Закончить работу»' });
  }

  const { rows } = await pool.query(
    `UPDATE work_shifts SET end_time = NOW(), auto_closed = TRUE
     WHERE id = $1 AND end_time IS NULL
     RETURNING *`,
    [req.params.shiftId]
  );
  if (!rows.length) return res.status(404).json({ error: 'Смена не найдена или уже закрыта' });

  const shift = rows[0];
  const { rows: userRows } = await pool.query(
    'SELECT full_name, push_token FROM users WHERE id = $1',
    [shift.user_id],
  );
  const targetName = userRows[0]?.full_name ?? '—';

  // Аудит: кто и кого force-close'нул. Без этого админ мог тихо закрыть
  // чужую смену, и человек узнавал случайно.
  await logActivity('shift_force_closed',
    `Администратор ${req.user!.full_name} принудительно закрыл смену ${targetName}`, {
      actor_id: req.user!.id,
      target_id: shift.user_id,
      is_alert: true,
    });

  // Push самому пользователю — чтобы знал что смена закрыта не им
  await sendPush(
    userRows[0]?.push_token,
    'Ваша смена закрыта',
    `Администратор ${req.user!.full_name} принудительно завершил смену. Если работа продолжается — начните смену заново.`,
  );

  res.json(shift);
});

// GET /api/shifts/late — кто не начал смену сегодня (admin).
// Включаем рабочих, прорабов и технадзор — все они работают по графику.
// Админ исключён: это управляющий, у него своя занятость, в график смен
// он обычно не входит.
router.get('/late', adminOnly, async (_req, res: Response) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.avatar_url, u.specialization, u.role
     FROM users u
     WHERE u.is_active = TRUE AND u.role IN ('worker', 'foreman', 'supervisor')
       AND u.id NOT IN (
         SELECT user_id FROM work_shifts
         WHERE DATE(start_time AT TIME ZONE 'Europe/Moscow') = (NOW() AT TIME ZONE 'Europe/Moscow')::date
       )`
  );
  res.json(rows);
});

export default router;
