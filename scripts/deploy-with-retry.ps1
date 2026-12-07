param(
	[int]$MaxAttempts = 10,
	[int]$DelaySeconds = 45
)

# Deployment retry wrapper. On a congested uplink wrangler times out during the
# upload phase (~120s) and prints nothing useful. Judge success only by the
# "Current Version ID" line, and back off otherwise.

$root = "D:/WorkBuddy/2026-12-06-12-27-47/rd-cf"
$log = Join-Path $root ".tmp/deploy-retry.log"
New-Item -ItemType Directory -Force -Path (Join-Path $root ".tmp") | Out-Null

$wrangler = Join-Path $root "node_modules/wrangler/bin/wrangler.js"
$config = Join-Path $root "wrangler.local.json"
$envFile = Join-Path $root ".env.cloudflare"
$message = "first account becomes admin and registration closes automatically"

for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
	$stamp = Get-Date -Format "HH:mm:ss"
	"[$stamp] attempt $attempt/$MaxAttempts" | Tee-Object -FilePath $log -Append

	$output = & node $wrangler deploy -c $config --env-file $envFile --message $message *>&1 | Out-String
	$output | Out-File -FilePath $log -Append -Encoding utf8

	if ($output -match "Current Version ID:\s*([0-9a-f-]{36})") {
		"[$stamp] deployed: $($Matches[1])" | Tee-Object -FilePath $log -Append
		exit 0
	}

	"[$stamp] failed, sleeping $DelaySeconds s" | Tee-Object -FilePath $log -Append
	Start-Sleep -Seconds $DelaySeconds
}

"[$(Get-Date -Format 'HH:mm:ss')] gave up after $MaxAttempts attempts" | Tee-Object -FilePath $log -Append
exit 1
