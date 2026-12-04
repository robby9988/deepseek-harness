//! V3 Rust napi-rs accelerator for @deepseek-ai/dsh-fs-patch `applyHunks`.
//! Unified 4-pass normalizer + zero-bucket flat sorted hash index (1 allocation per pass, only on multi-hunk files).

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
    pub search_start: f64,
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

#[derive(Clone, Copy)]
enum Pass { Exact = 0, TrimEnd = 1, TrimBoth = 2, Punct = 3 }

// Pass::Exact runs on a dedicated zero-allocation fast path before the fallback passes.

#[inline]
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[inline]
fn norm_fast<'a>(s: &'a str, pass: Pass) -> &'a str {
    match pass {
        Pass::Exact => s,
        Pass::TrimEnd => s.trim_end(),
        Pass::TrimBoth | Pass::Punct => s.trim(),
    }
}

#[inline]
fn norm_punct<'a>(s: &'a str) -> Cow<'a, str> {
    let t = norm_fast(s, Pass::TrimBoth);
    if t.is_ascii() || !t.chars().any(|c| matches!(
        c,
        '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{2018}'..='\u{201B}'
        | '\u{201C}'..='\u{201F}' | '\u{00A0}' | '\u{2002}'..='\u{200A}'
        | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )) {
        return Cow::Borrowed(t);
    }
    let mut out = String::with_capacity(t.len());
    for c in t.chars() {
        out.push(match c {
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            '\u{2018}'..='\u{201B}' => '\'',
            '\u{201C}'..='\u{201F}' => '"',
            '\u{00A0}' | '\u{2002}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => ' ',
            _ => c,
        });
    }
    Cow::Owned(out)
}

struct LineCache<'a> {
    lines: Vec<&'a str>,
    use_index: bool,
    punct: Option<Vec<Cow<'a, str>>>,
    /// Flat sorted (hash, line_idx) table per pass — built adaptively only when a pass is hot.
    flat_idx: [Option<Vec<(u64, u32)>>; 4],
}

impl<'a> LineCache<'a> {
    fn new(before: &'a str, hunk_count: usize) -> Self {
        let mut lines: Vec<&str> = before.split('\n').collect();
        if lines.last() == Some(&"") { lines.pop(); }
        let use_index = hunk_count >= 12 && lines.len() >= 256 && lines.len() <= u32::MAX as usize;
        Self { lines, use_index, punct: None, flat_idx: [None, None, None, None] }
    }

    #[inline]
    fn line_matches(&self, idx: usize, expected: &str, pass: Pass) -> bool {
        match pass {
            Pass::Punct => self.punct.as_ref().unwrap()[idx].as_ref() == expected,
            _ => norm_fast(self.lines[idx], pass) == expected,
        }
    }

    #[inline]
    fn ensure_flat_index(&mut self, pass: Pass) {
        let pid = pass as usize;
        if self.flat_idx[pid].is_some() { return; }
        let mut entries: Vec<(u64, u32)> = Vec::with_capacity(self.lines.len());
        if matches!(pass, Pass::Punct) {
            for (i, s) in self.punct.as_ref().unwrap().iter().enumerate() {
                entries.push((fnv1a(s.as_bytes()), i as u32));
            }
        } else {
            for (i, &s) in self.lines.iter().enumerate() {
                entries.push((fnv1a(norm_fast(s, pass).as_bytes()), i as u32));
            }
        }
        entries.sort_unstable();
        self.flat_idx[pid] = Some(entries);
    }

    fn seek<S: AsRef<str>>(&mut self, pattern: &[S], start: usize, eof: bool) -> Option<usize> {
        if pattern.is_empty() { return Some(start); }
        if pattern.len() > self.lines.len() { return None; }
        let last = self.lines.len() - pattern.len();
        let first = if eof { last } else { start };
        if first > last { return None; }

        let indexed = self.use_index && !eof && (last - first) > 64;

        // Zero-allocation fast path for Pass::Exact (handles >95% of real patches).
        let p0 = pattern[0].as_ref();
        if !indexed {
            for idx in first..=last {
                if self.lines[idx] == p0
                    && pattern[1..].iter().enumerate().all(|(o, e)| self.lines[idx + 1 + o] == e.as_ref())
                {
                    return Some(idx);
                }
            }
        } else {
            self.ensure_flat_index(Pass::Exact);
            let h0 = fnv1a(p0.as_bytes());
            let table = self.flat_idx[Pass::Exact as usize].as_ref().unwrap();
            let lo = table.partition_point(|&(h, i)| h < h0 || (h == h0 && (i as usize) < first));
            for &(h, raw_idx) in &table[lo..] {
                if h != h0 { break; }
                let idx = raw_idx as usize;
                if idx > last { break; }
                if self.lines[idx] == p0
                    && pattern[1..].iter().enumerate().all(|(o, e)| self.lines[idx + 1 + o] == e.as_ref())
                {
                    return Some(idx);
                }
            }
        }

        for pass in [Pass::TrimEnd, Pass::TrimBoth, Pass::Punct] {
            let pid = pass as usize;
            let expected: Vec<Cow<'_, str>> = if matches!(pass, Pass::Punct) {
                pattern.iter().map(|s| norm_punct(s.as_ref())).collect()
            } else {
                pattern.iter().map(|s| Cow::Borrowed(norm_fast(s.as_ref(), pass))).collect()
            };
            if matches!(pass, Pass::Punct) && self.punct.is_none() {
                self.punct = Some(self.lines.iter().map(|s| norm_punct(s)).collect());
            }
            let p0 = expected[0].as_ref();

            if !indexed {
                for idx in first..=last {
                    if self.line_matches(idx, p0, pass)
                        && expected[1..].iter().enumerate().all(|(o, e)| self.line_matches(idx + 1 + o, e.as_ref(), pass))
                    {
                        return Some(idx);
                    }
                }
                continue;
            }

            self.ensure_flat_index(pass);
            let h0 = fnv1a(p0.as_bytes());
            let table = self.flat_idx[pid].as_ref().unwrap();
            let lo = table.partition_point(|&(h, i)| h < h0 || (h == h0 && (i as usize) < first));
            for &(h, raw_idx) in &table[lo..] {
                if h != h0 { break; }
                let idx = raw_idx as usize;
                if idx > last { break; }
                if self.line_matches(idx, p0, pass)
                    && expected[1..].iter().enumerate().all(|(o, e)| self.line_matches(idx + 1 + o, e.as_ref(), pass))
                {
                    return Some(idx);
                }
            }
        }
        None
    }
}

fn fail(line_number: f64, stage: &str, search_start: usize, pattern: Vec<String>) -> Either<ApplyHunksOk, ApplyHunksErr> {
    Either::B(ApplyHunksErr {
        ok: false,
        failure: HunkApplyFailure { hunk_line_number: line_number, stage: stage.to_string(), search_start: search_start as f64, pattern },
    })
}

#[napi(js_name = "applyHunks", catch_unwind)]
pub fn apply_hunks(before: String, hunks: Vec<PatchHunkInput>) -> Result<Either<ApplyHunksOk, ApplyHunksErr>> {
    let mut cache = LineCache::new(&before, hunks.len());
    let mut replacements: Vec<(usize, usize, &[String])> = Vec::with_capacity(hunks.len());
    let mut line_index = 0usize;

    for hunk in &hunks {
        if let Some(ref ctx) = hunk.context {
            match cache.seek(&[ctx.as_str()], line_index, false) {
                None => return Ok(fail(hunk.line_number, "context", line_index, vec![ctx.clone()])),
                Some(idx) => line_index = idx + 1,
            }
        }
        if hunk.old_lines.is_empty() {
            let start = if cache.lines.last() == Some(&"") { cache.lines.len() - 1 } else { cache.lines.len() };
            replacements.push((start, 0, &hunk.new_lines));
            continue;
        }
        let (mut pat_len, mut new_len) = (hunk.old_lines.len(), hunk.new_lines.len());
        let mut found = cache.seek(&hunk.old_lines, line_index, hunk.is_end_of_file);
        if found.is_none() && hunk.old_lines.last().map(String::as_str) == Some("") {
            pat_len -= 1;
            if hunk.new_lines.last().map(String::as_str) == Some("") { new_len -= 1; }
            found = cache.seek(&hunk.old_lines[..pat_len], line_index, hunk.is_end_of_file);
        }
        match found {
            None => return Ok(fail(hunk.line_number, "oldLines", line_index, hunk.old_lines.clone())),
            Some(idx) => {
                replacements.push((idx, pat_len, &hunk.new_lines[..new_len]));
                line_index = idx + pat_len;
            }
        }
    }

    replacements.sort_by_key(|r| r.0);
    let non_overlapping = replacements.windows(2).all(|w| w[0].0 + w[0].1 <= w[1].0);
    let after = if non_overlapping {
        // Compute exact output byte length and stream directly into `after` without an intermediate Vec<&str>.
        let mut total_bytes = 0usize;
        let mut line_count = 0usize;
        let mut last_line: Option<&str> = None;
        let mut cur = 0usize;
        for &(start, old_len, new_lines) in &replacements {
            if start > cur {
                for &s in &cache.lines[cur..start] { total_bytes += s.len(); }
                line_count += start - cur;
                last_line = Some(cache.lines[start - 1]);
            }
            if !new_lines.is_empty() {
                for s in new_lines { total_bytes += s.len(); }
                line_count += new_lines.len();
                last_line = Some(new_lines.last().unwrap().as_str());
            }
            cur = start + old_len;
        }
        if cur < cache.lines.len() {
            for &s in &cache.lines[cur..] { total_bytes += s.len(); }
            line_count += cache.lines.len() - cur;
            last_line = Some(*cache.lines.last().unwrap());
        }
        let need_trailing_lf = line_count > 0 && last_line != Some("");
        let sep_count = line_count.saturating_sub(1) + usize::from(need_trailing_lf);
        let mut out = String::with_capacity(total_bytes + sep_count);
        let mut emitted = false;
        let mut cur = 0usize;
        for &(start, old_len, new_lines) in &replacements {
            if start > cur {
                for &s in &cache.lines[cur..start] {
                    if emitted { out.push('\n'); }
                    out.push_str(s);
                    emitted = true;
                }
            }
            for s in new_lines {
                if emitted { out.push('\n'); }
                out.push_str(s);
                emitted = true;
            }
            cur = start + old_len;
        }
        if cur < cache.lines.len() {
            for &s in &cache.lines[cur..] {
                if emitted { out.push('\n'); }
                out.push_str(s);
                emitted = true;
            }
        }
        if need_trailing_lf { out.push('\n'); }
        out
    } else {
        let mut lines = cache.lines;
        for &(start, old_len, new_lines) in replacements.iter().rev() {
            let (s, e) = (start.min(lines.len()), (start + old_len).min(lines.len()));
            let mut next = Vec::with_capacity(lines.len() + new_lines.len());
            next.extend_from_slice(&lines[..s]);
            next.extend(new_lines.iter().map(String::as_str));
            next.extend_from_slice(&lines[e..]);
            lines = next;
        }
        if lines.last() != Some(&"") { lines.push(""); }
        let total = lines.iter().map(|s| s.len()).sum::<usize>() + lines.len().saturating_sub(1);
        let mut out = String::with_capacity(total);
        for (i, line) in lines.iter().enumerate() {
            if i > 0 { out.push('\n'); }
            out.push_str(line);
        }
        out
    };
    Ok(Either::A(ApplyHunksOk { ok: true, after }))
}
