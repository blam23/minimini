use clap::{Parser, Subcommand, ValueEnum};
use minimini_core::synth::{self, Dialect};
use minimini_core::tokens::{Heuristic, TokenCounter};
use minimini_core::{Compactor, Config, Mode, Request, Target, compact_json, formats};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Parser)]
#[command(
    name = "minimini",
    version,
    about = "Fast, LLM-free compaction of agent conversation histories"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Clone, Copy, ValueEnum)]
enum ModeArg {
    Budget,
    Stable,
}

#[derive(Subcommand)]
enum Cmd {
    /// Compact a message list (JSON array, request object with `messages`, or JSONL).
    Compact {
        /// Input file (default: stdin).
        #[arg(short, long)]
        input: Option<PathBuf>,
        /// Output file (default: stdout).
        #[arg(short, long)]
        output: Option<PathBuf>,
        /// Token budget for the result.
        #[arg(long, conflicts_with = "ratio", required_unless_present = "ratio")]
        target: Option<u64>,
        /// Target as a fraction of the current size.
        #[arg(long)]
        ratio: Option<f64>,
        /// TOML config/profile.
        #[arg(short, long)]
        config: Option<PathBuf>,
        /// Override the configured mode.
        #[arg(long)]
        mode: Option<ModeArg>,
        /// Stable mode: cutoff step reported by the previous call.
        #[arg(long)]
        prev_cutoff: Option<u32>,
        /// Stable mode: drop step reported by the previous call.
        #[arg(long)]
        prev_drop: Option<u32>,
        /// Stable mode: the trigger. Keep previous boundaries while the result
        /// fits this many tokens (default: the target). A value above --target
        /// gives trigger/target hysteresis: --target is where a move lands,
        /// --hold is when it happens. Budget mode ignores it.
        #[arg(long)]
        hold: Option<u64>,
        /// Most message tokens the request may hold: the context window less
        /// the system prompt, tool schemas and reply. Requires target <= hold
        /// <= hard limit. Above it, stable mode gives up its cached prefix if
        /// that makes the result smaller. Counts are estimates, so staying
        /// within it does not guarantee that the server accepts the request.
        #[arg(long)]
        hard_limit: Option<u64>,
        /// Write a JSON report to this file, or `-` for stderr.
        #[arg(long)]
        report: Option<String>,
        /// Hugging Face tokenizer.json for exact counts (needs the `hf` feature).
        #[arg(long)]
        tokenizer: Option<PathBuf>,
    },
    /// Show token estimates for a message list.
    Count {
        #[arg(short, long)]
        input: Option<PathBuf>,
        #[arg(short, long)]
        config: Option<PathBuf>,
        #[arg(long)]
        tokenizer: Option<PathBuf>,
    },
    /// Fit the heuristic counter's `tokens.scale` against a real tokenizer.
    Calibrate {
        #[arg(short, long)]
        input: Option<PathBuf>,
        #[arg(long)]
        tokenizer: PathBuf,
    },
    /// Print a synthetic agent session (for testing and benchmarks).
    Synth {
        #[arg(long, default_value_t = 200)]
        steps: usize,
        #[arg(long, default_value_t = 1)]
        seed: u64,
        /// Emit Pi AgentMessage format instead of OpenAI chat.
        #[arg(long)]
        pi: bool,
    },
    /// Print the default configuration as TOML.
    DefaultConfig,
}

fn read_input(p: &Option<PathBuf>) -> Result<String, String> {
    match p {
        Some(p) => std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display())),
        None => {
            let mut s = String::new();
            std::io::stdin()
                .read_to_string(&mut s)
                .map_err(|e| format!("stdin: {e}"))?;
            Ok(s)
        }
    }
}

fn load_config(p: &Option<PathBuf>) -> Result<Config, String> {
    match p {
        Some(p) => {
            let s = std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?;
            Config::from_toml(&s).map_err(|e| format!("{}: {e}", p.display()))
        }
        None => Ok(Config::default()),
    }
}

fn counter(cfg: &Config, tokenizer: &Option<PathBuf>) -> Result<Box<dyn TokenCounter>, String> {
    match tokenizer {
        #[cfg(feature = "hf")]
        Some(p) => Ok(Box::new(minimini_core::tokens::HfCounter::from_file(p)?)),
        #[cfg(not(feature = "hf"))]
        Some(_) => Err("--tokenizer needs a build with `--features hf`".into()),
        None => Ok(Box::new(Heuristic {
            scale: cfg.tokens.scale,
            digit_group: cfg.tokens.digit_group,
        })),
    }
}

fn write_out(p: &Option<PathBuf>, data: &str) -> Result<(), String> {
    match p {
        Some(p) => std::fs::write(p, data).map_err(|e| format!("{}: {e}", p.display())),
        None => {
            let mut out = std::io::stdout().lock();
            out.write_all(data.as_bytes())
                .and_then(|_| out.flush())
                .map_err(|e| e.to_string())
        }
    }
}

fn run(cli: Cli) -> Result<(), String> {
    match cli.cmd {
        Cmd::Compact {
            input,
            output,
            target,
            ratio,
            config,
            mode,
            prev_cutoff,
            prev_drop,
            hold,
            hard_limit,
            report,
            tokenizer,
        } => {
            let mut cfg = load_config(&config)?;
            if let Some(m) = mode {
                cfg.mode = match m {
                    ModeArg::Budget => Mode::Budget,
                    ModeArg::Stable => Mode::Stable,
                };
            }
            let text = read_input(&input)?;
            let counter = counter(&cfg, &tokenizer)?;
            let mut compactor = Compactor::with_counter(cfg, counter);
            if let Some(h) = hard_limit {
                compactor = compactor.with_hard_limit(h);
            }
            let target = match (target, ratio) {
                (Some(t), _) => Target::Tokens(t),
                (None, Some(r)) => Target::Ratio(r),
                (None, None) => unreachable!("clap enforces one of --target/--ratio"),
            };
            let (out, rep) = compact_json(
                &text,
                &compactor,
                &Request {
                    target,
                    prev_cutoff,
                    prev_drop,
                    hold,
                },
            )
            .map_err(|e| e.to_string())?;
            write_out(&output, &out)?;
            if let Some(r) = report {
                let json = serde_json::to_string(&rep).map_err(|e| e.to_string())?;
                if r == "-" {
                    eprintln!("{json}");
                } else {
                    std::fs::write(&r, json).map_err(|e| format!("{r}: {e}"))?;
                }
            }
            Ok(())
        }
        Cmd::Count {
            input,
            config,
            tokenizer,
        } => {
            let cfg = load_config(&config)?;
            let text = read_input(&input)?;
            let counter = counter(&cfg, &tokenizer)?;
            let doc = formats::parse(&text, counter.as_ref(), cfg.message_overhead)
                .map_err(|e| e.to_string())?;
            let c = &doc.conv;
            let mut by_kind: std::collections::BTreeMap<String, (u64, u64)> = Default::default();
            for it in &c.items {
                let e = by_kind.entry(format!("{:?}", it.kind)).or_default();
                e.0 += 1;
                e.1 += it.tokens as u64;
            }
            println!(
                "messages: {}  steps: {}  bytes: {}",
                c.messages.len(),
                c.step_count(),
                text.len()
            );
            for (k, (n, t)) in by_kind {
                println!("  {k:<14} items {n:>6}  tokens {t:>9}");
            }
            println!("total tokens (incl. overhead): {}", c.total_tokens());
            Ok(())
        }
        Cmd::Calibrate { input, tokenizer } => {
            let text = read_input(&input)?;
            let exact = counter(&Config::default(), &Some(tokenizer))?;
            let h = Heuristic::default();
            let doc = formats::parse(&text, &h, 0).map_err(|e| e.to_string())?;
            let (mut he, mut ex) = (0u64, 0u64);
            let mut by_kind: std::collections::BTreeMap<String, (u64, u64)> = Default::default();
            for it in &doc.conv.items {
                let a = h.count(&it.orig) as u64;
                let b = exact.count(&it.orig) as u64;
                he += a;
                ex += b;
                let e = by_kind.entry(format!("{:?}", it.kind)).or_default();
                e.0 += a;
                e.1 += b;
            }
            for (k, (a, b)) in by_kind {
                println!(
                    "  {k:<14} heuristic {a:>9}  exact {b:>9}  ratio {:.3}",
                    b as f64 / a.max(1) as f64
                );
            }
            println!(
                "suggested [tokens] scale = {:.3}",
                ex as f64 / he.max(1) as f64
            );
            Ok(())
        }
        Cmd::Synth { steps, seed, pi } => {
            let v = synth::session(steps, seed, if pi { Dialect::Pi } else { Dialect::OpenAi });
            println!("{v}");
            Ok(())
        }
        Cmd::DefaultConfig => {
            print!("{}", toml_string(&Config::default())?);
            Ok(())
        }
    }
}

fn toml_string(c: &Config) -> Result<String, String> {
    minimini_core::config::to_toml(c)
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("minimini: {e}");
            ExitCode::FAILURE
        }
    }
}
