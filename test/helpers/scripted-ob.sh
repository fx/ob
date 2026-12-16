#!/usr/bin/env bash
set -u
command_name="${1:-}"
vault_path=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--path" ]; then vault_path="$arg"; fi
  previous="$arg"
done
slug="$(basename "${vault_path:-none}")"
plan_dir="$OB_SCRIPT_PLAN"
mkdir -p "$plan_dir/pids" "$plan_dir/ready"
printf '%s %s\n' "$command_name" "$slug" > "$plan_dir/pids/$$"
plan_file="$plan_dir/plan.$command_name.$slug"
if [ ! -f "$plan_file" ]; then plan_file="$plan_dir/plan.$command_name"; fi
if [ -f "$plan_file" ]; then
  while IFS= read -r step; do
    case "$step" in
      stderr=*) printf '%s\n' "${step#stderr=}" >&2 ;;
      stdout=*) printf '%s\n' "${step#stdout=}" ;;
      args) printf '%s\n' "$*" >&2 ;;
      args-out) printf '%s\n' "$*" ;;
      exit=*) exit "${step#exit=}" ;;
      ignore-term) trap '' TERM ;;
      term-exit=*) trap "exit ${step#term-exit=}" TERM ;;
      idle) while :; do sleep 0.05; done ;;
      ready) : > "$plan_dir/ready/$$" ;;
      hang) exec sleep 3600 ;;
      grandchild)
        sleep 3600 &
        printf 'grandchild %s\n' "$slug" > "$plan_dir/pids/$!"
        ;;
      lock=*)
        hold_ms="${step#lock=}"
        lock_file="$plan_dir/lock.$slug"
        if [ -f "$lock_file" ]; then
          age_ms=$(( $(date +%s%3N) - $(date -r "$lock_file" +%s%3N) ))
          if [ "$age_ms" -lt "$hold_ms" ]; then
            printf '%s\n' "Another sync instance is already running" >&2
            exit 1
          fi
        fi
        touch "$lock_file"
        : > "$plan_dir/ready/$$"
        while :; do
          touch "$lock_file"
          sleep 0.1
        done
        ;;
    esac
  done < "$plan_file"
fi
if [ "$command_name" = "sync" ]; then exec sleep 3600; fi
exit 0
