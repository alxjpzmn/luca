import { TaskDatabase, Task } from './database.js';
import { notify } from './notify.js';

const REVIEW_POLL_INTERVAL = parseInt(process.env.REVIEW_POLL_INTERVAL || '60000');
const MAX_REVISION_ROUNDS = parseInt(process.env.MAX_REVISION_ROUNDS || '3');

interface GitHubReview {
  id: number;
  user: { login: string };
  state: string;
  body: string;
  submitted_at: string;
}

interface GitHubComment {
  id: number;
  path: string;
  line: number | null;
  body: string;
  user: { login: string };
}

interface GitHubIssueComment {
  id: number;
  body: string;
  user: { login: string };
  created_at: string;
}

/** Parse owner/repo and PR number from a GitHub PR URL */
function parsePRUrl(prUrl: string): { owner: string; repo: string; prNumber: number } | null {
  const match = prUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!match) return null;
  return { owner: match[1], repo: match[2], prNumber: parseInt(match[3]) };
}

export class ReviewPoller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isPolling = false;

  constructor(
    private db: TaskDatabase,
    private githubToken: string,
  ) {}

  start() {
    if (!this.githubToken) {
      console.log('[ReviewPoller] No GITHUB_TOKEN set, review polling disabled');
      return;
    }

    console.log(`[ReviewPoller] Starting (interval: ${REVIEW_POLL_INTERVAL}ms, max rounds: ${MAX_REVISION_ROUNDS})`);
    this.timer = setInterval(() => this.poll(), REVIEW_POLL_INTERVAL);
    // Run first poll immediately
    this.poll();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    console.log('[ReviewPoller] Stopped');
  }

  private async poll() {
    if (this.isPolling) return;
    this.isPolling = true;

    try {
      const tasks = this.db.getTasksAwaitingReview();
      if (tasks.length === 0) return;

      for (const task of tasks) {
        try {
          await this.checkTask(task);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[ReviewPoller] Error checking task ${task.id}: ${msg}`);
        }
      }
    } finally {
      this.isPolling = false;
    }
  }

  private async checkTask(task: Task) {
    const prUrl = task.pr_url;
    if (!prUrl) {
      console.warn(`[ReviewPoller] Task ${task.id} has no PR URL, skipping`);
      return;
    }

    const parsed = parsePRUrl(prUrl);
    if (!parsed) {
      console.warn(`[ReviewPoller] Could not parse PR URL: ${prUrl}`);
      return;
    }

    const { owner, repo, prNumber } = parsed;

    // Check PR state first
    const prState = await this.fetchPRState(owner, repo, prNumber);
    if (!prState) return;

    if (prState.merged) {
      console.log(`[ReviewPoller] PR #${prNumber} merged, stopping poll for ${task.id}`);
      this.db.setReviewStatus(task.id, 'MERGED');
      notify('pr_merged', task, prUrl);
      return;
    }

    if (prState.state === 'closed') {
      console.log(`[ReviewPoller] PR #${prNumber} closed, stopping poll for ${task.id}`);
      this.db.setReviewStatus(task.id, 'CLOSED');
      notify('pr_closed', task, prUrl);
      return;
    }

    // Fetch reviews
    const reviews = await this.fetchReviews(owner, repo, prNumber);
    if (!reviews) return;

    // Get review/comment IDs already seen by any task in this revision chain
    // to avoid re-triggering on reviews that were already processed in earlier rounds
    const knownReviewIds = this.db.getKnownReviewIdsInChain(task.id);
    const knownCommentIds = this.db.getKnownCommentIdsInChain(task.id);

    // Store new reviews (dedup handled by UNIQUE constraint)
    let hasNewChangeRequests = false;
    for (const review of reviews) {
      if (knownReviewIds.has(review.id)) continue;
      const isNew = this.db.addPRReview({
        task_id: task.id,
        review_id: review.id,
        reviewer: review.user.login,
        state: review.state,
        body: review.body,
        submitted_at: review.submitted_at,
      });
      if (isNew && review.state === 'CHANGES_REQUESTED') {
        hasNewChangeRequests = true;
      }
    }

    // Check if latest review is an approval
    const latestReview = reviews[reviews.length - 1];
    if (latestReview?.state === 'APPROVED') {
      console.log(`[ReviewPoller] PR #${prNumber} approved, stopping poll for ${task.id}`);
      this.db.setReviewStatus(task.id, 'APPROVED');
      notify('pr_approved', task, prUrl);
      return;
    }

    // Fetch and store issue comments (for /revise command detection)
    const issueComments = await this.fetchIssueComments(owner, repo, prNumber);
    let hasNewReviseComments = false;
    if (issueComments) {
      for (const ic of issueComments) {
        if (knownCommentIds.has(ic.id)) continue;
        const isNew = this.db.addPRComment({
          task_id: task.id,
          comment_id: ic.id,
          author: ic.user.login,
          body: ic.body,
          created_at: ic.created_at,
        });
        if (isNew && ic.body.startsWith('/revise')) {
          hasNewReviseComments = true;
        }
      }
    }

    if (!hasNewChangeRequests && !hasNewReviseComments) return;

    // Check revision round cap
    const rootId = this.db.getRootTaskId(task.id);
    const currentRound = this.db.getLatestRevisionRound(rootId);
    if (currentRound >= MAX_REVISION_ROUNDS) {
      console.log(`[ReviewPoller] Max revision rounds (${MAX_REVISION_ROUNDS}) reached for ${task.id}`);
      this.db.setReviewStatus(task.id, 'MAX_ROUNDS');
      notify('max_rounds', task, `${currentRound}/${MAX_REVISION_ROUNDS}`);
      return;
    }

    // Fetch inline review comments for context
    const inlineComments = await this.fetchPRComments(owner, repo, prNumber);
    const changeRequests = this.db.getUnprocessedChangeRequests(task.id);
    const reviseComments = this.db.getUnprocessedRevisionComments(task.id);

    // Build review feedback for the revision prompt
    const feedbackParts: string[] = [];

    // Formal review feedback
    for (const cr of changeRequests) {
      feedbackParts.push(`## Review by ${cr.reviewer} (${cr.submitted_at})\n${cr.body || '(no body)'}`);
    }
    if (inlineComments && inlineComments.length > 0) {
      feedbackParts.push('\n## Inline Comments');
      for (const c of inlineComments) {
        const loc = c.line ? `${c.path}:${c.line}` : c.path;
        feedbackParts.push(`- **${loc}** (@${c.user.login}): ${c.body}`);
      }
    }

    // /revise comment feedback
    for (const rc of reviseComments) {
      const body = rc.body.replace(/^\/revise\s*/, '').trim();
      feedbackParts.push(`## Revision request by ${rc.author} (${rc.created_at})\n${body || '(no details)'}`);
    }

    // Attach inline comments to the review records for reference
    if (inlineComments && inlineComments.length > 0) {
      const commentsJson = JSON.stringify(inlineComments);
      for (const cr of changeRequests) {
        this.db.updateReviewComments(task.id, cr.review_id, commentsJson);
      }
    }

    // Mark reviews and comments as processed before creating revision task
    this.db.markReviewsProcessed(task.id);
    this.db.markCommentsProcessed(task.id);

    // Stop polling on this task — the revision task will resume polling when it completes
    this.db.setReviewStatus(task.id, 'NONE');

    // Create the revision task
    const nextRound = currentRound + 1;
    const revisionTask = this.db.addTask({
      spec_name: task.spec_name,
      spec_content: feedbackParts.join('\n\n'),
      status: 'PENDING',
      branch_name: task.branch_name,
      parent_task_id: task.id,
      revision_round: nextRound,
      pr_url: prUrl,
    });

    console.log(`[ReviewPoller] Created revision task ${revisionTask.id} (round ${nextRound}) for PR ${prUrl}`);
    notify('revision_queued', revisionTask, `Round ${nextRound}/${MAX_REVISION_ROUNDS}`);
  }

  private async githubAPI<T>(endpoint: string): Promise<T | null> {
    try {
      const res = await fetch(`https://api.github.com${endpoint}`, {
        headers: {
          Authorization: `token ${this.githubToken}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'luca-orchestrator',
        },
      });

      if (!res.ok) {
        console.error(`[ReviewPoller] GitHub API ${res.status}: ${endpoint}`);
        return null;
      }

      return await res.json() as T;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[ReviewPoller] GitHub API error: ${msg}`);
      return null;
    }
  }

  private async fetchPRState(owner: string, repo: string, prNumber: number) {
    return this.githubAPI<{ state: string; merged: boolean }>(
      `/repos/${owner}/${repo}/pulls/${prNumber}`
    );
  }

  private async fetchReviews(owner: string, repo: string, prNumber: number) {
    return this.githubAPI<GitHubReview[]>(
      `/repos/${owner}/${repo}/pulls/${prNumber}/reviews`
    );
  }

  private async fetchPRComments(owner: string, repo: string, prNumber: number) {
    return this.githubAPI<GitHubComment[]>(
      `/repos/${owner}/${repo}/pulls/${prNumber}/comments`
    );
  }

  private async fetchIssueComments(owner: string, repo: string, prNumber: number) {
    return this.githubAPI<GitHubIssueComment[]>(
      `/repos/${owner}/${repo}/issues/${prNumber}/comments`
    );
  }
}
