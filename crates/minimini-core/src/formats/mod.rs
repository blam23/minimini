//! Reading and writing message lists.
//!
//! One tolerant parser accepts both dialects:
//! - OpenAI-compatible chat (`role: system|developer|user|assistant|tool`,
//!   `tool_calls[].function.arguments` as string, `reasoning_content`), as
//!   used by llama.cpp, Ollama, LM Studio, vLLM.
//! - Pi `AgentMessage` (`role: toolResult`, `content[]` with `text`,
//!   `thinking`, `toolCall{arguments: object}` parts, plus `bashExecution`,
//!   `compactionSummary`, `branchSummary`, `custom`).
//!
//! Input shapes: a JSON array of messages, an object with a `messages` array
//! (e.g. a chat-completions request; other fields pass through), or JSONL
//! with one message per line. Output uses the same shape. Messages with no
//! edits are copied byte-for-byte; edited ones are re-serialized with all
//! unknown fields preserved.

use crate::ir::{Conversation, Item, Kind, Message, Role, Slot};
use crate::tokens::TokenCounter;
use serde::Deserialize;
use serde::de::{Deserializer, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::fmt;
use std::marker::PhantomData;

#[derive(Debug)]
pub struct Error(pub String);

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error(e.to_string())
    }
}

pub enum Shape<'a> {
    Array,
    Jsonl,
    Object {
        fields: Vec<(Cow<'a, str>, &'a RawValue)>,
        messages_at: usize,
    },
}

pub struct Document<'a> {
    pub shape: Shape<'a>,
    pub conv: Conversation<'a>,
}

#[derive(Deserialize)]
struct CowStr<'a>(#[serde(borrow)] Cow<'a, str>);

#[derive(Deserialize)]
struct MsgIn<'a> {
    #[serde(borrow)]
    role: CowStr<'a>,
    #[serde(borrow, default)]
    content: Option<&'a RawValue>,
    #[serde(borrow, default)]
    tool_calls: Option<Vec<OaToolCall<'a>>>,
    #[serde(borrow, default)]
    tool_call_id: Option<CowStr<'a>>,
    #[serde(borrow, default, rename = "toolCallId")]
    tool_call_id_pi: Option<CowStr<'a>>,
    #[serde(borrow, default, rename = "toolName")]
    tool_name_pi: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    name: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    reasoning_content: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    output: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    summary: Option<CowStr<'a>>,
}

#[derive(Deserialize)]
struct OaToolCall<'a> {
    #[serde(borrow, default)]
    id: Option<CowStr<'a>>,
    #[serde(borrow)]
    function: OaFunction<'a>,
}

#[derive(Deserialize)]
struct OaFunction<'a> {
    #[serde(borrow)]
    name: CowStr<'a>,
    #[serde(borrow, default)]
    arguments: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct PartIn<'a> {
    #[serde(borrow, rename = "type")]
    ty: CowStr<'a>,
    #[serde(borrow, default)]
    text: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    thinking: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    id: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    name: Option<CowStr<'a>>,
    #[serde(borrow, default)]
    arguments: Option<&'a RawValue>,
}

/// Top-level object kept as ordered (key, raw value) pairs.
struct RawObject<'a>(Vec<(Cow<'a, str>, &'a RawValue)>);

impl<'de: 'a, 'a> Deserialize<'de> for RawObject<'a> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V<'a>(PhantomData<&'a ()>);
        impl<'de: 'a, 'a> Visitor<'de> for V<'a> {
            type Value = RawObject<'a>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut m: M) -> Result<Self::Value, M::Error> {
                let mut v = Vec::new();
                while let Some(k) = m.next_key::<CowStr<'de>>()? {
                    let val: &'de RawValue = m.next_value()?;
                    v.push((k.0, val));
                }
                Ok(RawObject(v))
            }
        }
        d.deserialize_map(V(PhantomData))
    }
}

/// Parse a document and build the IR, counting tokens with `counter`.
pub fn parse<'a>(
    input: &'a str,
    counter: &dyn TokenCounter,
    overhead: u32,
) -> Result<Document<'a>, Error> {
    let trimmed = input.trim_start();
    let (shape, raws): (Shape<'a>, Vec<&'a RawValue>) = match trimmed.as_bytes().first() {
        Some(b'[') => (Shape::Array, serde_json::from_str(input)?),
        Some(b'{') => match serde_json::from_str::<RawObject<'a>>(input) {
            Ok(obj) => {
                let at = obj.0.iter().position(|(k, _)| k == "messages");
                match at {
                    Some(at) => {
                        let raws = serde_json::from_str(obj.0[at].1.get())?;
                        (
                            Shape::Object {
                                fields: obj.0,
                                messages_at: at,
                            },
                            raws,
                        )
                    }
                    // A single object that is not a request: treat as JSONL.
                    None => (Shape::Jsonl, jsonl(input)?),
                }
            }
            // Multiple objects (JSONL) fail to parse as one object.
            Err(_) => (Shape::Jsonl, jsonl(input)?),
        },
        _ => return Err(Error("input is not a JSON array, object or JSONL".into())),
    };
    let conv = build(&raws, counter, overhead)?;
    Ok(Document { shape, conv })
}

fn jsonl(input: &str) -> Result<Vec<&RawValue>, Error> {
    input
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<&RawValue>(l).map_err(Error::from))
        .collect()
}

fn role_of(r: &str) -> Role {
    match r {
        "system" | "developer" => Role::System,
        "user" | "custom" | "compactionSummary" | "branchSummary" => Role::User,
        "assistant" => Role::Assistant,
        "tool" | "toolResult" | "function" => Role::Tool,
        _ => Role::Other,
    }
}

fn build<'a>(
    raws: &[&'a RawValue],
    counter: &dyn TokenCounter,
    overhead: u32,
) -> Result<Conversation<'a>, Error> {
    let mut conv = Conversation {
        messages: Vec::with_capacity(raws.len()),
        items: Vec::with_capacity(raws.len() * 2),
        uncounted_parts: 0,
    };
    // call-id -> tool-call item index
    let mut calls: foldhash::HashMap<Cow<'a, str>, u32> = Default::default();
    let mut step = 0u32;

    for (mi, raw) in raws.iter().enumerate() {
        let m: MsgIn<'a> =
            serde_json::from_str(raw.get()).map_err(|e| Error(format!("message {mi}: {e}")))?;
        let role = role_of(&m.role.0);
        if role == Role::Assistant {
            step += 1;
        }
        let msg = mi as u32;
        let start = conv.items.len() as u32;
        let push = |conv: &mut Conversation<'a>, kind: Kind, slot: Slot, text: Cow<'a, str>| {
            let tokens = counter.count(&text);
            conv.items.push(Item {
                msg,
                kind,
                slot,
                orig: text,
                edit: None,
                tokens_orig: tokens,
                tokens,
                call_id: None,
                tool_name: None,
                call_item: None,
                pinned: false,
                stubbed: false,
            });
            conv.items.len() - 1
        };

        let text_kind = match role {
            Role::System => Kind::System,
            Role::User | Role::Other => Kind::User,
            Role::Assistant => Kind::AssistantText,
            Role::Tool => Kind::ToolResult,
        };

        if role == Role::Assistant {
            if let Some(r) = m.reasoning_content {
                push(&mut conv, Kind::Thinking, Slot::Reasoning, r.0);
            }
        }

        if let Some(content) = m.content {
            match content.get().as_bytes().first() {
                Some(b'"') => {
                    let s: CowStr<'a> = serde_json::from_str(content.get())?;
                    push(&mut conv, text_kind, Slot::ContentString, s.0);
                }
                Some(b'[') => {
                    let parts: Vec<PartIn<'a>> = serde_json::from_str(content.get())?;
                    for (pi, p) in parts.into_iter().enumerate() {
                        let pi = pi as u32;
                        match p.ty.0.as_ref() {
                            "text" | "input_text" | "output_text" => {
                                if let Some(t) = p.text {
                                    push(&mut conv, text_kind, Slot::PartText(pi), t.0);
                                }
                            }
                            "thinking" => {
                                if let Some(t) = p.thinking {
                                    push(&mut conv, Kind::Thinking, Slot::PartThinking(pi), t.0);
                                }
                            }
                            "toolCall" => {
                                let args = p
                                    .arguments
                                    .map_or(Cow::Borrowed("{}"), |a| Cow::Borrowed(a.get()));
                                let i = push(&mut conv, Kind::ToolCall, Slot::PartArgs(pi), args);
                                let it = &mut conv.items[i];
                                it.tool_name = p.name.map(|n| n.0);
                                if let Some(id) = p.id {
                                    calls.insert(id.0.clone(), i as u32);
                                    it.call_id = Some(id.0);
                                }
                            }
                            // images etc. pass through untouched
                            _ => conv.uncounted_parts += 1,
                        }
                    }
                }
                _ => {} // null
            }
        }

        if m.role.0 == "bashExecution" {
            if let Some(out) = m.output {
                // Pi bashExecution: user-run command output behaves like a tool result.
                let i = push(&mut conv, Kind::ToolResult, Slot::Field("output"), out.0);
                conv.items[i].tool_name = Some(Cow::Borrowed("bash"));
            }
        }
        if let Some(s) = m.summary {
            push(&mut conv, Kind::User, Slot::Field("summary"), s.0);
        }

        if let Some(tcs) = m.tool_calls {
            for (ti, tc) in tcs.into_iter().enumerate() {
                let (args, object) = match tc.function.arguments {
                    Some(a) if a.get().starts_with('"') => {
                        (serde_json::from_str::<CowStr<'a>>(a.get())?.0, false)
                    }
                    Some(a) => (Cow::Borrowed(a.get()), true),
                    None => (Cow::Borrowed(""), false),
                };
                let i = push(
                    &mut conv,
                    Kind::ToolCall,
                    Slot::ToolArgs {
                        index: ti as u32,
                        object,
                    },
                    args,
                );
                let it = &mut conv.items[i];
                it.tool_name = Some(tc.function.name.0);
                if let Some(id) = tc.id {
                    calls.insert(id.0.clone(), i as u32);
                    it.call_id = Some(id.0);
                }
            }
        }

        // Link tool results to their calls.
        if role == Role::Tool {
            let id = m.tool_call_id.or(m.tool_call_id_pi).map(|c| c.0);
            let name = m.tool_name_pi.or(m.name).map(|c| c.0);
            let call = id.as_ref().and_then(|id| calls.get(id).copied());
            for it in &mut conv.items[start as usize..] {
                it.call_item = call;
                it.call_id = id.clone();
                it.tool_name = name.clone();
            }
            if let Some(c) = call {
                let call_name = conv.items[c as usize].tool_name.clone();
                for it in &mut conv.items[start as usize..] {
                    if it.tool_name.is_none() {
                        it.tool_name = call_name.clone();
                    }
                }
            }
        }

        conv.messages.push(Message {
            role,
            raw,
            items: start..conv.items.len() as u32,
            step,
            overhead,
            dropped: false,
        });
    }
    Ok(conv)
}

impl Document<'_> {
    /// Serialize in the input's shape.
    pub fn write(&self, out: &mut String) -> Result<(), Error> {
        match &self.shape {
            Shape::Array => self.write_messages(out, ","),
            Shape::Jsonl => {
                self.write_messages(out, "\n")?;
                out.push('\n');
                Ok(())
            }
            Shape::Object {
                fields,
                messages_at,
            } => {
                out.push('{');
                for (i, (k, v)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(k.as_ref())?);
                    out.push(':');
                    if i == *messages_at {
                        out.push('[');
                        self.write_messages(out, ",")?;
                        out.push(']');
                    } else {
                        out.push_str(v.get());
                    }
                }
                out.push('}');
                Ok(())
            }
        }
    }

    fn write_messages(&self, out: &mut String, sep: &str) -> Result<(), Error> {
        let array = matches!(self.shape, Shape::Array);
        if array {
            out.push('[');
        }
        let mut first = true;
        for (mi, m) in self.conv.messages.iter().enumerate() {
            if m.dropped {
                continue;
            }
            if !first {
                out.push_str(sep);
            }
            first = false;
            if self.conv.message_changed(mi) {
                write_edited(&self.conv, mi, out)?;
            } else {
                out.push_str(m.raw.get());
            }
        }
        if array {
            out.push(']');
        }
        Ok(())
    }
}

fn part_mut(
    obj: &mut serde_json::Map<String, Value>,
    i: u32,
) -> Option<&mut serde_json::Map<String, Value>> {
    obj.get_mut("content")?
        .as_array_mut()?
        .get_mut(i as usize)?
        .as_object_mut()
}

fn write_edited(conv: &Conversation<'_>, mi: usize, out: &mut String) -> Result<(), Error> {
    let m = &conv.messages[mi];
    let mut v: Value = serde_json::from_str(m.raw.get())?;
    let mut remove_parts: Vec<usize> = Vec::new();
    let obj = v
        .as_object_mut()
        .ok_or_else(|| Error("message is not an object".into()))?;
    for it in &conv.items[conv.items_of(mi)] {
        let Some(text) = &it.edit else { continue };
        match it.slot {
            Slot::ContentString => {
                obj.insert("content".into(), Value::String(text.clone()));
            }
            Slot::PartText(i) => {
                if let Some(p) = part_mut(obj, i) {
                    p.insert("text".into(), Value::String(text.clone()));
                }
            }
            Slot::PartThinking(i) => {
                if text.is_empty() {
                    remove_parts.push(i as usize);
                } else if let Some(p) = part_mut(obj, i) {
                    p.insert("thinking".into(), Value::String(text.clone()));
                }
            }
            Slot::PartArgs(i) => {
                if let Some(p) = part_mut(obj, i) {
                    let val =
                        serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.clone()));
                    p.insert("arguments".into(), val);
                }
            }
            Slot::Reasoning => {
                if text.is_empty() {
                    obj.remove("reasoning_content");
                } else {
                    obj.insert("reasoning_content".into(), Value::String(text.clone()));
                }
            }
            Slot::ToolArgs { index, object } => {
                let val = if object {
                    serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.clone()))
                } else {
                    Value::String(text.clone())
                };
                if let Some(f) = obj
                    .get_mut("tool_calls")
                    .and_then(|t| t.get_mut(index as usize))
                    .and_then(|t| t.get_mut("function"))
                    .and_then(|f| f.as_object_mut())
                {
                    f.insert("arguments".into(), val);
                }
            }
            Slot::Field(name) => {
                obj.insert(name.into(), Value::String(text.clone()));
            }
        }
    }
    if !remove_parts.is_empty() {
        remove_parts.sort_unstable();
        if let Some(arr) = obj.get_mut("content").and_then(|c| c.as_array_mut()) {
            for &i in remove_parts.iter().rev() {
                if i < arr.len() {
                    arr.remove(i);
                }
            }
        }
    }
    out.push_str(&serde_json::to_string(&v)?);
    Ok(())
}
