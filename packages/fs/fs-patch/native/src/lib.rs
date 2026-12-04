//! Rust port of packages.fs.fs-patch.lib.index.applyHunks (packages/fs/fs-patch/lib/index.js:208),
//! generated and verified with fast-anything.

use std::borrow::Cow;
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct PatchHunkInput {
    pub line_number: f64,
    pub context: Option<String>,
    pub old_lines: Vec<String>,
    pub new_lines: Vec<String>,
    pub is_end_of_file: bool,
}

#[napi(object)]
pub struct HunkApplyFailure {
    pub hunk_line_number: f64,
    pub stage: String,
    pub search_start: u32,
    pub pattern: Vec<String>,
}

#[napi(object)]
pub struct ApplyHunksOk {
    pub ok: bool,
    pub after: String,
}

#[napi(object)]
pub struct ApplyHunksErr {
    pub ok: bool,
    pub failure: HunkApplyFailure,
}

#[inline]
fn normalize_punctuation<'a>(value: &'a str) -> Cow<'a, str> {
    let trimmed = value.trim();
    if trimmed.is_ascii() {
        return Cow::Borrowed(trimmed);
    }
    let needs_map = trimmed.chars().any(|c| {
        matches!(
            c,
            '\u{2010}'..='\u{2015}'
                | '\u{2212}'
                | '\u{2018}'..='\u{201B}'
                | '\u{201C}'..='\u{201F}'
                | '\u{00A0}'
                | '\u{2002}'..='\u{200A}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
        )
    });
    if !needs_map {
        return Cow::Borrowed(trimmed);
    }
    let mut out = String::with_capacity(trimmed.len());
    for c in trimmed.chars() {
        match c {
            '\u{2010}'..='\u{2015}' | '\u{2212}' => out.push('-'),
            '\u{2018}'..='\u{201B}' => out.push('\''),
            '\u{201C}'..='\u{201F}' => out.push('"'),
            '\u{00A0}' | '\u{2002}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => {
                out.push(' ')
            }
            _ => out.push(c),
        }
    }
    Cow::Owned(out)
}

fn seek_sequence<'a>(
    lines: &[&'a str],
    pattern: &[&str],
    start: usize,
    eof: bool,
    punct_cache: &mut Option<Vec<Cow<'a, str>>>,
) -> Option<usize> {
    if pattern.is_empty() {
        return Some(start);
    }
    if pattern.len() > lines.len() {
        return None;
    }
    let last = lines.len() - pattern.len();
    let first = if eof { last } else { start };
    if first > last {
        return None;
    }

    // Pass 0: exact match
    let p0 = pattern[0];
    for index in first..=last {
        if lines[index] == p0
            && pattern[1..]
                .iter()
                .enumerate()
                .all(|(i, &p)| lines[index + 1 + i] == p)
        {
            return Some(index);
        }
    }

    // Pass 1: trailing whitespace trimmed
    let expected_end: Vec<&str> = pattern.iter().map(|s| s.trim_end()).collect();
    let p0 = expected_end[0];
    for index in first..=last {
        if lines[index].trim_end() == p0
            && expected_end[1..]
                .iter()
                .enumerate()
                .all(|(i, &p)| lines[index + 1 + i].trim_end() == p)
        {
            return Some(index);
        }
    }

    // Pass 2: leading and trailing whitespace trimmed
    let expected_both: Vec<&str> = pattern.iter().map(|s| s.trim()).collect();
    let p0 = expected_both[0];
    for index in first..=last {
        if lines[index].trim() == p0
            && expected_both[1..]
                .iter()
                .enumerate()
                .all(|(i, &p)| lines[index + 1 + i].trim() == p)
        {
            return Some(index);
        }
    }

    // Pass 3: trimmed + Unicode punctuation normalized (with lazy per-call cache)
    let expected_punct: Vec<Cow<'_, str>> =
        pattern.iter().map(|s| normalize_punctuation(s)).collect();
    let cached = punct_cache.get_or_insert_with(|| {
        lines.iter().map(|s| normalize_punctuation(s)).collect()
    });
    let p0 = expected_punct[0].as_ref();
    for index in first..=last {
        if cached[index].as_ref() == p0
            && expected_punct[1..]
                .iter()
                .enumerate()
                .all(|(i, p)| cached[index + 1 + i].as_ref() == p.as_ref())
        {
            return Some(index);
        }
    }

    None
}

struct Replacement<'a> {
    start: usize,
    old_length: usize,
    new_lines: &'a [String],
}

#[napi(js_name = "applyHunks", catch_unwind)]
pub fn apply_hunks(
    before: String,
    hunks: Vec<PatchHunkInput>,
) -> Result<Either<ApplyHunksOk, ApplyHunksErr>> {
    let mut original: Vec<&str> = before.split('\n').collect();
    if original.last() == Some(&"") {
        original.pop();
    }

    let mut replacements: Vec<Replacement<'_>> = Vec::with_capacity(hunks.len());
    let mut line_index: usize = 0;
    let mut punct_cache: Option<Vec<Cow<'_, str>>> = None;

    for hunk in &hunks {
        if let Some(ref ctx) = hunk.context {
            let pat = [ctx.as_str()];
            let found = seek_sequence(&original, &pat, line_index, false, &mut punct_cache);
            match found {
                None => {
                    return Ok(Either::B(ApplyHunksErr {
                        ok: false,
                        failure: HunkApplyFailure {
                            hunk_line_number: hunk.line_number,
                            stage: "context".to_string(),
                            search_start: line_index as u32,
                            pattern: vec![ctx.clone()],
                        },
                    }));
                }
                Some(idx) => {
                    line_index = idx + 1;
                }
            }
        }

        if hunk.old_lines.is_empty() {
            let start = if original.last() == Some(&"") {
                original.len() - 1
            } else {
                original.len()
            };
            replacements.push(Replacement {
                start,
                old_length: 0,
                new_lines: &hunk.new_lines,
            });
            continue;
        }

        let mut pat_len = hunk.old_lines.len();
        let mut new_len = hunk.new_lines.len();
        let pat_refs: Vec<&str> = hunk.old_lines.iter().map(String::as_str).collect();
        let mut found = seek_sequence(
            &original,
            &pat_refs,
            line_index,
            hunk.is_end_of_file,
            &mut punct_cache,
        );
        if found.is_none() && pat_refs.last() == Some(&"") {
            pat_len -= 1;
            if hunk.new_lines.last().map(String::as_str) == Some("") {
                new_len -= 1;
            }
            found = seek_sequence(
                &original,
                &pat_refs[..pat_len],
                line_index,
                hunk.is_end_of_file,
                &mut punct_cache,
            );
        }

        match found {
            None => {
                return Ok(Either::B(ApplyHunksErr {
                    ok: false,
                    failure: HunkApplyFailure {
                        hunk_line_number: hunk.line_number,
                        stage: "oldLines".to_string(),
                        search_start: line_index as u32,
                        pattern: hunk.old_lines.clone(),
                    },
                }));
            }
            Some(idx) => {
                replacements.push(Replacement {
                    start: idx,
                    old_length: pat_len,
                    new_lines: &hunk.new_lines[..new_len],
                });
                line_index = idx + pat_len;
            }
        }
    }

    // Stable sort by start index (matching JS Array.prototype.sort)
    replacements.sort_by_key(|r| r.start);

    // Check if replacements are non-overlapping so we can assemble in a single O(N) pass
    let non_overlapping = replacements
        .windows(2)
        .all(|w| w[0].start + w[0].old_length <= w[1].start);

    let mut lines: Vec<&str> = if non_overlapping {
        let mut out: Vec<&str> = Vec::with_capacity(original.len() + 16);
        let mut cursor = 0usize;
        for r in &replacements {
            if r.start > cursor {
                out.extend_from_slice(&original[cursor..r.start]);
            }
            for nl in r.new_lines {
                out.push(nl.as_str());
            }
            cursor = r.start + r.old_length;
        }
        if cursor < original.len() {
            out.extend_from_slice(&original[cursor..]);
        }
        out
    } else {
        let mut out = original;
        for r in replacements.iter().rev() {
            let mut next = Vec::with_capacity(out.len() + r.new_lines.len());
            let start = r.start.min(out.len());
            let end = (r.start + r.old_length).min(out.len());
            next.extend_from_slice(&out[..start]);
            for nl in r.new_lines {
                next.push(nl.as_str());
            }
            next.extend_from_slice(&out[end..]);
            out = next;
        }
        out
    };

    if lines.last() != Some(&"") {
        lines.push("");
    }

    let total_bytes: usize = lines.iter().map(|s| s.len()).sum::<usize>()
        + lines.len().saturating_sub(1);
    let mut after = String::with_capacity(total_bytes);
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            after.push('\n');
        }
        after.push_str(line);
    }

    Ok(Either::A(ApplyHunksOk { ok: true, after }))
}
