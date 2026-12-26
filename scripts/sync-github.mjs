#!/usr/bin/env node
/*
 * Builds public/data/projects.json for the skill explorer.
 *
 * Sources and priority:
 *   1. data/projects.curated.json  hand-verified descriptions and skill notes. Always wins. Never written here.
 *   2. GitHub                       repository metadata: URL, visibility, topics, languages, latest commit date.
 *   3. Repository analysis          languages, dependency manifests and file paths. Only SUGGESTS skills; the
 *                                   suggestions go to data/skill-suggestions.json for review and are not published.
 *
 * Eligibility (skills-map.json "mode"):
 *   auto  (default) every non-fork repo of the listed accounts is published, except the profile README repo,
 *         excludeRepos, repos tagged with hideTopic, and curated entries with "publish": false. Detected skills
 *         are published with their evidence as the usage text, so new or updated repos appear without manual work.
 *   topic only repos tagged `portfolio` or curated are published; detected skills are suggestions only.
 *
 * Env: SYNC_TOKEN (optional, can read private repos) · GITHUB_TOKEN (public) · REPOS="owner/name,…" (local testing)
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.github.com';
const env = () => ({ token: process.env.SYNC_TOKEN || process.env.GITHUB_TOKEN || '', privateAccess: Boolean(process.env.SYNC_TOKEN) });

export async function loadMap() { return JSON.parse(await readFile(resolve(ROOT, 'data/skills-map.json'), 'utf8')); }
export async function loadCurated(map) {
  const raw = JSON.parse(await readFile(resolve(ROOT, map.curated), 'utf8'));
  delete raw._comment;
  return raw;
}
const findKey = (obj, name) => Object.keys(obj || {}).find(k => k.toLowerCase() === String(name).toLowerCase());

async function gh(path, { raw = false, allow404 = false } = {}) {
  const { token } = env();
  const headers = { Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'portfolio-sync' };
  if (token) headers.Authorization = `Bearer ${token}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(API + path, { headers });
    if ((res.status === 404 || res.status === 409) && allow404) return null; // missing file / empty repo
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
  const { privateAccess, token } = env();
  console.log(`DEBUG privateAccess=${privateAccess} tokenLen=${token.length}`);
  let me = null;
  if (privateAccess) {
    try { me = (await gh('/user'))?.login?.toLowerCase(); console.log(`DEBUG /user login=${me}`); }
    catch (e) { console.log(`DEBUG /user FAILED: ${e.message}`); }
  }
  const seen = new Map();
  for (const account of map.accounts) {
    const own = me && me === account.toLowerCase();
    for (let page = 1; page < 20; page++) {
      const path = own ? `/user/repos?affiliation=owner&per_page=100&page=${page}` : `/users/${account}/repos?type=owner&per_page=100&page=${page}`;
      let batch;
      try { batch = await gh(path); } catch (e) { console.warn(`cannot list ${account}: ${e.message}`); break; }
      for (const r of batch) if (r.owner?.login?.toLowerCase() === account.toLowerCase()) seen.set(r.full_name.toLowerCase(), r);
      if (batch.length < 100) break;
    }
  }
  console.log('DEBUG repos seen:', [...seen.values()].map(r=>r.full_name+(r.private?'(priv)':'')).join(', '));
  return [...seen.values()];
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
    } else if (name.startsWith('requirements') || name === 'pipfile' || name.startsWith('environment')) {
      for (const line of text.split(/\r?\n/)) {
        let l = line.replace(/#.*/, '').trim();
        if (name.startsWith('environment')) l = l.replace(/^-\s*/, ''); else if (l.startsWith('-')) continue;
        const m = l.match(/^([A-Za-z0-9_.\-\[\]]+)/);
        if (m) deps.add(m[1].replace(/\[.*\]/, '').toLowerCase());
      }
    } else if (name === 'pyproject.toml' || name === 'setup.py') {
      for (const m of text.matchAll(/["']([A-Za-z0-9_.\-]+)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;].*?)?["']/g)) deps.add(m[1].toLowerCase());
    } else if (name === 'pubspec.yaml') {
      for (const m of text.matchAll(/^\s{2}([a-z0-9_]+):/gm)) deps.add(m[1]);
    }
  } catch { /* malformed manifest */ }
  return deps;
}

/* ---------- analysis (suggestions only) ---------- */
const LOW_SIGNAL = /(^|\/)(tests?|__tests__|spec|docs?|examples?|scripts?|\.github)\/|(^|\/)[^/]*(\.config\.|\.test\.|\.spec\.|conftest|setup\.py|__init__\.py|__main__\.py)/i;
const HIGH_SIGNAL = /(^|\/)(src|app|lib|ml|server|api|backend|supabase\/migrations|supabase\/functions)\//i;
const LANG_EXT = { 'C#': /\.cs$/, TypeScript: /\.(ts|tsx)$/, 'C++': /\.(cpp|cc|hpp|h)$/, C: /\.(c|h)$/, Go: /\.go$/, Rust: /\.rs$/, Kotlin: /\.kts?$/, Dart: /\.dart$/, Swift: /\.swift$/, PHP: /\.php$/, Ruby: /\.rb$/, Python: /\.py$/, 'Jupyter Notebook': /\.ipynb$/, JavaScript: /\.(js|jsx|mjs|cjs)$/, HTML: /\.html?$/, CSS: /\.css$/, SCSS: /\.scss$/, Java: /\.java$/, PLpgSQL: /\.sql$/, TSQL: /\.sql$/, PLSQL: /\.sql$/, SQL: /\.sql$/ };
const kb = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

function sampleFiles(paths, re, n = 3) {
  const score = p => (LOW_SIGNAL.test(p) ? 10 : 0) - (HIGH_SIGNAL.test(p) ? 3 : 0) + p.split('/').length * 0.1;
  return paths.filter(p => re.test(p) && !SKIP_DIR.test(p)).sort((a, b) => score(a) - score(b) || a.localeCompare(b)).slice(0, n);
}

export function detectSkills(map, { languages = {}, paths = [], deps = new Set(), manifestText = '' }) {
  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
  const result = {};
  for (const [skill, rule] of Object.entries(map.skills)) {
    const ev = [];
    for (const lang of rule.languages || []) {
      const bytes = languages[lang] || 0;
      if (bytes && bytes / total >= (map.minSkillShare ?? map.minLanguageShare)) {
        const files = LANG_EXT[lang] ? sampleFiles(paths, LANG_EXT[lang]) : [];
        ev.push(`${lang} is ${Math.round(bytes / total * 100)}% of the code (${kb(bytes)})${files.length ? `, e.g. ${files.join(', ')}` : ''}`);
      }
    }
    const depHits = (rule.deps || []).filter(d => deps.has(d.toLowerCase()));
    if (depHits.length) ev.push(`Depends on ${depHits.join(', ')}`);
    for (const pat of rule.files || []) {
      const files = sampleFiles(paths, new RegExp(pat, 'i'));
      if (files.length && !files.every(f => ev.some(e => e.includes(f)))) ev.push(`Includes ${files.join(', ')}`);
    }
    for (const pat of rule.paths || []) {
      const files = sampleFiles(paths, new RegExp(pat, 'i'));
      if (files.length) ev.push(`Implemented in ${files.join(', ')}`);
    }
    for (const t of rule.manifestText || []) if (manifestText.includes(t)) { ev.push(`Build file declares ${t}`); break; }
    if (ev.length) result[skill] = ev;
  }
  return result;
}

const STACK_DEPS = { react: 'React', vite: 'Vite', next: 'Next.js', vue: 'Vue', svelte: 'Svelte', express: 'Express', fastapi: 'FastAPI', flask: 'Flask', django: 'Django', '@supabase/supabase-js': 'Supabase', sqlalchemy: 'SQLAlchemy', 'scikit-learn': 'scikit-learn', pandas: 'pandas', numpy: 'NumPy', tailwindcss: 'Tailwind CSS', leaflet: 'Leaflet', gsap: 'GSAP', pytest: 'pytest', vitest: 'Vitest', uvicorn: 'Uvicorn', flutter: 'Flutter' };

function readmeSummary(md) {
  if (!md) return '';
  const p = md.replace(/```[\s\S]*?```/g, '').replace(/<[^>]+>/g, '').split(/\r?\n\s*\r?\n/)
    .map(x => x.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#>*_`|]/g, '').replace(/\s+/g, ' ').trim())
    .find(x => x.length > 60 && !/^(table of contents|contents|installation|license)/i.test(x));
  return !p ? '' : p.length > 320 ? p.slice(0, 317).replace(/\s+\S*$/, '') + '…' : p;
}

async function analyse(map, r) {
  const [owner, name] = r.full_name.split('/');
  const languages = (await gh(`/repos/${owner}/${name}/languages`)) || {};
  const tree = r.size ? await gh(`/repos/${owner}/${name}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`, { allow404: true }) : null;
  const paths = (tree?.tree || []).filter(t => t.type === 'blob').map(t => t.path);
  const deps = new Set();
  let manifestText = '';
  for (const p of paths.filter(p => MANIFEST.test(p) && !SKIP_DIR.test(p)).sort((a, b) => a.split('/').length - b.split('/').length).slice(0, 10)) {
    const text = await gh(`/repos/${owner}/${name}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(r.default_branch)}`, { raw: true, allow404: true });
    if (!text) continue;
    parseDeps(p, text).forEach(d => deps.add(d));
    if (/pom\.xml|build\.gradle/i.test(p)) manifestText += text;
  }
  if (paths.some(p => /(^|\/)pubspec\.yaml$/.test(p))) deps.add('flutter');
  const readme = await gh(`/repos/${owner}/${name}/readme`, { raw: true, allow404: true });
  const commits = r.size ? await gh(`/repos/${owner}/${name}/commits?per_page=1&sha=${encodeURIComponent(r.default_branch)}`, { allow404: true }) : null;
  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
  return {
    languages,
    codeBytes: total === 1 && !Object.keys(languages).length ? 0 : total,
    detected: detectSkills(map, { languages, paths, deps, manifestText }),
    stack: [...new Set([
      ...Object.entries(languages).filter(([, b]) => b / total >= map.minLanguageShare).sort((a, b) => b[1] - a[1]).map(([l]) => l),
      ...[...deps].map(d => STACK_DEPS[d]).filter(Boolean),
    ])],
    readme: readmeSummary(readme),
    updatedAt: commits?.[0]?.commit?.committer?.date || r.pushed_at,
  };
}

/** Plain-language usage line built only from what was found in the repo. Private repos never expose paths. */
export function usageText(evidence, isPrivate) {
  if (isPrivate) return 'Detected automatically in this private repository (languages, dependencies or files).';
  return 'Found in the code: ' + evidence.map((e, i) => i ? e[0].toLowerCase() + e.slice(1) : e).join('; ') + '.';
}

/** Merge: curated content wins; GitHub supplies metadata; in auto mode detected skills fill the gaps. */
export function autoStatus(repo, updatedAt, activeDays = 60) {
  if (repo.archived) return 'Archived';
  const t = Date.parse(updatedAt || '');
  return t && Date.now() - t < activeDays * 864e5 ? 'Active' : '';
}

/** Languages that make up a real share of a repo but have no skill rule become skills of their own. */
export function languageSkills(map, languages = {}) {
  const cfg = map.autoLanguageSkills; if (!cfg) return {};
  const covered = new Set(Object.values(map.skills).flatMap(r => r.languages || []));
  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1, out = {};
  for (const [lang, bytes] of Object.entries(languages))
    if (!covered.has(lang) && !(cfg.ignore || []).includes(lang) && bytes >= cfg.minBytes && bytes / total >= cfg.minShare)
      out[lang] = [`${lang} is ${Math.round(bytes / total * 100)}% of the code (${kb(bytes)})`];
  return out;
}

export function mergeProject(repo, analysis, curated, autoSkills = false, map = null) {
  const c = curated || {};
  const found = { ...(map ? languageSkills(map, analysis.languages) : {}), ...(analysis.detected || {}) };
  const auto = autoSkills ? Object.fromEntries(Object.entries(found).map(([k, ev]) => [k, usageText(ev, repo.private)])) : {};
  return {
    name: repo.name,
    title: c.title || repo.name,
    status: c.status || autoStatus(repo, analysis.updatedAt, map?.activeDays),
    overview: c.overview || [repo.description, analysis.readme].filter(Boolean).sort((a, b) => b.length - a.length)[0] || '',
    problem: c.problem || '',
    implementation: c.implementation || '',
    stack: c.stack || analysis.stack,
    image: c.image || '',
    imageFit: c.imageFit || '',
    url: repo.html_url,
    homepage: c.homepage || repo.homepage || '',
    private: Boolean(repo.private),
    topics: repo.topics || [],
    updatedAt: analysis.updatedAt,
    verified: Boolean(curated),
    skills: { ...(c.curatedOnly ? {} : auto), ...(c.skills || {}) },
  };
}

export async function build(prev = null) {
  const map = await loadMap();
  const curated = await loadCurated(map);
  const { privateAccess } = env();
  const repos = await listRepos(map);
  const projects = [], suggestions = {};
  for (const r of repos) {
    const ck = findKey(curated, r.name);
    const c = ck ? curated[ck] : null;
    if (c?.publish === false) continue;
    const topics = (r.topics || []).map(t => t.toLowerCase());
    if (!c && topics.includes(map.hideTopic || 'portfolio-hide')) continue;
    if (!c && r.fork) continue;  // forks need an explicit curated entry
    if (!c && r.name.toLowerCase() === (r.owner?.login || '').toLowerCase()) continue; // profile README repo
    if (!c && (map.excludeRepos || []).some(x => x.toLowerCase() === r.name.toLowerCase())) continue;
    if (!c && map.mode === 'topic' && !topics.includes(map.topic)) continue; // not approved for the portfolio
    try {
      const a = await analyse(map, r);
      if (!c && a.codeBytes < (map.minCodeBytes ?? 0)) { console.log(`skip ${r.full_name}: placeholder (${a.codeBytes} bytes of code)`); continue; }
      projects.push(mergeProject(r, a, c, map.mode !== 'topic', map));
      // This file is committed to a public repo: never write a private repo's file paths or sizes into it.
      const detected = r.private ? Object.fromEntries(Object.keys(a.detected).map(k => [k, ['private repository: evidence withheld']])) : a.detected;
      suggestions[r.name] = { curated: Boolean(c), private: Boolean(r.private), detected, pendingReview: Object.keys(a.detected).filter(s => !(c?.skills || {})[s]) };
    } catch (e) { console.warn(`skip ${r.full_name}: ${e.message}`); }
  }
  // Without a private-access token GitHub only lists public repos: keep curated private projects from the last snapshot.
  if (!privateAccess && !process.env.REPOS && prev?.projects) {
    for (const old of prev.projects) {
      const ck = findKey(curated, old.name);
      if (old.private && ck && curated[ck].publish !== false && !projects.some(p => p.name === old.name)) {
        projects.push(mergeProject({ name: old.name, html_url: old.url, private: true, topics: old.topics, homepage: old.homepage }, { updatedAt: old.updatedAt, stack: old.stack, readme: '' }, curated[ck]));
      }
    }
  }
  projects.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const skills = {};
  for (const [s, rule] of Object.entries(map.skills)) {
    const used = projects.filter(p => p.skills[s]).map(p => p.name);
    if (rule.extra && !used.length) continue; // extra skills only appear once a repo uses them
    skills[s] = { intro: rule.intro || '', projects: used, ...(rule.extra ? { auto: true, category: rule.category || 'Tools' } : {}) };
  }
  for (const p of projects) for (const s of Object.keys(p.skills)) if (!skills[s]) {
    skills[s] = { intro: `${s} code in my repositories.`, projects: projects.filter(q => q.skills[s]).map(q => q.name), auto: true, category: map.autoLanguageSkills?.category || 'Programming' };
  }
  return { data: { accounts: map.accounts, projects, skills }, suggestions };
}

const stable = o => JSON.stringify({ ...o, generatedAt: 0 });

async function main() {
  const map = await loadMap();
  const out = resolve(ROOT, map.output);
  let prev = null;
  try { prev = JSON.parse(await readFile(out, 'utf8')); } catch {}
  const { data, suggestions } = await build(prev);
  const same = prev && stable(prev) === stable({ generatedAt: 0, ...data });
  const summary = `${data.projects.length} projects. ` + Object.entries(data.skills).filter(([, v]) => v.projects.length).map(([k, v]) => `${k}: ${v.projects.join(', ')}`).join(' | ');
  const pending = Object.entries(suggestions).filter(([, s]) => s.pendingReview.length).map(([r, s]) => `${r}: ${s.pendingReview.join(', ')}`);
  if (process.env.CHECK) { console.log(same ? 'up to date' : 'out of date'); console.log(summary); process.exit(same ? 0 : 1); }
  await mkdir(dirname(resolve(ROOT, map.suggestions)), { recursive: true });
  await writeFile(resolve(ROOT, map.suggestions), JSON.stringify(suggestions, null, 2) + '\n');
  if (!same) {
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify({ generatedAt: new Date().toISOString(), ...data }, null, 2) + '\n');
  }
  console.log(same ? 'Project data unchanged.' : `Wrote ${map.output}`);
  console.log(summary);
  if (pending.length) console.log('Detected but not published (add to data/projects.curated.json after review):\n  ' + pending.join('\n  '));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await writeFile(process.env.GITHUB_STEP_SUMMARY, `### Portfolio sync\n\n${summary}\n\n${pending.length ? '**Detected, awaiting review:**\n\n' + pending.map(p => `- ${p}`).join('\n') : 'No unreviewed skill suggestions.'}\n`, { flag: 'a' });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e); process.exit(1); });
