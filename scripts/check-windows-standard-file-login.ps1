[CmdletBinding()]
param(
    [string]$SourceRoot,
    [string]$Entry,
    [string]$Guard,
    [string]$Node,
    [string]$ExpectedCodexVersion,
    [string]$PublicInventory,
    [switch]$Child,
    [string]$InputFile,
    [string]$ExpectedSid
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-StrictMode -Version Latest

function Assert-Owned([string]$Path, [string]$Sid, [string]$Role) {
    if ((Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $Sid) {
        throw "The standard account must own its mutable fixture ($Role)."
    }
}

function Get-ApplicationPath([string]$Name) {
    (Get-Command $Name -CommandType Application -TotalCount 1).Source
}

function Get-AccountProcesses([string]$Sid) {
    $matching = [Collections.Generic.List[object]]::new()
    $opaqueOwnerCount = 0
    foreach ($item in Get-CimInstance Win32_Process) {
        try { $owner = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid }
        catch {
            $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId)"
            if (!$current -or $current.CreationDate -ne $item.CreationDate) { continue }
            throw
        }
        # Opaque owners are not fixture identities. Count them without retrying or signaling them.
        if ($owner.ReturnValue -ne 0) { $opaqueOwnerCount++; continue }
        if ($owner.Sid -ceq $Sid) { $matching.Add($item) }
    }
    return @{ processes = $matching.ToArray(); opaqueOwnerCount = $opaqueOwnerCount }
}

if ($Child) {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $groups = @($identity.Groups | ForEach-Object { $_.Value })
        if ($identity.User.Value -cne $ExpectedSid -or $identity.IsSystem -or
            'S-1-5-32-545' -cnotin $groups -or
            @($groups | Where-Object { $_ -match '^S-1-5-32-' -and $_ -cne 'S-1-5-32-545' }).Count -ne 0) {
            throw 'Expected an actual Users token, not an administrator or filtered administrator.'
        }
        $profile = [Environment]::GetFolderPath('UserProfile')
        $loaded = @(Get-CimInstance Win32_UserProfile -Filter "SID='$ExpectedSid'")
        if (!$profile -or $env:USERPROFILE -ine $profile -or $loaded.Count -ne 1 -or
            !$loaded[0].Loaded -or $loaded[0].LocalPath -ine $profile) {
            throw 'The exact child-owned account profile was not loaded.'
        }
        Assert-Owned $profile $ExpectedSid 'profile'
        foreach ($name in @('RUNNER_TOOL_CACHE', 'ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE')) {
            if (!(Test-Path -LiteralPath "Env:$name")) { continue }
            if ([Environment]::GetEnvironmentVariable($name, 'Process') -cne
                [Environment]::GetEnvironmentVariable($name, 'Machine')) {
                throw 'Unexpected runner environment reached the child.'
            }
            Remove-Item -LiteralPath "Env:$name"
        }
        if (@(Get-ChildItem Env: | Where-Object {
            $_.Name -match '^(GITHUB_|ACTIONS_|RUNNER_|GH_TOKEN$|GITHUB_TOKEN$|CODEX_|OPENAI_|FLEET_|NODE_OPTIONS$|NODE_PATH$)'
        }).Count -ne 0) { throw 'Runner credentials or configuration reached the standard account.' }

        $inputData = Get-Content -Raw -LiteralPath $InputFile | ConvertFrom-Json
        $sids = @($ExpectedSid, 'S-1-1-0', 'S-1-5-11') + $groups
        $writeRights = [Security.AccessControl.FileSystemRights]::Write -bor
            [Security.AccessControl.FileSystemRights]::Delete -bor
            [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
            [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
            [Security.AccessControl.FileSystemRights]::TakeOwnership
        $filePaths = @(@($InputFile) + @($inputData.files | ForEach-Object { $_.path }) | Sort-Object -Unique)
        $directoryPaths = @(@($inputData.directories) + @($filePaths | ForEach-Object { Split-Path $_ }) | Sort-Object -Unique)
        $inputPaths = @($filePaths + $directoryPaths | Sort-Object -Unique)
        $ancestors = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($path in $inputPaths) {
            $parent = [IO.Path]::GetDirectoryName($path)
            while ($parent -and $ancestors.Add($parent)) { $parent = [IO.Path]::GetDirectoryName($parent) }
        }
        $ancestorPaths = @($ancestors | Where-Object { $_ -notin $inputPaths })
        # An ancestor may allow unrelated children without permitting replacement
        # of an existing input. Check replacement authority separately from input writes.
        $replacementRights = [Security.AccessControl.FileSystemRights]::Delete -bor
            [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
            [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
            [Security.AccessControl.FileSystemRights]::TakeOwnership
        foreach ($path in @($inputPaths + $ancestorPaths | Sort-Object -Unique)) {
            $ancestor = $path -in $ancestorPaths
            $item = Get-Item -LiteralPath $path
            if ($item.PSIsContainer -ne ($ancestor -or $path -in $directoryPaths) -or
                ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Public fixture inputs must have their inventoried regular file or directory type.'
            }
            $acl = Get-Acl -LiteralPath $path
            if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ceq $ExpectedSid) {
                throw 'Public inputs must remain owned by the parent.'
            }
            $forbiddenRights = if ($ancestor) { $replacementRights } else { $writeRights }
            foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
                if ($rule.IdentityReference.Value -cin $sids -and
                    !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                    $rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $forbiddenRights)) {
                    $role = if ($ancestor) { 'ancestor replacement' } else { 'input write' }
                    throw "Existing public access permits $role by the standard account; qualification refused."
                }
            }
        }
        foreach ($file in $inputData.files) {
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file.path).Hash -cne $file.sha256) {
                throw 'A public input changed across the account boundary.'
            }
        }

        $root = Join-Path $profile $inputData.runName
        $temporary = Join-Path $root 'temp'
        New-Item -ItemType Directory -Path $temporary | Out-Null
        Assert-Owned $root $ExpectedSid 'fixture-root'
        Assert-Owned $temporary $ExpectedSid 'temp'
        $env:HOME = $profile
        $env:TEMP = $temporary
        $env:TMP = $temporary
        $env:TMPDIR = $temporary
        $env:PATH = @((Split-Path $inputData.node), (Split-Path $inputData.git), $PSHOME,
            "$env:SystemRoot\System32", $env:SystemRoot, "$env:SystemRoot\System32\Wbem") -join ';'
        $env:CLAWSWEEPER_TEST_CODEX_BIN = $inputData.codex
        $env:CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH = $inputData.entry
        $env:CLAWSWEEPER_TEST_REAL_POLICY = '1'
        $env:CLAWSWEEPER_TEST_EXPECT_STANDARD_ACCOUNT = '1'
        $env:NODE_OPTIONS = '--import=' + ([Uri]::new($inputData.guard)).AbsoluteUri
        Set-Location -LiteralPath $root
        $PSNativeCommandUseErrorActionPreference = $false
        try {
            $output = & $inputData.node --test --test-reporter=tap '--test-name-pattern=^plain saved file login' $inputData.test 2>&1 | Out-String
        } finally { $PSNativeCommandUseErrorActionPreference = $true }
        if ($LASTEXITCODE -ne 0) { throw "The named saved-login test failed.`n$output" }
        foreach ($summary in @('tests 1', 'pass 1', 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0')) {
            if ($output -cnotmatch ('(?m)^# ' + [regex]::Escape($summary) + '\r?$')) {
                throw 'The child must execute exactly the named test with no skips.'
            }
        }
        $result = [regex]::Matches($output, '(?m)^# plain-file account=non-administrator file-links=(allowed review=completed model-requests=2|denied review=refused model-requests=0)\r?$')
        if ($result.Count -ne 1 -or $output -cnotmatch '(?m)^# standard-file-login refreshes=0 source-auth=unchanged source-config=unchanged single-link=true\r?$') {
            throw 'Missing exact standard-account saved-login outcome.'
        }
        @{
            sid = $ExpectedSid; account = 'non-administrator'; usersOnly = $true
            outcome = $result[0].Groups[1].Value; refreshes = 0
            sourceAuthUnchanged = $true; sourceConfigUnchanged = $true; singleLink = $true
            profileOwned = $true; tempOwned = $true; publicInputsReadOnly = $true
            publicInputScope = 'selected-tools-installed-inputs-and-ancestor-replacement'
            installedInputFiles = $inputData.inventoryFileCount; installedInputDirectories = $inputData.directories.Count
            publicInputFiles = $filePaths.Count; publicInputDirectories = $directoryPaths.Count
            publicInputAncestors = $ancestorPaths.Count
        } | ConvertTo-Json -Compress | Write-Output
        exit 0
    } catch {
        Write-Error $_ -ErrorAction Continue
        [Console]::Error.WriteLine('[windows-standard-file-login] FAILED (exit 1)')
        exit 1
    }
}

$account = $null
$process = $null
$password = $null
$failure = $null
$cleanupFailures = @()
$inputPath = $null
$accountCreated = $false
$accountRemoved = $false
$profileRemoved = $false
$childExited = $null
$finalCensus = $null
$receipt = $null
$os = $null
$stage = 'hosted-job'
try {
    if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REPOSITORY -cne 'openclaw/clawsweeper' -or
        $env:GITHUB_WORKFLOW -cne 'CI' -or $env:GITHUB_JOB -cne 'installed-package' -or
        $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows') {
        throw 'This fixture runs only in the GitHub-hosted Windows CI package consumer.'
    }
    $os = Get-CimInstance Win32_OperatingSystem
    $stage = 'public-inputs'
    $probeRoot = Join-Path (Split-Path $Guard) ('path selection ' + [Guid]::NewGuid().ToString('N'))
    $probeCreated = $false
    $originalPath = $env:PATH
    try {
        New-Item -ItemType Directory -Path $probeRoot | Out-Null
        $probeCreated = $true
        $locations = @((Join-Path $probeRoot 'first tools'), (Join-Path $probeRoot 'second tools'))
        $probeName = 'clawsweeper-path-selection-probe.exe'
        foreach ($location in $locations) {
            New-Item -ItemType Directory -Path $location | Out-Null
            New-Item -ItemType File -Path (Join-Path $location $probeName) | Out-Null
        }
        foreach ($first in $locations) {
            $second = $locations | Where-Object { $_ -cne $first }
            $env:PATH = @($first, $second, $originalPath) -join ';'
            if (@(Get-Command $probeName -CommandType Application -All).Count -ne 2) {
                throw 'PATH selection control must expose two disposable locations.'
            }
            $selected = Get-ApplicationPath $probeName
            if ($selected -isnot [string] -or $selected -cne (Join-Path $first $probeName)) {
                throw 'Native PATH selection must return one first-match path, including spaces.'
            }
        }
        Write-Output 'standard-file-login-path-selection candidates=2 orders=2 spaces=preserved'
    } finally {
        $env:PATH = $originalPath
        if ($probeCreated) { Remove-Item -LiteralPath $probeRoot -Recurse }
    }
    $git = Get-ApplicationPath 'git.exe'
    $codex = Get-ApplicationPath 'codex.cmd'
    if ([string]::IsNullOrWhiteSpace($ExpectedCodexVersion) -or
        (& $codex --version) -cne "codex-cli $ExpectedCodexVersion") {
        throw 'The genuine Codex version selected by the package workflow is required.'
    }
    $nodeVersion = & $Node --version
    $gitVersion = & $git --version
    if ((Split-Path -Leaf $Entry) -cne 'clawsweeper.cmd') { throw 'The installed public CMD entry is required.' }
    $testFile = Join-Path $SourceRoot 'test/local-codex-file-profile.test.ts'
    $inventory = Get-Content -Raw -LiteralPath $PublicInventory | ConvertFrom-Json
    $selectedFiles = @($Node, $git, $codex, $Entry, $Guard, $testFile, $PSCommandPath, $PublicInventory) | ForEach-Object {
        $path = (Get-Item -LiteralPath $_).FullName
        @{ path = $path; sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash }
    }
    $files = @(@($selectedFiles) + @($inventory.files) | Sort-Object -Property path -Unique)
    $directories = @($inventory.directories | Sort-Object -Unique)
    foreach ($path in @($files | ForEach-Object { $_.path }) + $directories) {
        if ($path.StartsWith($env:USERPROFILE + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Public inputs cannot come from the administrator profile.'
        }
    }
    $runName = 'clawsweeper-standard-' + [Guid]::NewGuid().ToString('N')
    $inputPath = Join-Path (Split-Path $Guard) 'standard-file-login-inputs.json'
    @{
        runName = $runName; node = $Node; git = $git; codex = $codex
        entry = $Entry; guard = $Guard; test = $testFile; files = $files
        directories = $directories; inventoryFileCount = $inventory.files.Count
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $inputPath
    $name = 'cs' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $password = [Security.SecureString]::new()
    foreach ($character in ('Aa1!' + [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))).ToCharArray()) {
        $password.AppendChar($character)
    }
    $password.MakeReadOnly()
    $stage = 'account-creation'
    $account = New-LocalUser -Name $name -Password $password -AccountExpires (Get-Date).AddHours(1) `
        -Description 'Disposable ClawSweeper saved-login CI fixture'
    $accountCreated = $true
    $sid = $account.SID.Value
    $stage = 'default-users-membership'
    $groups = @(Get-LocalGroup | Where-Object {
        @(Get-LocalGroupMember -Group $_ | Where-Object { $_.SID.Value -ceq $sid }).Count -gt 0
    })
    if (@($groups | Where-Object { $_.SID.Value -cne 'S-1-5-32-545' }).Count -ne 0) {
        throw 'The new account has unexpected local memberships; no group change is permitted.'
    }
    $stage = 'existing-logon'
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'pwsh.exe'
    $start.WorkingDirectory = $SourceRoot
    $start.UserName = $name
    $start.Domain = $env:COMPUTERNAME
    $start.Password = $password
    $start.UseShellExecute = $false
    $start.LoadUserProfile = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    # Leave Environment untouched so native logon creates the child's profile environment.
    foreach ($argument in @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', $PSCommandPath,
        '-Child', '-InputFile', $inputPath, '-ExpectedSid', $sid)) { $start.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::Start($start)
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    $stage = 'named-test'
    if (!$process.WaitForExit(120000)) { throw 'Standard-account qualification exceeded two minutes.' }
    if (!$stdout.Wait(5000) -or !$stderr.Wait(5000)) { throw 'The named test did not close its output streams.' }
    if ($process.ExitCode -ne 0) { throw $stderr.GetAwaiter().GetResult() }
    $childReceipt = $stdout.GetAwaiter().GetResult() | ConvertFrom-Json
    if ($childReceipt.sid -cne $sid -or !$childReceipt.usersOnly -or $childReceipt.account -cne 'non-administrator') {
        throw 'The child receipt did not prove the created identity.'
    }
    $receipt = $childReceipt
    foreach ($file in $files) {
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file.path).Hash -cne $file.sha256) {
            throw 'A verified public input changed during the child test.'
        }
    }
} catch { $failure = $_ } finally {
    try {
        if ($account) {
            $sid = $account.SID.Value
            if ((Get-LocalUser -Name $account.Name).SID.Value -cne $sid) { throw 'Fixture account identity changed.' }
            # Stop only the held child here; descendants require the SID checks below.
            # A failed stop must not skip those checks or hide a cleanup failure.
            try {
                if ($process -and !$process.HasExited) { $process.Kill(); $process.WaitForExit(10000) | Out-Null }
            } catch { $cleanupFailures += $_ }
            $remaining = @((Get-AccountProcesses $sid).processes)
            if ($remaining.Count -ne 0 -and !$failure) { $failure = 'The named test left fixture processes alive.' }
            foreach ($item in $remaining) {
                $held = $null
                try {
                    try { $held = [Diagnostics.Process]::GetProcessById($item.ProcessId); $null = $held.Handle }
                    catch {
                        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId)"
                        if (!$current -or $current.CreationDate -ne $item.CreationDate) { continue }
                        throw
                    }
                    $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId)"
                    if ($held.HasExited -or !$current -or $current.CreationDate -ne $item.CreationDate) { continue }
                    $owner = Invoke-CimMethod -InputObject $current -MethodName GetOwnerSid
                    if ($owner.ReturnValue -ne 0 -or $owner.Sid -cne $sid) { throw 'Fixture process identity changed.' }
                    $held.Kill()
                } catch { $cleanupFailures += $_ }
                finally { if ($held) { $held.Dispose() } }
            }
            $deadline = (Get-Date).AddSeconds(20)
            do {
                $finalCensus = $null
                $finalCensus = Get-AccountProcesses $sid
                $remaining = @($finalCensus.processes)
                $childExited = if ($process) { $process.HasExited } else { $null }
                $profiles = @(Get-CimInstance Win32_UserProfile -Filter "SID='$sid'")
                if ((!$process -or $childExited) -and $remaining.Count -eq 0 -and
                    @($profiles | Where-Object { $_.Loaded }).Count -eq 0) { break }
                Start-Sleep -Milliseconds 500
            } while ((Get-Date) -lt $deadline)
            if (($process -and !$childExited) -or $remaining.Count -ne 0 -or
                @($profiles | Where-Object { $_.Loaded }).Count -ne 0) {
                throw 'Fixture processes or profile remain live; profile cleanup refused.'
            }
            foreach ($profile in $profiles) { $profile | Remove-CimInstance }
            if (@(Get-CimInstance Win32_UserProfile -Filter "SID='$sid'").Count -ne 0) { throw 'Fixture profile removal failed.' }
            $profileRemoved = $true
        }
    } catch { $cleanupFailures += $_ }
    if ($account) {
        try {
            if ((Get-LocalUser -Name $account.Name).SID.Value -cne $account.SID.Value) { throw 'Fixture account identity changed.' }
            Remove-LocalUser -SID $account.SID
            try {
                $null = Get-LocalUser -SID $account.SID -ErrorAction Stop
                throw 'Fixture account removal failed.'
            } catch {
                if ($_.FullyQualifiedErrorId -cne 'UserNotFound,Microsoft.PowerShell.Commands.GetLocalUserCommand' -or
                    [string]$_.TargetObject -cne $account.SID.Value) { throw }
            }
            $accountRemoved = $true
        } catch { $cleanupFailures += $_ }
    }
    if ($inputPath -and (Test-Path -LiteralPath $inputPath)) {
        try { Remove-Item -LiteralPath $inputPath } catch { $cleanupFailures += $_ }
    }
    if ($process) { $process.Dispose() }
    if ($password) { $password.Dispose() }
}
$cleanup = @{
    childExited = $childExited; censusCompleted = $null -ne $finalCensus
    verifiedAccountProcesses = if ($finalCensus) { @($finalCensus.processes).Count } else { $null }
    opaqueOwnerCount = if ($finalCensus) { $finalCensus.opaqueOwnerCount } else { $null }
    remainingProcesses = $null; profileRemoved = $profileRemoved; accountRemoved = $accountRemoved
}
if ($failure -or $cleanupFailures) {
    Write-Output ('standard-file-login-prerequisite ' + (@{
        stage = $stage; accountCreated = $accountCreated; accountRemoved = $accountRemoved
        token = $receipt; cleanup = $cleanup
        image = $env:ImageOS; imageVersion = $env:ImageVersion
        os = if ($os) { $os.Caption } else { $null }; build = if ($os) { $os.BuildNumber } else { $null }
    } | ConvertTo-Json -Depth 4 -Compress))
    if ($failure) { Write-Error $failure -ErrorAction Continue }
    foreach ($cleanupFailure in $cleanupFailures) { Write-Error $cleanupFailure -ErrorAction Continue }
    [Console]::Error.WriteLine('[windows-standard-file-login] FAILED (exit 1)')
    exit 1
}
Write-Output ('standard-file-login ' + (@{
    schema = 'clawsweeper-standard-file-login-v1'; token = $receipt; codex = $ExpectedCodexVersion
    node = $nodeVersion; git = $gitVersion; publicInputsOutsideAdministratorProfile = $true
    pathSelectionControl = 'two locations, reversed precedence, spaces preserved'
    os = $os.Caption; build = $os.BuildNumber; image = $env:ImageOS; imageVersion = $env:ImageVersion
    cleanup = $cleanup
} | ConvertTo-Json -Depth 4 -Compress))
