#Requires -Version 5.1
<#
.SYNOPSIS
  cli server 一键启动脚本。

.DESCRIPTION
  自动挑一个空闲端口启动 broker，打印三个 token 和访问地址。
  如果已经有 cli server 在跑，会先问你要不要停掉重开。

.PARAMETER Port
  指定端口。启动时该端口必须空闲；配合 -Stop 使用时只停该端口上的实例。

.PARAMETER Restart
  不询问，直接停掉已有实例再启动。

.PARAMETER Keep
  不询问，保留已有实例，只显示访问信息。

.PARAMETER Stop
  只停止实例，不启动。

.PARAMETER Status
  只查看状态，不做任何改动。

.PARAMETER Foreground
  前台运行，日志直接打在终端，Ctrl+C 停止。

.PARAMETER Force
  忽略"已有实例"检查，另起一份（调试用，不会改配置文件里的端口）。

.PARAMETER Build
  启动前强制重新构建。

.PARAMETER Open
  启动成功后打开浏览器。

.PARAMETER NoClipboard
  不把 operator token 复制到剪贴板。

.EXAMPLE
  .\run.cmd

.EXAMPLE
  .\scripts\run.ps1 -Restart

.EXAMPLE
  .\scripts\run.ps1 -Status

.EXAMPLE
  .\scripts\run.ps1 -Stop
#>
[CmdletBinding()]
param(
  [int]$Port = 0,
  [string]$Bind = '',
  [switch]$Restart,
  [switch]$Keep,
  [switch]$Stop,
  [switch]$Status,
  [switch]$Foreground,
  [switch]$Force,
  [switch]$Build,
  [switch]$Open,
  [switch]$NoClipboard
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$ScriptDir  = $PSScriptRoot
$Root       = Split-Path -Parent $ScriptDir
$Entry      = Join-Path $Root 'dist\index.js'
$ConfigPath = Join-Path $env:USERPROFILE '.ttyhub\config.json'
$StateDir   = Join-Path $Root '.ttyhub'
$LogDir     = Join-Path $StateDir 'logs'
$StatePath  = Join-Path $StateDir 'run-state.json'

$script:ConfigPort = 8848
$script:ConfigBind = '0.0.0.0'

# ---------- 基础工具 ----------

function Write-Section([string]$text) {
  Write-Host ''
  Write-Host $text -ForegroundColor DarkGray
}

function Fail([string]$msg) {
  Write-Host ''
  Write-Host "错误：$msg" -ForegroundColor Red
  exit 1
}

function Get-NodePath {
  # 预编译发布包自带 runtime\node.exe 时优先使用；源码工作区没有该目录，仍走系统 Node.js 24+。
  $bundled = Join-Path $Root 'runtime\node.exe'
  if (Test-Path -LiteralPath $bundled) { return $bundled }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { Fail '找不到 node，请先安装 Node.js 24+ 并加进 PATH' }
  return $cmd.Source
}

function Read-Config {
  if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
  try { return (Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function Get-Tokens {
  $c = Read-Config
  if ($c -and $c.tokens -and $c.tokens.operator) {
    return [pscustomobject]@{
      operator = [string]$c.tokens.operator
      agent    = [string]$c.tokens.agent
      viewer   = [string]$c.tokens.viewer
    }
  }
  return $null
}

function Test-PortFree([int]$p) {
  $l = $null
  try {
    $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $p)
    $l.ExclusiveAddressUse = $true
    $l.Start()
    $l.Stop()
    return $true
  } catch {
    if ($l) { try { $l.Stop() } catch { } }
    return $false
  }
}

function Get-OwnerPid([int]$p) {
  try {
    $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction Stop | Select-Object -First 1
    if ($c -and $c.OwningProcess) { return [int]$c.OwningProcess }
  } catch { }
  try {
    $re = '^\s*TCP\s+\S+:' + $p + '\s+\S+\s+LISTENING\s+(\d+)\s*$'
    foreach ($line in (netstat -ano -p TCP)) {
      if ($line -match $re) { return [int]$Matches[1] }
    }
  } catch { }
  return 0
}

function Test-Health([int]$p) {
  try {
    $r = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/v1/health" -f $p) -TimeoutSec 2 -ErrorAction Stop
    if ($r.app -eq 'ttyhub') { return $r }
  } catch { }
  return $null
}

function Get-PortFromCommandLine([string]$cl) {
  if ($cl -match '(?:-p|--port)\s+"?(\d+)') { return [int]$Matches[1] }
  return 0
}

# 进程实际监听的端口才是权威值，命令行里不一定写了 -p
function Get-ListenPort([int]$procId) {
  try {
    $c = Get-NetTCPConnection -OwningProcess $procId -State Listen -ErrorAction Stop |
      Sort-Object LocalPort | Select-Object -First 1
    if ($c) { return [int]$c.LocalPort }
  } catch { }
  return 0
}

function Get-InstancePort([int]$procId, [string]$cl) {
  $lp = Get-ListenPort $procId
  if ($lp -gt 0) { return $lp }
  $cp = Get-PortFromCommandLine $cl
  if ($cp -gt 0) { return $cp }
  return $script:ConfigPort
}

function Get-LanIp {
  $private = '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)'
  # 优先默认路由那张网卡上的内网地址，跳过 VPN/TUN 的 198.18.x
  try {
    $routes = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object RouteMetric
    foreach ($r in $routes) {
      $addr = Get-NetIPAddress -InterfaceIndex $r.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -match $private } |
        Select-Object -First 1
      if ($addr) { return $addr.IPAddress }
    }
  } catch { }
  # 兜底：UDP 探测出口地址
  try {
    $s = [System.Net.Sockets.Socket]::new([System.Net.Sockets.AddressFamily]::InterNetwork, [System.Net.Sockets.SocketType]::Dgram, [System.Net.Sockets.ProtocolType]::Udp)
    try {
      $s.Connect('8.8.8.8', 80)
      $ip = $s.LocalEndPoint.Address.ToString()
      if ($ip -match $private) { return $ip }
    } finally { $s.Close() }
  } catch { }
  return $null
}

# ---------- 实例发现 ----------

function Get-RunningInstances {
  $found = @()

  # 1) 命令行里带本项目 dist\index.js 且子命令为 serve 的进程
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop
    foreach ($p in $procs) {
      $cl = [string]$p.CommandLine
      if (-not $cl) { continue }
      $norm = $cl -replace '/', '\'
      if ($norm -notmatch [regex]::Escape($Entry)) { continue }
      if ($norm -notmatch '(^|\s)serve(\s|$)') { continue }

      $port = Get-InstancePort ([int]$p.ProcessId) $cl
      $h = Test-Health $port
      $sessions = $null
      if ($h) { $sessions = [int]$h.sessions }
      $found += [pscustomobject]@{
        Pid      = [int]$p.ProcessId
        Port     = $port
        Healthy  = ($null -ne $h)
        Sessions = $sessions
      }
    }
  } catch { }

  # 2) 兜底：配置文件端口 / 默认端口是否已有 cli server 响应
  $candidates = @($script:ConfigPort, 8848) | Select-Object -Unique
  foreach ($port in $candidates) {
    if ($found | Where-Object { $_.Port -eq $port }) { continue }
    $h = Test-Health $port
    if ($h) {
      $found += [pscustomobject]@{
        Pid      = (Get-OwnerPid $port)
        Port     = $port
        Healthy  = $true
        Sessions = [int]$h.sessions
      }
    }
  }

  return @($found | Sort-Object Port)
}

function Stop-Instance($inst) {
  if (-not $inst -or $inst.Pid -le 0) {
    Write-Host ("  端口 {0}：找不到进程号，跳过" -f $inst.Port) -ForegroundColor Yellow
    return $false
  }
  Write-Host ("  停止 PID {0}（端口 {1}）..." -f $inst.Pid, $inst.Port) -NoNewline
  try {
    Stop-Process -Id $inst.Pid -Force -ErrorAction Stop
  } catch {
    Write-Host ' 失败' -ForegroundColor Red
    Write-Host ("    {0}" -f $_.Exception.Message) -ForegroundColor DarkGray
    return $false
  }
  for ($i = 0; $i -lt 60; $i++) {
    if (Test-PortFree $inst.Port) { Write-Host ' 已停止' -ForegroundColor Green; return $true }
    Start-Sleep -Milliseconds 100
  }
  Write-Host ' 进程已结束，但端口仍被占用' -ForegroundColor Yellow
  return $true
}

function Remove-StateIfPid($pidList) {
  if (-not (Test-Path -LiteralPath $StatePath)) { return }
  try {
    $st = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pidList -contains [int]$st.pid) { Remove-Item -LiteralPath $StatePath -Force -ErrorAction SilentlyContinue }
  } catch {
    Remove-Item -LiteralPath $StatePath -Force -ErrorAction SilentlyContinue
  }
}

# ---------- 展示 ----------

function Show-Access([int]$port, [string]$bindAddr, $tokens, [string]$logPath) {
  $lan = Get-LanIp
  Write-Host ''
  Write-Host ('  cli server 运行中（端口 {0}）' -f $port) -ForegroundColor Green
  Write-Host ''
  Write-Host '  访问地址'
  Write-Host ('    本机    http://127.0.0.1:{0}' -f $port)
  if ($bindAddr -eq '0.0.0.0' -and $lan) {
    Write-Host ('    局域网  http://{0}:{1}' -f $lan, $port)
  }
  if ($tokens) {
    Write-Host ''
    Write-Host '  Token（网页登录框填 operator 那一行）'
    Write-Host ('    operator  {0}' -f $tokens.operator) -ForegroundColor Cyan
    Write-Host ('    agent     {0}' -f $tokens.agent)
    Write-Host ('    viewer    {0}' -f $tokens.viewer)
  }
  if ($logPath) {
    Write-Host ''
    Write-Host ('  日志  {0}' -f $logPath) -ForegroundColor DarkGray
  }
}

function Copy-OperatorToken($tokens) {
  if ($NoClipboard -or -not $tokens) { return }
  try {
    Set-Clipboard -Value $tokens.operator
    Write-Host ''
    Write-Host '  operator token 已复制到剪贴板，直接粘到网页登录框即可' -ForegroundColor DarkGray
  } catch { }
}

# ---------- 主流程 ----------

if ($Restart -and $Keep) { Fail '-Restart 和 -Keep 不能同时用' }

$node = Get-NodePath

$cfg = Read-Config
if ($cfg) {
  if ($cfg.port) { $script:ConfigPort = [int]$cfg.port }
  if ($cfg.bind) { $script:ConfigBind = [string]$cfg.bind }
}
$bindAddr = if ($Bind) { $Bind } else { $script:ConfigBind }

$interactive = $true
try { $interactive = -not [Console]::IsInputRedirected } catch { $interactive = $false }

# 1) 只查状态
if ($Status) {
  $instances = @(Get-RunningInstances)
  if ($instances.Count -eq 0) {
    Write-Host '当前没有 cli server 在运行' -ForegroundColor Yellow
    exit 0
  }
  Write-Host '运行中的 cli server：' -ForegroundColor Green
  foreach ($i in $instances) {
    $sess = if ($null -ne $i.Sessions) { "$($i.Sessions) 个会话" } else { '健康检查无响应' }
    Write-Host ('  PID {0,-7} 端口 {1,-6} {2}' -f $i.Pid, $i.Port, $sess)
  }
  Show-Access $instances[0].Port $bindAddr (Get-Tokens) $null
  exit 0
}

# 2) 只停止
if ($Stop) {
  $targets = @(Get-RunningInstances)
  if ($Port -gt 0) { $targets = @($targets | Where-Object { $_.Port -eq $Port }) }
  if ($targets.Count -eq 0) {
    Write-Host '没有找到要停止的 cli server 实例' -ForegroundColor Yellow
    exit 0
  }
  $stoppedPids = @()
  foreach ($t in $targets) {
    if (Stop-Instance $t) { $stoppedPids += $t.Pid }
  }
  Remove-StateIfPid $stoppedPids
  exit 0
}

# 3) 构建检查
if ($Build -or -not (Test-Path -LiteralPath $Entry)) {
  Write-Host '构建 dist ...' -ForegroundColor Yellow
  Push-Location -LiteralPath $Root
  try {
    & npm run build
    if ($LASTEXITCODE -ne 0) { Fail 'npm run build 失败' }
  } finally { Pop-Location }
  if (-not (Test-Path -LiteralPath $Entry)) { Fail '构建完毕仍找不到 dist\index.js' }
}

# 4) 处理已有实例
$instances = @(Get-RunningInstances)
if ($Port -gt 0) { $instances = @($instances | Where-Object { $_.Port -eq $Port }) }
if ($instances.Count -gt 0 -and -not $Force) {
  $total = 0
  foreach ($i in $instances) { if ($null -ne $i.Sessions) { $total += $i.Sessions } }

  Write-Host ''
  Write-Host '检测到 cli server 已经在运行：' -ForegroundColor Yellow
  foreach ($i in $instances) {
    $sess = if ($null -ne $i.Sessions) { "$($i.Sessions) 个会话" } else { '健康检查无响应' }
    Write-Host ('  PID {0,-7} 端口 {1,-6} {2}' -f $i.Pid, $i.Port, $sess)
  }

  $choice = ''
  if ($Restart) {
    $choice = 'S'
  } elseif ($Keep) {
    $choice = 'K'
  } elseif (-not $interactive) {
    $choice = 'K'
    Write-Host '  （非交互环境，默认保留现有实例；要重启请加 -Restart）' -ForegroundColor DarkGray
  } else {
    Write-Host ''
    Write-Host '  [S] 停止并重新启动（上面这些会话会全部断开）'
    Write-Host '  [K] 保留现有实例，只显示访问信息'
    Write-Host '  [Q] 退出'
    $ans = Read-Host '  选择（默认 S）'
    if ([string]::IsNullOrWhiteSpace($ans)) { $choice = 'S' }
    else { $choice = $ans.Trim().Substring(0, 1).ToUpper() }
  }

  switch ($choice) {
    'K' {
      Show-Access $instances[0].Port $bindAddr (Get-Tokens) $null
      Copy-OperatorToken (Get-Tokens)
      if ($Open) { Start-Process ("http://127.0.0.1:{0}" -f $instances[0].Port) }
      exit 0
    }
    'Q' { exit 0 }
    'S' {
      if ($total -gt 0) {
        Write-Host ''
        Write-Host ("  即将断开 {0} 个会话" -f $total) -ForegroundColor Yellow
      }
      $stoppedPids = @()
      foreach ($i in $instances) { if (Stop-Instance $i) { $stoppedPids += $i.Pid } }
      Remove-StateIfPid $stoppedPids
    }
    default { Fail ("看不懂的选择：{0}（只接受 S / K / Q）" -f $choice) }
  }
}

# 5) 挑端口
$preferred = if ($Port -gt 0) { $Port } else { $script:ConfigPort }
$chosen = 0

if ($Port -gt 0) {
  if (-not (Test-PortFree $Port)) { Fail ("端口 {0} 已被占用（PID {1}）" -f $Port, (Get-OwnerPid $Port)) }
  $chosen = $Port
} elseif (Test-PortFree $preferred) {
  $chosen = $preferred
} else {
  $upper = [Math]::Min($preferred + 50, 65535)
  for ($p = $preferred + 1; $p -le $upper; $p++) {
    if (Test-PortFree $p) { $chosen = $p; break }
  }
  if ($chosen -eq 0) { Fail ("从 {0} 起的 50 个端口都被占用了，用 -Port 手动指定一个空闲端口" -f $preferred) }
  Write-Host ''
  Write-Host ("  端口 {0} 被占用（PID {1}），改用 {2}" -f $preferred, (Get-OwnerPid $preferred), $chosen) -ForegroundColor Yellow
}

# 6) 端口和配置不一致时写回配置，保证 CLI 子命令还能连上
#    有别的实例占着另一个端口就不写，否则会把 CLI 指到别处
$others = @()
try { $others = @(Get-RunningInstances | Where-Object { $_.Port -ne $chosen }) } catch { }

if ($others.Count -gt 0 -and $chosen -ne $script:ConfigPort) {
  Write-Host ("  另有实例在端口 {0}，config.json 里的端口保持不变；要连它请加 --url" -f $others[0].Port) -ForegroundColor DarkGray
} elseif (-not $Force -and $chosen -ne $script:ConfigPort -and (Test-Path -LiteralPath $ConfigPath)) {
  try {
    & $node -e "const fs=require('fs');const p=process.argv[1];const c=JSON.parse(fs.readFileSync(p,'utf8'));c.port=Number(process.argv[2]);fs.writeFileSync(p,JSON.stringify(c,null,2));" $ConfigPath $chosen
    if ($LASTEXITCODE -eq 0) {
      Write-Host ("  已把端口 {0} 写进 config.json，CLI 命令会自动连这个端口" -f $chosen) -ForegroundColor DarkGray
      $script:ConfigPort = $chosen
    }
  } catch { }
}

# 7) 启动
Write-Host ''
Write-Host ("启动 cli server：端口 {0}，监听 {1}" -f $chosen, $bindAddr) -ForegroundColor Cyan

if ($Foreground) {
  Write-Host '  前台运行，Ctrl+C 停止' -ForegroundColor DarkGray
  Push-Location -LiteralPath $Root
  try {
    & $node $Entry serve -p $chosen -b $bindAddr
  } finally { Pop-Location }
  exit $LASTEXITCODE
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
$outLog = Join-Path $LogDir "serve-$chosen-$stamp.log"
$errLog = Join-Path $LogDir "serve-$chosen-$stamp.err.log"

$argLine = '"{0}" serve -p {1} -b {2}' -f $Entry, $chosen, $bindAddr
$proc = Start-Process -FilePath $node -ArgumentList $argLine -WorkingDirectory $Root `
  -RedirectStandardOutput $outLog -RedirectStandardError $errLog `
  -PassThru -WindowStyle Hidden

$ok = $false
for ($i = 0; $i -lt 120; $i++) {
  Start-Sleep -Milliseconds 150
  if ($proc.HasExited) { break }
  if (Test-Health $chosen) { $ok = $true; break }
}

if (-not $ok) {
  Write-Host ''
  if ($proc.HasExited) {
    Write-Host ("  node 进程已退出（退出码 {0}）" -f $proc.ExitCode) -ForegroundColor Red
  } else {
    Write-Host '  等了 18 秒健康检查还是没起来' -ForegroundColor Red
  }
  if (Test-Path -LiteralPath $errLog) {
    $tail = (Get-Content -LiteralPath $errLog -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
    if ($tail) { Write-Host $tail -ForegroundColor DarkGray }
  }
  try { if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } } catch { }
  exit 1
}

$tokens = Get-Tokens

[pscustomobject]@{
  pid       = $proc.Id
  port      = $chosen
  bind      = $bindAddr
  startedAt = (Get-Date).ToString('s')
  log       = $outLog
  errLog    = $errLog
} | ConvertTo-Json | Set-Content -LiteralPath $StatePath -Encoding UTF8

Show-Access $chosen $bindAddr $tokens $outLog
Write-Host ''
Write-Host ('  PID   {0}' -f $proc.Id) -ForegroundColor DarkGray
Write-Host '  停止  .\run.cmd -Stop' -ForegroundColor DarkGray
Copy-OperatorToken $tokens

if ($Open) { Start-Process ("http://127.0.0.1:{0}" -f $chosen) }
