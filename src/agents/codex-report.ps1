# Called by the Windows Herdr Codex SessionStart hook via HERDR_BIN_PATH.
if ($args[0] -ne 'pane' -or $args[1] -ne 'report-agent-session' -or $args[2] -ne $env:HERDR_PANE_ID) { return }
$fields = @{}
for ($i = 3; $i + 1 -lt $args.Count; $i += 2) { $fields[$args[$i]] = $args[$i + 1] }
if ($fields['--agent'] -ne 'codex' -or !$fields['--agent-session-id']) { return }
$request = @{
    id = 1
    method = 'pane.report_agent_session'
    params = @{
        pane_id = $env:HERDR_PANE_ID
        reporter_id = $env:AGENTSPLIT_CODEX_REPORTER
        agent = 'codex'
        source = 'herdr:codex'
        agent_session_id = $fields['--agent-session-id']
        seq = [string]$fields['--seq']
    }
}
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $env:HERDR_SOCKET_PATH, [System.IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(1000)
    $bytes = [Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Compress) + [char]10)
    $pipe.Write($bytes, 0, $bytes.Length)
    $pipe.Flush()
} finally {
    $pipe.Dispose()
}
