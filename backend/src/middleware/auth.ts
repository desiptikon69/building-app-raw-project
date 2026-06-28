import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db/pool';

// Падаем сразу на старте если JWT_SECRET не задан — иначе jwt.verify(...!) бросит
// малопонятный TypeError при первом запросе, и на проде это будет неочевидно.
if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET не задан в переменных окружения. Сервер не может запуститься.');
}
const JWT_SECRET: string = process.env.JWT_SECRET;

export interface AuthRequest extends Request {
  user?: { id: string; role: string; full_name: string };
}

export async function auth(req: AuthRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token' });
  }
  const token = header.slice(7);

  let payload: { id: string; role: string; full_name: string };
  try {
    payload = jwt.verify(token, JWT_SECRET) as { id: string; role: string; full_name: string };
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }

  try {
    const { rows } = await pool.query(
      'SELECT id FROM sessions WHERE token = $1 AND expires_at > NOW()',
      [token]
    );
    if (!rows.length) return res.status(401).json({ error: 'Session expired' });

    // Если пользователя деактивировали (is_active=FALSE) — рубим доступ сразу,
    // не дожидаясь истечения JWT. Иначе уволенный сотрудник продолжает работать
    // до конца TTL токена.
    const { rows: userRows } = await pool.query(
      'SELECT is_active FROM users WHERE id = $1',
      [payload.id],
    );
    if (!userRows.length || userRows[0].is_active === false) {
      return res.status(401).json({ error: 'Учётная запись деактивирована' });
    }
  } catch {
    // DB temporarily unreachable — trust the JWT signature and proceed
    // Prevents mass token deletion on transient DB outages
  }

  req.user = payload;
  next();
}

export function adminOnly(req: AuthRequest, res: Response, next: NextFunction) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin only' });
  }
  next();
}

// Прораб, технадзор и администратор могут создавать задачи.
// Воркер — нет, у него только «выполнить» и «прокомментировать».
export function canCreateTasks(req: AuthRequest, res: Response, next: NextFunction) {
  if (!['admin', 'foreman', 'supervisor'].includes(req.user?.role ?? '')) {
    return res.status(403).json({ error: 'Worker не может создавать задачи' });
  }
  next();
}

// Технадзор и администратор могут принимать/отклонять задачи
export function canReviewTasks(req: AuthRequest, res: Response, next: NextFunction) {
  if (!['admin', 'supervisor'].includes(req.user?.role ?? '')) {
    return res.status(403).json({ error: 'Admin or supervisor only' });
  }
  next();
}
