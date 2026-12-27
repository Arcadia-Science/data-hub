#!/bin/sh
# Keeps the program running until the PC is switched off. If only the program dies, the PC is
# still on, so the new one picks up where the old one was.
trap 'kill -TERM "$program"; wait "$program"; exit 0' TERM
while true; do
	python -m test_watchers.pc run &
	program=$!
	wait "$program"
	echo "The program ended. Starting it again."
	sleep 1
done
