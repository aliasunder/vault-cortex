#!/usr/bin/env bash
# Stops the first Pulumi deploy of a stage that SST created unless its preview
# is the adoption of SST's state and nothing else. adoption-changes.jq says what
# the adoption may change.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
preview="$(mktemp)"
trap 'rm -f "${preview}"' EXIT

# --silent: npm's own lines would break the JSON.
if ! npm run --silent pulumi -- preview --json --non-interactive > "${preview}"; then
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
