Set-Location "F:\Machine_Learning\paperforge-web"
git remote set-url origin https://github.com/Gubs2709/paperforge-web.git
git remote -v
git branch
git add -A
git status
git commit -m "docs: update GitHub username to Gubs2709; add deployment files"
git branch -m master main 2>$null
git push -u origin main 2>&1
Write-Host "EXIT_CODE: $LASTEXITCODE"
