# ============================================================
#  聆音club拆书籍大包工具 · 本地服务（Windows 自带 PowerShell 版）
#
#  和 server.py / server.js 功能一致，但**不需要安装任何东西**：
#  Windows 10 / 11 自带 PowerShell 5.1（或 PowerShell 7）就能跑，
#  分享给别人时整个文件夹压包发过去，双击启动脚本即可。
#
#  1. 把工具本身用 http://127.0.0.1:8787 提供出来（避免 file:// 的限制）
#  2. /api/proxy?url=... 代抓豆瓣页面，绕开浏览器 CORS
#  3. /api/img?url=...   代取豆瓣图片（防盗链）
#  4. POST /api/lsky     代浏览器上传到兰空图床（Lsky Pro v1）
#
#  只监听 127.0.0.1；代理只放行豆瓣域名；图床请求限定公网地址。
#  正常退出码 0；起不来（端口全被占 / 系统禁止监听）时退出码 2，
#  启动器会据此回退到 Python / Node。
# ============================================================

param(
    [switch]$Open,
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $root

try { $Host.UI.RawUI.WindowTitle = '聆音club拆书籍大包工具' } catch { }

# .NET Framework 里 System.Net.Http 是独立程序集，先装进来
try { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop } catch { }

# 豆瓣 / 图床都是 TLS 1.2；100-continue 会让 multipart 上传多等一个来回
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    [Net.ServicePointManager]::Expect100Continue = $false
    [Net.ServicePointManager]::DefaultConnectionLimit = 24
} catch { }

$BasePort = if ($Port -gt 0) { $Port } else { 8787 }
$OpenFlag = $Open -or ($args -contains '--open') -or ($args -contains '-open')
$UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

function Write-Log([string]$text) {
    Write-Host $text
}

# ---------------------------------------------------------------- 请求处理（在 runspace 池里并发执行）
# 这段文本会被 AddScript 到每个请求的 runspace，所以里面不能依赖本文件的函数/变量。

$worker = @'
param($ctx, $state)

$ErrorActionPreference = 'Stop'
try { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop } catch { }

$req = $ctx.Request
$res = $ctx.Response
$path = $req.Url.AbsolutePath
$method = $req.HttpMethod

function Get-ErrText($e) {
    $x = $e
    while ($x.InnerException) { $x = $x.InnerException }
    if (-not $x.Message) { return [string]$x }
    return $x.Message
}

function Send-Raw([byte[]]$bytes, [int]$code, [string]$ctype, [string]$cache, $extra) {
    try {
        $res.StatusCode = $code
        if ($ctype) { $res.ContentType = $ctype }
        $res.Headers['Access-Control-Allow-Origin'] = '*'
        if ($cache) { $res.Headers['Cache-Control'] = $cache }
        if ($extra) { foreach ($k in @($extra.Keys)) { $res.Headers[[string]$k] = [string]$extra[$k] } }
        $res.ContentLength64 = [long]$bytes.Length
        if ($method -ne 'HEAD' -and $bytes.Length -gt 0) { $res.OutputStream.Write($bytes, 0, $bytes.Length) }
    } finally {
        try { $res.OutputStream.Close() } catch { }
    }
}

function Send-Text([string]$text, [int]$code, [string]$ctype, $extra) {
    [byte[]]$b = [Text.Encoding]::UTF8.GetBytes([string]$text)
    Send-Raw $b $code $(if ($ctype) { $ctype } else { 'text/plain; charset=utf-8' }) 'no-store' $extra
}

function Send-Json($obj, [int]$code) {
    $json = $obj | ConvertTo-Json -Depth 12 -Compress
    if ($null -eq $json) { $json = 'null' }
    Send-Text $json $code 'application/json; charset=utf-8' @{ 'Cache-Control' = 'no-store' }
}

function Get-Mime([string]$ext) {
    switch ($ext) {
        '.html' { return 'text/html; charset=utf-8' }
        '.htm' { return 'text/html; charset=utf-8' }
        '.js' { return 'text/javascript; charset=utf-8' }
        '.css' { return 'text/css; charset=utf-8' }
        '.png' { return 'image/png' }
        '.jpg' { return 'image/jpeg' }
        '.jpeg' { return 'image/jpeg' }
        '.gif' { return 'image/gif' }
        '.svg' { return 'image/svg+xml' }
        '.ico' { return 'image/x-icon' }
        '.json' { return 'application/json; charset=utf-8' }
        '.woff' { return 'font/woff' }
        '.woff2' { return 'font/woff2' }
        '.ttf' { return 'font/ttf' }
        '.map' { return 'application/json; charset=utf-8' }
        '.txt' { return 'text/plain; charset=utf-8' }
        '.pdf' { return 'application/pdf' }
        default { return 'application/octet-stream' }
    }
}

# 图床文件名：空格和 URL 里有歧义的字符换成 -，中文保留
function Get-SafeName([string]$name, [string]$fallback) {
    $s = [regex]::Replace([string]$name, '[\x00-\x1f\x7f]+', '')
    $s = $s.Trim()
    $s = [regex]::Replace($s, '[\\/:*?"<>|#%&+,;=\s]+', '-')
    $s = [regex]::Replace($s, '-{2,}', '-')
    $s = $s.Trim([char[]]@('-', '.'))
    if ($s.Length -gt 120) { $s = $s.Substring(0, 120) }
    if (-not $s) { $s = $fallback }
    return $s
}

function Get-LskyEndpoint([string]$api) {
    $s = [regex]::Replace([string]$api, '\s+', '')
    if (-not $s) { throw '图床地址为空' }
    if ($s -notmatch '^https?://') { $s = 'https://' + $s.TrimStart('/') }
    $u = $null
    if (-not [Uri]::TryCreate($s, [UriKind]::Absolute, [ref]$u)) { throw '图床地址不合法' }
    $p = $u.AbsolutePath.TrimEnd('/')
    $p = [regex]::Replace($p, '/api(/v\d+)?(/.*)?$', '', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    return ($u.Scheme + '://' + $u.Authority + $p + '/api/v1/upload')
}

function Get-HostedUrl($j) {
    if (-not $j) { return '' }
    $d = $j
    if ($j.data) { $d = $j.data }
    $links = $null
    if ($d.links) { $links = $d.links }
    $direct = @()
    if ($links) { $direct += $links.url }
    $direct += $d.url
    if ($d.domain -and $d.path) { $direct += ([string]$d.domain).TrimEnd('/') + [string]$d.path }
    foreach ($c in $direct) {
        $s = ([string]$c).Trim()
        if ($s -match '^https?://') { return $s.Replace(' ', '%20') }
    }
    if ($links) {
        foreach ($c in @($links.bbcode, $links.markdown, $links.html)) {
            $m = [regex]::Match([string]$c, 'https?://[^\s"''\]\[<>)]+', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
            if ($m.Success) { return $m.Value.Replace(' ', '%20') }
        }
    }
    return ''
}

function Read-BodyBytes([long]$limit) {
    $len = $req.ContentLength64
    if ($len -le 0 -or $len -gt $limit) { return $null }
    [byte[]]$buf = New-Object byte[] ([int]$len)
    $off = 0
    while ($off -lt $len) {
        $n = $req.InputStream.Read($buf, $off, [int]($len - $off))
        if ($n -le 0) { break }
        $off += $n
    }
    if ($off -le 0) { return $null }
    if ($off -lt $len) {
        [byte[]]$cut = New-Object byte[] $off
        [Array]::Copy($buf, 0, $cut, 0, $off)
        return $cut
    }
    return $buf
}

try {
    # ---------- CORS 预检
    if ($method -eq 'OPTIONS') {
        $res.StatusCode = 204
        $res.Headers['Access-Control-Allow-Origin'] = '*'
        $res.Headers['Access-Control-Allow-Methods'] = 'GET,POST,OPTIONS'
        $res.Headers['Access-Control-Allow-Headers'] = 'Content-Type'
        $res.Headers['Access-Control-Max-Age'] = '600'
        $res.ContentLength64 = 0
        try { $res.OutputStream.Close() } catch { }
        return
    }

    # ---------- 健康检查（启动器/第二次双击靠它判断是否已在运行）
    if ($path -eq '/api/health') {
        # build/buildText 给页面侧栏的「版本 …」用：拿 app.js 的修改时间当构建号
        $appJs = Join-Path $PSScriptRoot 'app.js'
        $stamp = if (Test-Path $appJs) { (Get-Item $appJs).LastWriteTime } else { Get-Date }
        $build = [int64]([DateTimeOffset]::new($stamp).ToUnixTimeSeconds())
        Send-Json @{ ok = $true; app = 'lyclub-bookpack'; version = 3;
                     build = $build; buildText = $stamp.ToString('MM-dd HH:mm'); mode = 'ps1' } 200
        return
    }

    # ---------- 豆瓣页面代理
    if ($path -eq '/api/proxy') {
        $target = $req.QueryString['url']
        if (-not $target) { Send-Json @{ ok = $false; error = '缺少 url 参数' } 400; return }
        $u = $null
        if (-not [Uri]::TryCreate($target, [UriKind]::Absolute, [ref]$u)) { Send-Json @{ ok = $false; error = 'URL 不合法' } 400; return }
        if (($u.Scheme -ne 'http' -and $u.Scheme -ne 'https') -or -not $state.DoubanRegex.IsMatch($u.Host)) {
            Send-Json @{ ok = $false; error = '只允许代理豆瓣域名' } 403
            return
        }
        $lastErr = $null
        for ($i = 0; $i -lt 2; $i++) {
            try {
                $msg = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $u.AbsoluteUri)
                [void]$msg.Headers.TryAddWithoutValidation('Accept', 'text/html,application/json,application/xhtml+xml,*/*;q=0.8')
                [void]$msg.Headers.TryAddWithoutValidation('Referer', 'https://book.douban.com/')
                $hr = $state.Fetch.SendAsync($msg).Result
                $text = $hr.Content.ReadAsStringAsync().Result
                Send-Text $text 200 'text/plain; charset=utf-8' @{ 'X-Upstream-Status' = [int]$hr.StatusCode }
                return
            } catch {
                $lastErr = $_
                if ($i -eq 0) { Start-Sleep -Milliseconds 600 }
            }
        }
        Send-Json @{ ok = $false; error = ('抓取失败：' + (Get-ErrText $lastErr.Exception)) } 502
        return
    }

    # ---------- 豆瓣图片代理
    if ($path -eq '/api/img') {
        $target = $req.QueryString['url']
        $u = $null
        if (-not $target -or -not [Uri]::TryCreate($target, [UriKind]::Absolute, [ref]$u) -or
            ($u.Scheme -ne 'http' -and $u.Scheme -ne 'https') -or -not $state.DoubanRegex.IsMatch($u.Host)) {
            Send-Text 'forbidden' 403 'text/plain; charset=utf-8'
            return
        }
        try {
            $msg = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $u.AbsoluteUri)
            [void]$msg.Headers.TryAddWithoutValidation('Accept', 'image/*,*/*;q=0.8')
            [void]$msg.Headers.TryAddWithoutValidation('Referer', 'https://book.douban.com/')
            $hr = $state.Fetch.SendAsync($msg).Result
            if (-not $hr.IsSuccessStatusCode) { Send-Text 'proxy error' 502 'text/plain; charset=utf-8'; return }
            [byte[]]$bytes = $hr.Content.ReadAsByteArrayAsync().Result
            $ct = 'image/jpeg'
            if ($hr.Content.Headers.ContentType) { $ct = $hr.Content.Headers.ContentType.ToString() }
            Send-Raw $bytes 200 $ct 'public, max-age=86400' $null
        } catch {
            Send-Text 'proxy error' 502 'text/plain; charset=utf-8'
        }
        return
    }

    # ---------- 兰空图床转存
    if ($path -eq '/api/lsky') {
        if ($method -ne 'POST') { Send-Json @{ ok = $false; error = '只接受 POST' } 405; return }

        [byte[]]$raw = Read-BodyBytes ([long]$state.BodyLimit)
        if ($null -eq $raw) { Send-Json @{ ok = $false; error = '请求体不是合法 JSON（或过大）' } 400; return }
        $body = $null
        try { $body = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json } catch { $body = $null }
        if (-not $body) { Send-Json @{ ok = $false; error = '请求体不是合法 JSON' } 400; return }

        $token = ([string]$body.token).Trim()
        if (-not $token) { Send-Json @{ ok = $false; error = '缺少 API 令牌' } 400; return }

        $endpoint = $null
        try { $endpoint = Get-LskyEndpoint ([string]$body.api) } catch {
            Send-Json @{ ok = $false; error = (Get-ErrText $_.Exception) } 400
            return
        }

        [byte[]]$img = $null
        $mime = 'image/png'
        $fname = 'lyclub-test.png'

        if ($body.data) {
            $m = [regex]::Match([string]$body.data, '^data:([^;,]*)?(;base64)?,([\s\S]*)$')
            if (-not $m.Success) { Send-Json @{ ok = $false; error = 'data 不是合法的 data URL' } 502; return }
            try {
                if ($m.Groups[2].Value) { $img = [Convert]::FromBase64String($m.Groups[3].Value) }
                else { $img = [Text.Encoding]::UTF8.GetBytes($m.Groups[3].Value) }
            } catch {
                Send-Json @{ ok = $false; error = 'data 里的图片解码失败' } 502
                return
            }
            if ($m.Groups[1].Value) { $mime = $m.Groups[1].Value }
            if ($body.filename) { $fname = [string]$body.filename }
        }
        elseif ($body.url) {
            $iu = $null
            if (-not [Uri]::TryCreate([string]$body.url, [UriKind]::Absolute, [ref]$iu) -or
                ($iu.Scheme -ne 'http' -and $iu.Scheme -ne 'https')) {
                Send-Json @{ ok = $false; error = '图片地址必须是 http/https' } 502
                return
            }
            if ($state.PrivateRegex.IsMatch($iu.Host) -or $iu.Host -eq 'localhost' -or $iu.Host -eq '::1') {
                Send-Json @{ ok = $false; error = '不允许抓取本机或内网地址' } 502
                return
            }
            try {
                $msg = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $iu.AbsoluteUri)
                [void]$msg.Headers.TryAddWithoutValidation('Accept', 'image/*,*/*;q=0.8')
                [void]$msg.Headers.TryAddWithoutValidation('Referer', 'https://book.douban.com/')
                $hr = $state.Fetch.SendAsync($msg).Result
                if (-not $hr.IsSuccessStatusCode) { Send-Json @{ ok = $false; error = ('取图失败（HTTP ' + [int]$hr.StatusCode + '）') } 502; return }
                $ct = ''
                if ($hr.Content.Headers.ContentType) { $ct = $hr.Content.Headers.ContentType.MediaType }
                if ($ct -and $ct -notlike 'image/*') { Send-Json @{ ok = $false; error = ('目标返回的不是图片（' + $ct + '）') } 502; return }
                $img = $hr.Content.ReadAsByteArrayAsync().Result
                if (-not $img -or $img.Length -eq 0) { Send-Json @{ ok = $false; error = '图片内容为空' } 502; return }
                if ($img.Length -gt $state.MaxUp) { Send-Json @{ ok = $false; error = '图片超过 20 MB' } 502; return }
                $mime = $ct
                if (-not $mime) { $mime = 'image/jpeg' }
                $sub = 'jpg'
                if ($mime -match '/([a-z0-9]+)') { $sub = $Matches[1] }
                if ($sub -eq 'jpeg') { $sub = 'jpg' }
                $fname = 'cover.' + $sub
            } catch {
                Send-Json @{ ok = $false; error = ('取图失败：' + (Get-ErrText $_.Exception)) } 502
                return
            }
        }
        else {
            Send-Json @{ ok = $false; error = '需要 data 或 url' } 400
            return
        }

        if (-not $img -or $img.Length -eq 0) { Send-Json @{ ok = $false; error = '图片内容为空' } 502; return }

        # 手拼 multipart，避免依赖 PS 版本差异
        $boundary = '----lyclub' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $safeName = Get-SafeName $fname 'lyclub.png'
        $enc = [Text.Encoding]::UTF8
        [byte[]]$hb = $enc.GetBytes("--$boundary`r`nContent-Disposition: form-data; name=`"file`"; filename=`"$safeName`"`r`nContent-Type: $mime`r`n`r`n")
        [byte[]]$tb = $enc.GetBytes("`r`n--$boundary--`r`n")
        [byte[]]$mp = New-Object byte[] ($hb.Length + $img.Length + $tb.Length)
        [Array]::Copy($hb, 0, $mp, 0, $hb.Length)
        [Array]::Copy($img, 0, $mp, $hb.Length, $img.Length)
        [Array]::Copy($tb, 0, $mp, $hb.Length + $img.Length, $tb.Length)

        try {
            $up = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post, $endpoint)
            [void]$up.Headers.TryAddWithoutValidation('Authorization', 'Bearer ' + $token)
            [void]$up.Headers.TryAddWithoutValidation('Accept', 'application/json')
            $content = [System.Net.Http.ByteArrayContent]::new($mp)
            [void]$content.Headers.TryAddWithoutValidation('Content-Type', ('multipart/form-data; boundary=' + $boundary))
            $up.Content = $content
            $hr = $state.Upload.SendAsync($up).Result
            $rawText = $hr.Content.ReadAsStringAsync().Result
            $status = [int]$hr.StatusCode
        } catch {
            Send-Json @{ ok = $false; error = ('上传失败：' + (Get-ErrText $_.Exception)) } 502
            return
        }

        $j = $null
        try { if ($rawText.Trim()) { $j = $rawText | ConvertFrom-Json } } catch { $j = $null }

        if ($status -ne 200) {
            $extra = ''
            if ($j) {
                if ($j.message) { $extra = '：' + [string]$j.message }
                elseif ($j.error) { $extra = '：' + [string]$j.error }
            }
            Send-Json @{ ok = $false; error = ('图床返回 HTTP ' + $status + $extra) } 502
            return
        }
        if ($j -and ($j.status -eq $false -or $j.success -eq $false)) {
            $m = '图床拒绝了这次上传'
            if ($j.message) { $m = [string]$j.message }
            Send-Json @{ ok = $false; error = $m } 502
            return
        }

        $url = Get-HostedUrl $j
        if (-not $url) {
            $tail = ''
            if ($rawText.Length -gt 0) { $tail = $rawText.Substring(0, [Math]::Min(160, $rawText.Length)) }
            Send-Json @{ ok = $false; error = ('图床没有返回图片地址，请确认是兰空 v1 接口、令牌有上传权限（返回：' + $tail + '）') } 502
            return
        }

        Send-Json @{ ok = $true; url = $url; endpoint = $endpoint; raw = $j } 200
        return
    }

    # ---------- 静态文件
    $rel = [Uri]::UnescapeDataString($path).TrimStart('/')
    if (-not $rel) { $rel = 'index.html' }
    # 启动脚本/服务源码不对外提供（只影响本地浏览，但没必要把它当网页打开）
    if ($rel -match '(^|/)\.' -or $rel -match '\.(ps1|py|bat|cmd)$') {
        Send-Text '404 not found' 404 'text/plain; charset=utf-8'
        return
    }
    $rootFull = [IO.Path]::GetFullPath([string]$state.Root)
    $full = [IO.Path]::GetFullPath((Join-Path $rootFull $rel))
    $prefix = $rootFull.TrimEnd([char[]]@('\', '/')) + [IO.Path]::DirectorySeparatorChar
    if (-not ($full.Equals($rootFull, [StringComparison]::OrdinalIgnoreCase) -or
              $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase))) {
        Send-Text 'forbidden' 403 'text/plain; charset=utf-8'
        return
    }
    if ([IO.Directory]::Exists($full)) { $full = Join-Path $full 'index.html' }
    if (-not [IO.File]::Exists($full)) {
        Send-Text '404 not found' 404 'text/plain; charset=utf-8'
        return
    }
    try {
        [byte[]]$bytes = [IO.File]::ReadAllBytes($full)
    } catch {
        Send-Text '404 not found' 404 'text/plain; charset=utf-8'
        return
    }
    $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
    $cache = 'no-cache'
    if ($ext -in @('.html', '.htm', '.js', '.mjs', '.css')) { $cache = 'no-store, must-revalidate' }
    Send-Raw $bytes 200 (Get-Mime $ext) $cache $null
}
catch {
    try { Send-Json @{ ok = $false; error = ('服务端错误：' + (Get-ErrText $_.Exception)) } 500 } catch { }
}
'@

# ---------------------------------------------------------------- 准备
$state = [hashtable]::Synchronized(@{
    Root = $root
    UA = $UA
    MaxUp = 20 * 1024 * 1024
    BodyLimit = 32 * 1024 * 1024
    DoubanRegex = [regex]'(^|\.)(douban\.com|doubanio\.com)$'
    PrivateRegex = [regex]'^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)'
    Fetch = $null
    Upload = $null
})

function New-LyClient([int]$timeoutSec, [string]$accept) {
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $true
    $handler.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
    $c = [System.Net.Http.HttpClient]::new($handler)
    $c.Timeout = [TimeSpan]::FromSeconds($timeoutSec)
    [void]$c.DefaultRequestHeaders.TryAddWithoutValidation('User-Agent', $UA)
    [void]$c.DefaultRequestHeaders.TryAddWithoutValidation('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.6')
    [void]$c.DefaultRequestHeaders.TryAddWithoutValidation('Accept', $accept)
    return $c
}

$state.Fetch = New-LyClient 30 'text/html,application/json,application/xhtml+xml,*/*;q=0.8'
$state.Upload = New-LyClient 90 'application/json'

function Test-Health([int]$p) {
    $c = $null
    try {
        $c = New-Object System.Net.Http.HttpClient
        $c.Timeout = [TimeSpan]::FromMilliseconds(800)
        $t = $c.GetStringAsync("http://127.0.0.1:$p/api/health").Result
        return ($t -match 'lyclub-bookpack')
    } catch {
        return $false
    } finally {
        if ($c) { $c.Dispose() }
    }
}

function New-Listener([int]$p) {
    foreach ($hn in @('127.0.0.1', 'localhost')) {
        $l = New-Object System.Net.HttpListener
        $l.Prefixes.Add("http://${hn}:$p/")
        try {
            $l.Start()
            return $l
        } catch {
            try { $l.Close() } catch { }
        }
    }
    return $null
}

# ---------------------------------------------------------------- 启动
$listener = $null
$port = 0
for ($p = $BasePort; $p -lt $BasePort + 20; $p++) {
    if (Test-Health $p) {
        $url = "http://127.0.0.1:$p/"
        Write-Log "服务已在运行：$url"
        if ($OpenFlag) { Start-Process $url }
        exit 0
    }
    $try = New-Listener $p
    if ($try) { $listener = $try; $port = $p; break }
}

if (-not $listener) {
    Write-Log '  无法启动本地服务：8787 起的端口都监听不了（可能被防火墙/安全软件拦了）'
    Write-Log '  启动器会继续尝试 Python 3 / Node.js。'
    exit 2
}

$pool = $null
try {
    $iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
    $pool = [runspacefactory]::CreateRunspacePool(1, 8, $iss, $Host)
} catch {
    Write-Log ('  服务初始化失败：' + $_.Exception.Message)
    exit 2
}
try {
    $pool.Open()
} catch {
    Write-Log ('  服务初始化失败：' + $_.Exception.Message)
    exit 2
}
$state.Pool = $pool
try {
    $url = "http://127.0.0.1:$port/"
    Write-Log ''
    Write-Log '  聆音club拆书籍大包工具  （Windows 自带 PowerShell 服务，无需安装）'
    Write-Log '  ------------------------------------------------------------'
    Write-Log "  地址：$url"
    Write-Log '  豆瓣抓取：已启用（/api/proxy）'
    Write-Log '  图床转存：已启用（/api/lsky · 兰空 v1）'
    Write-Log '  关闭这个窗口或按 Ctrl+C 即停止服务'
    Write-Log ''
    if ($OpenFlag) { try { Start-Process $url } catch { } }

    $workerText = [string]$worker
    $logFile = Join-Path ([IO.Path]::GetTempPath()) 'lyclub-server.log'
    $errCount = 0
    $running = New-Object System.Collections.ArrayList

    while ($listener.IsListening) {
        $ctx = $listener.GetContext()

        # 回收已经跑完的请求，避免 PowerShell 实例越攒越多
        for ($i = $running.Count - 1; $i -ge 0; $i--) {
            $item = $running[$i]
            if ($item.AR.IsCompleted) {
                try {
                    $null = $item.PS.EndInvoke($item.AR)
                    if ($item.PS.Streams.Error.Count -gt 0 -and $errCount -lt 40) {
                        $errCount++
                        foreach ($e in $item.PS.Streams.Error) {
                            try {
                                [IO.File]::AppendAllText($logFile, ((Get-Date).ToString('s') + "`t" + $e.ToString() + "`r`n"), [Text.Encoding]::UTF8)
                            } catch { }
                        }
                    }
                } catch { }
                try { $item.PS.Dispose() } catch { }
                $running.RemoveAt($i)
            }
        }

        $ps = [powershell]::Create()
        $ps.RunspacePool = $pool
        [void]$ps.AddScript($workerText).AddArgument($ctx).AddArgument($state)
        $ar = $ps.BeginInvoke()
        [void]$running.Add([pscustomobject]@{ PS = $ps; AR = $ar })
    }
}
finally {
    try { if ($listener) { $listener.Stop(); $listener.Close() } } catch { }
    try { if ($pool) { $pool.Close(); $pool.Dispose() } } catch { }
}
