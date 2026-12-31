//! Format-neutral intermediate representation of a conversation.
//!
//! A [`Conversation`] is a flat list of [`Message`]s, each owning a contiguous
//! range of [`Item`]s (text parts, reasoning, tool calls, tool results).
//! Item text borrows from the input buffer; edits are kept in an overlay
//! (`Item::edit`) so the original stays available and messages whose items
//! were not edited can be written back byte-for-byte.

use serde_json::value::RawValue;
use std::borrow::Cow;
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    System,
    User,
    AssistantText,
    Thinking,
    ToolCall,
    ToolResult,
}

/// Where an item's text lives inside its source message, so a format adapter
/// can write an edit back to the right place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    /// `content` is a plain string.
    ContentString,
    /// `content[i].text`.
    PartText(u32),
    /// `content[i].thinking` (Pi); an empty edit removes the part.
    PartThinking(u32),
    /// `content[i].arguments` as a JSON object (Pi tool call).
    PartArgs(u32),
    /// `reasoning_content` (OpenAI-compatible servers); empty edit removes it.
    Reasoning,
    /// `tool_calls[index].function.arguments`; `object` when the source sent
    /// arguments as a JSON object instead of a string.
    ToolArgs { index: u32, object: bool },
    /// A top-level string field (e.g. Pi `bashExecution.output`).
    Field(&'static str),
}

#[derive(Debug)]
pub struct Item<'a> {
    pub msg: u32,
    pub kind: Kind,
    pub slot: Slot,
    pub orig: Cow<'a, str>,
    /// Replacement text, if a stage edited this item.
    pub edit: Option<String>,
    pub tokens_orig: u32,
    pub tokens: u32,
    /// Tool call id (on both the call and its result).
    pub call_id: Option<Cow<'a, str>>,
    /// Tool name (on the call; resolved onto the result where possible).
    pub tool_name: Option<Cow<'a, str>>,
    /// For a tool result: index of the matching tool-call item.
    pub call_item: Option<u32>,
    /// Set by stages for content that must survive (e.g. the latest read of
    /// a file being worked on); later stages and step dropping respect it.
    pub pinned: bool,
    /// Set when a stage replaces this item with a `[minimini: ...]` stub so
    /// later stages don't confuse attacker-controlled text with a stub.
    pub stubbed: bool,
}

impl Item<'_> {
    #[inline]
    pub fn text(&self) -> &str {
        self.edit.as_deref().unwrap_or(&self.orig)
    }

    #[inline]
    pub fn changed(&self) -> bool {
        self.edit.is_some()
    }
}

#[derive(Debug)]
pub struct Message<'a> {
    pub role: Role,
    /// Original JSON of the message, written verbatim when nothing changed.
    pub raw: &'a RawValue,
    pub items: Range<u32>,
    /// Number of assistant messages at or before this one (1-based step index
    /// for assistant messages, 0 before the first assistant message).
    pub step: u32,
    /// Fixed per-message token overhead (chat-template framing).
    pub overhead: u32,
    pub dropped: bool,
}

#[derive(Debug, Default)]
pub struct Conversation<'a> {
    pub messages: Vec<Message<'a>>,
    pub items: Vec<Item<'a>>,
    /// Content parts that carry no countable text (images, ...). They pass
    /// through untouched and are not in any token total.
    pub uncounted_parts: u32,
}

impl<'a> Conversation<'a> {
    pub fn items_of(&self, msg: usize) -> Range<usize> {
        let r = &self.messages[msg].items;
        r.start as usize..r.end as usize
    }

    pub fn message_changed(&self, msg: usize) -> bool {
        self.items[self.items_of(msg)].iter().any(Item::changed)
    }

    /// Current token total (live messages, current text, overhead).
    pub fn total_tokens(&self) -> u64 {
        self.messages
            .iter()
            .filter(|m| !m.dropped)
            .map(|m| {
                let items = &self.items[m.items.start as usize..m.items.end as usize];
                m.overhead as u64 + items.iter().map(|i| i.tokens as u64).sum::<u64>()
            })
            .sum()
    }

    /// Token total of the unmodified conversation.
    pub fn original_tokens(&self) -> u64 {
        self.messages.iter().map(|m| m.overhead as u64).sum::<u64>()
            + self.items.iter().map(|i| i.tokens_orig as u64).sum::<u64>()
    }

    /// Discard all edits and drops.
    pub fn reset(&mut self) {
        for m in &mut self.messages {
            m.dropped = false;
        }
        for it in &mut self.items {
            it.edit = None;
            it.tokens = it.tokens_orig;
            it.pinned = false;
            it.stubbed = false;
        }
    }

    /// Message index of the first message of assistant step `step` (1-based),
    /// or `messages.len()` if there is no such step.
    pub fn step_start(&self, step: u32) -> usize {
        self.messages
            .iter()
            .position(|m| m.role == Role::Assistant && m.step == step)
            .unwrap_or(self.messages.len())
    }

    pub fn step_count(&self) -> u32 {
        self.messages.last().map_or(0, |m| m.step)
    }
}
