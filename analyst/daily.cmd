@echo off
rem Daily numbers. Run by Task Scheduler (see docs/YOUTUBE.md) or double-click it.
rem It only reads from YouTube. It never uploads, edits or deletes anything.
cd /d "%~dp0.."
if not exist data\analyst mkdir data\analyst
echo ==== %DATE% %TIME% ==== >> data\analyst\analyst.log
node analyst\collect.js >> data\analyst\analyst.log 2>&1
