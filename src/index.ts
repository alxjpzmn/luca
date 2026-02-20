import { TaskDatabase } from './database.js';
import { AgentExecutor } from './executor.js';
import { ReviewPoller } from './reviewer.js';
import { notify } from './notify.js';
import { setupAPI } from './api.js';
import { serve } from '@hono/node-server';
import path from 'path';
import fs from 'fs';

// Configuration
const WORKSPACE_PATH = process.env.WORKSPACE_PATH || '/workspace';
const SPECS_PATH = process.env.SPECS_PATH || '/specs';
const DATA_PATH = process.env.DATA_PATH || './data';
const API_PORT = parseInt(process.env.API_PORT || '4000');

// Fail-closed: refuse to start without API_TOKEN
if (!process.env.API_TOKEN) {
  console.error('FATAL: API_TOKEN environment variable is not set. Refusing to start.');
  console.error('Generate one with: openssl rand -hex 32');
  process.exit(1);
}

// Initialize database
const db = new TaskDatabase(path.join(DATA_PATH, 'tasks.db'));
const executor = new AgentExecutor(db, WORKSPACE_PATH, SPECS_PATH);
const reviewer = new ReviewPoller(db, process.env.GITHUB_TOKEN || '');

// Setup REST API
const app = setupAPI(db, SPECS_PATH);

// Start API server
serve({ fetch: app.fetch, port: API_PORT }, () => {
  console.log(`
  ██╗     ██╗   ██╗ ██████╗ █████╗
  ██║     ██║   ██║██╔════╝██╔══██╗
  ██║     ██║   ██║██║     ███████║
  ██║     ██║   ██║██║     ██╔══██║
  ███████╗╚██████╔╝╚██████╗██║  ██║
  ╚══════╝ ╚═════╝  ╚═════╝╚═╝  ╚═╝
  `);
  console.log(`API Server:     http://localhost:${API_PORT}`);
  console.log(`Workspace:      ${WORKSPACE_PATH}`);
  console.log(`Specs:          ${SPECS_PATH}`);
  console.log(`Data:           ${DATA_PATH}`);
  console.log(`Auth:           Bearer token required`);
  console.log(`════════════════════════════════════════════════════════════\n`);
  console.log(`Endpoints:`);
  console.log(`  GET  /health              - Health check (no auth)`);
  console.log(`  GET  /api/queue           - Queue status`);
  console.log(`  GET  /api/specs           - Available specs`);
  console.log(`  GET  /api/tasks           - List all tasks`);
  console.log(`  GET  /api/tasks/:id       - Get task status`);
  console.log(`  GET  /api/tasks/:id/logs  - Get task logs`);
  console.log(`  GET  /api/tasks/:id/reviews    - PR review history`);
  console.log(`  GET  /api/tasks/:id/revisions  - Revision chain`);
  console.log(`\n  Auto-queue: specs/ scanned every 120s`);
  console.log(`  Review polling: ${process.env.GITHUB_TOKEN ? 'enabled' : 'disabled (no GITHUB_TOKEN)'}`);
  console.log(`════════════════════════════════════════════════════════════\n`);
});

// Start review poller
reviewer.start();

const MAX_SPEC_SIZE_BYTES = 50 * 1024; // 50KB — reject oversized specs

// Scan specs/ directory and queue new tasks
function scanAndQueueSpecs() {
  if (!fs.existsSync(SPECS_PATH)) return;

  const files = fs.readdirSync(SPECS_PATH).filter(f => f.endsWith('.md'));

  for (const file of files) {
    if (db.hasTaskForSpec(file)) continue;

    const specPath = path.join(SPECS_PATH, file);
    const stat = fs.statSync(specPath);
    if (stat.size > MAX_SPEC_SIZE_BYTES) {
      console.warn(`[Scanner] Rejected ${file}: ${stat.size} bytes exceeds ${MAX_SPEC_SIZE_BYTES} byte limit`);
      continue;
    }

    const content = fs.readFileSync(specPath, 'utf-8');
    const branch = `feat/${file.replace(/\.[^.]+$/, '').replace(/\s+/g, '-')}`;

    const task = db.addTask({
      spec_name: file,
      spec_content: content,
      status: 'PENDING',
      branch_name: branch,
    });

    console.log(`[Scanner] Queued new task: ${file} → ${task.id}`);
    notify('queued', task);
  }
}

// Main orchestration loop - processes one task at a time
async function orchestrationLoop() {
  console.log('Starting orchestration loop (sequential mode)...\n');

  while (true) {
    try {
      // Scan for new spec files
      scanAndQueueSpecs();

      // Get one pending task
      const pendingTasks = db.getPendingTasks(1);

      if (pendingTasks.length > 0) {
        const task = pendingTasks[0];
        console.log(`\n[Queue] Found task: ${task.spec_name}`);

        try {
          // Execute the task (wait for it to complete)
          await executor.executeTask(task);
          console.log(`[Queue] ✓ Task completed: ${task.id}\n`);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error(`[Queue] ✗ Task failed: ${message}\n`);
        }
      } else {
        const stats = db.getStats();
        console.log(`[Queue] No pending tasks. Stats: ${JSON.stringify(stats)}`);
      }

      // Check for new tasks every 120 seconds
      await new Promise((resolve) => setTimeout(resolve, 120000));
    } catch (error) {
      console.error('[Queue] Orchestration error:', error);
      await new Promise((resolve) => setTimeout(resolve, 30000));
    }
  }
}

// Start the orchestration loop
orchestrationLoop().catch(console.error);

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\nShutting down gracefully...');
  reviewer.stop();
  db.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\nShutting down (SIGTERM)...');
  reviewer.stop();
  db.close();
  process.exit(0);
});
