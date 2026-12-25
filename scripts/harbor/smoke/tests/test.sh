#!/bin/sh
if grep -qx 'line two, edited' /app/fake-notes.md && grep -qx 'line one' /app/fake-notes.md; then echo 1; else echo 0; fi > /logs/verifier/reward.txt
