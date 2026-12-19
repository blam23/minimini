<#
.SYNOPSIS
  Serve the Gemma 4 12B QAT GGUF with llama.cpp in router mode.

.DESCRIPTION
  Uses the model LM Studio already downloaded, so nothing is copied.
  Needs llama-server on PATH (winget install ggml.llamacpp) and ~9.5 GiB of
  free VRAM at the default 64k context (about 8.5 GiB for the model and cache,
  measured on a 12 GB RTX 3080 Ti; use -Ctx 32768 for less). Close LM Studio (or unload its copy) first: it keeps its own
  copy of the model loaded.

  Router mode (a preset file, not -m) is deliberate: Pi's llama.cpp extension
  only understands router mode. It reads each model's context size from the
  launch args the router reports, and with a plain `llama-server -m` it fails
  to refresh and keeps a stale 4096 context, which makes Pi send max_tokens=1
  ("Response was truncated before completion").

  The model loads on the first request and unloads with the server. The
  OpenAI-compatible API is at http://127.0.0.1:<Port>/v1.

  Then tune and use it:
    node tools/tune.mjs --base http://127.0.0.1:8080/v1 --name gemma4-llamacpp
    $env:MINIMINI_CONFIG = "profiles/gemma4-llamacpp.toml"   # for the Pi extension
    pi update --models                                       # once, so Pi sees the model

.EXAMPLE
  ./tools/serve-gemma4.ps1                  # 127.0.0.1:8080, 64k context
  ./tools/serve-gemma4.ps1 -Port 8081 -Ctx 32768 -Vision
#>
param(
	[int]$Port = 8080,
	[int]$Ctx = 65536,
	[string]$Model = "$env:USERPROFILE\.lmstudio\models\lmstudio-community\gemma-4-12B-it-QAT-GGUF\gemma-4-12B-it-QAT-Q4_0.gguf",
	[string]$Mmproj = "$env:USERPROFILE\.lmstudio\models\lmstudio-community\gemma-4-12B-it-QAT-GGUF\mmproj-gemma-4-12B-it-QAT-BF16.gguf",
	[switch]$Vision,                 # load the vision projector (costs ~0.2 GB VRAM)
	[int]$ReasoningBudget = 6144,    # max thinking tokens per reply (-1 = unlimited); normal blocks are ~1-3k
	[int]$CheckpointStep = 1024,     # min tokens between context checkpoints (llama.cpp default 8192)
	[string]$Name = "gemma-4-12b-qat",
	[string]$Server = "llama-server",
	[string]$BindHost = "127.0.0.1"  # keep local; there is no API key
)

$ErrorActionPreference = "Stop"
if (-not (Get-Command $Server -ErrorAction SilentlyContinue)) {
	throw "'$Server' not found. Install it with: winget install ggml.llamacpp"
}
if (-not (Test-Path $Model)) { throw "Model not found: $Model" }

# Preset values are plain llama-server flags without the leading dashes.
$preset = @(
	"version = 1",
	"",
	"[$Name]",
	"model = $Model",
	"ctx-size = $Ctx",
	"parallel = 1",                          # one agent; more slots split the context
	"n-gpu-layers = 99",                     # all layers on the GPU
	"jinja = true",                          # the model's own chat template (tool calls)
	"reasoning-budget = $ReasoningBudget",   # hard cap on thinking: one Pi session looped 34k chars of repeated ASCII art
	"reasoning-budget-message = I have to answer now.",
	"flash-attn = on",
	"ctx-checkpoints = 32",                  # Gemma uses sliding-window attention: it can only resume
	"checkpoint-min-step = $CheckpointStep"  # from a checkpoint, so edited history re-processes from the nearest earlier one
)
if ($Vision) {
	if (-not (Test-Path $Mmproj)) { throw "Vision projector not found: $Mmproj" }
	$preset += "mmproj = $Mmproj"
}
$presetFile = Join-Path $env:TEMP "minimini-$Name.ini"
Set-Content -Path $presetFile -Value $preset -Encoding ascii

Write-Host "llama-server (router) on http://${BindHost}:$Port/v1  model '$Name', ctx $Ctx"
Write-Host "preset: $presetFile"
& $Server --models-preset $presetFile --models-max 1 --host $BindHost --port $Port
