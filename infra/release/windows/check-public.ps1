# SPDX-License-Identifier: AGPL-3.0-only
# Refuses the release's Windows signing unless the repository is public, both
# in the event that started the run and as GitHub's API gives it now. GitHub
# holds an environment's required reviewers, on the organization's plan, only
# in a public repository, so a run in one that is not public would reach the
# sign-in without the approval. The event alone is not enough: "Re-run all
# jobs" runs again with the event as it was, so a repository made private
# after its tag was pushed still reads as public there.
#
# It asks GitHub for the repository with the job's token, GITHUB_TOKEN, when
# the step gives it one. Every refusal, an answer that cannot be read among
# them, prints why as the run's error and exits 1, so that the step fails
# and the job's later steps run only to show the desktop's texts and sign
# out. The job runs it twice: at its first step after the checkout, before
# it takes the files, and again right before the sign-in, after the files
# are taken and the client installed, so that nothing is given the sign-in
# after a refusal. Each run reads the visibility at that moment and no
# other. It never needs the account's secrets.
#
# Usage: check-public.ps1 [-EventVisibility <visibility>] [-Api <url>] [-Repository <owner/name>]
param(
  [string]$EventVisibility = $env:EVENT_VISIBILITY,
  [string]$Api = $env:GITHUB_API_URL,
  [string]$Repository = $env:GITHUB_REPOSITORY
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

try {
  Assert-Public -Visibility $EventVisibility -What "The run's event"
  $headers = @{ Accept = 'application/vnd.github+json' }
  if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $env:GITHUB_TOKEN" }
  $answer = Invoke-RestMethod -Uri "$Api/repos/$Repository" -Headers $headers -TimeoutSec 20 -UseBasicParsing
  $now = if ($answer -and $answer.PSObject.Properties['visibility']) { [string]$answer.visibility } else { '' }
  Assert-Public -Visibility $now -What 'GitHub now'
} catch {
  Write-Output "::error::Nothing is signed: $($_.Exception.Message). GitHub holds the environment windows-signing's required reviewer only in a public repository on this organization's plan, so a run in a repository that is not public would sign without the approval. A release that holds a Windows archive is completed only while the repository is public."
  exit 1
}
Write-Output "The repository is public, in the run's event and as GitHub gives it now."
