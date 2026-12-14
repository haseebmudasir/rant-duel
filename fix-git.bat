@echo off
REM One-time fix: links this folder to your real GitHub repo and pushes the latest changes.
cd /d "%~dp0"
echo.
set /p GHUSER=Type your GitHub username and press Enter: 
if "%GHUSER%"=="" (echo No username entered. & pause & exit /b 1)

git remote set-url origin https://github.com/%GHUSER%/rant-duel.git
echo Fetching your repo from GitHub...
git fetch origin || (echo. & echo Could not reach github.com/%GHUSER%/rant-duel - check the username and that the repo exists. & pause & exit /b 1)

REM Point this folder at GitHub's history without touching your files
git reset origin/main
git branch -M main
git branch --set-upstream-to=origin/main main

REM Keep the deploy workflow Azure added on GitHub (it isn't in this folder yet)
git checkout origin/main -- .github

git add -A
git commit -m "New round 2, simpler scoring, 3-minute rants, deploy script"
git push
echo.
echo Done! Check the Actions tab on GitHub. From now on just double-click deploy.bat.
pause
