import cron from 'node-cron';
import { pool } from '../db/pool';
import { logActivity } from '../utils/activity';

const PUSH_API_URL = process.env.PUSH_API_URL ?? '';

// Дефолтные времена (если админ не выставил иначе в app_settings)
const DEFAULT_START_CONTROL = '10:00'; // когда уведомляем не начавших смену
const DEFAULT_END_TIME = '20:30';      // когда автозакрываем смены
const WARN_BEFORE_END_MINUTES = 30;    // за сколько минут до конца предупреждаем

async function sendPush(pushToken: string | null, title: string, body: string) {
  if (!pushToken) return;
  try {
    await fetch(PUSH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: pushToken, title, body, sound: 'default', priority: 'high', channelId: 'default' }),
    });
  } catch (err) {
    console.warn('[scheduler push]', err instanceof Error ? err.message : err);
  }
}

// Шлёт одинаковое уведомление пачке юзеров — параллельно, чтобы не
// блокировать ответ при 50+ получателях. Сервис уведомлений принимает массив до 100
// в одном запросе, но для простоты тут — параллельный fan-out отдельных
// запросов через allSettled (никакая ошибка одного юзера не убивает остальных).
async function sendPushMany(tokens: (string | null)[], title: string, body: string) {
  await Promise.allSettled(tokens.map((t) => sendPush(t, title, body)));
}

function parseHM(s: string | null | undefined, fallback: string): [number, number] {
  const [h, m] = (s ?? fallback).split(':').map(Number);
  if (Number.isFinite(h) && Number.isFinite(m) && h >= 0 && h < 24 && m >= 0 && m < 60) return [h, m];
  const [fh, fm] = fallback.split(':').map(Number);
  return [fh, fm];
}

function subtractMinutes(hh: number, mm: number, minus: number): [number, number] {
  const total = ((hh * 60 + mm - minus) % 1440 + 1440) % 1440;
  return [Math.floor(total / 60), total % 60];
}

async function getTimeSettings(): Promise<{ startH: number; startM: number; endH: number; endM: number; warnH: number; warnM: number }> {
  const { rows } = await pool.query("SELECT key, value FROM app_settings WHERE key IN ('shift_start_control_time', 'shift_end_time')");
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const [startH, startM] = parseHM(map.shift_start_control_time, DEFAULT_START_CONTROL);
  const [endH, endM] = parseHM(map.shift_end_time, DEFAULT_END_TIME);
  const [warnH, warnM] = subtractMinutes(endH, endM, WARN_BEFORE_END_MINUTES);
  return { startH, startM, endH, endM, warnH, warnM };
}

async function autoCloseShifts() {
  try {
    const { rows } = await pool.query(
      `UPDATE work_shifts SET end_time = NOW(), auto_closed = TRUE
       WHERE end_time IS NULL
       RETURNING user_id`
    );
    if (!rows.length) return;
    console.log(`[scheduler] auto-close: закрыто смен: ${rows.length}`);
    await logActivity('shifts_auto_closed',
      `Автоматически закрыто смен: ${rows.length}`, {});
    const { endH, endM } = await getTimeSettings();
    const timeStr = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;
    // Push'ы — параллельно. При 50+ юзерах последовательное await блокировало
    // цикл cron'а до конца отправки (минуты).
    const ids = rows.map((r) => r.user_id);
    const { rows: tokRows } = await pool.query(
      `SELECT push_token FROM users WHERE id = ANY($1::uuid[]) AND push_token IS NOT NULL`,
      [ids],
    );
    await sendPushMany(
      tokRows.map((t) => t.push_token),
      'Рабочий день завершён',
      `Смена автоматически закрыта в ${timeStr}. Если вы продолжаете работать — откройте приложение.`,
    );
  } catch (err) {
    console.error('[scheduler] auto-close failed:', err);
  }
}

async function warnUnclosedShifts(endTimeStr: string) {
  try {
    const { rows } = await pool.query(
      `SELECT u.push_token FROM work_shifts ws
       JOIN users u ON ws.user_id = u.id
       WHERE ws.end_time IS NULL AND u.push_token IS NOT NULL`
    );
    await sendPushMany(
      rows.map((r) => r.push_token),
      'Скоро конец смены',
      `Смена закроется автоматически в ${endTimeStr}. Не забудьте нажать «Закончить работу».`,
    );
  } catch (err) {
    console.error('[scheduler] end-warning failed:', err);
  }
}

async function notifyUnstartedShifts(startTimeStr: string) {
  try {
    const nowMoscow = new Date(Date.now() + 3 * 3600000);
    const today = nowMoscow.toISOString().slice(0, 10);
    // Прорабы и технадзор тоже работают по графику смен, им нужны
    // те же напоминания что и рабочим. Admin исключён.
    const { rows: lateWorkers } = await pool.query(
      `SELECT u.id, u.full_name, u.push_token FROM users u
       WHERE u.role IN ('worker', 'foreman', 'supervisor') AND u.is_active = TRUE
         AND u.id NOT IN (
           SELECT user_id FROM work_shifts
           WHERE DATE(start_time AT TIME ZONE 'Europe/Moscow') = $1
         )`,
      [today]
    );

    await sendPushMany(
      lateWorkers.map((w) => w.push_token),
      'Напоминание',
      `Сегодня вы ещё не начали работу к ${startTimeStr}. Откройте приложение.`,
    );

    if (lateWorkers.length > 0) {
      const names = lateWorkers.map((w) => w.full_name).join(', ');
      const { rows: admins } = await pool.query(
        "SELECT push_token FROM users WHERE role = 'admin' AND is_active = TRUE"
      );
      await Promise.allSettled(admins.map((admin) =>
        sendPush(
          admin.push_token,
          `Не начали работу (${startTimeStr})`,
          `Следующие сотрудники не начали смену: ${names}`
        )
      ));
    }
  } catch (err) {
    console.error('[scheduler] control_time check failed:', err);
  }
}

// При старте: если уже после end-time МСК — закрыть незакрытые смены (на случай пропущенного крона)
(async () => {
  try {
    const { endH, endM } = await getTimeSettings();
    const nowMsk = new Date(Date.now() + 3 * 3600000);
    const h = nowMsk.getUTCHours();
    const m = nowMsk.getUTCMinutes();
    if (h > endH || (h === endH && m >= endM)) {
      autoCloseShifts();
    }
  } catch {}
})();

// Главный диспетчер: каждую минуту сравниваем текущее МСК-время с настройками.
// Так админ может менять время начала/конца смены в реальном времени, и оно подхватится без рестарта.
cron.schedule('* * * * *', async () => {
  const nowMsk = new Date(Date.now() + 3 * 3600000);
  const h = nowMsk.getUTCHours();
  const m = nowMsk.getUTCMinutes();
  const dow = nowMsk.getUTCDay(); // 0=вс, 1=пн, ..., 6=сб

  try {
    const { startH, startM, endH, endM, warnH, warnM } = await getTimeSettings();
    const startStr = `${String(startH).padStart(2, '0')}:${String(startM).padStart(2, '0')}`;
    const endStr = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;

    // Контрольное время начала: Пн-Сб (1-6)
    if (h === startH && m === startM && dow >= 1 && dow <= 6) {
      await notifyUnstartedShifts(startStr);
    }
    // Предупреждение за N мин до конца смены — каждый день
    if (h === warnH && m === warnM) {
      await warnUnclosedShifts(endStr);
    }
    // Автозакрытие смен в конце дня — каждый день
    if (h === endH && m === endM) {
      await autoCloseShifts();
    }
  } catch (err) {
    console.error('[scheduler] dispatch failed:', err);
  }
}, { timezone: 'UTC' });

// Pending перемещения инструмента: если получатель не ответил за 1 час —
// помечаем timeout и уведомляем отправителя. Инструмент не двигался — возвращать нечего.
cron.schedule('*/10 * * * *', async () => {
  try {
    const { rows: expired } = await pool.query(
      `UPDATE tool_movements
       SET status = 'timeout', responded_at = NOW()
       WHERE status = 'pending' AND created_at < NOW() - INTERVAL '1 hour'
       RETURNING id, tool_id, from_person_id, to_person_id`
    );
    if (!expired.length) return;
    for (const m of expired) {
      const [toolRow, recipientRow, senderRow] = await Promise.all([
        pool.query('SELECT name, article FROM tools WHERE id = $1', [m.tool_id]),
        pool.query('SELECT full_name FROM users WHERE id = $1', [m.to_person_id]),
        pool.query('SELECT full_name, push_token FROM users WHERE id = $1', [m.from_person_id]),
      ]);
      const t = toolRow.rows[0];
      const recipient = recipientRow.rows[0]?.full_name ?? '—';
      const sender = senderRow.rows[0]?.full_name ?? '—';
      await sendPush(
        senderRow.rows[0]?.push_token,
        'Перемещение не подтверждено',
        `${recipient} не ответил за 1 час. ${t?.name} (${t?.article}) остался у вас.`,
      );
      await logActivity('tool_move_timeout',
        `${recipient} не ответил за час на передачу '${t?.name} (${t?.article})' от ${sender}`,
        { actor_id: m.from_person_id, target_id: m.to_person_id, is_alert: true });
    }
    console.log(`[scheduler] tool movement timeouts: ${expired.length}`);
  } catch (err) {
    console.error('[scheduler] tool movement timeout failed:', err);
  }
});

export {};
