import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeps, detectSkills, loadMap, build } from '../scripts/sync-github.mjs';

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
  assert.ok(!s['Portfolio Analysis'].some(e => e.text.includes('node_modules')));
});

test('a newly created repository appears in the generated data', async () => {
  const repo = (name, extra = {}) => ({ name, full_name: `Devansh-techn/${name}`, owner: { login: 'Devansh-techn' }, html_url: `https://github.com/Devansh-techn/${name}`, default_branch: 'main', size: 10, fork: false, archived: false, private: false, description: `${name} desc`, pushed_at: '2026-12-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z', ...extra });
  let repos = [repo('alpha')];
  const real = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    const json = b => new Response(JSON.stringify(b), { status: 200 });
    if (u.includes('/users/Devansh-techn/repos')) return json(repos);
    if (u.endsWith('/languages')) return json(u.includes('beta') ? { Python: 500 } : { JavaScript: 500 });
    if (u.includes('/git/trees/')) return json({ tree: u.includes('beta') ? [{ type: 'blob', path: 'requirements.txt' }, { type: 'blob', path: 'app.py' }] : [{ type: 'blob', path: 'index.js' }] });
    if (u.includes('/contents/requirements.txt')) return new Response('fastapi\npandas\n', { status: 200 });
    if (u.includes('/commits')) return json([{ commit: { committer: { date: '2026-12-05T00:00:00Z' } } }]);
    return new Response('{}', { status: 404 });
  };
  try {
    const before = await build();
    assert.deepEqual(before.projects.map(p => p.name), ['alpha']);
    repos = [repo('alpha'), repo('beta', { created_at: '2026-12-04T00:00:00Z' })];
    const after = await build(before);
    assert.deepEqual(after.projects.map(p => p.name).sort(), ['alpha', 'beta']);
    assert.ok(after.skills.Python.projects.includes('beta'));
    assert.ok(after.skills['Data Analysis'].projects.includes('beta'));
    assert.ok(!after.skills.Python.projects.includes('alpha'));
  } finally { globalThis.fetch = real; }
});
