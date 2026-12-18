import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeps, detectSkills, loadMap, loadCurated, mergeProject, build } from '../scripts/sync-github.mjs';

test('parses dependencies from common manifests', () => {
  assert.ok(parseDeps('package.json', JSON.stringify({ dependencies: { React: '1' }, devDependencies: { vite: '1' } })).has('react'));
  const req = parseDeps('requirements.txt', 'pandas>=2\nscikit-learn==1.5  # ml\n-r other.txt\nfastapi[all]\n');
  assert.deepEqual([...req].sort(), ['fastapi', 'pandas', 'scikit-learn']);
  assert.ok(parseDeps('pyproject.toml', 'dependencies = ["xgboost>=2", "numpy"]').has('xgboost'));
});

test('a README mention alone never creates a skill', async () => {
  const map = await loadMap();
  const s = detectSkills(map, { languages: { HTML: 100 }, paths: ['index.html', 'README.md'], deps: new Set(), manifestText: '' });
  assert.deepEqual(Object.keys(s), ['HTML & CSS']);
});

test('detects skills from languages, dependencies and file paths', async () => {
  const map = await loadMap();
  const s = detectSkills(map, {
    languages: { Python: 900, JavaScript: 100 },
    paths: ['ml/train.py', 'src/portfolio.js', 'supabase/migrations/001.sql', '.github/workflows/ci.yml', 'node_modules/x/portfolio.js'],
    deps: new Set(['scikit-learn', 'pandas']), manifestText: '',
  });
  for (const k of ['Python', 'JavaScript', 'Machine Learning', 'Scikit-learn', 'Data Analysis', 'Portfolio Analysis', 'SQL', 'Git & GitHub']) assert.ok(s[k], k);
  assert.ok(!s.Derivatives && !s['Generative AI'] && !s.Java);
  assert.ok(!Object.values(s).flat().some(e => String(e).includes('node_modules')));
});

const repo = (name, extra = {}) => ({ name, full_name: `Devansh-techn/${name}`, owner: { login: 'Devansh-techn' }, html_url: `https://github.com/Devansh-techn/${name}`, default_branch: 'main', size: 10, fork: false, archived: false, private: false, description: `${name} desc`, homepage: '', topics: [], pushed_at: '2026-12-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z', ...extra });

async function withGitHub(listing, fn) {
  const real = globalThis.fetch;
  const saved = { SYNC_TOKEN: process.env.SYNC_TOKEN, REPOS: process.env.REPOS };
  delete process.env.SYNC_TOKEN; delete process.env.REPOS;
  globalThis.fetch = async url => {
    const u = String(url);
    const json = b => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('/users/Devansh-techn/repos')) return json(listing());
    if (u.includes('/users/Devansh-tcet/repos')) return json([]);
    if (u.endsWith('/languages')) return json(u.includes('beta') ? { Python: 50000 } : u.includes('dread') ? { 'C#': 400000, ShaderLab: 30000 } : u.includes('stub') ? {} : { JavaScript: 50000 });
    if (u.includes('/git/trees/')) return json({ tree: u.includes('beta') ? [{ type: 'blob', path: 'requirements.txt' }, { type: 'blob', path: 'app.py' }] : u.includes('dread') ? [{ type: 'blob', path: 'ProjectSettings/ProjectVersion.txt' }, { type: 'blob', path: 'Assets/Game/Player.cs' }] : [{ type: 'blob', path: 'index.js' }] });
    if (u.includes('/contents/requirements.txt')) return new Response('fastapi\npandas\n', { status: 200 });
    if (u.includes('/readme')) return new Response('# readme', { status: 200 });
    if (u.includes('/commits')) return json([{ commit: { committer: { date: '2026-12-05T00:00:00Z' } } }]);
    return new Response('{}', { status: 404 });
  };
  try { return await fn(); } finally {
    globalThis.fetch = real;
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test('auto mode: a new repository appears with its detected skills; forks, profile repo and hidden repos do not', async () => {
  let repos = [repo('alpha'), repo('Devansh-techn'), repo('fork-x', { fork: true }), repo('secret', { topics: ['portfolio-hide'] })];
  await withGitHub(() => repos, async () => {
    const { data: before } = await build();
    assert.deepEqual(before.projects.map(p => p.name), ['alpha']);
    repos = [...repos, repo('beta', { created_at: '2026-12-04T00:00:00Z' })];
    const { data: after } = await build(before);
    assert.deepEqual(after.projects.map(p => p.name).sort(), ['alpha', 'beta']);
    const beta = after.projects.find(p => p.name === 'beta');
    assert.match(beta.skills.Python, /^Found in the code: Python is \d+% of the code/);
    assert.ok(after.skills.Python.projects.includes('beta'));
    assert.equal(beta.verified, false);
    assert.equal(beta.overview, 'beta desc');
  });
});

test('topic mode: only repos tagged "portfolio" are published and detected skills stay suggestions', async () => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const f = new URL('../data/skills-map.json', import.meta.url);
  const orig = await readFile(f, 'utf8');
  await writeFile(f, JSON.stringify({ ...JSON.parse(orig), mode: 'topic' }));
  try {
    await withGitHub(() => [repo('alpha', { topics: ['portfolio'] }), repo('scratch-test')], async () => {
      const { data, suggestions } = await build();
      assert.deepEqual(data.projects.map(p => p.name), ['alpha']);
      assert.deepEqual(data.projects[0].skills, {});
      assert.ok(Object.keys(suggestions.alpha.detected).length);
    });
  } finally { await writeFile(f, orig); }
});

test('curated descriptions and skill mappings are never overwritten by GitHub data', async () => {
  const curated = await loadCurated(await loadMap());
  const c = curated['Devansh-techn.github.io'];
  await withGitHub(() => [repo('Devansh-techn.github.io', { description: 'something else from GitHub', homepage: 'https://x.example' })], async () => {
    const { data } = await build();
    const p = data.projects.find(x => x.name === 'Devansh-techn.github.io');
    assert.equal(p.overview, c.overview);
    assert.equal(p.title, c.title);
    assert.equal(p.homepage, c.homepage);
    for (const [k, v] of Object.entries(c.skills)) assert.equal(p.skills[k], v);
    assert.equal(p.verified, true);
    for (const s of Object.keys(c.skills)) assert.ok(data.skills[s].projects.includes('Devansh-techn.github.io'), s);
  });
});

test('mergeProject keeps curated text and only takes metadata from GitHub', () => {
  const p = mergeProject(repo('x', { description: 'gh text', private: true }), { updatedAt: '2026-12-01', stack: ['JS'], readme: '' }, { title: 'X', overview: 'mine', skills: { SQL: 'how' } });
  assert.equal(p.overview, 'mine'); assert.equal(p.private, true); assert.deepEqual(p.skills, { SQL: 'how' }); assert.equal(p.updatedAt, '2026-12-01');
});

test('the published data file never contains credentials', async () => {
  const { readFile } = await import('node:fs/promises');
  const txt = await readFile(new URL('../public/data/projects.json', import.meta.url), 'utf8');
  assert.ok(!/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|Authorization|Bearer /.test(txt));
});

test('private repositories never leak file paths into the committed files', async () => {
  await withGitHub(() => [repo('beta', { topics: ['portfolio'], private: true })], async () => {
    const { suggestions, data } = await build();
    const txt = JSON.stringify(suggestions) + JSON.stringify(data);
    assert.ok(suggestions.beta.detected.Python);
    assert.ok(!txt.includes('app.py') && !txt.includes('requirements.txt'));
  });
});

test('accuracy: a Unity/C# repo gets C# and Unity skills; empty placeholder repos are skipped; status comes from activity', async () => {
  const recent = new Date(Date.now() - 3 * 864e5).toISOString();
  await withGitHub(() => [repo('dread'), repo('stub'), repo('old', { archived: true })], async () => {
    const { data } = await build();
    assert.deepEqual(data.projects.map(p => p.name).sort(), ['dread', 'old']);
    const d = data.projects.find(p => p.name === 'dread');
    assert.ok(d.skills['C#'] && d.skills.Unity, JSON.stringify(d.skills));
    assert.ok(!d.skills.ShaderLab);
    assert.equal(data.skills['C#'].auto, true);
    assert.equal(data.skills.Unity.category, 'Tools');
    assert.ok(!('TypeScript' in data.skills), 'extra skills with no projects are omitted');
    assert.equal(data.projects.find(p => p.name === 'old').status, 'Archived');
  });
  const { autoStatus } = await import('../scripts/sync-github.mjs');
  assert.equal(autoStatus({}, recent), 'Active');
  assert.equal(autoStatus({}, '2020-01-01T00:00:00Z'), '');
});
