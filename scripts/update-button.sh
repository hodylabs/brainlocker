#!/usr/bin/env bash
# The work of the update button (integrations/easy-update/github.yml), as it is in the person's own copy.
#   update-button.sh get     picks the release, checks it and takes its scripts/update-copy.mjs out. Sets TAG when there is one.
#   update-button.sh save    puts what update-copy.mjs made online, or proposes it
#
# The workflow runs the version on the main branch of the copy, never that of a release which is not in the copy yet, so a
# release cannot shorten its own wait. Whether automatic updates are on is decided in the workflow, which no update can change.
# People keep the workflow they pasted: this file has to keep its place, both words, and the names TAG and RESULT.
# A mistake in here stops the button in every copy that has it, and no later release can repair that. Test it first.
set -euo pipefail
SOURCE=hodylabs/brainlocker

case "$1" in
  get)
    git -C copy config user.name "github-actions[bot]"
    git -C copy config user.email "41898282+github-actions[bot]@users.noreply.github.com"
    tags=$(gh api "repos/$SOURCE/releases?per_page=100" --jq '.[] | select((.draft or .prerelease) | not) | .tag_name')
    tags=$(printf '%s\n' "$tags" | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -rV || true)
    if [ -z "$tags" ]; then echo "::error::There is no release of Brain Locker yet."; exit 1; fi
    tag=${tags%%$'\n'*}
    git -C copy fetch --quiet --no-tags "https://github.com/$SOURCE.git" \
      "refs/tags/v*:refs/brainlocker/tags/v*" refs/heads/main:refs/brainlocker/main

    # The schedule waits 48 hours, so that a bad release can be withdrawn. It counts from when this copy first saw the
    # release, because every date over there can be made up. The list of what it saw, one line with tag, commit and time
    # for each release, is a commit of its own under refs/brainlocker/seen: no branch, so Cloudflare builds nothing.
    # Other code under the same tag is a new line, and so is a time that cannot be read or has not come yet.
    if [ "$GITHUB_EVENT_NAME" = schedule ]; then
      git -C copy fetch --quiet --no-tags origin refs/brainlocker/seen:refs/brainlocker/seen 2>/dev/null || true
      before=$(git -C copy show -s --format=%B refs/brainlocker/seen 2>/dev/null || true)
      now=$(date +%s)
      declare -A first=()
      while read -r name commit time; do
        if [[ "$time" =~ ^[0-9]{10}$ ]] && [ "$time" -le "$now" ]; then first["$name $commit"]=$time; fi
      done <<< "$before"
      # While 0.2.2 waits, 0.2.1 is not taken either: 0.2.2 may be its repair. 0.3.0 holds no 0.2 back.
      seen="" tag="" waiting=""
      for name in $tags; do
        commit=$(git -C copy rev-parse --verify --quiet "refs/brainlocker/tags/$name^{commit}") || continue
        time=${first["$name $commit"]:-$now}
        seen+="$name $commit $time"$'\n'
        if [ "$((now - time))" -lt "$((48 * 3600))" ]; then waiting=${name%.*}
        elif [ -z "$tag" ] && [ "${name%.*}" != "$waiting" ]; then tag=$name; fi
      done
      if [ "${seen%$'\n'}" != "$before" ]; then
        note=$(git -C copy commit-tree -m "$seen" "$(git -C copy hash-object -t tree -w /dev/null)")
        if ! git -C copy push --quiet origin "+$note:refs/brainlocker/seen"; then
          echo "::error::It could not be written down in this copy which releases it saw, and the 48 hours count from there. Nothing was changed."
          exit 1
        fi
      fi
      if [ -z "$tag" ]; then echo "No release has finished its 48 hours of waiting. Nothing was changed."; exit 0; fi
      proposed=$(git -C copy ls-remote --heads origin "refs/heads/update-brain-locker-$tag" "refs/heads/update-brain-locker-$tag-*")
      if [ -n "$proposed" ]; then echo "There is already a proposal for $tag. Nothing was changed."; exit 0; fi
    fi

    # From here on it is this one commit, and nothing of it runs before it is known to be on our main branch.
    release=$(git -C copy rev-parse --verify --quiet "refs/brainlocker/tags/$tag^{commit}")
    if ! git -C copy merge-base --is-ancestor "$release" refs/brainlocker/main; then
      echo "::error::The release $tag is not part of Brain Locker's main branch. Nothing was changed."
      exit 1
    fi
    git -C copy update-ref refs/brainlocker/release "$release"
    git -C copy show "$release:scripts/update-copy.mjs" > update-copy.mjs
    echo "TAG=$tag" >> "$GITHUB_ENV"
    ;;
  save)
    cd copy
    if [ "$RESULT" = push ] && git push --quiet origin "HEAD:refs/heads/$BRANCH"; then
      echo "**Done.** Cloudflare now puts the new version online, which takes a few minutes. Then open Brain Locker once." >> "$GITHUB_STEP_SUMMARY"
      exit 0
    fi
    proposal="update-brain-locker-$TAG"
    if [ "$GITHUB_EVENT_NAME" != schedule ]; then proposal="$proposal-$GITHUB_RUN_NUMBER"; fi
    git push --quiet origin "HEAD:refs/heads/$proposal"
    {
      echo "**Not online yet.** Read the text above. To go on, [open the proposal]($GITHUB_SERVER_URL/$GITHUB_REPOSITORY/compare/$BRANCH...$proposal?quick_pull=1), press **Create pull request**, then **Merge pull request**."
      echo
      echo "If Cloudflare shows a preview link there, do not open it: it may work on your real notes."
    } >> "$GITHUB_STEP_SUMMARY"
    if [ "$GITHUB_EVENT_NAME" = schedule ]; then
      # Nobody is watching, and GitHub sends an email only when a run fails. This happens once for a release.
      echo "::error::$TAG is not online yet: it needs you. Open the summary of this run and follow the link."
      exit 1
    fi
    echo "::warning::Not online yet: open the summary of this run and follow the link."
    ;;
esac
