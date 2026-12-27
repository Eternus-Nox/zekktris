#!/bin/sh
# cargo build with as many compilers at a time as there is memory for (800 MB
# each). With too many, a small server has to end other programs, the running
# api first.
jobs=$(awk -v most="$(nproc)" '/MemAvailable/ { n = int($2 / 800000); print (n < 1 ? 1 : n > most ? most : n) }' /proc/meminfo)
exec cargo build --locked --jobs "$jobs" "$@"
