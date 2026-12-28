# Installs one version of the test watcher on the Windows machine and switches over to it.
# `test-watchers up --env staging` sends it through Systems Manager, after two lines that set
# $Commit and $AppUrl. It runs as LocalSystem. Each version gets a folder of its own, and only the
# last step touches the one that is running, so an install that is cut off changes nothing, and
# running it again is safe.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = 'C:\test-watcher'
# With the path, because other programs bring their own curl and tar.
$system = "$env:SystemRoot\System32"
$uvVersion = '0.8.12'
$uvHash = '3fb92ce0860db7cb094ddeeb1ac521532fdd3e61d0a130f7bbc6be54caca7c2e'

# An error of a program isn't one for PowerShell.
function Invoke-Program {
  $program, $arguments = $args
  # A single one would be text, and be passed on letter by letter.
  $arguments = @($arguments)
  & $program @arguments
  if ($LASTEXITCODE -ne 0) { throw "$program ended with code $LASTEXITCODE" }
}

try {
  # The settings hold the token, so only administrators may look.
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  Invoke-Program "$system\icacls.exe" $root /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /q | Out-Null

  # A second `up` waits here for the first.
  $lock = $null
  $deadline = (Get-Date).AddMinutes(20)
  while (-not $lock) {
    try { $lock = [IO.File]::Open("$root\install.lock", 'OpenOrCreate', 'ReadWrite', 'None') }
    catch [IO.IOException] {
      if ((Get-Date) -gt $deadline) { throw }
      Start-Sleep -Seconds 2
    }
  }

  if (-not (Test-Path "$root\uv\$uvVersion")) {
    $zip = "$root\uv.zip"
    Invoke-Program "$system\curl.exe" -fsSL --retry 3 -o $zip "https://github.com/astral-sh/uv/releases/download/$uvVersion/uv-x86_64-pc-windows-msvc.zip"
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $uvHash) { throw 'The download of uv is not the expected file' }
    Expand-Archive -Force -Path $zip -DestinationPath "$root\uv"
    New-Item -ItemType File -Force -Path "$root\uv\$uvVersion" | Out-Null
    Remove-Item $zip
  }

  # Every version but the one that runs, such as one that was cut off.
  $current = ''
  if (Test-Path "$root\current.txt") { $current = Get-Content "$root\current.txt" }
  New-Item -ItemType Directory -Force -Path "$root\versions" | Out-Null
  Get-ChildItem "$root\versions" |
    Where-Object { -not $current.StartsWith("$($_.FullName)\") } |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

  $version = "$root\versions\$($Commit.Substring(0, 12))-$(Get-Date -Format 'yyyyMMddHHmmss')"
  New-Item -ItemType Directory -Path $version | Out-Null
  Invoke-Program "$system\curl.exe" -fsSL --retry 3 -o "$version\code.tar.gz" "https://codeload.github.com/Arcadia-Science/data-hub/tar.gz/$Commit"
  Invoke-Program "$system\tar.exe" -xzf "$version\code.tar.gz" -C $version --strip-components 1

  $env:UV_PYTHON_INSTALL_DIR = "$root\python"
  $env:UV_CACHE_DIR = "$root\uv-cache"
  Invoke-Program "$root\uv\uv.exe" sync --quiet --project $version --python 3.12 --managed-python --frozen --no-dev --no-editable --package data-hub-test-watchers
  Invoke-Program "$version\.venv\Scripts\python.exe" -m test_watchers.machine switch $AppUrl
}
catch {
  # Windows lets go of the lock as this ends.
  [Console]::Error.WriteLine("$_")
  exit 1
}
