#!/usr/bin/env bash
# Removes the worktrees and local branches of finished factory tasks. Takes
# triples of arguments: a project clone, a task's ref such as abcd1234-task-7,
# and the head commit its PR last had on GitHub, or - for none. A task's
# branches are factory/<ref>, factory/<ref>-retry-<n>, and review/<ref>-<n>.
# A worktree with uncommitted changes, or a branch with a commit that is on
# no remote branch and not in the PR's head, keeps everything of that task.
# Prints one WORKTREE-REMOVED or WORKTREE-KEPT line per task, then WORKTREES-DONE.
set -uo pipefail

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
  git -C "$clone" worktree prune
  local paths=() branches=() path="" line branch
  while IFS= read -r line; do
    case $line in
      "worktree "*) path=${line#worktree } ;;
      "branch refs/heads/"*)
        branch=${line#branch refs/heads/}
        if ours "$ref" "$branch"; then paths+=("$path"); fi
        ;;
    esac
  done < <(git -C "$clone" worktree list --porcelain)
  while IFS= read -r branch; do
    if ours "$ref" "$branch"; then branches+=("$branch"); fi
  done < <(git -C "$clone" for-each-ref --format='%(refname:short)' refs/heads/factory refs/heads/review)

  local keep=()
  for path in ${paths[@]+"${paths[@]}"}; do
    if [ -n "$(git -C "$path" status --porcelain 2>&1)" ]; then
      keep+=("uncommitted changes in $path")
    fi
  done
  local known=(--remotes)
  if [ "$head" != "-" ] && git -C "$clone" cat-file -e "$head^{commit}" 2>/dev/null; then
    known+=("$head")
  fi
  for branch in ${branches[@]+"${branches[@]}"}; do
    local unpushed
    unpushed=$(git -C "$clone" rev-list --count "refs/heads/$branch" --not "${known[@]}" 2>&1)
    if [ "$unpushed" != "0" ]; then
      keep+=("unpushed commits on $branch")
    fi
  done
  if [ "${#keep[@]}" -gt 0 ]; then
    local IFS=";"
    echo "WORKTREE-KEPT $ref ${keep[*]}"
    return
  fi

  local error
  for path in ${paths[@]+"${paths[@]}"}; do
    if ! error=$(git -C "$clone" worktree remove "$path" 2>&1); then
      echo "WORKTREE-KEPT $ref git could not remove $path: ${error//$'\n'/ }"
      return
    fi
  done
  git -C "$clone" worktree prune
  for branch in ${branches[@]+"${branches[@]}"}; do
    if ! error=$(git -C "$clone" branch -q -D "$branch" 2>&1); then
      echo "WORKTREE-KEPT $ref git could not delete $branch: ${error//$'\n'/ }"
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
