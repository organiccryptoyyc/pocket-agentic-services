#!/bin/sh
# Live check of plan Batch 2.1 (procurement and awards) from the Pi, with the code in this folder and the Pi's
# .env, in a throwaway container: the running collector and its data are not touched, nothing is pushed.
# Covers usaspending (now with the large contract and grant actions), sam and canadabuys.
# sam needs SAM_API_KEY in .env (a free public key from a SAM.gov account); without it sam reports missing_key.
# The probe spends at most 3 of the key's ~10 daily SAM.gov requests, so the collector keeps the rest today.
# canadabuys reads the fiscal-year CSVs since 2022-2023 (about 300 MB in all, one file at a time, none kept).
#   cd ~/pmic-src/pmic && git pull && sh ops/probe-batch21.sh
cd "$(dirname "$0")/.." || exit 1
ENV_FILE=.env
[ -f "$ENV_FILE" ] || ENV_FILE="$HOME/pmic-src/pmic/.env"
docker run --rm --env-file "$ENV_FILE" -e SAM_DAILY_CALLS=3 -v "$PWD":/app:ro -w /app pmic:latest node bin/probe.js --source usaspending,sam,canadabuys "$@" 2>&1 | tee /tmp/pmic-probe21.txt
echo "Saved to /tmp/pmic-probe21.txt"
