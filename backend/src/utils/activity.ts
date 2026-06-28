import { pool } from '../db/pool';

// Универсальный логгер событий — пишет в activity_log, который читает админская "История".
// Используется в доменных роутах и планировщике.
export async function logActivity(
  event_type: string,
  description: string,
  opts: { actor_id?: string | null; target_id?: string | null; task_id?: string | null; is_alert?: boolean },
) {
  try {
    await pool.query(
      `INSERT INTO activity_log (event_type, description, actor_id, target_id, task_id, is_alert)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [event_type, description, opts.actor_id ?? null, opts.target_id ?? null, opts.task_id ?? null, opts.is_alert ?? false],
    );
  } catch {}
}
