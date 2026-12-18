//! Token counting.
//!
//! The default [`Heuristic`] counter approximates a BPE tokenizer's
//! pre-tokenization rules in a single pass over the bytes (no tables, no
//! allocation). It is calibrated with a single `scale` factor; use
//! `minimini calibrate` with the `hf` feature to fit that factor against the
//! exact tokenizer of the model you run.

pub trait TokenCounter: Send + Sync {
    fn count(&self, text: &str) -> u32;
}

/// Byte-class heuristic modelled on GPT/Llama/Qwen-style pre-tokenizers:
/// letter runs ~1 token per few chars, digits grouped, punctuation runs
/// partly merged, spaces mostly absorbed into the following word.
#[derive(Clone, Debug)]
pub struct Heuristic {
    /// Multiplier applied to the raw estimate (calibration).
    pub scale: f32,
    /// Max digits per token (Llama 3 / OpenAI: 3, Qwen: 1).
    pub digit_group: u32,
}

impl Default for Heuristic {
    fn default() -> Self {
        Self {
            scale: 1.0,
            digit_group: 3,
        }
    }
}

const C_LETTER: u8 = 0;
const C_DIGIT: u8 = 1;
const C_SPACE: u8 = 2;
const C_NEWLINE: u8 = 3;
const C_PUNCT: u8 = 4;
const C_HIGH: u8 = 5;

static CLASS: [u8; 256] = {
    let mut t = [C_PUNCT; 256];
    let mut i = 0;
    while i < 256 {
        let b = i as u8;
        t[i] = if b.is_ascii_alphabetic() {
            C_LETTER
        } else if b.is_ascii_digit() {
            C_DIGIT
        } else if b == b' ' {
            C_SPACE
        } else if b == b'\n' || b == b'\r' || b == b'\t' {
            C_NEWLINE
        } else if b >= 0x80 {
            C_HIGH
        } else {
            C_PUNCT
        };
        i += 1;
    }
    t
};

impl Heuristic {
    /// Raw (unscaled) estimate.
    pub fn raw(&self, text: &str) -> u32 {
        let bytes = text.as_bytes();
        let n = bytes.len();
        let mut i = 0;
        let mut tokens: u32 = 0;
        let dg = self.digit_group.max(1);
        while i < n {
            let c = CLASS[bytes[i] as usize];
            let start = i;
            i += 1;
            while i < n && CLASS[bytes[i] as usize] == c {
                i += 1;
            }
            let len = (i - start) as u32;
            tokens += match c {
                // Common words are one token; long identifiers split.
                C_LETTER => len.div_ceil(6),
                C_DIGIT => len.div_ceil(dg),
                // A single space merges into the next word; indentation runs
                // become roughly one token per 4-8 spaces.
                C_SPACE => {
                    if len == 1 {
                        0
                    } else {
                        len.div_ceil(8)
                    }
                }
                C_NEWLINE => len.div_ceil(4),
                C_PUNCT => len.div_ceil(2),
                // Non-ASCII: count UTF-8 lead bytes; ~1 token per char for
                // CJK, less for accented Latin merged into words.
                _ => {
                    let chars = bytes[start..i]
                        .iter()
                        .filter(|&&b| b & 0xC0 != 0x80)
                        .count();
                    (chars as u32 * 3).div_ceil(4)
                }
            };
        }
        tokens
    }
}

impl TokenCounter for Heuristic {
    #[inline]
    fn count(&self, text: &str) -> u32 {
        if text.is_empty() {
            return 0;
        }
        let raw = self.raw(text) as f32 * self.scale;
        (raw.ceil() as u32).max(1)
    }
}

/// Exact counts using a Hugging Face `tokenizer.json` (local model tokenizer).
#[cfg(feature = "hf")]
pub struct HfCounter {
    tok: tokenizers::Tokenizer,
}

#[cfg(feature = "hf")]
impl HfCounter {
    pub fn from_file(path: &std::path::Path) -> Result<Self, String> {
        tokenizers::Tokenizer::from_file(path)
            .map(|tok| Self { tok })
            .map_err(|e| format!("loading tokenizer {}: {e}", path.display()))
    }
}

#[cfg(feature = "hf")]
impl TokenCounter for HfCounter {
    fn count(&self, text: &str) -> u32 {
        self.tok
            .encode_fast(text, false)
            .map(|e| e.len() as u32)
            .unwrap_or_else(|_| Heuristic::default().count(text))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simple_counts_are_plausible() {
        let h = Heuristic::default();
        assert_eq!(h.count(""), 0);
        assert_eq!(h.count("hello world"), 2);
        assert!(h.count("fn main() { println!(\"hi\"); }") >= 8);
        // 1000 digits at 3 per token
        assert_eq!(h.count(&"7".repeat(999)), 333);
    }
}
