# ============================================================
#  聆音club拆书籍大包工具 · 启动器（Windows PowerShell）
#
#  默认用 Windows 自带的 PowerShell 起本地服务，**不需要安装 Python / Node**，
#  分享给别人时整个文件夹压包发过去、双击启动脚本即可。
#
#  依次尝试：
#    1. Windows 自带 PowerShell 服务（server.ps1，零依赖）
#    2. Python 3（装了就顺手用，起不来时兜底）
#    3. Node.js
#    4. 都不行 → 退回本地文件方式（仅豆瓣抓取 / 图床转存不可用）
#
#  这个脚本由「启动-聆音club拆书籍大包工具.bat」调用，
#  不直接双击 .ps1（双击只会打开记事本）。
# ============================================================

param(
    [switch]$ForceStatic,      # 仅供测试：强制走「没有运行时」的分支
    [string]$Runtime = 'auto'  # auto / ps / py / node，一般不用改
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $root

function Say($text) { Write-Host $text }
function Blank { Write-Host '' }

# 控制台窗口标题（这个脚本是 ASCII 的 .bat 调起来的，标题在这里设）
try { $Host.UI.RawUI.WindowTitle = '聆音club拆书籍大包工具' } catch { }

# ---------------- 1) Windows 自带 PowerShell 服务 ----------------
if (-not $ForceStatic -and ($Runtime -eq 'auto' -or $Runtime -eq 'ps')) {
    Say '正在启动本地服务（用 Windows 自带的 PowerShell，不需要安装任何东西）...'
    Blank
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'server.ps1') -Open
    # server.ps1 只在「端口都监听不了」时以 2 退出，其余（正常关闭/已在运行）都算成功
    if ($LASTEXITCODE -ne 2) { exit }
    Blank
    Say '  PowerShell 方式没起来，继续找 Python / Node...'
    Blank
}

# ---------------- 2) Python 3 ----------------
$pyExe = $null
$pyPre = @()

if (-not $ForceStatic -and ($Runtime -eq 'auto' -or $Runtime -eq 'py')) {
    foreach ($name in @('py', 'python', 'python3')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        try {
            $out = & $name -c "import sys;print(sys.version_info[0])" 2>$null
            if ("$out".Trim() -eq '3') {
                $pyExe = $name
                if ($name -eq 'py') { $pyPre = @('-3') }
                break
            }
        } catch { }
    }
}

if ($pyExe) {
    Say '使用 Python 启动本地服务（豆瓣抓取 + 图床转存已启用）...'
    Blank
    $pyArgs = @()
    $pyArgs += $pyPre
    $pyArgs += @((Join-Path $root 'server.py'), '--open')
    & $pyExe @pyArgs
    exit
}

# ---------------- 3) Node.js ----------------
$nodeExe = $null

if (-not $ForceStatic -and ($Runtime -eq 'auto' -or $Runtime -eq 'node')) {
    $nc = Get-Command node -ErrorAction SilentlyContinue
    if ($nc) { $nodeExe = $nc.Source }

    if (-not $nodeExe) {
        $cands = @()
        if ($env:ProgramFiles) { $cands += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
        if (${env:ProgramFiles(x86)}) { $cands += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
        if ($env:LOCALAPPDATA) { $cands += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
        if ($env:APPDATA) { $cands += (Join-Path $env:APPDATA 'nvm\node.exe') }
        $cands += 'C:\app\node\node.exe'
        foreach ($p in $cands) {
            if ($p -and (Test-Path -LiteralPath $p)) { $nodeExe = $p; break }
        }
    }

    if (-not $nodeExe) {
        $wd = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
        if (Test-Path -LiteralPath $wd) {
            $hit = Get-ChildItem -LiteralPath $wd -Directory -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'node.exe' } |
                Where-Object { Test-Path -LiteralPath $_ } |
                Select-Object -First 1
            if ($hit) { $nodeExe = $hit }
        }
    }
}

if ($nodeExe) {
    Say '使用 Node.js 启动本地服务（豆瓣抓取 + 图床转存已启用）...'
    Blank
    & $nodeExe (Join-Path $root 'server.js') --open
    exit
}

# ---------------- 4) 都没起来：本地文件方式 ----------------
Blank
Say '  没能启动本地服务'
Say '  ------------------------------------------------------'
Say '  现在按「本地文件方式」打开：拆包、生成种子、写简介、生成转载链接都正常，'
Say '  只有「豆瓣抓取」和「封面转存到图床」暂时不可用'
Say '  （豆瓣那边可以手动复制 PT-Gen 文本，粘贴到抽屉的输入框里，效果一样）。'
Blank
Say '  正常情况不会走到这里：Windows 10/11 自带 PowerShell 就能起服务。'
Say '  如果这台电脑连 PowerShell 服务也被拦了（安全软件/组策略），可以把下面两个报错信息发出来：'
Say '    · 先在这个窗口运行： powershell -ExecutionPolicy Bypass -File server.ps1'
Say '    · 常见的还有：装一个 Python 3 或 Node.js 后重新双击启动脚本'
Blank

Start-Process -FilePath (Join-Path $root 'index.html') -ErrorAction SilentlyContinue
Say '  浏览器已打开。这个窗口可以关掉（按任意键退出）。'
$null = Read-Host
exit
