#!/usr/bin/env bash
# Fail when the release notes would list a pull request under Other Changes.
# A squash merge makes the title the commit subject, and generate-notes.sh
# files a commit by the conventional-commit type its subject starts with.
# Usage: check-pr-title.sh <title>
#
# The check runs generate-notes.sh on a commit whose message is the title, so
# the generator alone decides which titles pass.

set -euo pipefail

PR_TITLE="${1:?Usage: check-pr-title.sh <title>}"
# The types a failure offers the author.
OFFERED_TYPES="feat, fix, perf, refactor, docs, ci, build, test, eval or chore"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# The commit has no parent and no files, so the generator reads it alone and
# judges only its subject. No branch points at it, and git prunes it later. It
# carries its own identity because a CI runner has none configured.
EMPTY_TREE="$(git mktree < /dev/null)"
TITLE_COMMIT="$(git -c user.name=check-pr-title -c user.email=check-pr-title@localhost \
  commit-tree -m "$PR_TITLE" "$EMPTY_TREE")"
NOTES="$("$SCRIPT_DIR/generate-notes.sh" "$TITLE_COMMIT")"

if grep -qx '### Other Changes' <<< "$NOTES"; then
  echo "::error title=Pull request title::\"$PR_TITLE\" has no type the release notes know. Start it with \`type: \` or \`type(scope): \`, where type is $OFFERED_TYPES. CONTRIBUTING.md (Pull Request Process) says when to use each."
  exit 1
fi
