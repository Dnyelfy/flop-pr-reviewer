#!/usr/bin/env node
// In a copy (fork) of this repository, says when the original has newer commits, so the owner can press
// "Sync fork" on GitHub. Changes nothing itself and never fails the run.
const upstream = 'Dnyelfy/flop-pr-reviewer';
const repo = process.env.GITHUB_REPOSITORY ?? '';
const sha = process.env.GITHUB_SHA ?? '';
if (!repo || repo.toLowerCase() === upstream.toLowerCase() || !sha) process.exit(0);
try {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'flop-pr-reviewer-update-check' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const compare = async (range) => {
    const res = await fetch(`https://api.github.com/repos/${upstream}/compare/${range}`, { headers, signal: AbortSignal.timeout(15000) });
    return res.ok ? res.json() : null;
  };
  // An unchanged copy's commit is also in the original: how far main is ahead of it. A changed copy: across forks.
  const same = await compare(`${sha}...main`);
  const behind = same ? same.ahead_by : (await compare(`main...${repo.split('/')[0]}:${sha}`))?.behind_by;
  if (behind > 0) {
    const msg = `FLOP PR Reviewer: the original repository has ${behind} newer commit(s). Open your copy on GitHub and press "Sync fork" to update. / Orijinal projede ${behind} yeni değişiklik var. GitHub'da kopyanızı açıp "Sync fork" düğmesine basın.`;
    console.log(`::warning title=Update available / Güncelleme var::${msg}`);
    if (process.env.GITHUB_STEP_SUMMARY) (await import('node:fs')).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `> ⚠️ ${msg}\n\n`);
  }
} catch { /* offline or rate limited: say nothing */ }
