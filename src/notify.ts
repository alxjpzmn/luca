import { Task } from './database.js';

const TG_TOKEN = process.env.TG_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;

/** Escape special characters for Telegram MarkdownV2 */
function esc(text: string): string {
  return text.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

type NotifyEvent =
  | 'queued' | 'completed' | 'failed' | 'stuck'
  | 'revision_queued' | 'pr_approved' | 'pr_merged' | 'pr_closed' | 'max_rounds';

function formatMessage(event: NotifyEvent, task: Task, detail?: string): string {
  const name = esc(task.spec_name);
  const id = esc(task.id);

  switch (event) {
    case 'queued':
      return `📋 *Task queued:* ${name} \\(${id}\\)`;
    case 'completed': {
      const info = detail ? esc(detail) : 'no PR detected';
      return `✅ *Task completed:* ${name}\n${info}`;
    }
    case 'failed':
      return `❌ *Task failed:* ${name}`;
    case 'stuck':
      return `⏱ *Agent stuck:* ${name}\nNo output for 30 minutes, killed`;
    case 'revision_queued':
      return `🔄 *Revision queued:* ${name}\n${detail ? esc(detail) : ''}`;
    case 'pr_approved':
      return `✅ *PR approved:* ${name}\n${detail ? esc(detail) : ''}`;
    case 'pr_merged':
      return `🎉 *PR merged:* ${name}\n${detail ? esc(detail) : ''}`;
    case 'pr_closed':
      return `🚫 *PR closed:* ${name}\n${detail ? esc(detail) : ''}`;
    case 'max_rounds':
      return `⚠️ *Max revision rounds reached:* ${name}\n${detail ? esc(detail) : ''}`;
  }
}

export async function notify(event: NotifyEvent, task: Task, detail?: string): Promise<void> {
  if (!TG_TOKEN || !TG_CHAT_ID) return;

  const text = formatMessage(event, task, detail);

  try {
    await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TG_CHAT_ID,
        text,
        parse_mode: 'MarkdownV2',
      }),
    });
  } catch {
    console.error('[Notify] Failed to send Telegram notification');
  }
}
