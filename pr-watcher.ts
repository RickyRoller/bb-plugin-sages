// BB stores this script verbatim. A completed one-shot disables itself even after
// a successful --in update, so use recurring ticks and gate before spawning anything.
export const UPDATE_MARKER = "[PR update]";
export const WATCHER_SCRIPT = String.raw`
const fs = require('node:fs');
const { BB_AUTOMATION_ID: automation, BB_PROJECT_ID: project, PR_URL: url,
  ENVOY_THREAD: lane, HANDOFF_SPECIALIST: specialist, NOTICE: notice } = process.env;
const file = 'pr-watch-' + automation.replace(/[^\w-]/g, '_') + '.json';
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { phase: 'draft' };
const now = Date.now();
if (now < state.nextCheckAt) process.exit(0);

const { execFileSync } = require('node:child_process');
const options = { encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 };
function bb(...args) {
  return execFileSync(process.env.BB_CLI || 'bb', args, options);
}

function fetchPr() {
  const [, owner, repo, number] = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url);
  const shell = process.env.SHELL || '/bin/sh';
  const login = execFileSync(shell, ['-ilc', 'printf "\n%s" "$PATH"'], options);
  process.env.PATH += ':' + login.trim().split('\n').at(-1);
  const query = 'query($owner:String!, $repo:String!, $number:Int!) {' +
    'repository(owner:$owner, name:$repo) { pullRequest(number:$number) {' +
    'state isDraft headRefOid url ' +
    'reviewThreads(last:100) { nodes { id isResolved isOutdated path line ' +
    'comments(last:20) { nodes { id url body createdAt updatedAt author { login } } } } } ' +
    'reviews(last:50) { nodes { id state body submittedAt url author { login } } } ' +
    'comments(last:50) { nodes { id body createdAt updatedAt url author { login } } } ' +
    'commits(last:1) { nodes { commit { statusCheckRollup { contexts(last:100) { nodes {' +
    '... on CheckRun { __typename name conclusion status detailsUrl } ' +
    '... on StatusContext { __typename context state targetUrl } ' +
    '} } } } } } } } }';
  const result = JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', 'query=' + query,
    '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'number=' + number], options));
  const pr = result.data?.repository?.pullRequest;
  if (result.errors?.length || !pr?.state || typeof pr.isDraft !== 'boolean') {
    throw new Error('Incomplete GitHub PR response');
  }
  return pr;
}

function handoffThread() {
  function list(flag, id) {
    const args = ['thread', 'list', '--project', project, flag, id, '--json'];
    return JSON.parse(bb(...args)).filter(thread => !thread.archivedAt && !thread.deletedAt);
  }
  const cached = state.handoffThreadId;
  if (cached && list('--thread', cached).some(thread => thread.id === cached)) return cached;
  const name = specialist.toLowerCase();
  const children = list('--parent-thread', lane).sort((left, right) => right.createdAt - left.createdAt);
  return children.find(thread => {
    const title = thread.title?.toLowerCase() ?? '';
    return title === name || title.startsWith(name + ' - ') || title.startsWith(name + ':');
  })?.id;
}

function changes(pr, seen) {
  const bullets = [];
  function add(id, text) {
    if (seen.has(id)) return;
    seen.add(id);
    bullets.push('- ' + text);
  }
  function comment(item, label) {
    const excerpt = item.body.replace(/\s+/g, ' ').trim().slice(0, 180);
    add(item.id, [label, '@' + (item.author?.login ?? 'unknown'), item.url, excerpt].join(' '));
  }

  const seeding = state.phase === 'draft';
  for (const thread of pr.reviewThreads.nodes) {
    if (thread.isResolved && !seeding) continue;
    for (const item of thread.comments.nodes) {
      comment(item, thread.path + (thread.line ? ':' + thread.line : ''));
    }
  }
  for (const review of pr.reviews.nodes) {
    if (review.state === 'PENDING') continue;
    if (seeding || review.body.trim() || review.state === 'CHANGES_REQUESTED') {
      comment(review, review.state);
    }
  }
  const noise = ['changeset-bot', 'linear[bot]', 'linear-app', 'vercel', 'netlify',
    'cloudflare-workers-and-pages', 'dependabot'];
  for (const item of pr.comments.nodes) {
    if (!seeding && noise.includes(item.author?.login?.toLowerCase())) continue;
    comment(item, 'Comment');
  }
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup;
  const failures = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'];
  for (const check of rollup?.contexts.nodes ?? []) {
    const name = check.name ?? check.context;
    if (/^PR is mergeable:/i.test(name)) continue;
    const failed = check.__typename === 'CheckRun' ? failures.includes(check.conclusion)
      : ['FAILURE', 'ERROR'].includes(check.state);
    if (failed) add('check:' + pr.headRefOid + ':' + name,
      'Failed: ' + name + ' ' + (check.detailsUrl ?? check.targetUrl ?? url));
  }
  return bullets;
}

function notify(head, bullets) {
  state.handoffThreadId = handoffThread();
  const lines = ['${UPDATE_MARKER} ' + url + ' @ ' + head, ...bullets.slice(0, 20)];
  if (bullets.length > 20) lines.push('… and ' + (bullets.length - 20) + ' more on the PR.');
  if (!state.handoffThreadId) lines.push('No active ' + specialist +
    ' thread found — hand off or forward to ' + specialist + '.');
  bb('thread', 'tell', state.handoffThreadId ?? lane, lines.join('\n'), '--mode', 'auto');
}

function save(delaySec) {
  state.delaySec = delaySec;
  // Anchor to the cron minute so scheduler jitter doesn't skip a whole tick.
  state.nextCheckAt = Math.floor(now / 60000) * 60000 + delaySec * 1000;
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function tick(pr) {
  if (pr.state !== 'OPEN') {
    fs.rmSync(file, { force: true });
    bb('automation', 'delete', automation, '--project', project, '--yes');
    return;
  }
  if (pr.isDraft) {
    if (state.phase === 'watch') save(300);
    return;
  }
  const seen = new Set(state.seenIds);
  const bullets = changes(pr, seen);
  if (state.phase === 'draft') {
    bb('automation', 'update', automation, '--project', project,
      '--cron', '*/5 * * * *', '--timezone', 'UTC');
    bb('thread', 'tell', lane, notice, '--mode', 'auto');
    state.phase = 'watch';
    state.readyAt = now;
  } else if (bullets.length) {
    notify(pr.headRefOid, bullets);
  }
  if (bullets.length || state.lastHeadOid !== pr.headRefOid) state.lastActivityAt = now;
  state.lastHeadOid = pr.headRefOid;
  state.seenIds = [...seen];
  const quiet = now - state.lastActivityAt >= 3600000;
  const next = [900, 1800, 3600, 7200, 14400].find(seconds => seconds > state.delaySec);
  save(quiet ? (next ?? 14400) : 300);
}

tick(fetchPr());
`;
