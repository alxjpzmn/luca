import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

export type ReviewStatus = 'NONE' | 'POLLING' | 'APPROVED' | 'MERGED' | 'CLOSED' | 'MAX_ROUNDS';

export interface Task {
  id: string;
  spec_name: string;
  spec_content: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  branch_name: string;
  pr_url?: string;
  result_summary?: string;
  error?: string;
  created_at: number;
  started_at?: number;
  completed_at?: number;
  parent_task_id?: string;
  revision_round: number;
  review_status: ReviewStatus;
}

export interface PRReview {
  id: number;
  task_id: string;
  review_id: number;
  reviewer: string;
  state: string;
  body?: string;
  submitted_at: string;
  processed: number;
  comments_json?: string;
}

export interface PRComment {
  id: number;
  task_id: string;
  comment_id: number;
  author: string;
  body: string;
  created_at: string;
  processed: number;
}

export class TaskDatabase {
  private db: Database.Database;

  constructor(dbPath: string = './data/tasks.db') {
    // Ensure directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(dbPath);
    this.initSchema();
  }

  private initSchema() {
    // 1. Create tables
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        spec_name TEXT NOT NULL,
        spec_content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        branch_name TEXT,
        pr_url TEXT,
        result_summary TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        parent_task_id TEXT,
        revision_round INTEGER DEFAULT 0,
        review_status TEXT DEFAULT 'NONE'
      );

      CREATE TABLE IF NOT EXISTS task_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id)
      );

      CREATE TABLE IF NOT EXISTS pr_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        review_id INTEGER NOT NULL,
        reviewer TEXT NOT NULL,
        state TEXT NOT NULL,
        body TEXT,
        submitted_at TEXT NOT NULL,
        processed INTEGER DEFAULT 0,
        comments_json TEXT,
        FOREIGN KEY (task_id) REFERENCES tasks(id),
        UNIQUE(task_id, review_id)
      );

      CREATE TABLE IF NOT EXISTS pr_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        comment_id INTEGER NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        processed INTEGER DEFAULT 0,
        FOREIGN KEY (task_id) REFERENCES tasks(id),
        UNIQUE(task_id, comment_id)
      );
    `);

    // 2. Migrate existing databases: add new columns before creating indexes on them
    this.migrateSchema();

    // 3. Create indexes (safe now that all columns exist)
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_task_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_task_created ON tasks(created_at);
      CREATE INDEX IF NOT EXISTS idx_task_logs ON task_logs(task_id);
      CREATE INDEX IF NOT EXISTS idx_task_review_status ON tasks(review_status);
      CREATE INDEX IF NOT EXISTS idx_task_parent ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_pr_reviews_task ON pr_reviews(task_id);
      CREATE INDEX IF NOT EXISTS idx_pr_comments_task ON pr_comments(task_id);
    `);
  }

  private migrateSchema() {
    const columns = this.db.pragma('table_info(tasks)') as Array<{ name: string }>;
    const columnNames = new Set(columns.map(c => c.name));

    if (!columnNames.has('parent_task_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT');
    }
    if (!columnNames.has('revision_round')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN revision_round INTEGER DEFAULT 0');
    }
    if (!columnNames.has('review_status')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN review_status TEXT DEFAULT 'NONE'");
    }
  }

  hasTaskForSpec(specName: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 FROM tasks WHERE spec_name = ? LIMIT 1'
    ).get(specName);
    return row !== undefined;
  }

  addTask(task: Pick<Task, 'spec_name' | 'spec_content' | 'status' | 'branch_name'> & Partial<Pick<Task, 'parent_task_id' | 'revision_round' | 'pr_url'>>): Task {
    const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const fullTask: Task = {
      ...task,
      id,
      created_at: Date.now(),
      revision_round: task.revision_round ?? 0,
      review_status: 'NONE',
    };

    this.db.prepare(`
      INSERT INTO tasks (
        id, spec_name, spec_content, status, branch_name, created_at,
        parent_task_id, revision_round, pr_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      fullTask.spec_name,
      fullTask.spec_content,
      fullTask.status,
      fullTask.branch_name,
      fullTask.created_at,
      fullTask.parent_task_id ?? null,
      fullTask.revision_round,
      fullTask.pr_url ?? null,
    );

    return fullTask;
  }

  updateTaskStatus(
    taskId: string,
    status: Task['status'],
    updates?: Partial<Task>
  ) {
    const now = Date.now();
    const isComplete = ['COMPLETED', 'FAILED'].includes(status);

    this.db.prepare(`
      UPDATE tasks SET 
        status = ?,
        started_at = COALESCE(started_at, ?),
        completed_at = CASE WHEN ? THEN ? ELSE completed_at END,
        pr_url = COALESCE(pr_url, ?),
        result_summary = COALESCE(result_summary, ?),
        error = COALESCE(error, ?)
      WHERE id = ?
    `).run(
      status,
      status === 'IN_PROGRESS' ? now : null,
      isComplete ? 1 : 0,
      isComplete ? now : null,
      updates?.pr_url,
      updates?.result_summary,
      updates?.error,
      taskId
    );
  }

  addLog(taskId: string, level: string, message: string) {
    this.db.prepare(`
      INSERT INTO task_logs (task_id, timestamp, level, message)
      VALUES (?, ?, ?, ?)
    `).run(taskId, Date.now(), level, message.substring(0, 1000));
  }

  getPendingTasks(limit: number = 1): Task[] {
    return this.db.prepare(`
      SELECT * FROM tasks 
      WHERE status = 'PENDING' 
      ORDER BY created_at ASC 
      LIMIT ?
    `).all(limit) as Task[];
  }

  getTask(id: string): Task | null {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Task | null;
  }

  getTaskLogs(taskId: string) {
    return this.db.prepare(`
      SELECT timestamp, level, message FROM task_logs 
      WHERE task_id = ? 
      ORDER BY timestamp ASC
    `).all(taskId) as Array<{ timestamp: number; level: string; message: string }>;
  }

  getAllTasks(limit: number = 50): Task[] {
    return this.db.prepare(`
      SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?
    `).all(limit) as Task[];
  }

  getStats() {
    const result = this.db.prepare(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN status = 'IN_PROGRESS' THEN 1 ELSE 0 END) as in_progress,
        SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed
      FROM tasks
    `).get() as Record<string, number>;

    return {
      total: result.total ?? 0,
      pending: result.pending ?? 0,
      in_progress: result.in_progress ?? 0,
      completed: result.completed ?? 0,
      failed: result.failed ?? 0,
    };
  }

  // --- Review polling methods ---

  getTasksAwaitingReview(): Task[] {
    return this.db.prepare(
      "SELECT * FROM tasks WHERE review_status = 'POLLING' AND status = 'COMPLETED'"
    ).all() as Task[];
  }

  setReviewStatus(taskId: string, status: ReviewStatus) {
    this.db.prepare(
      'UPDATE tasks SET review_status = ? WHERE id = ?'
    ).run(status, taskId);
  }

  addPRReview(review: Omit<PRReview, 'id' | 'processed'>): boolean {
    try {
      this.db.prepare(`
        INSERT INTO pr_reviews (task_id, review_id, reviewer, state, body, submitted_at, comments_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        review.task_id,
        review.review_id,
        review.reviewer,
        review.state,
        review.body ?? null,
        review.submitted_at,
        review.comments_json ?? null,
      );
      return true;
    } catch (err: unknown) {
      // UNIQUE constraint violation = already stored, not an error
      if (err instanceof Error && err.message.includes('UNIQUE constraint')) {
        return false;
      }
      throw err;
    }
  }

  updateReviewComments(taskId: string, reviewId: number, commentsJson: string) {
    this.db.prepare(
      'UPDATE pr_reviews SET comments_json = ? WHERE task_id = ? AND review_id = ?'
    ).run(commentsJson, taskId, reviewId);
  }

  getUnprocessedChangeRequests(taskId: string): PRReview[] {
    return this.db.prepare(`
      SELECT * FROM pr_reviews
      WHERE task_id = ? AND state = 'CHANGES_REQUESTED' AND processed = 0
      ORDER BY submitted_at ASC
    `).all(taskId) as PRReview[];
  }

  markReviewsProcessed(taskId: string) {
    this.db.prepare(
      'UPDATE pr_reviews SET processed = 1 WHERE task_id = ? AND processed = 0'
    ).run(taskId);
  }

  getReviewsForTask(taskId: string): PRReview[] {
    return this.db.prepare(
      'SELECT * FROM pr_reviews WHERE task_id = ? ORDER BY submitted_at ASC'
    ).all(taskId) as PRReview[];
  }

  // --- PR comment methods (for /revise commands) ---

  addPRComment(comment: Omit<PRComment, 'id' | 'processed'>): boolean {
    try {
      this.db.prepare(`
        INSERT INTO pr_comments (task_id, comment_id, author, body, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        comment.task_id,
        comment.comment_id,
        comment.author,
        comment.body,
        comment.created_at,
      );
      return true;
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint')) {
        return false;
      }
      throw err;
    }
  }

  getUnprocessedRevisionComments(taskId: string): PRComment[] {
    return this.db.prepare(`
      SELECT * FROM pr_comments
      WHERE task_id = ? AND body LIKE '/revise%' AND processed = 0
      ORDER BY created_at ASC
    `).all(taskId) as PRComment[];
  }

  markCommentsProcessed(taskId: string) {
    this.db.prepare(
      'UPDATE pr_comments SET processed = 1 WHERE task_id = ? AND processed = 0'
    ).run(taskId);
  }

  getCommentsForTask(taskId: string): PRComment[] {
    return this.db.prepare(
      'SELECT * FROM pr_comments WHERE task_id = ? ORDER BY created_at ASC'
    ).all(taskId) as PRComment[];
  }

  /** Get all review_ids already stored for any task in this revision chain */
  getKnownReviewIdsInChain(taskId: string): Set<number> {
    const rootId = this.getRootTaskId(taskId);
    const rows = this.db.prepare(`
      WITH RECURSIVE chain(id) AS (
        SELECT id FROM tasks WHERE id = ?
        UNION ALL
        SELECT t.id FROM tasks t JOIN chain c ON t.parent_task_id = c.id
      )
      SELECT DISTINCT pr_reviews.review_id FROM pr_reviews
      JOIN chain ON pr_reviews.task_id = chain.id
    `).all(rootId) as Array<{ review_id: number }>;
    return new Set(rows.map(r => r.review_id));
  }

  /** Get all comment_ids already stored for any task in this revision chain */
  getKnownCommentIdsInChain(taskId: string): Set<number> {
    const rootId = this.getRootTaskId(taskId);
    const rows = this.db.prepare(`
      WITH RECURSIVE chain(id) AS (
        SELECT id FROM tasks WHERE id = ?
        UNION ALL
        SELECT t.id FROM tasks t JOIN chain c ON t.parent_task_id = c.id
      )
      SELECT DISTINCT pr_comments.comment_id FROM pr_comments
      JOIN chain ON pr_comments.task_id = chain.id
    `).all(rootId) as Array<{ comment_id: number }>;
    return new Set(rows.map(r => r.comment_id));
  }

  getRootTaskId(taskId: string): string {
    const task = this.getTask(taskId);
    if (!task || !task.parent_task_id) return taskId;
    return this.getRootTaskId(task.parent_task_id);
  }

  getLatestRevisionRound(rootTaskId: string): number {
    const result = this.db.prepare(`
      WITH RECURSIVE chain(id, parent_task_id, revision_round) AS (
        SELECT id, parent_task_id, revision_round FROM tasks WHERE id = ?
        UNION ALL
        SELECT t.id, t.parent_task_id, t.revision_round
        FROM tasks t JOIN chain c ON t.parent_task_id = c.id
      )
      SELECT MAX(revision_round) as max_round FROM chain
    `).get(rootTaskId) as { max_round: number | null };
    return result?.max_round ?? 0;
  }

  getRevisionChain(taskId: string): Task[] {
    const rootId = this.getRootTaskId(taskId);
    return this.db.prepare(`
      WITH RECURSIVE chain(id, parent_task_id, revision_round) AS (
        SELECT id, parent_task_id, revision_round FROM tasks WHERE id = ?
        UNION ALL
        SELECT t.id, t.parent_task_id, t.revision_round
        FROM tasks t JOIN chain c ON t.parent_task_id = c.id
      )
      SELECT tasks.* FROM tasks
      JOIN chain ON tasks.id = chain.id
      ORDER BY tasks.revision_round ASC
    `).all(rootId) as Task[];
  }

  close() {
    this.db.close();
  }
}
