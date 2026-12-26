# run4.ps1 [checkers|probes|gates|tests|all]: Chromium 160 against stock 160 on the signed-in desktop of the GPU machine
param($what='all')
. C:\gputest\vars4.ps1
$r='C:\gputest'; $ErrorActionPreference='Continue'; $ProgressPreference='SilentlyContinue'
$env:GOOGLE_API_KEY='no'; $env:GOOGLE_DEFAULT_CLIENT_ID='no'; $env:GOOGLE_DEFAULT_CLIENT_SECRET='no'
$bun=(Get-ChildItem "$r\bun" -Recurse -Filter bun.exe)[0].FullName; $node=if(Test-Path "$r\node\node.exe"){"$r\node"}else{(Get-ChildItem "$r\node22" -Recurse -Filter node.exe)[0].DirectoryName}
$app=(Get-ChildItem "$r\app160-$N" -Directory)[0].FullName; $repo=(Get-ChildItem "$r\repo160-$N" -Directory)[0].FullName
$eng=(Get-ChildItem "$r\e160-$N" -Recurse -Filter chrome.exe)[0].DirectoryName; $cft=(Get-ChildItem "$r\cft160" -Recurse -Filter chrome.exe)[0].FullName
$env:CHROME_BIN="$r\c160\Chrome-bin\chrome.exe"; $env:PATH="$node;$(Split-Path $bun);$env:PATH"
$ai=@('--enable-features=CertificateTransparencyAskBeforeEnabling,OnDeviceAiDefaultEnabled,OnDeviceModelPerformanceParams:compatible_on_device_performance_classes/none','--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials,OnDeviceModelCpuBackend')
if($what -in 'checkers','all'){                       # alone on the desktop: it uses the keyboard and the mouse
 $env:CR="$eng\chrome.exe"; $env:FF=(Get-ChildItem "$r\ff-$FFTAG" -Recurse -Filter aliasmode.exe)[0].FullName; $env:SC=$env:CHROME_BIN; $env:SF="$r\sf-$FFV\core\firefox.exe"
 $env:SOFT=if((Get-CimInstance Win32_VideoController | % Name) -match 'NVIDIA|AMD|Radeon|Intel'){''}else{'1'}
 Set-Location $app; & $bun "$r\look\jobs.ts" ($app -replace '\\','/') "$r\out\jobs.json"; & "$r\py\python.exe" "$r\look\checkers.py" "$r\out\jobs.json" "$r\out\look" 3
}
if($what -in 'probes','all'){
 $w=foreach($l in 'lane1','lane2','lane3'){ Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File C:\gputest\run4.ps1 $l" -RedirectStandardOutput "$r\out\$l.txt" }
 $w | Wait-Process -Timeout 600; Get-Content "$r\out\lane1.txt","$r\out\lane2.txt","$r\out\lane3.txt"
}
if($what -in 'lane1','lane2'){
 $o="$r\out\pr160"; New-Item -ItemType Directory -Force $o | Out-Null; $env:ONCE='1'; $env:SANDBOX='1'
 $who=if($what -eq 'lane1'){ [ordered]@{ stock=@($cft); win=@("$eng\chrome.exe",'--fingerprint=4242','--fingerprint-platform=windows')+$ai } } else { [ordered]@{ host=@("$eng\chrome.exe",'--fingerprint=4242','--fingerprint-platform=windows','--fingerprint-gpu-host','--fingerprint-noise=2,fonts=0')+$ai; mac=@("$eng\chrome.exe",'--fingerprint=4242','--fingerprint-platform=macos')+$ai } }
 foreach($q in 'caps','caps2','play','hlsl','shtest','nan2','relaxed','share','kmap','math','wgpu','tex','aud2'){ foreach($w in $who.Keys){ $env:PROBE="./$q.js"
  $a=@("$r\pr4\probes\p.mjs")+$who[$w]; $p=Start-Process "$node\node.exe" -WindowStyle Hidden -PassThru -ArgumentList ($a | % { '"'+$_+'"' }) -RedirectStandardOutput "$o\$w-$q.json" -RedirectStandardError "$o\$w-$q.err"
  if(!$p.WaitForExit(90000)){ & taskkill.exe /T /F /PID $p.Id | Out-Null; "timeout $w $q" } } }
 "$what done $((Get-ChildItem $o -Filter *.json | ? Length -gt 50).Count)"
}
if($what -eq 'lane3'){                                 # clocks that count from the same moment in two starts tell when the computer was started
 $o="$r\out\boot"; New-Item -ItemType Directory -Force $o,"$app\scripts\fflook" | Out-Null; $env:ONCE='1'; $env:SANDBOX='1'; $env:LATE='100000'; $env:PROBES='boot'; $env:PROBE='./boot.js'
 Copy-Item "$r\look\fflook.ts","$r\pr4\probes\boot.js" "$app\scripts\fflook\"; $ff=(Get-ChildItem "$r\ff-$FFTAG" -Recurse -Filter aliasmode.exe)[0].FullName
 $env:MOREPREFS='["\"media.autoplay.default\", 0","\"media.autoplay.blocking_policy\", 0","\"media.navigator.streams.fake\", true","\"media.navigator.permission.disabled\", true","\"dom.webgpu.enabled\", true"]'
 $m=@('--autoplay-policy=no-user-gesture-required','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'); if(!((Get-CimInstance Win32_VideoController | % Name) -match 'NVIDIA|AMD|Radeon|Intel')){ $m+='--enable-unsafe-webgpu','--ignore-gpu-blocklist' }
 $who=[ordered]@{ stock=@($cft,'--disable-field-trial-config')+$m; windows=@("$eng\chrome.exe",'--fingerprint=4242','--fingerprint-platform=windows')+$ai+$m }
 foreach($i in 1,2){ foreach($w in $who.Keys){
  $c=Start-Process "$node\node.exe" -WindowStyle Hidden -PassThru -ArgumentList (@("$r\pr4\probes\p.mjs")+$who[$w] | % { '"'+$_+'"' }) -RedirectStandardOutput "$o\chromium-$w-$i.json" -RedirectStandardError "$o\chromium-$w-$i.err"
  if(!$c.WaitForExit(90000)){ & taskkill.exe /T /F /PID $c.Id | Out-Null; "timeout chromium $w" }
  $x=if($w -eq 'stock'){"$r\sf-$FFV\core\firefox.exe"}else{$ff}; $c=Start-Process $bun -WorkingDirectory $app -WindowStyle Hidden -PassThru -ArgumentList "scripts/fflook/fflook.ts `"$o\firefox-$w-$i.json`" `"$x`" $w" -RedirectStandardOutput "$o\firefox-$w-$i.log" -RedirectStandardError "$o\firefox-$w-$i.err"
  if(!$c.WaitForExit(120000)){ & taskkill.exe /T /F /PID $c.Id | Out-Null; "timeout firefox $w" } } }
 "the computer was started at $((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('MM-dd HH:mm:ss.fff'))"
 & "$r\py\python.exe" "$r\look\two.py" $o; & "$r\py\python.exe" "$r\look\cardclock.py" $o
}
if($what -in 'gates','all'){ $env:FIREFOX_BIN="$r\sf-$FFV\core\firefox.exe"; $ffd=(Get-ChildItem "$r\ff-$FFTAG" -Recurse -Filter aliasmode.exe)[0].DirectoryName
 $tz=(Get-TimeZone).Id; Set-TimeZone -Id 'Central Standard Time'   # the zone that the gates' profiles claim, so stock shows it too
 Set-Location $app; & $bun scripts/gates/gates.mjs "chromium:$eng,firefox:$ffd" windows --only p,a,b --site "$r\site4" --out "$r\out\g160" --runtimes "$r\rt160" *> "$r\out\g160.txt"; "gates exit $LASTEXITCODE"; Set-TimeZone -Id $tz }
if($what -in 'tests','all'){
 $env:PYTHONPATH="$repo\python"; Set-Location "$repo\tests"
 $parts=@('test_profile.py test_browser_answers.py','test_webgl_geometry.py test_webgpu_vertices.py','test_stock_parity.py test_claims_hold.py test_call_codecs.py','test_gpu_catalogue.py test_host_mode.py test_second_display.py test_letters.py','test_media_devices.py test_window_badge.py','test_readback.py test_windows_fonts.py test_claimed_system.py','test_webgpu_textures.py test_texture_formats.py test_answers_per_system.py')
 $n=0; $p=foreach($f in $parts){ $n++; $f=($f.Split(' ') | ? { Test-Path $_ }) -join ' '; Start-Process "$r\py\python.exe" -WindowStyle Hidden -PassThru -ArgumentList "-m pytest -q --tb=short -rf -p no:cacheprovider --modes=bare --personas=windows --binary `"$eng\chrome.exe`" $f" -RedirectStandardOutput "$r\out\t160-$n.txt" -RedirectStandardError "$r\out\t160-$n.err"; if($n % 3 -eq 0){ Start-Sleep 60 } }
 $p | Wait-Process -Timeout 900 -ErrorAction SilentlyContinue
 Get-ChildItem "$r\out\t160-*.txt" | % { "$($_.Name): $((Get-Content $_)[-1])"; Get-Content $_ | Select-String '^FAILED' | % { "  $_".Substring(0,[Math]::Min(200,"  $_".Length)) } }
}
