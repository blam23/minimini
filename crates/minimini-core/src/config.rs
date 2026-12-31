//! Configuration, loadable from TOML. Every field has a default, so a profile
//! only needs to state what it changes.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// Edit as little as possible, oldest first, stopping as soon as the
    /// goal is met.
    Budget,
    /// Keep the output prefix byte-stable across calls (for KV/prefix cache
    /// reuse): compaction happens up to a quantized cutoff and everything
    /// before it is rendered deterministically from content before it.
    #[default]
    Stable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub mode: Mode,
    /// Fraction of the target held back to absorb token-estimate error.
    pub safety_margin: f64,
    /// Tokens of chat-template framing per message.
    pub message_overhead: u32,
    /// Most recent assistant steps kept verbatim (observation-masking window).
    pub window_steps: u32,
    /// The window shrinks while its raw size exceeds this fraction of the goal.
    pub window_max_fraction: f64,
    /// ...but never below this many steps.
    pub window_min_steps: u32,
    pub stable: StableConfig,
    pub tools: ToolsConfig,
    pub note: NoteConfig,
    pub tokens: TokenConfig,
    /// Ordered reduction ladder: least lossy first.
    pub stages: Vec<StageConfig>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            mode: Mode::default(),
            safety_margin: 0.05,
            message_overhead: 4,
            window_steps: 10,
            window_max_fraction: 0.5,
            window_min_steps: 2,
            stable: StableConfig::default(),
            tools: ToolsConfig::default(),
            note: NoteConfig::default(),
            tokens: TokenConfig::default(),
            stages: vec![
                StageConfig::Normalize(NormalizeConfig::default()),
                StageConfig::Dedup(DedupConfig::default()),
                StageConfig::Thinking(ThinkingConfig::default()),
                StageConfig::Mask(MaskConfig::default()),
                StageConfig::Truncate(TruncateConfig::default()),
                StageConfig::DropOldest(DropOldestConfig::default()),
            ],
        }
    }
}

impl Config {
    pub fn from_toml(s: &str) -> Result<Self, String> {
        let cfg: Self = toml::from_str(s).map_err(|e| e.to_string())?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<(), String> {
        let check_frac = |name: &str, v: f64, allow_one: bool| -> Result<(), String> {
            let max_ok = if allow_one { v <= 1.0 } else { v < 1.0 };
            if !v.is_finite() || v < 0.0 || !max_ok {
                let bound = if allow_one {
                    "[0.0, 1.0]"
                } else {
                    "[0.0, 1.0)"
                };
                return Err(format!("{name} must be in {bound}, got {v}"));
            }
            Ok(())
        };
        check_frac("safety_margin", self.safety_margin, false)?;
        check_frac("window_max_fraction", self.window_max_fraction, true)?;
        check_frac("stable.low_water", self.stable.low_water, true)?;
        check_frac("stable.drop_low_water", self.stable.drop_low_water, true)?;
        if !self.tokens.scale.is_finite() || self.tokens.scale <= 0.0 {
            return Err(format!(
                "tokens.scale must be finite and > 0, got {}",
                self.tokens.scale
            ));
        }
        if self.stable.quantum_steps == 0 {
            return Err("stable.quantum_steps must be >= 1".into());
        }
        for s in &self.stages {
            if let StageConfig::Mask(m) = s {
                check_frac("stages.mask.pin_max_fraction", m.pin_max_fraction, true)?;
            }
        }
        Ok(())
    }
}

pub fn to_toml(c: &Config) -> Result<String, String> {
    toml::to_string(c).map_err(|e| e.to_string())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct StableConfig {
    /// The cutoff only moves in multiples of this many assistant steps, so
    /// the compacted prefix changes at most once every `quantum_steps` steps.
    pub quantum_steps: u32,
    /// When a previous cutoff is supplied and no longer meets the goal, the
    /// new cutoff aims for `goal * low_water`, buying headroom before the
    /// next move.
    pub low_water: f64,
    /// Low-water mark for the drop boundary. Dropping steps changes the
    /// very start of the history, so every drop invalidates the whole
    /// prefix cache; a lower mark makes drops rarer and larger.
    pub drop_low_water: f64,
}

impl Default for StableConfig {
    fn default() -> Self {
        Self {
            quantum_steps: 8,
            low_water: 0.75,
            drop_low_water: 0.6,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ToolsConfig {
    /// Tools that read files (their path argument is listed in the note).
    pub read: Vec<String>,
    /// Tools that create or modify files.
    pub write: Vec<String>,
    /// Tools that run shell commands.
    pub shell: Vec<String>,
    /// Argument keys holding a file path.
    pub path_keys: Vec<String>,
    /// Argument keys holding a shell command.
    pub command_keys: Vec<String>,
    /// Tools whose results are never edited.
    pub exclude: Vec<String>,
    /// Text a tool prints before the path of a saved full copy of a
    /// truncated output (Pi's bash tool ends with `Full output: <path>`).
    /// Stubs and the `cap` stage point the model at that file, so it can
    /// read or grep it instead of re-running the command.
    pub saved_output_markers: Vec<String>,
    /// The most recent steps that wrote or edited a file are never dropped
    /// (the call and its result stay). Dropping the only record of an edit
    /// leaves the model with the user's request and no sign it was done, so
    /// it does the work again. 0 disables.
    pub keep_write_steps: u32,
}

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

impl Default for ToolsConfig {
    fn default() -> Self {
        Self {
            read: strings(&["read", "read_file", "view", "cat", "open_file", "Read"]),
            write: strings(&[
                "write",
                "edit",
                "write_file",
                "edit_file",
                "apply_patch",
                "str_replace",
                "str_replace_editor",
                "create_file",
                "Write",
                "Edit",
                "MultiEdit",
            ]),
            shell: strings(&[
                "bash",
                "shell",
                "exec",
                "run",
                "run_command",
                "terminal",
                "Bash",
            ]),
            path_keys: strings(&["path", "file_path", "filePath", "filename", "file"]),
            command_keys: strings(&["command", "cmd", "script"]),
            exclude: Vec::new(),
            saved_output_markers: strings(&["Full output: "]),
            keep_write_steps: 6,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct NoteConfig {
    /// Append a deterministic summary of compacted work (files, commands,
    /// errors) to the last compacted tool result.
    pub enabled: bool,
    pub max_files: usize,
    pub max_commands: usize,
}

impl Default for NoteConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_files: 40,
            max_commands: 20,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TokenConfig {
    /// Calibration multiplier for the heuristic counter.
    pub scale: f32,
    /// Digits per token for the heuristic (3 for Llama 3, 1 for Qwen).
    pub digit_group: u32,
}

impl Default for TokenConfig {
    fn default() -> Self {
        Self {
            scale: 1.0,
            digit_group: 3,
        }
    }
}

/// One rung of the reduction ladder. `type = "..."` selects the stage.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StageConfig {
    Normalize(NormalizeConfig),
    Cap(CapConfig),
    Dedup(DedupConfig),
    Thinking(ThinkingConfig),
    Mask(MaskConfig),
    Truncate(TruncateConfig),
    DropOldest(DropOldestConfig),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct NormalizeConfig {
    /// Collapse runs of identical consecutive lines at least this long.
    pub collapse_repeats: usize,
    /// Collapse runs of blank lines to one.
    pub squeeze_blank: bool,
}

impl Default for NormalizeConfig {
    fn default() -> Self {
        Self {
            collapse_repeats: 3,
            squeeze_blank: true,
        }
    }
}

/// Ingestion cap: a result above `max_tokens` is cut to head + tail + error
/// lines the moment it appears, even when the history is under budget and
/// even in the newest step. The cut depends only on the result itself, so
/// it never changes later and cannot disturb a cached prefix. Off by
/// default (not in the default ladder); add `type = "cap"` to a profile.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CapConfig {
    pub max_tokens: u32,
    pub head_lines: usize,
    pub tail_lines: usize,
    /// Lines of context around each kept error line.
    pub error_context: usize,
    pub max_error_lines: usize,
    /// Also cap file reads. Off: the model needs exact file text to edit,
    /// and read tools have their own offset/limit.
    pub include_reads: bool,
}

impl Default for CapConfig {
    fn default() -> Self {
        Self {
            max_tokens: 3000,
            head_lines: 40,
            tail_lines: 60,
            error_context: 2,
            max_error_lines: 20,
            include_reads: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DedupConfig {
    /// Stub a result when the same tool is called again later with identical
    /// arguments (the later result reflects current state).
    pub superseded_calls: bool,
    /// Stub a result whose exact text appears again later.
    pub identical_outputs: bool,
    /// Ignore results smaller than this.
    pub min_tokens: u32,
}

impl Default for DedupConfig {
    fn default() -> Self {
        Self {
            superseded_calls: true,
            identical_outputs: true,
            min_tokens: 32,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ThinkingConfig {
    /// Reasoning blocks kept on the most recent assistant messages.
    pub keep_last: u32,
}

impl Default for ThinkingConfig {
    fn default() -> Self {
        Self { keep_last: 1 }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MaskConfig {
    /// Results smaller than this are left alone (a stub would not save much).
    pub min_tokens: u32,
    /// Max identifiers (paths, file:line, error codes) kept in a stub.
    pub max_refs: usize,
    /// Tool-call argument string values longer than this are shortened.
    pub arg_max_chars: usize,
    /// Keep the latest read of this many most recently touched (read or
    /// written) files unmasked, so the model can still edit them. Editing
    /// needs exact text; a masked read makes edits fail.
    pub pin_files: usize,
    /// ...unless that read is larger than this.
    pub pin_max_tokens: u32,
    /// Total pinned content stays under this fraction of the goal (most
    /// recently touched files first), so pins cannot crowd out headroom.
    pub pin_max_fraction: f64,
    /// Experimental: choose what to keep by what the history says about files
    /// and failures instead of by age. The same pin limits then go to the
    /// contents of files being changed, failures nothing has fixed yet, and
    /// other current file contents, in that order; budget mode masks
    /// superseded reads first.
    pub file_state: bool,
}

impl Default for MaskConfig {
    fn default() -> Self {
        Self {
            min_tokens: 48,
            max_refs: 8,
            arg_max_chars: 300,
            pin_files: 3,
            pin_max_tokens: 6000,
            pin_max_fraction: 0.15,
            file_state: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TruncateConfig {
    /// Results above this many tokens are cut to head + tail + error lines.
    pub max_tokens: u32,
    pub head_lines: usize,
    pub tail_lines: usize,
    /// Lines of context around each kept error line.
    pub error_context: usize,
    pub max_error_lines: usize,
}

impl Default for TruncateConfig {
    fn default() -> Self {
        Self {
            max_tokens: 2000,
            head_lines: 40,
            tail_lines: 60,
            error_context: 2,
            max_error_lines: 20,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DropOldestConfig {
    /// Disable to never remove whole steps (target may then be missed).
    pub disabled: bool,
}
