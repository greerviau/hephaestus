#!/usr/bin/env bash
# Removes the worktrees and local branches of finished factory tasks. Takes
# triples of arguments: a project clone, a task's ref such as abcd1234-task-7,
# and the head commit its PR last had on GitHub, or - for none. A task's
# branches are factory/<ref>, factory/<ref>-retry-<n>, and review/<ref>-<n>.
# A worktree with uncommitted changes, or a branch with a commit that is on
# no remote branch and not in the PR's head, keeps everything of that task.
# Prints one line per task, then WORKTREES-DONE: WORKTREE-REMOVED, WORKTREE-KEPT
# with the work that stays, or WORKTREE-RETRY when a git command failed, such as
# on a lock, so a later run can finish it.
set -uo pipefail

# Prints the WORKTREE-RETRY line for a failed git command, its output on one line.
retry() {
  local ref=$1 what=$2 output=$3
  echo "WORKTREE-RETRY $ref git could not $what: ${output//$'\n'/ }"
}

ours() {
  local ref=$1 branch=$2
  [[ $branch == "factory/$ref" || $branch =~ ^factory/"$ref"-retry-[0-9]+$ || $branch =~ ^review/"$ref"-[0-9]+$ ]]
}

clean_task() {
  local clone=$1 ref=$2 head=$3
  if [[ ! $ref =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "WORKTREE-KEPT $ref the task's ref is not a plain name"
    return
  fi
  # A clone that is gone holds no worktree of the task.
  if ! git -C "$clone" rev-parse --git-dir >/dev/null 2>&1; then
    echo "WORKTREE-REMOVED $ref"
    return
  fi
  local paths=() branches=() path="" line branch output
  if ! output=$(git -C "$clone" worktree prune 2>&1); then
    retry "$ref" "prune worktrees" "$output"
    return
  fi
  if ! output=$(git -C "$clone" worktree list --porcelain 2>&1); then
    retry "$ref" "list worktrees" "$output"
    return
  fi
  while IFS= read -r line; do
    case $line in
      "worktree "*) path=${line#worktree } ;;
      "branch refs/heads/"*)
        branch=${line#branch refs/heads/}
        if ours "$ref" "$branch"; then paths+=("$path"); fi
        ;;
    esac
  done <<<"$output"
  if ! output=$(git -C "$clone" for-each-ref --format='%(refname:short)' refs/heads/factory refs/heads/review 2>&1); then
    retry "$ref" "list branches" "$output"
    return
  fi
  while IFS= read -r branch; do
    if ours "$ref" "$branch"; then branches+=("$branch"); fi
  done <<<"$output"

  local keep=()
  for path in ${paths[@]+"${paths[@]}"}; do
    if ! output=$(git -C "$path" status --porcelain 2>&1); then
      retry "$ref" "read the status of $path" "$output"
      return
    fi
    if [ -n "$output" ]; then
      keep+=("uncommitted changes in $path")
    fi
  done
  local known=(--remotes)
  if [ "$head" != "-" ] && git -C "$clone" cat-file -e "$head^{commit}" 2>/dev/null; then
    known+=("$head")
  fi
  for branch in ${branches[@]+"${branches[@]}"}; do
    if ! output=$(git -C "$clone" rev-list --count "refs/heads/$branch" --not "${known[@]}" 2>&1); then
      retry "$ref" "count the unpushed commits on $branch" "$output"
      return
    fi
    if [ "$output" != "0" ]; then
      keep+=("unpushed commits on $branch")
    fi
  done
  if [ "${#keep[@]}" -gt 0 ]; then
    local IFS=";"
    echo "WORKTREE-KEPT $ref ${keep[*]}"
    return
  fi

  for path in ${paths[@]+"${paths[@]}"}; do
    if ! output=$(git -C "$clone" worktree remove "$path" 2>&1); then
      retry "$ref" "remove $path" "$output"
      return
    fi
  done
  if ! output=$(git -C "$clone" worktree prune 2>&1); then
    retry "$ref" "prune worktrees" "$output"
    return
  fi
  for branch in ${branches[@]+"${branches[@]}"}; do
    if ! output=$(git -C "$clone" branch -q -D "$branch" 2>&1); then
      retry "$ref" "delete $branch" "$output"
      return
    fi
  done
  echo "WORKTREE-REMOVED $ref"
}

while [ "$#" -ge 3 ]; do
  clean_task "$1" "$2" "$3"
  shift 3
done
echo "WORKTREES-DONE"
