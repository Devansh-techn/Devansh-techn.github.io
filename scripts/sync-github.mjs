#!/usr/bin/env node
/*
 * Builds public/data/projects.json from the owner's GitHub repositories.
 *
 * Every skill association is backed by evidence found in the repository itself:
 * GitHub's language statistics, dependency manifests (package.json,
 * requirements.txt, pyproject.toml, pom.xml, build.gradle, pubspec.yaml) and
 * file paths. A README mention alone is never enough. data/skills-map.json holds
 * the detection rules plus manual overrides (add/remove a skill, better wording).
 *
 * Env:
 *   SYNC_TOKEN    optional token that can read private repos (fine-grained, read-only)
 *   GITHUB_TOKEN  fallback token (public repos only)
 *   REPOS         optional comma list "owner/name,..." to analyse instead of listing
 *   CHECK=1       exit 1 if the output would change (used by tests/CI), write nothing
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.github.com';
const TOKEN = process.env.SYNC_TOKEN || process.env.GITHUB_TOKEN || '';
const PRIVATE_ACCESS = Boolean(process.env.SYNC_TOKEN);

export async function loadMap() {
  return JSON.parse(await readFile(resolve(ROOT, 'data/skills-map.json'), 'utf8'));
}

async function gh(path, { raw = false, allow404 = false } = {}) {
  const headers = { Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'portfolio-sync' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(API + path, { headers });
    if (res.status === 404 && allow404) return null;
    if (res.status === 409 && allow404) return null; // empty repository
    if (res.ok) return raw ? res.text() : res.json();
    if ((res.status === 403 || res.status >= 500) && attempt < 2) { await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); continue; }
    throw new Error(`GitHub API ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
  }
}

async function listRepos(map) {
  if (process.env.REPOS) {
    const out = [];
    for (const full of process.env.REPOS.split(',').map(s => s.trim()).filter(Boolean)) out.push(await gh(`/repos/${full}`));
    return out;
  }
  const all = [];
  for (let page = 1; page < 20; page++) {
    const path = PRIVATE_ACCESS ? `/user/repos?affiliation=owner&per_page=100&page=${page}` : `/users/${map.account}/repos?type=owner&per_page=100&page=${page}`;
    const batch = await gh(path);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all.filter(r => r.owner?.login?.toLowerCase() === map.account.toLowerCase());
}

/* ---------- manifest parsing ---------- */
const MANIFEST = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|setup\.py|pom\.xml|build\.gradle(\.kts)?|pubspec\.yaml|environment\.ya?ml)$/i;
const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|\.next|venv|\.venv|env|site-packages|Library|Temp|obj|bin)\//;

export function parseDeps(path, text) {
  const deps = new Set();
  const name = path.split('/').pop().toLowerCase();
  try {
    if (name === 'package.json') {
      const j = JSON.parse(text);
      for (const k of ['dependencies', 'devDependencies', 'peerDependencies']) Object.keys(j[k] || {}).forEach(d => deps.add(d.toLowerCase()));
    } else if (name.startsWith('requirements') || name === 'pipfile' || name === 'environment.yml' || name === 'environment.yaml') {
      for (const line of text.split(/\r?\n/)) {
        let l = line.replace(/#.*/, '').trim();
        if (name.startsWith('environment')) l = l.replace(/^-\s*/, ''); else if (l.startsWith('-')) continue;
        const m = l.match(/^([A-Za-z0-9_.\-\[\]]+)/);
        if (m && !m[1].startsWith('-')) deps.add(m[1].replace(/\[.*\]/, '').toLowerCase());
      }
    } else if (name === 'pyproject.toml' || name === 'setup.py') {
      for (const m of text.matchAll(/["']([A-Za-z0-9_.\-]+)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;].*?)?["']/g)) deps.add(m[1].toLowerCase());
      for (const m of text.matchAll(/^\s*([A-Za-z0-9_.\-]+)\s*=\s*["{]/gm)) deps.add(m[1].toLowerCase());
    } else if (name === 'pubspec.yaml') {
      for (const m of text.matchAll(/^\s{2}([a-z0-9_]+):/gm)) deps.add(m[1]);
    }
  } catch { /* malformed manifest: ignore */ }
  return deps;
}

/* ---------- analysis ---------- */
const STACK_DEPS = { react: 'React', vite: 'Vite', next: 'Next.js', vue: 'Vue', svelte: 'Svelte', express: 'Express', fastapi: 'FastAPI', flask: 'Flask', django: 'Django', '@supabase/supabase-js': 'Supabase', supabase: 'Supabase', sqlalchemy: 'SQLAlchemy', 'scikit-learn': 'scikit-learn', pandas: 'pandas', numpy: 'NumPy', tailwindcss: 'Tailwind CSS', leaflet: 'Leaflet', motion: 'Motion', 'framer-motion': 'Framer Motion', gsap: 'GSAP', 'decimal.js': 'decimal.js', recharts: 'Recharts', 'chart.js': 'Chart.js', pytest: 'pytest', uvicorn: 'Uvicorn', flutter: 'Flutter', 'google-generativeai': 'Gemini', 'google-genai': 'Gemini', '@google/generative-ai': 'Gemini', xgboost: 'XGBoost', lightgbm: 'LightGBM', torch: 'PyTorch', tensorflow: 'TensorFlow', duckdb: 'DuckDB', polars: 'Polars' };

const kb = n => n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
const pct = x => `${Math.round(x * 100)}%`;
const LANG_EXT = { Python: /\.py$/, 'Jupyter Notebook': /\.ipynb$/, JavaScript: /\.(js|jsx|mjs|cjs)$/, HTML: /\.html?$/, CSS: /\.css$/, SCSS: /\.scss$/, Java: /\.java$/, PLpgSQL: /\.sql$/, TSQL: /\.sql$/, PLSQL: /\.sql$/, SQL: /\.sql$/ };

const LOW_SIGNAL = /(^|\/)(tests?|__tests__|spec|docs?|examples?|scripts?|\.github)\/|(^|\/)[^/]*(\.config\.|\.test\.|\.spec\.|conftest|setup\.py|__init__\.py|__main__\.py)/i;
const HIGH_SIGNAL = /(^|\/)(src|app|lib|ml|server|api|backend|supabase\/migrations|supabase\/functions)\//i;
function sampleFiles(paths, re, n = 3) {
  const hits = paths.filter(p => re.test(p) && !SKIP_DIR.test(p));
  const score = p => (LOW_SIGNAL.test(p) ? 10 : 0) - (HIGH_SIGNAL.test(p) ? 3 : 0) + p.split('/').length * 0.1;
  hits.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
  return hits.slice(0, n);
}

export function detectSkills(map, repo) {
  const { languages = {}, paths = [], deps = new Set(), manifestText = '' } = repo;
  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
  const result = {};
  for (const [skill, rule] of Object.entries(map.skills)) {
    const ev = [];
    for (const lang of rule.languages || []) {
      const bytes = languages[lang] || 0;
      if (bytes && bytes / total >= map.minLanguageShare) {
        const files = LANG_EXT[lang] ? sampleFiles(paths, LANG_EXT[lang]) : [];
        ev.push({ type: 'language', text: `${lang} is ${pct(bytes / total)} of the code (${kb(bytes)})${files.length ? `, e.g. ${files.join(', ')}` : ''}` });
      }
    }
    const depHits = (rule.deps || []).filter(d => deps.has(d.toLowerCase()));
    if (depHits.length) ev.push({ type: 'dependency', text: `Depends on ${depHits.join(', ')}` });
    for (const pat of rule.files || []) {
      const files = sampleFiles(paths, new RegExp(pat, 'i'));
      if (files.length && !files.every(f => ev.some(e => e.text.includes(f)))) ev.push({ type: 'file', text: `Files: ${files.join(', ')}` });
    }
    for (const pat of rule.paths || []) {
      const files = sampleFiles(paths, new RegExp(pat, 'i'));
      if (files.length) ev.push({ type: 'code', text: `Implemented in ${files.join(', ')}` });
    }
    for (const t of rule.manifestText || []) {
      if (manifestText.includes(t)) { ev.push({ type: 'dependency', text: `Build file declares ${t}` }); break; }
    }
    if (ev.length) result[skill] = ev;
  }
  return result;
}

function readmeSummary(md) {
  if (!md) return '';
  const text = md.replace(/```[\s\S]*?```/g, '').replace(/<[^>]+>/g, '').split(/\r?\n\s*\r?\n/)
    .map(p => p.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#>*_`|]/g, '').replace(/\s+/g, ' ').trim())
    .find(p => p.length > 60 && !/^(table of contents|installation|license|badge)/i.test(p));
  if (!text) return '';
  return text.length > 320 ? text.slice(0, 317).replace(/\s+\S*$/, '') + '…' : text;
}

function titleCase(name) {
  return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

async function analyse(map, r) {
  const [owner, name] = r.full_name.split('/');
  const languages = (await gh(`/repos/${owner}/${name}/languages`)) || {};
  const tree = r.size ? await gh(`/repos/${owner}/${name}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`, { allow404: true }) : null;
  const paths = (tree?.tree || []).filter(t => t.type === 'blob').map(t => t.path);
  const manifests = paths.filter(p => MANIFEST.test(p) && !SKIP_DIR.test(p)).sort((a, b) => a.split('/').length - b.split('/').length).slice(0, 10);
  const deps = new Set();
  let manifestText = '';
  for (const p of manifests) {
    const text = await gh(`/repos/${owner}/${name}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(r.default_branch)}`, { raw: true, allow404: true });
    if (!text) continue;
    parseDeps(p, text).forEach(d => deps.add(d));
    if (/pom\.xml|build\.gradle/i.test(p)) manifestText += text;
  }
  if (paths.some(p => /(^|\/)pubspec\.yaml$/.test(p))) deps.add('flutter');
  const readme = await gh(`/repos/${owner}/${name}/readme`, { raw: true, allow404: true });
  const commits = r.size ? await gh(`/repos/${owner}/${name}/commits?per_page=1&sha=${encodeURIComponent(r.default_branch)}`, { allow404: true }) : null;
  const lastCommit = commits?.[0]?.commit?.committer?.date || r.pushed_at;

  const ovKey = Object.keys(map.overrides || {}).find(k => k.toLowerCase() === name.toLowerCase());
  const ov = ovKey ? map.overrides[ovKey] : {};
  const detected = detectSkills(map, { languages, paths, deps, manifestText });
  for (const s of ov.remove || []) delete detected[s];
  const skills = {};
  for (const [s, ev] of Object.entries(detected)) skills[s] = { usage: ov.usage?.[s] || ev.map(e => e.text).join('. ') + '.', evidence: ev.map(e => e.text), source: 'detected' };
  for (const s of ov.add || []) if (!skills[s]) skills[s] = { usage: ov.usage?.[s] || '', evidence: [], source: 'manual' };
  for (const [s, text] of Object.entries(ov.usage || {})) if (skills[s]) skills[s].usage = text;

  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
  const stack = [
    ...Object.entries(languages).filter(([, b]) => b / total >= map.minLanguageShare).sort((a, b) => b[1] - a[1]).map(([l]) => l),
    ...[...new Set([...deps].map(d => STACK_DEPS[d]).filter(Boolean))],
    ...(paths.some(p => /^ProjectSettings\/ProjectVersion\.txt$/.test(p)) ? ['Unity'] : []),
  ];
  const status = ov.status || (r.archived ? 'Archived' : '');
  return {
    name,
    title: ov.title || titleCase(name),
    description: ov.description || r.description || readmeSummary(readme) || '',
    url: r.html_url,
    homepage: r.homepage || '',
    private: Boolean(r.private),
    status,
    stack: [...new Set(stack)],
    languages,
    createdAt: r.created_at,
    updatedAt: lastCommit,
    skills,
  };
}

export async function build(prev = null) {
  const map = await loadMap();
  const repos = (await listRepos(map))
    .filter(r => (map.includeForks || !r.fork) && (map.includeArchived || !r.archived) && !(map.excludeRepos || []).includes(r.name));
  const projects = [];
  for (const r of repos) {
    try { projects.push(await analyse(map, r)); }
    catch (e) { console.warn(`skip ${r.full_name}: ${e.message}`); }
  }
  // Without a private-access token GitHub only lists public repos. Keep private projects
  // from the last snapshot instead of silently dropping them; they refresh once SYNC_TOKEN is set.
  if (!PRIVATE_ACCESS && !process.env.REPOS && prev?.projects) {
    for (const old of prev.projects) if (old.private && !projects.some(p => p.name === old.name)) projects.push({ ...old, carried: true });
  }
  for (const p of projects) { const k = Object.keys(map.overrides || {}).find(k => k.toLowerCase() === p.name.toLowerCase()); if (k && map.overrides[k].hidden) p.hidden = true; }
  const visible = projects.filter(p => !p.hidden).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const skills = {};
  for (const [s, rule] of Object.entries(map.skills)) skills[s] = { intro: rule.intro || '', projects: visible.filter(p => p.skills[s]).map(p => p.name) };
  return { account: map.account, privateIncluded: PRIVATE_ACCESS, projects: visible, skills };
}

async function main() {
  const map = await loadMap();
  const out = resolve(ROOT, map.output);
  let prev = null;
  try { prev = JSON.parse(await readFile(out, 'utf8')); } catch {}
  const data = await build(prev);
  const same = prev && JSON.stringify({ ...prev, generatedAt: 0 }) === JSON.stringify({ generatedAt: 0, ...data });
  const json = JSON.stringify({ generatedAt: same ? prev.generatedAt : new Date().toISOString(), ...data }, null, 2) + '\n';
  const summary = `${data.projects.length} projects; ` + Object.entries(data.skills).filter(([, v]) => v.projects.length).map(([k, v]) => `${k}: ${v.projects.join(', ')}`).join(' | ');
  if (process.env.CHECK) { console.log(same ? 'up to date' : 'out of date'); console.log(summary); process.exit(same ? 0 : 1); }
  if (same) { console.log('No changes.'); console.log(summary); return; }
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, json);
  console.log(`Wrote ${map.output}`); console.log(summary);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e); process.exit(1); });
