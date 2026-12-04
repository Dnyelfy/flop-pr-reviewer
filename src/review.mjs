// Pure helpers: no network, no secrets. Covered by test/review.test.mjs.

export const COMMENT_MARKER = '<!-- flop-pr-reviewer -->';
const RAW_PER_FLOP = 10n ** 18n;

const SKIP_PATTERNS = [
  /(^|\/)package-lock\.json$/, /(^|\/)yarn\.lock$/, /(^|\/)pnpm-lock\.yaml$/, /(^|\/)bun\.lockb?$/,
  /(^|\/)Cargo\.lock$/, /(^|\/)poetry\.lock$/, /(^|\/)go\.sum$/, /(^|\/)composer\.lock$/,
  /\.min\.(js|css)$/, /\.map$/, /(^|\/)dist\//, /(^|\/)vendor\//, /(^|\/)node_modules\//,
  /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp4|pptx?)$/i,
];

/** "0.5" -> 500000000000000000n. Exact decimal parsing, no floats. */
export function flopToRaw(text) {
  const s = String(text).trim();
  if (!/^\d+(\.\d{1,18})?$/.test(s)) throw new Error(`invalid FLOP amount: ${text}`);
  const [whole, frac = ''] = s.split('.');
  const raw = BigInt(whole) * RAW_PER_FLOP + BigInt(frac.padEnd(18, '0'));
  if (raw <= 0n) throw new Error('FLOP amount must be positive');
  return raw;
}

/** 500000000000000000n -> "0.5" */
export function rawToFlop(raw) {
  const v = BigInt(raw);
  const whole = v / RAW_PER_FLOP;
  const frac = (v % RAW_PER_FLOP).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Split a unified diff into per-file chunks. */
export function splitDiff(diff) {
  const files = [];
  let current = null;
  for (const line of diff.split('\n')) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      current = { path: m[2], lines: [line] };
      files.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return files.map((f) => ({ path: f.path, text: f.lines.join('\n') }));
}

/**
 * Keep reviewable files and fit them into maxChars.
 * Returns { text, included, skipped, truncated }.
 */
export function prepareDiff(diff, maxChars) {
  const included = [];
  const skipped = [];
  let text = '';
  let truncated = false;
  for (const file of splitDiff(diff)) {
    if (SKIP_PATTERNS.some((re) => re.test(file.path)) || /^Binary files /m.test(file.text)) {
      skipped.push(file.path);
      continue;
    }
    if (text.length + file.text.length + 1 > maxChars) {
      const room = maxChars - text.length - 1;
      if (room > 400 && included.length === 0) {
        text += file.text.slice(0, room) + '\n';
        included.push(file.path);
      } else {
        skipped.push(file.path);
      }
      truncated = true;
      continue;
    }
    text += file.text + '\n';
    included.push(file.path);
  }
  return { text: text.trimEnd(), included, skipped, truncated };
}

const LANG = {
  tr: {
    system: 'Deneyimli bir kod inceleyicisisin. Yanıtını Türkçe yaz.',
    format: 'Biçim: önce tek cümlelik özet, sonra "Sorunlar" başlığı altında madde madde bulgular (dosya:satır, neden önemli, öneri). Sorun yoksa "Önemli bir sorun bulunamadı." yaz. Stil tercihlerine takılma; hatalara, güvenlik açıklarına ve kırılgan mantığa odaklan. En fazla 8 madde.',
  },
  en: {
    system: 'You are an experienced code reviewer. Answer in English.',
    format: 'Format: a one-sentence summary, then a "Issues" heading with bullet findings (file:line, why it matters, suggestion). If nothing matters, write "No significant issues found." Ignore style nits; focus on bugs, security problems and fragile logic. At most 8 bullets.',
  },
};

export function buildMessages({ title, body, diffText, language = 'tr' }) {
  const l = LANG[language] ?? LANG.en;
  const desc = (body || '').slice(0, 1500);
  return [
    { role: 'system', content: `${l.system} ${l.format}` },
    {
      role: 'user',
      content: `Pull request: ${title}\n\n${desc ? `Description:\n${desc}\n\n` : ''}Diff:\n\`\`\`diff\n${diffText}\n\`\`\``,
    },
  ];
}

/** Strip a leading <think>…</think> block some Qwen3 builds emit. */
export function cleanReply(reply) {
  return String(reply).replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '').trim();
}

export function commentBody({ reply, model, miner, channelId, paidFlop, settleTx, prepared, finishReason, language = 'tr' }) {
  const tr = language === 'tr';
  const lines = [COMMENT_MARKER, `### 🔍 FLOP PR Review`, '', cleanReply(reply) || (tr ? '_Model boş yanıt döndürdü._' : '_The model returned an empty reply._'), ''];
  if (finishReason === 'length') lines.push(tr ? '> ⚠️ Yanıt token sınırında kesildi.' : '> ⚠️ The reply hit the token limit.', '');
  if (prepared.truncated || prepared.skipped.length) {
    const s = prepared.skipped.length;
    lines.push(tr ? `> ℹ️ ${s} dosya incelenmedi (kilit/ikili dosya ya da boyut sınırı).` : `> ℹ️ ${s} file(s) not reviewed (lock/binary files or size limit).`, '');
  }
  lines.push('<details><summary>' + (tr ? 'FLOP oturumu' : 'FLOP session') + '</summary>', '',
    `- model: \`${model}\``,
    `- miner: \`${miner}\``,
    `- channel: \`${channelId}\``,
    `- paid: ${paidFlop ?? '?'} FLOP`,
    `- settle tx: \`${settleTx}\``,
    '', '</details>', '',
    tr ? '_FLOP Network testnet üzerinde merkeziyetsiz çıkarım ile üretildi._' : '_Generated with decentralized inference on FLOP Network testnet._');
  return lines.join('\n');
}

/** Parse FLOP_MINERS: JSON [{"miner":"5…","endpoint":"https://…"}] or lines "addr endpoint". */
export function parseMiners(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    const arr = JSON.parse(s);
    return arr.map((m) => ({ miner: String(m.miner), endpoint: String(m.endpoint) }));
  }
  return s.split(/\n+/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const [miner, endpoint] = l.split(/[\s,]+/);
    if (!miner || !endpoint) throw new Error(`miner line needs "<address> <endpoint>": ${l}`);
    return { miner, endpoint };
  });
}
