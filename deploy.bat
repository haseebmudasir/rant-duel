@echo off
REM Pushes your latest Rant Duel changes to GitHub. Azure then deploys them automatically.
REM Usage: double-click this file, or run   deploy "what changed"   in a terminal here.
cd /d "%~dp0"
set MSG=%*
if "%MSG%"=="" set MSG="Update from Claude"
git add -A
git commit -m %MSG%
git push
echo.
echo Done. Check the Actions tab on GitHub; the site updates in 2-4 minutes.
pause
