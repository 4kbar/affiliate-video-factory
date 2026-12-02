$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$venvPython = Join-Path $projectRoot '.phase3\venv\Scripts\python.exe'
$cachePath = Join-Path $projectRoot '.phase3\pip-cache'
$lockPath = Join-Path $projectRoot 'requirements-phase3.lock'
$requirementsPath = Join-Path $projectRoot 'requirements-phase3.txt'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $venvPython), $cachePath | Out-Null
$env:PIP_CACHE_DIR = $cachePath

if (-not (Test-Path -LiteralPath $venvPython)) {
  $pythonPath = $env:PYTHON_PATH
  if (-not $pythonPath -or -not (Test-Path -LiteralPath $pythonPath)) {
    $pythonCommand = Get-Command py -ErrorAction SilentlyContinue
    if ($pythonCommand) {
      & $pythonCommand.Source -3.12 -m venv (Join-Path $projectRoot '.phase3\venv')
    } else {
      $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
      if ($pythonCommand) {
        & $pythonCommand.Source -m venv (Join-Path $projectRoot '.phase3\venv')
      } else {
        $pythonPath = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'
        if (-not (Test-Path -LiteralPath $pythonPath)) { throw 'Install Python 3.12 or set PYTHON_PATH before setup.' }
        & $pythonPath -m venv (Join-Path $projectRoot '.phase3\venv')
      }
    }
  } else {
    & $pythonPath -m venv (Join-Path $projectRoot '.phase3\venv')
  }
}

if (-not (Test-Path -LiteralPath $venvPython)) { throw 'Could not create the Phase 3 Python environment.' }
if (Test-Path -LiteralPath $lockPath) { $requirementsPath = $lockPath }
& $venvPython -m pip install --disable-pip-version-check -r $requirementsPath
if ($LASTEXITCODE -ne 0) { throw 'Could not install the local transcription dependencies.' }
if (-not (Test-Path -LiteralPath $lockPath)) {
  & $venvPython -m pip freeze | Set-Content -Encoding ascii $lockPath
}
Write-Output 'Local Phase 3 transcription dependencies installed.'
