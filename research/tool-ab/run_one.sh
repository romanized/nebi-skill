#!/usr/bin/env bash
# usage: [MODEL=claude-sonnet-5-5] run_one.sh <task> <arm:tool|base|told> <rep>
# base appends constraint.txt (forbid the tool), told appends told.txt (use the tool), tool runs the prompt as is.
# MODEL defaults to Opus; the run folder name carries the model so arms on different models never overwrite.
set -u
AB="$(cd "$(dirname "$0")" && pwd)"; T=$1; ARM=$2; REP=$3
MODEL="${MODEL:-claude-opus-5-5}"; W="$AB/runs/$T-$ARM-$REP-${MODEL#claude-}"; rm -rf "$W"; mkdir -p "$W/out"; cp -R "$AB/tasks/$T/in" "$W/in"
P=$(python3 -c "import json,sys;print(json.load(open('$AB/prompts.json'))['$T'])")
if [ "$ARM" = base ]; then P="$P

$(cat "$AB/constraint.txt")"; fi
if [ "$ARM" = told ]; then P="$P

$(cat "$AB/told.txt")"; fi
cd "$W" && claude -p "$P" --model "$MODEL" --effort medium --permission-mode bypassPermissions --output-format stream-json --verbose > "$W/stream.jsonl" 2> "$W/stderr.txt"
echo "done $T $ARM $REP"
