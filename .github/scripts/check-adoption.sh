#!/usr/bin/env bash
# Stops a test deploy unless its preview holds only the adoption of SST's state,
# or no change. adoption-changes.jq says what the adoption may change.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
preview="$(mktemp)"
trap 'rm -f "${preview}"' EXIT

# - --silent: npm's own lines would break the JSON.
# - A failed preview's output and errors are not printed, because they can hold
#   addresses, account numbers and secrets. Run the preview on a laptop to read
#   the error.
if ! npm run --silent pulumi -- preview --json --non-interactive > "${preview}" 2> /dev/null; then
  echo "The preview failed. Nothing was deployed."
  exit 1
fi

refused_changes="$(jq -f "${script_dir}/adoption-changes.jq" "${preview}")"
if ! jq -e '. == []' <<< "${refused_changes}" > /dev/null; then
  echo "The preview holds a change the adoption does not make. Nothing was deployed."
  jq -r '.[]' <<< "${refused_changes}"
  exit 1
fi
echo "The preview holds only the adoption's changes."
