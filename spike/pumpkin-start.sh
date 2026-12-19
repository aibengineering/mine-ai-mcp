#!/bin/bash
set -eu
cd "$(dirname "$0")"
umask 077
test -p input || mkfifo input
exec 3<>input
export RAYON_NUM_THREADS=2 TOKIO_WORKER_THREADS=2
exec ./pumpkin <&3 >server.log 2>&1
