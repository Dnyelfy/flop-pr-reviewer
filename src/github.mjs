import { COMMENT_MARKER } from './review.mjs';

const API = process.env.GITHUB_API_URL || 'https://api.github.com';

async function gh(token, path, { method = 'GET', accept = 'application/vnd.github+json', body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'flop-pr-reviewer',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return accept.includes('diff') ? res.text() : res.json();
}

export const getPull = (t, repo, n) => gh(t, `/repos/${repo}/pulls/${n}`);
export const getDiff = (t, repo, n) => gh(t, `/repos/${repo}/pulls/${n}`, { accept: 'application/vnd.github.diff' });

/** Edit our previous comment if there is one, otherwise create it. */
export async function upsertComment(token, repo, number, body) {
  for (let page = 1; page <= 10; page++) {
    const list = await gh(token, `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    const mine = list.find((c) => c.body?.startsWith(COMMENT_MARKER));
    if (mine) return gh(token, `/repos/${repo}/issues/comments/${mine.id}`, { method: 'PATCH', body: { body } });
    if (list.length < 100) break;
  }
  return gh(token, `/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: { body } });
}
