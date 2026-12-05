$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$r=$PSScriptRoot
if(!(Test-Path "$r/build.exit") -or (Get-Content "$r/build.exit" -Raw).Trim() -ne '0'){throw 'Build has not passed'}
$raw=Get-Content "$r/result.json" -Raw
$m=[regex]::Match($raw,'(?ms)^\s*\{\s*"revision"\s*:.*?^\}')
if(!$m.Success){throw 'Build outcome missing'}
$o=$m.Value|ConvertFrom-Json
if($o.revision -ne '4ec86ba612b15683f8396c4c017364706cfdc1a6' -or $o.version -ne '0.1.0-rc68' -or $o.platform -ne 'windows/x64' -or $o.cli_installer){throw 'Build identity or scope differs'}
$stage="$r/source/edge/target/onex-windows/inputs"
$rel="$r/source/edge/target/onex-windows/x86_64-pc-windows-msvc/release"
if(Get-ChildItem -LiteralPath $rel -Filter 'OneX-CLI-*.ps1' -File){throw 'Unexpected CLI installer'}
$extract="$r/inspect-nsis"
[IO.Directory]::CreateDirectory($extract)|Out-Null
& "$stage/7zip/7z.exe" x -y -bd "-o$extract" $o.installer onex-desktop.exe onex.exe onexd.exe 'onex-tools/7zip/7z.exe' 'onex-tools/7zip/7z.dll'|Out-Null
if($LASTEXITCODE -ne 0){throw 'Installer extraction check failed'}
$paths=@('onex-desktop','onex','onexd')
$items=@()
foreach($name in $paths){
 $p="$rel/$name.exe"
 $digest=(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()
 $files=@(Get-ChildItem -LiteralPath $extract -Recurse -File -Filter "$name.exe")
 if($files.Count -ne 1 -or ($name -ne 'onex-desktop' -and (Get-FileHash -LiteralPath $files[0].FullName -Algorithm SHA256).Hash -ne $digest)){throw "Installer payload differs: $name"}
 $items+=@{name=$name;sha256=$digest;size=(Get-Item -LiteralPath $p).Length}
}
$py=(Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
& $py -B -c "import base64;exec(base64.b64decode('aW1wb3J0IHN5cyxwYXRobGliOyBhLGI9W3BhdGhsaWIuUGF0aChwKS5yZWFkX2J5dGVzKCkgZm9yIHAgaW4gc3lzLmFyZ3ZbMTpdXTsgbT1iIl9fVEFVUklfQlVORExFX1RZUEVfVkFSX1VOSyI7IGFzc2VydCBhPT1iIG9yIChhLmNvdW50KG0pPT0xIGFuZCBiPT1hLnJlcGxhY2UobSxiIl9fVEFVUklfQlVORExFX1RZUEVfVkFSX05TUyIsMSkp'))" "$rel/onex-desktop.exe" "$extract/onex-desktop.exe"
if($LASTEXITCODE -ne 0){throw 'Unknown NSIS Desktop binary difference'}
foreach($helper in @('7z.exe','7z.dll')){
 $p=Join-Path $extract "onex-tools/7zip/$helper"
 if((Get-FileHash -LiteralPath $p).Hash -ne (Get-FileHash -LiteralPath (Join-Path $stage "7zip/$helper")).Hash){throw "Pinned extractor mismatch: $helper"}
}
$env:ONEX_HOME="$r/version-probe"
foreach($name in @('onex','onexd')){
 $p=Start-Process -FilePath "$rel/$name.exe" -ArgumentList '--version' -Wait -PassThru -NoNewWindow -RedirectStandardOutput "$r/$name-version.out" -RedirectStandardError "$r/$name-version.err"
 $version=(Get-Content "$r/$name-version.out" -Raw).Trim()
 if($p.ExitCode -ne 0 -or $version -ne "$name 0.1.0-rc68"){throw "Executable version mismatch: $name"}
}
$copyInstaller="$r/rc68-installer.exe"
$copyUpdate="$r/rc68-update.onex-update"
Copy-Item -LiteralPath $o.installer -Destination $copyInstaller -Force
Copy-Item -LiteralPath $o.desktop_update -Destination $copyUpdate -Force
$ih=(Get-FileHash -Algorithm SHA256 $copyInstaller).Hash.ToLowerInvariant()
if($ih -ne $o.sha256 -or (Get-Item $copyInstaller).Length -ne $o.bytes){throw 'Installer result mismatch'}
@{version=$o.version;commit=$o.revision;members=$items;installer=@{sha256=$ih;size=$o.bytes};update=@{sha256=(Get-FileHash -Algorithm SHA256 $copyUpdate).Hash.ToLowerInvariant();size=(Get-Item $copyUpdate).Length}}|ConvertTo-Json -Depth 5 -Compress
