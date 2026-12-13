#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
: "${TLA_JAR:?Set TLA_JAR to the absolute path of the CI-pinned tla2tools.jar}"
scratch_dir=$(mktemp -d "${TMPDIR:-/tmp}/forge-tlc.XXXXXXXX")
trap 'rm -rf "$scratch_dir"' EXIT
run_tlc() {
  java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -fp 0 -metadir "$scratch_dir/states-$1" -config "$2" "$3"
}

models=(*.tla)
test "${#models[@]}" -ge 10
for file in "${models[@]}"; do
  model="${file%.tla}"
  run_tlc "$model" "$model.cfg" "$file" | tee "$scratch_dir/$model.log"
  grep -Fq 'Model checking completed. No error has been found.' "$scratch_dir/$model.log"
done

node index-receipt-observations.ts > "$scratch_dir/IndexReceiptObserved.tla"
cp IndexReceiptIdentity.{cfg,tla} "$scratch_dir/"
cp OverdriveWorkflow.{cfg,tla} "$scratch_dir/"
cp WindowsLaunchIdentity.{cfg,tla} "$scratch_dir/"
cd "$scratch_dir"
cp IndexReceiptIdentity.cfg observed.cfg
echo 'CONSTANT ReceiptKey <- ObservedKey' >> observed.cfg
run_tlc observed observed.cfg IndexReceiptObserved.tla | tee observed.log
grep -Fq 'Model checking completed. No error has been found.' observed.log

check_counterexample() {
  local model="$1" operator="$2" key="$3" invariant="$4" status=0
  cp "$model.cfg" "$key.cfg"
  echo "CONSTANT $operator <- $key" >> "$key.cfg"
  run_tlc "$key" "$key.cfg" "$model.tla" > "$key.log" || status=$?
  if [[ $status != 12 ]] || ! grep -F "Invariant $invariant is violated." "$key.log"; then
    cat "$key.log"
    exit 1
  fi
}
check_counterexample IndexReceiptIdentity ReceiptKey RawKey NoFalseStale
check_counterexample IndexReceiptIdentity ReceiptKey OmitStagedKey NoFalseReady
check_counterexample OverdriveWorkflow RequestFreshGrant LegacyRequestFreshGrant RecoveryAvailable
check_counterexample WindowsLaunchIdentity CheckIdentity TrustCachedName SameProject
check_counterexample WindowsLaunchIdentity RequireBoundary IgnoreBoundary FailClosed
