import { Hono, type Context, type Next } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import { TaskDatabase } from './database.js';
import fs from 'fs';
import path from 'path';

// --- Rate limiter middleware ---
function rateLimiter(windowMs: number, max: number) {
  const hits = new Map<string, number[]>();

  // Cleanup stale entries every 60s
  setInterval(() => {
    const now = Date.now();
    for (const [key, timestamps] of hits) {
      const valid = timestamps.filter(t => now - t < windowMs);
      if (valid.length === 0) hits.delete(key);
      else hits.set(key, valid);
    }
  }, 60_000);

  return async (c: Context, next: Next) => {
    const key = c.req.header('x-forwarded-for') || 'unknown';
    const now = Date.now();
    const timestamps = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (timestamps.length >= max) {
      return c.json({ error: 'Too many requests' }, 429);
    }
    timestamps.push(now);
    hits.set(key, timestamps);
    await next();
  };
}

export function setupAPI(
  db: TaskDatabase,
  specsPath: string
): Hono {
  const app = new Hono();

  // --- Security hardening ---
  app.use('*', secureHeaders());
  app.use('*', bodyLimit({ maxSize: 1024 * 1024 })); // 1MB
  app.use('*', rateLimiter(60_000, 60));

  // Health check — unauthenticated (registered before auth middleware)
  app.get('/health', (c) => {
    const stats = db.getStats();
    return c.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      stats
    });
  });

  // --- Bearer token authentication (all /api/* routes) ---
  const apiToken = process.env.API_TOKEN;

  app.use('/api/*', async (c, next) => {
    const authHeader = c.req.header('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ') || authHeader.slice(7) !== apiToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    await next();
  });

  // --- Routes (all authenticated) ---

  // Get task status
  app.get('/api/tasks/:id', (c) => {
    try {
      const id = c.req.param('id');
      const task = db.getTask(id);

      if (!task) {
        return c.json({ error: 'Task not found' }, 404);
      }

      const logs = db.getTaskLogs(id);

      return c.json({
        task,
        logs: logs.slice(-20)
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // Get all task logs
  app.get('/api/tasks/:id/logs', (c) => {
    try {
      const logs = db.getTaskLogs(c.req.param('id'));
      return c.json({ logs });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // List all tasks
  app.get('/api/tasks', (c) => {
    try {
      const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '50'), 1), 1000);
      const tasks = db.getAllTasks(limit);
      const stats = db.getStats();

      return c.json({
        tasks,
        stats
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // Get queue status
  app.get('/api/queue', (c) => {
    try {
      const stats = db.getStats();
      return c.json(stats);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // Get PR reviews for a task
  app.get('/api/tasks/:id/reviews', (c) => {
    try {
      const id = c.req.param('id');
      const task = db.getTask(id);
      if (!task) {
        return c.json({ error: 'Task not found' }, 404);
      }
      const reviews = db.getReviewsForTask(id);
      return c.json({ task_id: id, reviews });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // Get PR comments for a task
  app.get('/api/tasks/:id/comments', (c) => {
    try {
      const id = c.req.param('id');
      const task = db.getTask(id);
      if (!task) {
        return c.json({ error: 'Task not found' }, 404);
      }
      const comments = db.getCommentsForTask(id);
      return c.json({ task_id: id, comments });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // Get revision chain for a task
  app.get('/api/tasks/:id/revisions', (c) => {
    try {
      const id = c.req.param('id');
      const task = db.getTask(id);
      if (!task) {
        return c.json({ error: 'Task not found' }, 404);
      }
      const chain = db.getRevisionChain(id);
      return c.json({ root_task_id: db.getRootTaskId(id), chain });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  // List available specs
  app.get('/api/specs', (c) => {
    try {
      if (!fs.existsSync(specsPath)) {
        return c.json({ specs: [] });
      }

      const specs = fs.readdirSync(specsPath)
        .filter(f => fs.statSync(path.join(specsPath, f)).isFile())
        .map(f => ({
          name: f,
          path: path.join(specsPath, f),
          size: fs.statSync(path.join(specsPath, f)).size
        }));

      return c.json({ specs });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  });

  return app;
}
