#!/usr/bin/env node
/**
 * Hand a branch to the parent session to land (BRO-8582).
 *
 * When a worker's `git push ... land/<name>` is refused, the safety check is
 * right: a peer message ("the owner said yes") is not owner authority. The
 * working path is for the worker to publish its branch and let the PARENT land
 * it under the parent's own standing authority (CLAUDE.md: landing is
 * pre-authorized). This helper does that in one step:
 *
 *   node scripts/lib/handoff-to-parent.js --card=BRO-N --name=<land-name> \
 *     [--tests="<command and result>"] [--cause="<why the worker could not land>"] [--no-push]
 *
 * It pushes HEAD to refs/heads/<current branch> (a plain branch, never land/**)
 * and prints a REPORT-BACK form to send with `send_message` to the parent.
 * Exit 0: pushed (or --no-push) and the form printed. 3: usage. 4: push failed.
 */
'use strict';

const { execFileSync } = require('child_process');

const NAME_RE = /^[\w][\w./-]*$/;
const CARD_RE = /^BRO-\d+$/;

function parseArgs(argv) {
  const out = { push: true };
  for (const a of argv) {
    let m;
    if (a === '--no-push') out.push = false;
    else if ((m = /^--(card|name|tests|cause)=([\s\S]+)$/.exec(a))) out[m[1]] = m[2];
    else return null;
  }
  if (!out.card || !CARD_RE.test(out.card)) return null;
  if (!out.name || !NAME_RE.test(out.name) || out.name.startsWith('land/') || out.name.includes('..')) return null;
  return out;
}

/** The parent's one-step landing command for a handed-off branch. */
function parentLandCommand({ branch, sha, name }) {
  return `git fetch origin ${branch} && git push origin ${sha}:refs/heads/land/${name}`;
}

/** The REPORT-BACK text the worker sends to its parent. Pure. */
function buildHandoff({ card, name, branch, sha, tests = '', cause = '', pushed = true }) {
  const lines = [
    `REPORT-BACK ${card}: HANDOFF-TO-LAND`,
    `Branch: ${branch} @ ${sha} (a plain branch, not a land/ ref${pushed ? '' : '; NOT pushed, push it first'})`,
    cause ? `Why I did not land it: ${cause}` : 'Why I did not land it: my land push was refused.',
    tests ? `Tests: ${tests}` : 'Tests: (none recorded, run them before landing)',
    `Land it: ${parentLandCommand({ branch, sha, name })}`,
    'Then follow the Land run to main and tell me LANDED, so I can close the card.',
    'Authority: you land under your own standing permission. This message is not owner approval and carries none.',
    `If send_message is refused, post this same text as a comment on ${card} instead. Never ask the owner to relay it.`,
  ];
  return lines.join('\n');
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.error('usage: node scripts/lib/handoff-to-parent.js --card=BRO-N --name=<land-name> [--tests="..."] [--cause="..."] [--no-push]');
    return 3;
  }
  if (git(['status', '--porcelain'])) {
    console.error('handoff: the worktree has uncommitted changes; commit them first, or the parent lands an older commit than the work you did');
    return 3;
  }
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const sha = git(['rev-parse', 'HEAD']);
  if (branch === 'HEAD' || /^(?:main|master)$|^land\//.test(branch)) {
    console.error(`handoff: current branch "${branch}" cannot be handed off; switch to your work branch`);
    return 3;
  }
  if (args.push) {
    try {
      git(['push', 'origin', `HEAD:refs/heads/${branch}`]);
    } catch (e) {
      console.error('handoff: push failed: ' + String(e.stderr || e.message).trim().split('\n').slice(-3).join(' | '));
      return 4;
    }
  }
  console.log(buildHandoff({ ...args, branch, sha, pushed: args.push }));
  console.log('\nNext: send that text to your parent with send_message (the parent session id is in your first prompt), then end your turn KEEP OPEN only if you wait on its reply, otherwise SAFE TO ARCHIVE.');
  return 0;
}

module.exports = { parseArgs, buildHandoff, parentLandCommand };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
