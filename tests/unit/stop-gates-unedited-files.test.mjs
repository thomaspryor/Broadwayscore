// BRO-9914: [VE:LIVERUN] and [VE:SKEPTIC] listed files a session only read or ran, or that a sync with main brought in,
// as files it edited: any shell command that wrote SOMETHING (a log redirect, a scratch fixture) counted every code path
// it named. Only written paths count now; a write whose target cannot be read still counts every named path.
// File names here are fixtures on purpose (a real script path would ask test.yml for push-path entries).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveEdits, landedCodeEdit, stopHookDecision, workflowScriptIndex } from '../../scripts/lib/live-run-stop.mjs';
import { buildReviewInput, codeEditIndices } from '../../scripts/lib/skeptic-review-stop.mjs';
import { writtenPathText } from '../../scripts/lib/retro-coverage-stop.mjs';

const ROOT = '/home/user/Broadwayscore/.claude/worktrees/x/';
const index = workflowScriptIndex({
  'zz-watch.yml': '- run: node scripts/zz-watch.js\n',
  'zz-lane.yml': '- run: node scripts/zz-lane.js\n',
  'zz-setup.yml': '- run: bash scripts/zz-setup.sh\n',
  'zz-mine.yml': '- run: node scripts/zz-mine.js\n',
});
let n = 0;
const toolCall = (name, input, result = 'ok') => { const id = `t${++n}`; return [{ kind: 'assistant_tool_use', name, input, id }, { kind: 'tool_result', tool_use_id: id, content: result, isError: false }]; };
const bash = (command, out) => toolCall('Bash', { command }, out);
const land = () => bash('git push origin HEAD:refs/heads/land/x');
const skepticFiles = (events) => buildReviewInput(events, -1, 'done').files;
const liveFiles = (events) => liveEdits(events, -1, index).map((e) => e.file).sort();

// Read or run only, in commands that also write something that is not that file.
const READ_OR_RUN = [
  'cat scripts/zz-watch.js .github/workflows/zz-watch.yml > /tmp/zz.txt',
  'node scripts/zz-lane.js --dry-run > /tmp/lane.log 2>&1; echo scripts/zz-lane.js >> /tmp/ran.txt',
  'bash scripts/zz-setup.sh --link-only | tee /tmp/setup.log && perl -pi -e s/a/b/ scripts/zz-mine.js',
  'git fetch origin main && git merge origin/main && git diff --name-only HEAD~5 -- scripts/zz-watch.js > /tmp/synced.txt',
  'git checkout origin/main -- scripts/zz-lane.js && echo ok > /tmp/ok',
  'LOG=/tmp/x.log; node scripts/zz-watch.js > "$LOG"; grep -c . scripts/zz-lane.js >> $LOG',
  'cp scripts/zz-watch.js /tmp/copy.js',
  'cat > /tmp/fixture.test.mjs <<\'X\'\nimport fs from "node:fs";\nfs.writeFileSync(p, "scripts/zz-watch.js");\nX',
  'python3 - <<\'X\'\nsrc = open("scripts/zz-watch.js").read()\nopen("/tmp/out.txt","w").write(src)\nX',
];

for (const cmd of READ_OR_RUN) {
  test(`neither check lists a file only read or run: ${cmd.split('\n')[0].slice(0, 90)}`, () => {
    const events = [...bash(cmd), ...land()];
    const allowed = cmd.includes('perl -pi') ? ['scripts/zz-mine.js'] : [];
    assert.deepEqual(liveFiles(events), allowed);
    assert.deepEqual(skepticFiles(events), allowed);
    if (!allowed.length) assert.equal(landedCodeEdit(events, -1, events.length - 2), null);
  });
}

test('the whole session: reads, runs and a main sync, one real edit -> both checks list only the edit', () => {
  const events = [
    ...toolCall('Read', { file_path: `${ROOT}scripts/zz-watch.js` }),
    ...READ_OR_RUN.flatMap((c) => bash(c.replace(' && perl -pi -e s/a/b/ scripts/zz-mine.js', ''))),
    ...bash('git pull --rebase origin main', ' scripts/zz-lane.js | 4 ++--\n .github/workflows/zz-watch.yml | 2 +-'),
    ...toolCall('Edit', { file_path: `${ROOT}scripts/zz-mine.js`, old_string: 'a', new_string: 'b' }),
    ...land(),
  ];
  assert.deepEqual(liveFiles(events), ['scripts/zz-mine.js']);
  assert.deepEqual(skepticFiles(events), ['scripts/zz-mine.js']);
  const d = stopHookDecision({ lastMessage: 'SAFE TO ARCHIVE — done', events, env: { CLAUDE_CODE_REMOTE: 'true' }, index });
  assert.equal(d.decision, 'block');
  assert.match(d.message, /zz-mine/);
  assert.doesNotMatch(d.message, /zz-watch|zz-lane|zz-setup/);
});

// The other direction: a gate that stops listing real edits is the worse failure.
const REAL_EDITS = [
  ['Edit', null], ['Write', null], ['MultiEdit', null],
  ['redirect', 'echo x > scripts/zz-watch.js'],
  ['append, absolute worktree path', `echo x >> ${ROOT}scripts/zz-watch.js`],
  ['clobber redirect', 'echo x >| scripts/zz-watch.js'],
  ['heredoc into file', 'cat > scripts/zz-watch.js <<\'X\'\nhello\nX'],
  ['tee second target', 'echo x | tee /tmp/a scripts/zz-watch.js'],
  ['perl in place', 'perl -pi -e s/a/b/ scripts/zz-watch.js'],
  ['sed in place', 'sed -i s/a/b/ scripts/zz-watch.js'],
  ['sed with a variable file', 'for f in scripts/zz-watch.js; do sed -i s/a/b/ "$f"; done; echo done > scripts/notes.txt'],
  ['xargs sed', 'grep -l a scripts/zz-watch.js | xargs sed -i s/a/b/; echo y > scripts/notes.txt'],
  ['variable redirect', 'F=scripts/zz-watch.js; echo x > "$F"; echo y > scripts/notes.txt'],
  ['unknown variable redirect', 'echo scripts/zz-watch.js; echo x > "$OUT"; echo y > scripts/notes.txt'],
  ['cp onto file', 'cp /tmp/new.js scripts/zz-watch.js'],
  ['cp into directory', 'cp /tmp/zz-watch.js scripts/'],
  ['mv away', 'mv scripts/zz-watch.js scripts/zz-old.js'],
  ['git mv', 'git mv scripts/zz-watch.js scripts/zz-old.js && echo y > scripts/notes.txt'],
  ['git apply', 'git apply /tmp/p.diff # scripts/zz-watch.js'],
  ['quoted computed redirect', 'echo scripts/zz-watch.js; echo x > "$(dirname a b)/zz"; echo y > scripts/notes.txt'],
  ['sed with the script attached to -e', "sed -i -e's/a/b/' scripts/zz-watch.js scripts/zz-mine.js"],
  ['python keyword mode', "python3 -c \"from pathlib import Path; Path('scripts/zz-watch.js').open(mode='w').write('x'); open('/tmp/x','w').write('x')\""],
  ['node openSync beside a scratch write', "node -e \"const fs=require('fs'); fs.writeFileSync('/tmp/x','x'); fs.writeSync(fs.openSync('scripts/zz-watch.js','w'),'x')\""],
  ['TMPDIR pointed into the repo', 'TMPDIR=$PWD; echo x > $TMPDIR/scripts/zz-watch.js; echo y > scripts/notes.txt'],
  ['sed script holding spaces, two files', "sed -E -i 's/foo bar/baz/' scripts/zz-watch.js scripts/zz-mine.js"],
  ['sed backup suffix without a dot', 'sed -i_bak s/a/b/ scripts/zz-watch.js'],
  ['fs.promises.open beside a scratch write', "node -e \"fs.promises.open('scripts/zz-watch.js', 'w'); fs.writeFileSync('/tmp/x','x')\""],
  ['computed Path mode', "python3 -c \"Path('scripts/zz-watch.js').open(get_mode()); open('/tmp/x','w')\""],
  ['cp from a computed source into a directory', 'cp "$(dirname a b)/zz-watch.js" scripts/ # scripts/zz-watch.js'],
  ['bash -c', 'bash -c "echo x > scripts/zz-watch.js"'],
  ['python heredoc', 'python3 - <<\'X\'\np = "scripts/zz-watch.js"\ns = open(p).read()\nopen(p, "w").write(s)\nX'],
  ['node -e', 'node -e "require(\'fs\').writeFileSync(\'scripts/zz-watch.js\', \'x\')"'],
  ['script write, computed target', 'python3 - <<\'X\'\nimport os\nfor f in ["scripts/zz-watch.js"]:\n    open(os.path.join(".", f), "w").write("x")\nX'],
];

for (const [label, cmd] of REAL_EDITS) {
  test(`both checks still list a real edit: ${label}`, () => {
    const file = `${ROOT}scripts/zz-watch.js`;
    const events = cmd ? bash(cmd) : toolCall(label, { file_path: file, old_string: 'a', new_string: 'b', content: 'b', edits: [] });
    assert.ok(liveFiles(events).includes('scripts/zz-watch.js'), 'LIVERUN');
    assert.ok(skepticFiles(events).includes('scripts/zz-watch.js'), 'SKEPTIC');
    assert.equal(codeEditIndices(events, -1).length, 1);
  });
}

test('a real write is never dropped: continuation lines and writers the reader does not follow', () => {
  const file = 'scripts/zz-mine.js';
  for (const command of [
    `sed -i.bak 's/a/b/' scripts/zz-other.js \\\n  ${file}`,
    `python3 - <<'PY'\nimport os\nopen('/tmp/z','w').write('1'); os.replace('/tmp/z','${file}')\nPY`,
    `python3 - <<'PY'\nimport fileinput\nopen('/tmp/z','w').write('1')\nfor l in fileinput.input('${file}', inplace=True): print(l)\nPY`,
    `python3 - <<'PY'\nopen('/tmp/z','w').write('1')\ndf.to_csv('${file}')\nPY`,
  ]) {
    assert.ok(writtenPathText(command).includes(file), command);
  }
});

test('a real change beside another recognised write is still listed', () => {
  const file = 'scripts/zz-mine.js';
  const other = "sed -i.bak 's/a/b/' scripts/zz-other.js";
  for (const command of [
    `echo hi | sudo -u x tee ${file}`,
    `${other}; x=$(sed -i.bak s/a/b/ ${file})`,
    `${other}; rm ${file}`,
    `${other}; python3 - <<'PY'\nimport os\nos.remove("${file}")\nPY`,
    `node -e "const fs=require('fs'); fs.writeFileSync('/tmp/x','x'); fs.rmSync('${file}')"`,
    `echo y > scripts/zz-other.js; git checkout HEAD~1 -- ${file}`,
    `${other}; ls & cp /tmp/n.js ${file}`,
  ]) {
    assert.ok(writtenPathText(command).includes(file), command);
  }
});
